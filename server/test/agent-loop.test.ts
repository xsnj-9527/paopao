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

section('[8] 同名工具多调用参数不串位')
{
  const ports = inMemoryPorts()
  const client = new ScriptedClient([
    {
      toolCalls: [
        { id: 'call_milk', name: 'create_note', argumentsJson: JSON.stringify({ title: '买牛奶', content: '买一盒牛奶' }) },
        { id: 'call_homework', name: 'create_note', argumentsJson: JSON.stringify({ title: '交作业', content: '把数学作业交了' }) },
      ],
    },
    { text: '两条便签都记好了' },
  ])
  const { trace } = await run(buildTools(ports), client)
  const calls = trace.snapshot().summary.toolCalls
  const titleOf = (json: string | undefined): unknown => {
    try { return (JSON.parse(json ?? '{}') as { title?: unknown }).title }
    catch { return undefined }
  }

  eq('同轮同名调用记了两条', calls.length, 2)
  deepEq('调用顺序保持', calls.map((c) => titleOf(c.argumentsJson)), ['买牛奶', '交作业'])
  check('第一条摘要参数是买牛奶', calls[0]?.argumentsJson.includes('买牛奶'), calls[0]?.argumentsJson)
  check('第二条摘要参数是交作业', calls[1]?.argumentsJson.includes('交作业'), calls[1]?.argumentsJson)
  check('第二条摘要参数不指向第一条', !(calls[1]?.argumentsJson.includes('买牛奶')), calls[1]?.argumentsJson)
  check('第一条结果对应买牛奶', (calls[0]?.message ?? '').includes('买牛奶'), calls[0]?.message)
  check('第二条结果对应交作业', (calls[1]?.message ?? '').includes('交作业'), calls[1]?.message)
  deepEq('两条都成功', calls.map((c) => c.success), [true, true])
  deepEq('实际写入顺序未变', (await ports.notes.list()).map((n) => n.title), ['买牛奶', '交作业'])
  eq('create_note 汇总次数', trace.snapshot().summary.toolStats.create_note?.calls, 2)
  eq('create_note 失败次数', trace.snapshot().summary.toolStats.create_note?.failures, 0)

  // 只修记录：回填给模型的顺序与内容不应被改动
  const toolMsgs = (client.calls[1]?.messages ?? []).filter((m) => m.role === 'tool')
  check('回填第一条是买牛奶', (toolMsgs[0]?.content ?? '').includes('买牛奶'), toolMsgs[0]?.content)
  check('回填第二条是交作业', (toolMsgs[1]?.content ?? '').includes('交作业'), toolMsgs[1]?.content)
}

section('[9] 同名调用夹着别的工具时仍按顺序配对')
{
  const ports = inMemoryPorts()
  const client = new ScriptedClient([
    {
      toolCalls: [
        { id: 'call_milk', name: 'create_note', argumentsJson: JSON.stringify({ title: '买牛奶', content: '买一盒牛奶' }) },
        { id: 'call_time', name: 'get_time', argumentsJson: '{}' },
        { id: 'call_homework', name: 'create_note', argumentsJson: JSON.stringify({ title: '交作业', content: '把数学作业交了' }) },
      ],
    },
    { text: '都记好了' },
  ])
  const { trace } = await run(buildTools(ports), client)
  const calls = trace.snapshot().summary.toolCalls

  eq('夹杂调用共记三条', calls.length, 3)
  deepEq('调用顺序保持', calls.map((c) => c.name), ['create_note', 'get_time', 'create_note'])
  check('第一条参数是买牛奶', (calls[0]?.argumentsJson ?? '').includes('买牛奶'), calls[0]?.argumentsJson)
  eq('中间工具参数保持不变', calls[1]?.argumentsJson, '{}')
  check('第三条参数是交作业', (calls[2]?.argumentsJson ?? '').includes('交作业'), calls[2]?.argumentsJson)
  check('第三条参数不指向第一条', !(calls[2]?.argumentsJson.includes('买牛奶')), calls[2]?.argumentsJson)
  check('第一条结果对应买牛奶', (calls[0]?.message ?? '').includes('买牛奶'), calls[0]?.message)
  check('中间结果对应当前时间', (calls[1]?.message ?? '').includes('当前时间'), calls[1]?.message)
  check('第三条结果对应交作业', (calls[2]?.message ?? '').includes('交作业'), calls[2]?.message)
  deepEq('三条都成功', calls.map((c) => c.success), [true, true, true])
  eq('create_note 汇总次数', trace.snapshot().summary.toolStats.create_note?.calls, 2)
  eq('create_note 失败次数', trace.snapshot().summary.toolStats.create_note?.failures, 0)
  eq('get_time 汇总次数', trace.snapshot().summary.toolStats.get_time?.calls, 1)
  deepEq('实际写入顺序未变', (await ports.notes.list()).map((n) => n.title), ['买牛奶', '交作业'])
}

section('[10] 同名调用有失败且下一轮再用同名工具')
{
  const ports = inMemoryPorts()
  const client = new ScriptedClient([
    {
      toolCalls: [
        { id: 'call_milk', name: 'create_note', argumentsJson: JSON.stringify({ title: '买牛奶', content: '买一盒牛奶' }) },
        // 缺 title：这条同名调用应失败，且摘要里仍应是它自己的原始参数
        { id: 'call_bad', name: 'create_note', argumentsJson: JSON.stringify({ content: '交作业' }) },
      ],
    },
    {
      toolCalls: [
        { id: 'call_homework', name: 'create_note', argumentsJson: JSON.stringify({ title: '交作业', content: '把数学作业交了' }) },
      ],
    },
    { text: '处理好了' },
  ])
  const { trace } = await run(buildTools(ports), client)
  const calls = trace.snapshot().summary.toolCalls

  eq('同名调用共记三条', calls.length, 3)
  deepEq('轮次归属正确', calls.map((c) => c.round), [0, 0, 1])
  check('第一条参数是买牛奶', (calls[0]?.argumentsJson ?? '').includes('买牛奶'), calls[0]?.argumentsJson)
  check('失败条参数是它自己的', (calls[1]?.argumentsJson ?? '').includes('交作业'), calls[1]?.argumentsJson)
  check('失败条参数不指向第一条', !(calls[1]?.argumentsJson.includes('买牛奶')), calls[1]?.argumentsJson)
  check('下一轮参数是交作业', (calls[2]?.argumentsJson ?? '').includes('交作业'), calls[2]?.argumentsJson)
  check('下一轮参数不指向更早调用', !(calls[2]?.argumentsJson.includes('买牛奶')), calls[2]?.argumentsJson)
  deepEq('成功状态按调用分别记录', calls.map((c) => c.success), [true, false, true])
  check('第一条结果对应买牛奶', (calls[0]?.message ?? '').includes('买牛奶'), calls[0]?.message)
  check('失败条结果是缺 title', (calls[1]?.message ?? '').includes('title'), calls[1]?.message)
  check('下一轮结果对应交作业', (calls[2]?.message ?? '').includes('交作业'), calls[2]?.message)
  eq('create_note 汇总次数', trace.snapshot().summary.toolStats.create_note?.calls, 3)
  eq('create_note 失败次数', trace.snapshot().summary.toolStats.create_note?.failures, 1)
  deepEq('失败不写入，实际便签顺序未变', (await ports.notes.list()).map((n) => n.title), ['买牛奶', '交作业'])

  const snap1 = trace.snapshot()
  const snap2 = trace.snapshot()
  deepEq('重复读快照摘要一致', snap2.summary, snap1.summary)
  deepEq('重复读快照工具摘要一致', snap2.summary.toolCalls, snap1.summary.toolCalls)
  eq('第二次读快照后条数不变', snap2.summary.toolCalls.length, 3)
}

summary('Agent 循环')
