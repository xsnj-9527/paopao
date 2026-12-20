/**
 * HTTP + SSE 端到端测试。
 *
 * 起一个真实的 HTTP 服务，用 fetch 消费真实的 SSE 流 —— 不打桩 transport。
 * 验证的是「这个 Agent 循环真的能被当成服务调用」这件事本身。
 */
import { ScriptedClient, type ScriptedTurn } from '../src/llm/scripted.ts'
import { inMemoryPorts } from '../src/ports.ts'
import { createPaopaoServer } from '../src/server.ts'
import type { AgentConfig, LlmClient } from '../src/types.ts'
import { check, deepEq, eq, section, summary } from './helpers.ts'

/** 按顺序给每次 run 发放一份脚本。 */
function scriptedFactory(scripts: ScriptedTurn[][]): { factory: (config: AgentConfig) => LlmClient; calls: number } {
  let index = 0
  const state = { calls: 0 }
  return {
    get calls() { return state.calls },
    factory: (_config: AgentConfig) => {
      state.calls += 1
      const script = scripts[Math.min(index, scripts.length - 1)] ?? [{ text: '' }]
      index += 1
      return new ScriptedClient(script)
    },
  }
}

interface SseEvent { event: string; data: Record<string, unknown> }

/** 直接按行解析，保留 event 名（sseLines 只返回 data 负载）。 */
async function readSse(res: Response): Promise<SseEvent[]> {
  const text = await res.text()
  const out: SseEvent[] = []
  for (const block of text.split('\n\n')) {
    if (block.trim() === '') continue
    let event = 'message'
    const dataLines: string[] = []
    for (const line of block.split('\n')) {
      if (line.startsWith('event:')) event = line.slice(6).trim()
      else if (line.startsWith('data:')) dataLines.push(line.slice(5).trim())
    }
    if (dataLines.length > 0) out.push({ event, data: JSON.parse(dataLines.join('\n')) as Record<string, unknown> })
  }
  return out
}

const ports = inMemoryPorts()
const scripted = scriptedFactory([
  // 第 1 次 run：调 get_time 然后回答
  [{ toolCalls: [{ name: 'get_time', argumentsJson: '{}' }] }, { text: '现在是 22:30' }],
  // 第 2 次 run：直接回答
  [{ text: '好的，记住了' }],
])
const FROZEN = Date.parse('2026-09-14T22:30:00+08:00')
const app = createPaopaoServer({ ports, clientFactory: scripted.factory, timeZone: 'Asia/Shanghai', now: () => FROZEN })

await new Promise<void>((resolve) => app.server.listen(0, '127.0.0.1', resolve))
const addr = app.server.address()
if (addr === null || typeof addr === 'string') throw new Error('拿不到监听端口')
const base = `http://127.0.0.1:${addr.port}`

section('[1] 健康检查')
{
  const res = await fetch(`${base}/health`)
  eq('状态码 200', res.status, 200)
  const body = (await res.json()) as { ok: boolean; tools: string[] }
  eq('ok', body.ok, true)
  deepEq('列出了 4 个工具', body.tools.sort(), ['create_note', 'create_reminder', 'get_time', 'remember_fact'])
}

section('[2] SSE 流式对话')
let runId = ''
{
  const res = await fetch(`${base}/v1/chat`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ sessionId: 's1', text: '现在几点了？' }),
  })
  eq('状态码 200', res.status, 200)
  check('响应是 text/event-stream', (res.headers.get('content-type') ?? '').includes('text/event-stream'))
  check('声明了 no-cache', (res.headers.get('cache-control') ?? '').includes('no-cache'))

  const events = await readSse(res)
  const kinds = events.map((e) => e.event)
  check('有 tool_call 事件', kinds.includes('tool_call'), kinds.join(','))
  check('有 tool_result 事件', kinds.includes('tool_result'), kinds.join(','))
  check('有 delta 事件', kinds.includes('delta'), kinds.join(','))
  check('有 done 事件', kinds.includes('done'), kinds.join(','))
  // 严格顺序：tool_call 在 tool_result 之前，且两者都在最终回复（delta/done）之前到达；无重复补推
  const toolCallIdx = kinds.indexOf('tool_call')
  const toolResultIdx = kinds.indexOf('tool_result')
  const deltaIdx = kinds.indexOf('delta')
  const doneIdx = kinds.indexOf('done')
  deepEq('事件顺序为 tool_call→tool_result→delta→done（无重复）', kinds,
    ['tool_call', 'tool_result', 'delta', 'done'])
  check('tool_call 在 tool_result 之前', toolCallIdx >= 0 && toolCallIdx < toolResultIdx, kinds.join(','))
  check('tool_result 在最终 delta/done 之前', toolResultIdx >= 0 && toolResultIdx < deltaIdx && deltaIdx < doneIdx, kinds.join(','))
  eq('tool_call 只推一次', kinds.filter((k) => k === 'tool_call').length, 1)
  eq('tool_result 只推一次', kinds.filter((k) => k === 'tool_result').length, 1)

  const toolCall = events.find((e) => e.event === 'tool_call')
  eq('tool_call 带工具名', toolCall?.data.name, 'get_time')
  eq('tool_call 带参数', toolCall?.data.argumentsJson, '{}')

  const toolResult = events.find((e) => e.event === 'tool_result')
  eq('tool_result 成功', toolResult?.data.success, true)
  check('tool_result 带耗时', typeof toolResult?.data.durationMs === 'number' && (toolResult.data.durationMs as number) >= 0)
  check('工具回执里有冻结时间', String(toolResult?.data.message).includes('2026年9月14日 星期一 22:30'), String(toolResult?.data.message))

  const done = events.find((e) => e.event === 'done')
  eq('done 带最终回答', done?.data.answer, '现在是 22:30')
  const summaryObj = done?.data.summary as { rounds: number; toolCalls: unknown[] } | undefined
  eq('summary 轮次', summaryObj?.rounds, 2)
  eq('summary 工具调用数', summaryObj?.toolCalls.length, 1)
  runId = String(done?.data.runId ?? '')
  check('done 带 runId', runId.startsWith('run_'), runId)
}

section('[3] 轨迹查询')
{
  const res = await fetch(`${base}/v1/trace/${runId}`)
  eq('状态码 200', res.status, 200)
  const trace = (await res.json()) as {
    runId: string
    sessionId: string
    events: { type: string }[]
    summary: { rounds: number; estimatedTokens: number; toolStats: Record<string, { calls: number }> }
  }
  eq('runId 对得上', trace.runId, runId)
  eq('sessionId 对得上', trace.sessionId, 's1')
  check('有完整事件序列', trace.events.length >= 5, trace.events.length)
  check('含 run_start / run_end', trace.events[0]?.type === 'run_start' && trace.events.at(-1)?.type === 'run_end')
  eq('按工具的统计', trace.summary.toolStats.get_time?.calls, 1)
  check('估算 token > 0', trace.summary.estimatedTokens > 0)

  const missing = await fetch(`${base}/v1/trace/run_不存在`)
  eq('未知轨迹返回 404', missing.status, 404)
}

section('[4] 会话状态与多轮')
{
  const res = await fetch(`${base}/v1/sessions/s1`)
  eq('状态下码 200', res.status, 200)
  const s = (await res.json()) as { messages: number; runs: unknown[] }
  eq('已累积 2 条消息（user + assistant）', s.messages, 2)
  eq('有 1 次运行记录', s.runs.length, 1)

  const events = await readSse(await fetch(`${base}/v1/chat`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ sessionId: 's1', text: '记住我喜欢喝美式' }),
  }))
  const done = events.find((e) => e.event === 'done')
  eq('第二次对话成功', done?.data.answer, '好的，记住了')

  const s2 = (await (await fetch(`${base}/v1/sessions/s1`)).json()) as { messages: number; runs: unknown[] }
  eq('历史累积到 4 条', s2.messages, 4)
  eq('运行记录 2 条', s2.runs.length, 2)
}

section('[5] 错误处理')
{
  const empty = await fetch(`${base}/v1/chat`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ text: '   ' }),
  })
  eq('空 text 返回 400', empty.status, 400)

  const notFound = await fetch(`${base}/v1/nope`)
  eq('未知路由返回 404', notFound.status, 404)

  // 没配 Key 且没有注入客户端时应当明确报错，而不是静默假装成功
  const bare = createPaopaoServer({ ports: inMemoryPorts() })
  await new Promise<void>((resolve) => bare.server.listen(0, '127.0.0.1', resolve))
  const bareAddr = bare.server.address()
  if (bareAddr === null || typeof bareAddr === 'string') throw new Error('拿不到端口')
  const noKey = await fetch(`http://127.0.0.1:${bareAddr.port}/v1/chat`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ text: '你好' }),
  })
  eq('未配置 API Key 返回 500', noKey.status, 500)
  check('错误信息说明了原因', JSON.stringify(await noKey.json()).includes('API Key'))
  await bare.close()
}

section('[6] 会话隔离')
{
  const events = await readSse(await fetch(`${base}/v1/chat`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ sessionId: 's2', text: '你好' }),
  }))
  check('新会话可独立对话', events.some((e) => e.event === 'done'))
  const s1 = (await (await fetch(`${base}/v1/sessions/s1`)).json()) as { messages: number }
  const s2 = (await (await fetch(`${base}/v1/sessions/s2`)).json()) as { messages: number }
  eq('s1 未被污染', s1.messages, 4)
  eq('s2 是独立历史', s2.messages, 2)
}

section('[7] 客户端断开能止损')
{
  const controller = new AbortController()
  const promise = fetch(`${base}/v1/chat`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ sessionId: 's3', text: '长任务' }),
    signal: controller.signal,
  }).then(() => 'completed').catch(() => 'aborted')
  controller.abort()
  const outcome = await promise
  eq('断开被正常处理（.fetch 拒绝）', outcome, 'aborted')

  // 断开之后服务器仍然健康 —— 一个客户端掉线不该拖垮进程
  const health = await fetch(`${base}/health`)
  eq('服务仍然健康', health.status, 200)
}

await app.close()
summary('HTTP + SSE 端到端')
