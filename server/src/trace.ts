/**
 * 结构化执行轨迹。
 *
 * 安卓版把执行过程打成 Logcat 文本，事后想回答「这轮为什么失败」只能靠翻日志。
 * 服务端版把每一步变成**结构化事件**，于是可以：
 *   - 直接算每轮耗时、每个工具的耗时与成功率
 *   - 把轨迹整体导出成 JSON，喂给评测与回归
 *   - 在 SSE 上实时推给前端做可视化
 *
 * 事件是**追加写、只读**的：一旦记录就不改，避免「轨迹被后续步骤悄悄改写」。
 */

export type TraceEventType =
  | 'run_start'
  | 'round_start'
  | 'delta'
  | 'reasoning'
  | 'tool_call'
  | 'tool_result'
  | 'round_end'
  | 'run_end'
  | 'error'

interface BaseEvent {
  /** 单调递增序号，便于排序与断点续传。 */
  seq: number
  /** 相对本次运行开始的毫秒数，比绝对时间戳更适合做性能分析。 */
  atMs: number
  type: TraceEventType
}

/**
 * 分配式 Omit。
 * 直接写 `Omit<联合类型, K>` 会把联合塌缩成公共字段，于是每个分支自己的字段
 * 都会被判为「不属于该类型」。必须让它对每个成员分别生效。
 */
type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never

export type TraceEvent =
  | (BaseEvent & { type: 'run_start'; sessionId: string; model: string; userText: string })
  | (BaseEvent & { type: 'round_start'; round: number; messageCount: number })
  | (BaseEvent & { type: 'delta'; text: string })
  | (BaseEvent & { type: 'reasoning'; text: string })
  | (BaseEvent & { type: 'tool_call'; round: number; name: string; argumentsJson: string })
  | (BaseEvent & { type: 'tool_result'; round: number; name: string; success: boolean; message: string; durationMs: number })
  | (BaseEvent & { type: 'round_end'; round: number; durationMs: number; toolCalls: number })
  | (BaseEvent & { type: 'run_end'; answer: string; rounds: number; durationMs: number; estimatedTokens: number })
  | (BaseEvent & { type: 'error'; message: string })

export interface ToolCallSummary {
  round: number
  name: string
  argumentsJson: string
  success: boolean
  message: string
  durationMs: number
}

export interface TraceSummary {
  rounds: number
  durationMs: number
  estimatedTokens: number
  toolCalls: ToolCallSummary[]
  /** 每个工具的调用次数与成功率 —— 一眼看出哪个工具在拖后腿。 */
  toolStats: Record<string, { calls: number; failures: number; totalMs: number }>
}

export class Trace {
  readonly runId: string
  readonly sessionId: string
  readonly startedAt = Date.now()
  private readonly events: TraceEvent[] = []
  private seq = 0
  private answer = ''
  private rounds = 0
  private estimatedTokens = 0
  private endedAt: number | undefined

  constructor(sessionId: string, runId?: string) {
    this.sessionId = sessionId
    this.runId = runId ?? `run_${this.startedAt.toString(36)}_${Math.random().toString(36).slice(2, 7)}`
  }

  private push(event: DistributiveOmit<TraceEvent, 'seq' | 'atMs'> & { atMs?: number }): TraceEvent {
    const full = {
      ...event,
      seq: this.seq++,
      atMs: event.atMs ?? Date.now() - this.startedAt,
    } as TraceEvent
    this.events.push(full)
    return full
  }

  runStart(model: string, userText: string): void {
    this.push({ type: 'run_start', sessionId: this.sessionId, model, userText })
  }

  roundStart(round: number, messageCount: number): void {
    this.rounds = Math.max(this.rounds, round + 1)
    this.push({ type: 'round_start', round, messageCount })
  }

  delta(text: string): void {
    this.push({ type: 'delta', text })
  }

  reasoning(text: string): void {
    this.push({ type: 'reasoning', text })
  }

  toolCall(round: number, name: string, argumentsJson: string): void {
    this.push({ type: 'tool_call', round, name, argumentsJson })
  }

  toolResult(round: number, name: string, success: boolean, message: string, durationMs: number): void {
    this.push({ type: 'tool_result', round, name, success, message, durationMs })
  }

  roundEnd(round: number, durationMs: number, toolCalls: number): void {
    this.push({ type: 'round_end', round, durationMs, toolCalls })
  }

  runEnd(answer: string, estimatedTokens: number): void {
    this.answer = answer
    this.estimatedTokens = estimatedTokens
    this.endedAt = Date.now()
    this.push({
      type: 'run_end',
      answer,
      rounds: this.rounds,
      durationMs: this.endedAt - this.startedAt,
      estimatedTokens,
    })
  }

  error(message: string): void {
    this.push({ type: 'error', message })
  }

  /** 只读快照。外部拿到的永远是副本，改不动内部状态。 */
  snapshot(): { runId: string; sessionId: string; startedAt: number; endedAt?: number; events: TraceEvent[]; summary: TraceSummary } {
    // 同一轮可以有多个同名工具调用：按事件顺序 FIFO 配对，
    // 使每条 tool_result 摘要对应它自己的 tool_call 参数，
    // 而不是同名同轮第一条调用的参数。
    const pendingCalls = new Map<string, string[]>()
    const toolCalls: ToolCallSummary[] = []
    for (const e of this.events) {
      if (e.type === 'tool_call') {
        const key = `${e.round} ${e.name}`
        const queue = pendingCalls.get(key)
        if (queue === undefined) pendingCalls.set(key, [e.argumentsJson])
        else queue.push(e.argumentsJson)
      } else if (e.type === 'tool_result') {
        const key = `${e.round} ${e.name}`
        const queue = pendingCalls.get(key)
        const argumentsJson = queue !== undefined && queue.length > 0 ? (queue.shift() as string) : ''
        toolCalls.push({
          round: e.round,
          name: e.name,
          argumentsJson,
          success: e.success,
          message: e.message,
          durationMs: e.durationMs,
        })
      }
    }

    const toolStats: TraceSummary['toolStats'] = {}
    for (const call of toolCalls) {
      const stat = (toolStats[call.name] ??= { calls: 0, failures: 0, totalMs: 0 })
      stat.calls += 1
      if (!call.success) stat.failures += 1
      stat.totalMs += call.durationMs
    }

    return {
      runId: this.runId,
      sessionId: this.sessionId,
      startedAt: this.startedAt,
      ...(this.endedAt === undefined ? {} : { endedAt: this.endedAt }),
      events: [...this.events],
      summary: {
        rounds: this.rounds,
        durationMs: (this.endedAt ?? Date.now()) - this.startedAt,
        estimatedTokens: this.estimatedTokens,
        toolCalls,
        toolStats,
      },
    }
  }

  get finalAnswer(): string {
    return this.answer
  }
}
