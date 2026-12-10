/**
 * 四个工具的测试。重点与 Kotlin 版一致：参数校验、时间解析、群聊拒绝写记忆。
 * 额外的：TS 版新增的时区处理与手写 ISO 解析器要单独验。
 */
import { inMemoryPorts } from '../src/ports.ts'
import {
  buildTools, formatFull, formatShort, NoteTool, parseTime, RememberFactTool, ReminderTool, TimeTool,
} from '../src/tools/index.ts'
import type { ToolContext } from '../src/tools/index.ts'
import { check, deepEq, eq, section, summary } from './helpers.ts'

/** 冻结时间：2026-09-14 22:30:00 +08:00（星期一）。与 evals/cases 里的 now 一致。 */
const FROZEN = Date.parse('2026-09-14T22:30:00+08:00')
const ctx = (personaId = '1'): ToolContext => ({
  personaId,
  now: () => FROZEN,
  timeZone: 'Asia/Shanghai',
})

section('[1] get_time')
{
  const r = await new TimeTool().execute({}, ctx())
  eq('成功', r.success, true)
  // 时区必须是注入的那个，而不是跑测试的机器所在时区
  eq('返回冻结时间', r.message, '当前时间是 2026年9月14日 星期一 22:30')
}

section('[2] 时间格式化与时区')
{
  eq('完整格式', formatFull(FROZEN, 'Asia/Shanghai'), '2026年9月14日 星期一 22:30')
  eq('同一瞬时在 UTC 下', formatFull(FROZEN, 'UTC'), '2026年9月14日 星期一 14:30')
  eq('短格式', formatShort(FROZEN, 'Asia/Shanghai'), '9月14日 22:30')
  // 跨日：纽约时间此刻还是 14 日上午
  eq('跨时区日期正确', formatFull(FROZEN, 'America/New_York'), '2026年9月14日 星期一 10:30')
}

section('[3] ISO 8601 解析（手写，不依赖 Date 的宽松解析）')
{
  eq('带 +08:00 偏移', parseTime('2026-09-15T07:30:00+08:00'), Date.parse('2026-09-15T07:30:00+08:00'))
  eq('Z 结尾', parseTime('2026-09-14T23:30:00Z'), Date.parse('2026-09-14T23:30:00Z'))
  eq('省略秒', parseTime('2026-09-15T07:30+08:00'), Date.parse('2026-09-15T07:30:00+08:00'))
  eq('同一瞬时的两种写法相等', parseTime('2026-09-15T07:30:00+08:00'), parseTime('2026-09-14T23:30:00Z'))
  eq('自然语言被拒绝', parseTime('明天早上七点半'), null)
  eq('空串被拒绝', parseTime(''), null)
  eq('乱写的日期被拒绝', parseTime('2026-13-45T99:99:00+08:00'), null)
}

section('[4] create_note')
{
  const ports = inMemoryPorts()
  const tool = new NoteTool(ports.notes)
  const r = await tool.execute({ title: '购物清单', content: '牛奶、鸡蛋' }, ctx())
  eq('成功', r.success, true)
  const saved = await ports.notes.list()
  eq('落库 1 条', saved.length, 1)
  eq('标题', saved[0]?.title, '购物清单')

  const missing = await tool.execute({ content: '没有标题' }, ctx())
  eq('缺 title 失败', missing.success, false)
  check('失败文案提到 title', missing.message.includes('title'), missing.message)
  eq('失败时不落库', (await ports.notes.list()).length, 1)

  const blank = await tool.execute({ title: '   ', content: 'x' }, ctx())
  eq('空白 title 也算缺失', blank.success, false)
  eq('依然不落库', (await ports.notes.list()).length, 1)
}

section('[5] remember_fact')
{
  const ports = inMemoryPorts()
  const tool = new RememberFactTool(ports.memories)

  await tool.execute({ content: '我养了一只猫' }, ctx())
  const m = (await ports.memories.list('1'))[0]
  eq('默认分类', m?.category, '事实')
  eq('默认重要度', m?.importance, 3)

  await tool.execute({ content: '不吃香菜', category: '偏好', importance: 5 }, ctx())
  eq('指定分类生效', (await ports.memories.list('1'))[1]?.category, '偏好')

  await tool.execute({ content: 'x', category: '瞎写的' }, ctx())
  eq('非法分类退化为事实', (await ports.memories.list('1'))[2]?.category, '事实')

  await tool.execute({ content: 'a', importance: 99 }, ctx())
  await tool.execute({ content: 'b', importance: -3 }, ctx())
  await tool.execute({ content: 'c', importance: '不是数字' }, ctx())
  const all = await ports.memories.list('1')
  eq('上界被夹住', all[3]?.importance, 5)
  eq('下界被夹住', all[4]?.importance, 1)
  eq('解析失败回落默认', all[5]?.importance, 3)

  const group = await tool.execute({ content: '秘密' }, ctx('0'))
  eq('群聊 personaId=0 时拒绝', group.success, false)
  check('提示说明了原因', group.message.includes('群聊'), group.message)
}

section('[6] create_reminder')
{
  const ports = inMemoryPorts()
  const tool = new ReminderTool(ports.reminders)

  const good = await tool.execute({ title: '开会', triggerAt: '2026-09-15T09:00:00+08:00' }, ctx())
  eq('未来时间成功', good.success, true)
  check('回执带可读时间', good.message.includes('9月15日 09:00'), good.message)
  const scheduled = await ports.reminders.list()
  eq('调度器收到 1 条', scheduled.length, 1)
  eq('毫秒值正确', scheduled[0]?.triggerAtMillis, Date.parse('2026-09-15T09:00:00+08:00'))

  const past = await tool.execute({ title: '昨天', triggerAt: '2026-09-14T20:00:00+08:00' }, ctx())
  eq('过去时间被拒', past.success, false)
  check('说明必须晚于当前', past.message.includes('必须晚于当前时间'), past.message)
  eq('被拒后没有进调度器', (await ports.reminders.list()).length, 1)

  const bad = await tool.execute({ title: 'x', triggerAt: '明天早上七点半' }, ctx())
  eq('自然语言被拒', bad.success, false)
  check('提示了正确格式', bad.message.includes('ISO 8601'), bad.message)

  eq('缺 title 失败', (await tool.execute({ triggerAt: '2026-09-15T09:00:00+08:00' }, ctx())).success, false)
  eq('缺 triggerAt 失败', (await tool.execute({ title: 'x' }, ctx())).success, false)
}

section('[7] 工具注册表')
{
  const registry = buildTools(inMemoryPorts())
  deepEq('工具集合', registry.all.map((t) => t.name).sort(), ['create_note', 'create_reminder', 'get_time', 'remember_fact'])

  const schema = registry.toOpenAiSchema() as { type: string; function: { name: string; parameters: unknown } }[]
  eq('每个都是 function 格式', schema.every((s) => s.type === 'function'), true)
  check('schema 里带参数定义', JSON.stringify(schema).includes('triggerAt'))

  const unknown = await registry.execute('不存在的工具', '{}', ctx())
  eq('未知工具报失败', unknown.success, false)
  check('文案说明未知', unknown.message.includes('未知工具'), unknown.message)

  // 非法 JSON 退化为空参数后照常执行，由工具自己报缺参 —— 不能整轮崩掉
  const badJson = await registry.execute('create_note', '{这不是 JSON', ctx())
  eq('非法参数不崩，转为缺参失败', badJson.success, false)
  check('失败原因是缺 title', badJson.message.includes('title'), badJson.message)
}

summary('工具层')
