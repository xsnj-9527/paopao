/**
 * 跨实现差分测试：同一份用例集，同时驱动两个内核。
 *
 * `paopao/evals/cases/` 那 33 条用例原本只喂给 Kotlin 的 `AgentEngine`。
 * 但服务端版和它是**同一套契约的两种实现**——工具名、参数格式、循环语义都该一致。
 * 那就不该各写一套用例：**一份用例，两个实现，结果必须一样**。
 *
 * 这里把同一份 `fixture-handwritten.json` 里的模型脚本喂给 TS 引擎，
 * 断言工具序列、参数、以及工具执行结果与用例期望完全吻合 —— 也就是
 * 「Kotlin 跑出来是什么样，TS 也该是什么样」。
 *
 * 任何一侧改了工具描述、参数名或循环语义，这个测试立刻会红。
 */
import { readFileSync, readdirSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { AgentEngine } from '../src/agent/loop.ts'
import { ScriptedClient, type ScriptedTurn } from '../src/llm/scripted.ts'
import { inMemoryPorts } from '../src/ports.ts'
import { buildTools } from '../src/tools/index.ts'
import { DEFAULT_CONFIG, type AgentConfig, type ChatMessage } from '../src/types.ts'
import { check, eq, section, summary } from './helpers.ts'

const here = dirname(fileURLToPath(import.meta.url))
const EVALS = join(here, '..', '..', 'paopao', 'evals')

// ── 用例模型（与 Kotlin 侧同一份 JSON 结构）──────────────────────────────

interface ArgMatcher {
  nonEmpty?: boolean
  equalsAny?: string[]
  containsAny?: string[]
  intRange?: number[]
  iso8601?: boolean
  at?: string
}
interface EvalCase {
  id: string
  difficulty?: string
  prompt: string
  history?: { role: string; content: string }[]
  expect: {
    tools?: string[]
    forbidden?: string[]
    args?: Record<string, Record<string, ArgMatcher>>
    answerContains?: string[]
    /** 允许额外出现的准备性调用（如设提醒前先 get_time 拿当前时间）。 */
    allowExtra?: string[]
    /** 同样可接受的替代工具序列。 */
    alternatives?: string[][]
  }
}
interface CaseFile { category: string; now: string; cases: EvalCase[] }
interface ReplayFile {
  cases: Record<string, { text?: string; reasoning?: string; toolCalls?: { id?: string; name: string; argumentsJson?: string }[] }[]>
}

// ── 参数匹配器（Kotlin 侧 Evaluator.kt 的等价移植）────────────────────────

function matchesArg(m: ArgMatcher, value: string | undefined): boolean {
  if (value === undefined) return false
  let declared = false
  if (m.nonEmpty === true) { declared = true; if (value.trim() === '') return false }
  if (m.equalsAny !== undefined) { declared = true; if (!m.equalsAny.includes(value)) return false }
  if (m.containsAny !== undefined) {
    declared = true
    if (!m.containsAny.some((n) => value.includes(n))) return false
  }
  if (m.intRange !== undefined) {
    declared = true
    const n = Number.parseInt(value, 10)
    if (Number.isNaN(n)) return false
    if (m.intRange.length >= 2 && (n < m.intRange[0]! || n > m.intRange[1]!)) return false
  }
  if (m.iso8601 === true) {
    declared = true
    const instant = parseInstant(value)
    if (instant === null) return false
    if (m.at !== undefined) {
      const want = parseInstant(m.at)
      if (want === null || instant !== want) return false
    }
  }
  return declared
}

/** 只认显式 ISO 8601（与 tools/index.ts 的 parseTime 同一策略）。 */
function parseInstant(raw: string): number | null {
  const t = raw.trim()
  if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2})?(\.\d+)?Z$/.test(t)) {
    const v = Date.parse(t)
    return Number.isNaN(v) ? null : v
  }
  const m = /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::(\d{2}))?(\.\d+)?([+-]\d{2}:?\d{2})$/.exec(t)
  if (m === null) {
    // 无时区：按系统时区解释
    const n = /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::(\d{2}))?$/.exec(t)
    if (n === null) return null
    const v = new Date(Number(n[1]), Number(n[2]) - 1, Number(n[3]), Number(n[4]), Number(n[5]), Number(n[6] ?? 0))
    return Number.isNaN(v.getTime()) ? null : v.getTime()
  }
  const zone = m[8]!.includes(':') ? m[8]! : `${m[8]!.slice(0, 3)}:${m[8]!.slice(3)}`
  const v = Date.parse(`${m[1]}-${m[2]}-${m[3]}T${m[4]}:${m[5]}:${m[6] ?? '00'}${zone}`)
  return Number.isNaN(v) ? null : v
}

/**
 * 取参数值。
 *
 * 必须和 Kotlin 侧 `JsonPrimitive.contentOrNull` 一样：字符串、数字、布尔都返回内容。
 * 只读字符串会漏掉 `importance: 5` 这种数字参数 —— 差分测试第一次跑就抓到了这一点。
 */
function argValue(argumentsJson: string, name: string): string | undefined {
  try {
    const obj: unknown = JSON.parse(argumentsJson)
    if (obj === null || typeof obj !== 'object') return undefined
    const v = (obj as Record<string, unknown>)[name]
    if (typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean') return String(v)
    return undefined
  } catch {
    return undefined
  }
}

// ── 加载 ──────────────────────────────────────────────────────────────────

const caseFiles: CaseFile[] = readdirSync(join(EVALS, 'cases'))
  .filter((f) => f.endsWith('.json'))
  .sort()
  .map((f) => JSON.parse(readFileSync(join(EVALS, 'cases', f), 'utf8')) as CaseFile)

const replay = JSON.parse(
  readFileSync(join(EVALS, 'replay', 'fixture-handwritten.json'), 'utf8'),
) as ReplayFile

const CONFIG: AgentConfig = { ...DEFAULT_CONFIG, apiKey: 'parity-test' }

/** 结果按用例攒着，最后统一断言。 */
const outcomes: { id: string; passed: boolean; failures: string[]; tools: string[] }[] = []

for (const file of caseFiles) {
  const nowMillis = Date.parse(file.now)
  for (const c of file.cases) {
    const script = (replay.cases[c.id] ?? []) as ScriptedTurn[]
    const client = new ScriptedClient(script)
    const engine = new AgentEngine(buildTools(inMemoryPorts()), () => client)

    const calls: { name: string; argumentsJson: string; success: boolean; message: string }[] = []
    let answer = ''
    const failures: string[] = []

    try {
      const res = await engine.run({
        config: CONFIG,
        history: (c.history ?? []) as ChatMessage[],
        userText: c.prompt,
        systemPrompt: '你是泡泡',
        personaId: '1',
        timeZone: 'Asia/Shanghai',
        now: () => nowMillis,
      })
      answer = res.answer
      for (const call of res.trace.snapshot().summary.toolCalls) {
        calls.push({ name: call.name, argumentsJson: call.argumentsJson, success: call.success, message: call.message })
      }
    } catch (e) {
      failures.push(`运行时异常：${e instanceof Error ? e.message : String(e)}`)
    }

    const actualTools = calls.map((x) => x.name)
    const expectedTools = c.expect.tools ?? []
    const allowExtra = c.expect.allowExtra ?? []
    const alternatives = c.expect.alternatives ?? []

    // 与 Kotlin 侧 Evaluator.matchesToolSequence 同一套语义：
    // 期望的工具要按顺序出现，多出来的调用只允许是 allowExtra 里声明的。
    const matchesSequence = (actual: string[], expected: string[], allow: string[]): boolean => {
      let cursor = 0
      for (const tool of actual) {
        if (cursor < expected.length && tool === expected[cursor]) cursor += 1
        else if (!allow.includes(tool)) return false
      }
      return cursor === expected.length
    }

    const mainSeqOk = matchesSequence(actualTools, expectedTools, allowExtra)
    const altSeqOk = alternatives.some((alt) => matchesSequence(actualTools, alt, allowExtra))
    if (!mainSeqOk && !altSeqOk) {
      const altNote = alternatives.length > 0 ? `，或 ${JSON.stringify(alternatives)}` : ''
      const extraNote = allowExtra.length > 0 ? `（允许额外出现 ${JSON.stringify(allowExtra)}）` : ''
      failures.push(`工具序列不符：期望 ${JSON.stringify(expectedTools)}${altNote}${extraNote}，实际 ${JSON.stringify(actualTools)}`)
    }
    const hitForbidden = actualTools.filter((t) => (c.expect.forbidden ?? []).includes(t))
    if (hitForbidden.length > 0) failures.push(`调用了禁止的工具：${hitForbidden.join(',')}`)

    // 走替代序列时，主期望里针对某个工具的参数断言不适用
    for (const [toolName, matchers] of Object.entries(mainSeqOk ? (c.expect.args ?? {}) : {})) {
      const invocations = calls.filter((x) => x.name === toolName)
      if (invocations.length === 0) { failures.push(`没有 ${toolName} 的调用`); continue }
      for (const [argName, matcher] of Object.entries(matchers)) {
        if (!invocations.some((inv) => matchesArg(matcher, argValue(inv.argumentsJson, argName)))) {
          failures.push(`${toolName}.${argName} 不满足期望（实际：${invocations.map((i) => argValue(i.argumentsJson, argName)).join(',')}）`)
        }
      }
    }
    if ((c.expect.answerContains ?? []).length > 0) {
      if (!(c.expect.answerContains ?? []).some((k) => answer.includes(k))) {
        failures.push(`回答缺少关键词 ${(c.expect.answerContains ?? []).join('/')}：${answer.slice(0, 80)}`)
      }
    }
    for (const call of calls.filter((x) => !x.success)) {
      failures.push(`工具 ${call.name} 执行失败：${call.message}`)
    }

    outcomes.push({ id: c.id, passed: failures.length === 0, failures, tools: actualTools })
  }
}

// ── 断言 ──────────────────────────────────────────────────────────────────

section('[1] 用例集能被两个实现共用')
{
  eq('加载到的用例总数', outcomes.length, 33)
  check('含全部五个类别', caseFiles.length === 5, caseFiles.map((f) => f.category).join(','))
}

section('[2] TS 引擎在同一份脚本下的行为与期望一致')
{
  const failed = outcomes.filter((o) => !o.passed)
  for (const f of failed) console.log(`       ${f.id}: ${f.failures.join(' | ')}`)
  check(`${outcomes.length} 条用例全部通过`, failed.length === 0, `${failed.length} 条失败`)
}

section('[3] 关键行为在 TS 侧同样成立')
{
  const byId = new Map(outcomes.map((o) => [o.id, o]))

  // 反例用例：不该调任何工具
  for (const id of ['time-04', 'time-05', 'note-05', 'note-06', 'mem-05', 'mem-06', 'rem-06', 'multi-05']) {
    eq(`${id} 没有误调工具`, byId.get(id)?.tools.length, 0)
  }
  // 组合用例：顺序与数量都要对
  eq('note-04 工具序列', byId.get('note-04')?.tools.join(','), 'get_time,create_note')
  eq('multi-04 三工具序列',
    byId.get('multi-04')?.tools.join(','), 'get_time,remember_fact,create_reminder')
  eq('rem-08 两条提醒',
    byId.get('rem-08')?.tools.join(','), 'create_reminder,create_reminder')
}

section('[4] 与 Kotlin 侧共用同一份用例文件（目录确实在 paopao/evals）')
{
  check('用例目录存在且非空', caseFiles.length === 5)
  check('回放文件含 33 条脚本', Object.keys(replay.cases).length === 33,
    `${Object.keys(replay.cases).length} 条`)
}

summary('跨实现差分（Kotlin ↔ TS）')
