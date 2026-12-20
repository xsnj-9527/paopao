/**
 * Agent 循环 —— `agent-core` 里 `AgentEngine.kt` 的服务端对应物。
 *
 * 状态机与安卓版一致：
 *   拼装消息 → 请求模型 → 若有工具调用则执行并回填 → 重入，直到产出最终回答
 *
 * 三处服务端特有的增强：
 *   1. **每一步都写进 trace**（轮次、工具耗时、成败、token 估算）
 *   2. **可取消**：把 AbortSignal 一直透传到网络层
 *   3. **可注入**：模型客户端与端口都是构造参数，测试能塞替身
 */
import type { AgentConfig, ChatMessage, LlmClient } from '../types.ts'
import type { ToolContext, ToolRegistry } from '../tools/index.ts'
import { Trace } from '../trace.ts'

export interface RunOptions {
  config: AgentConfig
  history: ChatMessage[]
  userText: string
  systemPrompt: string
  personaId: string
  /** 取消信号：客户端断开时用它止损，别让模型请求空转。 */
  signal?: AbortSignal
  /** 需要用户确认的操作（riskLevel = confirm）由这里决策。 */
  onConfirmRequest?: (name: string, argumentsJson: string) => Promise<boolean>
  /** 流式增量回调，直接喂给 SSE。 */
  onDelta?: (text: string) => void
  onReasoning?: (text: string) => void
  /** 工具事件实时回调：在执行前 / 执行后立即触发，直接喂给 SSE，不要等整轮结束。 */
  onToolCall?: (name: string, argumentsJson: string) => void
  onToolResult?: (name: string, success: boolean, message: string, durationMs: number) => void
  /** 已经存在的 trace；不给就内部新建一个。 */
  trace?: Trace
  now?: () => number
  timeZone?: string
}

export interface RunResult {
  answer: string
  trace: Trace
}

export class AgentEngine {
  private readonly registry: ToolRegistry
  private readonly clientFactory: (config: AgentConfig) => LlmClient

  constructor(
    registry: ToolRegistry,
    clientFactory: (config: AgentConfig) => LlmClient,
  ) {
    this.registry = registry
    this.clientFactory = clientFactory
  }

  async run(options: RunOptions): Promise<RunResult> {
    const {
      config, history, userText, systemPrompt, personaId,
      signal, onConfirmRequest, onDelta = () => {}, onReasoning = () => {},
      onToolCall = () => {}, onToolResult = () => {},
      now = Date.now, timeZone = 'Asia/Shanghai',
    } = options

    const trace = options.trace ?? new Trace(`session_${Date.now().toString(36)}`)
    const client = this.clientFactory(config)
    const toolCtx: ToolContext = { personaId, now, timeZone }

    const messages: ChatMessage[] = [
      { role: 'system', content: systemPrompt },
      ...history,
      { role: 'user', content: userText },
    ]

    trace.runStart(config.model, userText)

    let finalText = ''
    let rounds = 0

    try {
      for (let round = 0; round <= config.maxToolIterations; round += 1) {
        throwIfAborted(signal)
        rounds = round + 1
        trace.roundStart(round, messages.length)
        const roundStarted = Date.now()

        const resp = await client.chat(
          messages,
          this.registry.toOpenAiSchema(),
          (t) => {
            trace.delta(t)
            onDelta(t)
          },
          (t) => {
            trace.reasoning(t)
            onReasoning(t)
          },
          signal,
        )
        finalText += resp.text

        if (resp.toolCalls.length === 0) {
          trace.roundEnd(round, Date.now() - roundStarted, 0)
          trace.runEnd(finalText, estimateTokens(messages, this.registry.toOpenAiSchema()))
          return { answer: finalText, trace }
        }

        const results: { call: (typeof resp.toolCalls)[number]; success: boolean; message: string }[] = []
        for (const call of resp.toolCalls) {
          throwIfAborted(signal)
          trace.toolCall(round, call.name, call.argumentsJson)
          onToolCall(call.name, call.argumentsJson)

          const started = Date.now()
          const risk = this.registry.riskOf(call.name)
          let result: { success: boolean; message: string }

          if (risk === 'forbidden') {
            result = { success: false, message: '该操作已被用户禁用' }
          } else if (risk === 'confirm') {
            if (onConfirmRequest === undefined) {
              result = { success: false, message: '用户拒绝了该操作' }
            } else {
              const allowed = await onConfirmRequest(call.name, call.argumentsJson)
              throwIfAborted(signal)
              result = allowed
                ? await this.registry.execute(call.name, call.argumentsJson, toolCtx)
                : { success: false, message: '用户拒绝了该操作' }
            }
          } else {
            result = await this.registry.execute(call.name, call.argumentsJson, toolCtx)
          }

          const durationMs = Date.now() - started
          trace.toolResult(round, call.name, result.success, result.message, durationMs)
          onToolResult(call.name, result.success, result.message, durationMs)
          results.push({ call, success: result.success, message: result.message })
        }

        // 保留原始模型轮次：一条 assistant 带正文与整组 tool_calls，其后每个调用各一条 tool
        messages.push({
          role: 'assistant',
          content: resp.text !== '' ? resp.text : null,
          toolCalls: [...resp.toolCalls],
        })
        for (const { call, success, message } of results) {
          messages.push({
            role: 'tool',
            content: success ? `成功：${message}` : `失败：${message}`,
            toolCallId: call.id,
          })
        }

        trace.roundEnd(round, Date.now() - roundStarted, resp.toolCalls.length)
      }

      // 轮次用尽仍然不收敛：明确收尾，而不是继续烧 token
      const capNote = '\n\n（我在这个任务上绕了太多圈，请再说具体些～）'
      onDelta(capNote)
      finalText += capNote
      trace.runEnd(finalText, estimateTokens(messages, this.registry.toOpenAiSchema()))
      return { answer: finalText, trace }
    } catch (e) {
      trace.error(e instanceof Error ? e.message : String(e))
      throw e
    }
  }
}

function throwIfAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted === true) {
    throw new DOMException('请求已取消', 'AbortError')
  }
}

/** 与安卓版 TokenBudget 同一口径：中文约 2 字符/token。 */
export function estimateTokens(messages: ChatMessage[], tools: unknown[]): number {
  let total = 0
  for (const m of messages) total += Math.floor((m.content?.length ?? 0) / 2) + 1
  total += Math.floor(JSON.stringify(tools).length / 2)
  return total
}
