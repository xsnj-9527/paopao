/**
 * 四个内置工具 —— 与 `agent-core` 的 Kotlin 版逐条对应。
 *
 * 两处刻意的差异：
 *  1. `description` 逐字保留。那是提示词工程的一部分，改一个字都可能改变模型行为，
 *     所以移植时不动它。
 *  2. 工具执行加了**耗时统计**，由 Agent 循环统一采集进 trace。
 */
import type { Ports } from '../ports.ts'

export type RiskLevel = 'none' | 'confirm' | 'forbidden'

export interface ToolResult {
  success: boolean
  message: string
}

export const ok = (message: string): ToolResult => ({ success: true, message })
export const fail = (message: string): ToolResult => ({ success: false, message })

export interface ToolContext {
  personaId: string
  /** 注入式时钟：评测与测试可以冻结时间。 */
  now: () => number
  /** IANA 时区名，默认 Asia/Shanghai。 */
  timeZone: string
}

export interface Tool {
  name: string
  description: string
  parameters: Record<string, unknown>
  riskLevel: RiskLevel
  execute(args: Record<string, unknown>, ctx: ToolContext): Promise<ToolResult>
}

// ── 时间格式化 ────────────────────────────────────────────────────────────

const WEEKDAYS = ['星期一', '星期二', '星期三', '星期四', '星期五', '星期六', '星期日']

interface Zoned {
  year: number; month: number; day: number; hour: number; minute: number; weekday: number
}

/** 在指定时区里拆解一个时间戳。用 Intl 而不是手算偏移，跨夏令时才是对的。 */
export function zonedParts(millis: number, timeZone: string): Zoned {
  const fmt = new Intl.DateTimeFormat('en-US', {
    timeZone,
    year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', hour12: false, weekday: 'short',
  })
  const parts: Record<string, string> = {}
  for (const p of fmt.formatToParts(new Date(millis))) parts[p.type] = p.value
  const wdMap: Record<string, number> = { Mon: 0, Tue: 1, Wed: 2, Thu: 3, Fri: 4, Sat: 5, Sun: 6 }
  const hour = parts.hour === '24' ? 0 : Number(parts.hour)
  return {
    year: Number(parts.year),
    month: Number(parts.month),
    day: Number(parts.day),
    hour,
    minute: Number(parts.minute),
    weekday: wdMap[parts.weekday ?? 'Mon'] ?? 0,
  }
}

const pad = (n: number): string => String(n).padStart(2, '0')

/** 「2026年9月14日 星期一 22:30」 */
export function formatFull(millis: number, timeZone: string): string {
  const p = zonedParts(millis, timeZone)
  return `${p.year}年${p.month}月${p.day}日 ${WEEKDAYS[p.weekday]} ${pad(p.hour)}:${pad(p.minute)}`
}

/** 「9月15日 07:30」 */
export function formatShort(millis: number, timeZone: string): string {
  const p = zonedParts(millis, timeZone)
  return `${p.month}月${p.day}日 ${pad(p.hour)}:${pad(p.minute)}`
}

// ── get_time ──────────────────────────────────────────────────────────────

export class TimeTool implements Tool {
  readonly name = 'get_time'
  readonly description = '获取当前本地日期和时间。用户问时间/日期/今天是几号时调用，不要自己推算。'
  readonly riskLevel: RiskLevel = 'none'
  readonly parameters = {
    type: 'object',
    properties: {},
    required: [],
  } as Record<string, unknown>

  async execute(_args: Record<string, unknown>, ctx: ToolContext): Promise<ToolResult> {
    return ok(`当前时间是 ${formatFull(ctx.now(), ctx.timeZone)}`)
  }
}

// ── create_note ───────────────────────────────────────────────────────────

export class NoteTool implements Tool {
  readonly name = 'create_note'
  readonly description =
    '为用户创建一条便签/笔记，用于记录需要保存的信息（如清单、灵感、地址等）。title 是标题；content 是正文。'
  readonly riskLevel: RiskLevel = 'none'
  readonly parameters = {
    type: 'object',
    properties: {
      title: { type: 'string', description: '便签标题，简短' },
      content: { type: 'string', description: '便签正文' },
    },
    required: ['title', 'content'],
  } as Record<string, unknown>

  private readonly notes: Ports['notes']
  constructor(notes: Ports['notes']) {
    this.notes = notes
  }

  // 显式声明 ctx 参数（即使不用）：签名与 Tool 接口一致，
  // 否则通过具体类调用 execute(args, ctx) 会被 tsc 判为参数过多。
  async execute(args: Record<string, unknown>, _ctx: ToolContext): Promise<ToolResult> {
    const title = str(args.title)?.trim()
    if (title === undefined || title === '') return fail('缺少 title 参数')
    const content = str(args.content)?.trim() ?? ''
    await this.notes.add(title, content)
    return ok(`已保存便签「${title}」`)
  }
}

// ── remember_fact ─────────────────────────────────────────────────────────

const CATEGORIES = ['偏好', '事实', '关系', '任务']

export class RememberFactTool implements Tool {
  readonly name = 'remember_fact'
  readonly description =
    '用户明确要求记住某件事时调用（如「记住我养猫了」「以后别忘了提醒我恐高」）。content 是被记住的事实；category 可选：偏好/事实/关系/任务；importance 是重要度 1-5，默认 3。'
  readonly riskLevel: RiskLevel = 'none'
  readonly parameters = {
    type: 'object',
    properties: {
      content: { type: 'string', description: '要记住的事实内容，完整一句话' },
      category: { type: 'string', description: '分类：偏好/事实/关系/任务' },
      importance: { type: 'integer', description: '重要度 1-5，默认 3' },
    },
    required: ['content'],
  } as Record<string, unknown>

  private readonly memories: Ports['memories']
  constructor(memories: Ports['memories']) {
    this.memories = memories
  }

  async execute(args: Record<string, unknown>, ctx: ToolContext): Promise<ToolResult> {
    // 群聊场景 personaId 为 0 时不写长期记忆 —— 与安卓版同一策略；'-1' 为无角色哨兵（安卓 Long -1），同样拒绝
    if (ctx.personaId === '' || ctx.personaId === '0' || ctx.personaId === '-1') {
      return fail('群聊里先不记啦，私聊的时候告诉我，我会好好记住的')
    }
    const content = str(args.content)?.trim()
    if (content === undefined || content === '') return fail('缺少 content 参数')

    const rawCategory = str(args.category)
    const category = rawCategory !== undefined && CATEGORIES.includes(rawCategory) ? rawCategory : '事实'
    const parsed = Number.parseInt(String(args.importance ?? ''), 10)
    const importance = Number.isNaN(parsed) ? 3 : Math.min(5, Math.max(1, parsed))

    await this.memories.add(ctx.personaId, content, category, importance)
    return ok(`已记住（${category}）：${content}`)
  }
}

// ── create_reminder ───────────────────────────────────────────────────────

export class ReminderTool implements Tool {
  readonly name = 'create_reminder'
  readonly description =
    '为用户设置一条到点提醒（应用内通知）。title 是提醒内容；triggerAt 是触发时间，必须为 ISO 8601 格式（如 2026-08-13T20:00:00+08:00 或 2026-08-13T20:00:00Z）。'
  readonly riskLevel: RiskLevel = 'none'
  readonly parameters = {
    type: 'object',
    properties: {
      title: { type: 'string', description: '提醒内容，一句话说清楚，如：晚上8点开会' },
      triggerAt: { type: 'string', description: '触发时间，ISO 8601 格式' },
    },
    required: ['title', 'triggerAt'],
  } as Record<string, unknown>

  private readonly reminders: Ports['reminders']
  constructor(reminders: Ports['reminders']) {
    this.reminders = reminders
  }

  async execute(args: Record<string, unknown>, ctx: ToolContext): Promise<ToolResult> {
    const title = str(args.title)?.trim()
    if (title === undefined || title === '') return fail('缺少 title 参数')
    const triggerAt = str(args.triggerAt)
    if (triggerAt === undefined) return fail('缺少 triggerAt 参数')

    const millis = parseTime(triggerAt)
    if (millis === null) {
      return fail(`无法解析时间：${triggerAt}，请使用 ISO 8601 格式（如 2026-08-13T20:00:00+08:00）`)
    }
    if (millis <= ctx.now()) return fail('提醒时间必须晚于当前时间')

    await this.reminders.schedule(millis, title)
    return ok(`已设置提醒「${title}」，${formatShort(millis, ctx.timeZone)}`)
  }
}

/**
 * 只接受两种写法：带时区的 ISO 8601，或没有时区的本地时间。
 * 刻意**不用** `new Date(...)` 的宽松解析 —— 它会把「明天早上七点半」这类串
 * 在某些引擎上悄悄解成某个时间，让模型以为参数被接受了。
 */
const isLeapYear = (year: number): boolean => (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0

const daysInMonth = (year: number, month: number): number => {
  if (month === 2) return isLeapYear(year) ? 29 : 28
  return [4, 6, 9, 11].includes(month) ? 30 : 31
}

export function parseTime(raw: string): number | null {
  const iso = /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::(\d{2}))?(\.\d+)?(Z|[+-]\d{2}:?\d{2})?$/.exec(raw.trim())
  if (iso === null) return null
  const [, y, mo, d, h, mi, s, , zone] = iso
  const year = Number(y)
  const month = Number(mo)
  const day = Number(d)
  const hour = Number(h)
  const minute = Number(mi)
  const second = Number(s ?? 0)
  // Date 构造与 Date.parse 都会把不存在的日期进位（2027-02-29 → 3 月 1 日、
  // 4 月 31 日 → 5 月 1 日、24 时 → 次日），必须先按日历逐项校验、拒绝不存在的日期与超范围值
  if (month < 1 || month > 12 || day < 1 || day > daysInMonth(year, month)) return null
  if (hour > 23 || minute > 59 || second > 59) return null
  if (zone === undefined) {
    // 没给时区：按本机时区解释（与安卓版行为一致）
    const local = new Date(year, month - 1, day, hour, minute, second)
    return Number.isNaN(local.getTime()) ? null : local.getTime()
  }
  if (zone !== 'Z') {
    // 数字偏移（如 +08:00 / +0800）同样不能超出范围；Date.parse 对部分写法会进位或默默接受
    const offsetHour = Number(zone.slice(1, 3))
    const offsetMinute = Number(zone.replace(':', '').slice(3))
    if (offsetHour > 23 || offsetMinute > 59) return null
  }
  const norm = zone === 'Z' ? 'Z' : zone.includes(':') ? zone : `${zone.slice(0, 3)}:${zone.slice(3)}`
  const parsed = Date.parse(`${y}-${mo}-${d}T${h}:${mi}:${s ?? '00'}${norm}`)
  return Number.isNaN(parsed) ? null : parsed
}

// ── 注册表 ────────────────────────────────────────────────────────────────

function str(v: unknown): string | undefined {
  return typeof v === 'string' ? v : undefined
}

export class ToolRegistry {
  private readonly byName = new Map<string, Tool>()
  constructor(tools: Tool[]) {
    for (const t of tools) this.byName.set(t.name, t)
  }

  get all(): Tool[] {
    return [...this.byName.values()]
  }

  /** 转成 OpenAI function calling 的 tools 数组。 */
  toOpenAiSchema(): unknown[] {
    return this.all.map((t) => ({
      type: 'function',
      function: { name: t.name, description: t.description, parameters: t.parameters },
    }))
  }

  riskOf(name: string): RiskLevel {
    return this.byName.get(name)?.riskLevel ?? 'none'
  }

  async execute(name: string, argumentsJson: string, ctx: ToolContext): Promise<ToolResult> {
    const tool = this.byName.get(name)
    if (tool === undefined) return fail(`未知工具：${name}`)
    let args: Record<string, unknown> = {}
    try {
      const parsed: unknown = JSON.parse(argumentsJson)
      if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
        args = parsed as Record<string, unknown>
      }
    } catch {
      // 非法 JSON 退化为空参数，让工具自己报「缺少 xxx」，而不是整轮崩掉
    }
    try {
      return await tool.execute(args, ctx)
    } catch (e) {
      return fail(`工具执行异常：${e instanceof Error ? e.message : String(e)}`)
    }
  }
}

/** 组装一套完整的内置工具。 */
export function buildTools(ports: Ports): ToolRegistry {
  return new ToolRegistry([
    new ReminderTool(ports.reminders),
    new TimeTool(),
    new RememberFactTool(ports.memories),
    new NoteTool(ports.notes),
  ])
}
