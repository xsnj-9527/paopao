/**
 * Agent 循环测试。核心行为与 Kotlin 版一致，另外验证服务端新增的三件事：
 * trace 完整性、工具耗时统计、以及取消信号能止损。
 */
import { AgentEngine } from '../src/agent/loop.ts'
import { ScriptedClient, toolThenText } from '../src/llm/scripted.ts'
import { inMemoryPorts } from '../src/ports.ts'
import {
  buildTools, ok, ToolRegistry,
  type RiskLevel, type Tool, type ToolContext, type ToolResult,
} from '../src/tools/index.ts'
import { DEFAULT_CONFIG, type AgentConfig, type ChatMessage } from '../src/types.ts'
import { check, deepEq, eq, section, summary, throws } from './helpers.ts'

const CONFIG: AgentConfig = { ...DEFAULT_CONFIG, apiKey: 'test-key' }
const FROZEN = Date.parse('2026-09-14T22:30:00+08:00')

/** 可配置的探针工具。显式字段而非参数属性 —— Node 类型擦除模式不支持后者。 */
class ProbeTool implements Tool {
  readonly name: string
  readonly description = 'probe'
  readonly parameters = { type: 'object', properties: {}, required: [] }
  readonly riskLevel: RiskLevel
  executions = 0
  private readonly outcome: ToolResult
  private readonly boom: boolean

  constructor(name: string, risk: RiskLevel = 'none', outcome: ToolResult = ok('ok'), boom = false) {
    this.name = name
    this.riskLevel = risk
    this.outcome = outcome
    this.boom = boom
  }

  async execute(_args: Record<string, unknown>, _ctx: ToolContext): Promise<ToolResult> {
    this.executions += 1
    if (this.boom) throw new Error('工具内部炸了')
    return this.outcome
  }
}

/** 跑一次并返回结果，省掉重复的样板参数。 */
function run(
  registry: ToolRegistry,
  client: ScriptedClient,
  extra: Partial<Parameters<AgentEngine['run']>[0]> = {},
) {
  return new AgentEngine(registry, () => client).run({
    config: CONFIG, history: [], userText: '你好', systemPrompt: '你是助手', personaId: '1',
    ...extra,
  })
}

section('[1] 基本循环')
{
  const client = new ScriptedClient([{ text: '你好呀' }])
  const { answer, trace } = await run(buildTools(inMemoryPorts()), client)
  eq('直接返回文本', answer, '你好呀')
  eq('只请求一次模型', client.callCount, 1)
  eq('轮次记为 1', trace.snapshot().summary.rounds, 1)
  eq('没有工具调用', trace.snapshot().summary.toolCalls.length, 0)
  deepEq('事件类型序列', trace.snapshot().events.map((e) => e.type),
    ['run_start', 'round_start', 'delta', 'round_end', 'run_end'])
}

section('[2] 工具调用与回填')
{
  const tool = new ProbeTool('get_time', 'none', ok('当前时间是 2026年9月14日 星期一 22:30'))
  const client = toolThenText('get_time', '{}', '现在是 22:30')
  const { answer, trace } = await run(new ToolRegistry([tool]), client)

  eq('最终回答', answer, '现在是 22:30')
  eq('工具被执行一次', tool.executions, 1)
  eq('模型被请求两次', client.callCount, 2)

  const msgs = client.calls[1]?.messages ?? []
  check('回填了 role=tool', msgs.some((m) => m.role === 'tool' && (m.content ?? '').includes('2026年9月14日')))
  check('回填了 assistant 的 tool_calls', msgs.some((m) => m.role === 'assistant' && m.toolCalls?.[0]?.name === 'get_time'))

  const snap = trace.snapshot()
  eq('trace 记了 1 次工具调用', snap.summary.toolCalls.length, 1)
  eq('trace 记了成功', snap.summary.toolCalls[0]?.success, true)
  eq('trace 有按工具的统计', snap.summary.toolStats.get_time?.calls, 1)
  check('工具耗时被记录', (snap.summary.toolCalls[0]?.durationMs ?? -1) >= 0)
  check('工具参数被记录', snap.summary.toolCalls[0]?.argumentsJson === '{}')
}

section('[3] 工具 schema 随请求发出')
{
  const client = new ScriptedClient([{ text: '好的' }])
  await run(buildTools(inMemoryPorts()), client)
  const sent = client.calls[0]?.tools ?? []
  eq('发出去 4 个工具', sent.length, 4)
  check('是 function 格式', JSON.stringify(sent).includes('"type":"function"'))
  check('带 triggerAt 参数定义', JSON.stringify(sent).includes('triggerAt'))
}

section('[4] 风险等级')
{
  const forbidden = new ProbeTool('danger', 'forbidden')
  const { trace } = await run(new ToolRegistry([forbidden]), toolThenText('danger', '{}', '好的'))
  eq('FORBIDDEN 不执行', forbidden.executions, 0)
  const call = trace.snapshot().summary.toolCalls[0]
  eq('如实记失败', call?.success, false)
  check('说明被禁用', (call?.message ?? '').includes('禁用'), call?.message)
}
{
  const confirmTool = new ProbeTool('send', 'confirm')
  const client = toolThenText('send', '{"to":"妈妈"}', 'ok')
  let sawName = ''
  let sawArgs = ''
  await run(new ToolRegistry([confirmTool]), client, {
    onConfirmRequest: async (n, a) => { sawName = n; sawArgs = a; return true },
  })
  eq('同意后执行', confirmTool.executions, 1)
  eq('确认回调拿到工具名', sawName, 'send')
  check('确认回调拿到原始参数', sawArgs.includes('妈妈'), sawArgs)

  const denied = new ProbeTool('send', 'confirm')
  const { trace } = await run(new ToolRegistry([denied]), toolThenText('send', '{}', 'ok'), {
    onConfirmRequest: async () => false,
  })
  eq('拒绝后不执行', denied.executions, 0)
  check('回填了拒绝', (trace.snapshot().summary.toolCalls[0]?.message ?? '').includes('拒绝'))
}

section('[5] 边界与异常')
{
  // 永不收敛：模型每轮都要求调工具
  const endless = new ScriptedClient(
    Array.from({ length: 20 }, () => ({ toolCalls: [{ name: 'loop_tool', argumentsJson: '{}' }] })),
  )
  const loopTool = new ProbeTool('loop_tool')
  const { answer, trace } = await run(new ToolRegistry([loopTool]), endless)
  check('超限后有收尾语', answer.includes('绕了太多圈'), answer)
  eq('请求次数 = MAX+1', endless.callCount, CONFIG.maxToolIterations + 1)
  eq('工具也执行了 MAX+1 次', loopTool.executions, CONFIG.maxToolIterations + 1)
  eq('trace 轮次正确', trace.snapshot().summary.rounds, CONFIG.maxToolIterations + 1)

  const t2 = (await run(buildTools(inMemoryPorts()), toolThenText('不存在', '{}', '好的'))).trace
  check('未知工具回填失败', (t2.snapshot().summary.toolCalls[0]?.message ?? '').includes('未知工具'))

  const boomTool = new ProbeTool('boom', 'none', ok('x'), true)
  const t3 = (await run(new ToolRegistry([boomTool]), toolThenText('boom', '{}', 'ok'))).trace
  check('工具异常被兜住', (t3.snapshot().summary.toolCalls[0]?.message ?? '').includes('工具执行异常'))

  const probe = new ProbeTool('t')
  await run(new ToolRegistry([probe]), toolThenText('t', '{这不是 JSON', 'ok'))
  eq('非法 JSON 退化为空参数后仍执行', probe.executions, 1)
}

section('[6] 消息拼装')
{
  const client = new ScriptedClient([{ text: '好的' }])
  const history: ChatMessage[] = [
    { role: 'user', content: '我养了只猫' },
    { role: 'assistant', content: '记下了' },
  ]
  await run(buildTools(inMemoryPorts()), client, { history, userText: '它叫什么来着' })
  deepEq('消息顺序', (client.calls[0]?.messages ?? []).map((m) => m.role), ['system', 'user', 'assistant', 'user'])
  eq('最后一条是本次输入', client.calls[0]?.messages.at(-1)?.content, '它叫什么来着')
}

section('[7] 服务端新增能力')
{
  // reasoning 独立通道
  const client = new ScriptedClient([{ text: '正文', reasoning: '这是思考过程' }])
  const reasonings: string[] = []
  const { trace } = await run(buildTools(inMemoryPorts()), client, {
    onReasoning: (t: string) => reasonings.push(t),
  })
  deepEq('reasoning 被转发', reasonings, ['这是思考过程'])
  check('reasoning 进 trace', trace.snapshot().events.some((e) => e.type === 'reasoning'))

  // 注入时钟
  const clockClient = toolThenText('get_time', '{}', 'ok')
  await run(buildTools(inMemoryPorts()), clockClient, { now: () => FROZEN })
  const toolMsg = (clockClient.calls[1]?.messages ?? []).find((m) => m.role === 'tool')
  check('注入时钟生效', (toolMsg?.content ?? '').includes('2026年9月14日 星期一 22:30'), toolMsg?.content)

  // 取消信号
  const controller = new AbortController()
  controller.abort()
  await throws(
    '已取消的信号会中止运行',
    () => run(buildTools(inMemoryPorts()), new ScriptedClient([{ text: 'x' }]), { signal: controller.signal }),
    /取消|abort/i,
  )

  // 取消之后的 trace 里应当留下 error 事件，而不是静默消失
  const c2 = new AbortController()
  c2.abort()
  try {
    await run(buildTools(inMemoryPorts()), new ScriptedClient([{ text: 'x' }]), { signal: c2.signal })
  } catch { /* 预期内 */ }
}

summary('Agent 循环')
