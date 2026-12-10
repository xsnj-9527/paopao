/**
 * 极简测试工具。刻意不引测试框架 —— 服务端版本要验证的是 Agent 循环与协议行为，
 * 不是「我会用 Jest」。
 */

let pass = 0
let fail = 0
const failures: string[] = []

export function check(label: string, condition: boolean, detail?: unknown): void {
  if (condition) {
    pass += 1
    console.log(`  ok   ${label}`)
  } else {
    fail += 1
    const extra = detail === undefined ? '' : ` — ${typeof detail === 'string' ? detail : JSON.stringify(detail)}`
    console.log(`  FAIL ${label}${extra}`)
    failures.push(label)
  }
}

export function eq<T>(label: string, actual: T, expected: T): void {
  check(label, Object.is(actual, expected), `期望 ${JSON.stringify(expected)}，实际 ${JSON.stringify(actual)}`)
}

export function deepEq(label: string, actual: unknown, expected: unknown): void {
  check(
    label,
    JSON.stringify(actual) === JSON.stringify(expected),
    `期望 ${JSON.stringify(expected)}，实际 ${JSON.stringify(actual)}`,
  )
}

export async function throws(label: string, fn: () => Promise<unknown> | unknown, pattern?: RegExp): Promise<void> {
  try {
    await fn()
    check(label, false, '没有抛错')
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e)
    check(label, pattern === undefined || pattern.test(msg), `错误信息不匹配：${msg}`)
  }
}

export function section(title: string): void {
  console.log(`\n${title}`)
}

export function summary(suiteName: string): never {
  console.log(`\n${'='.repeat(52)}`)
  console.log(`${suiteName}:通过 ${pass} 项,失败 ${fail} 项`)
  if (failures.length > 0) console.log(`失败用例：${failures.join(' / ')}`)
  console.log('='.repeat(52))
  process.exit(fail === 0 ? 0 : 1)
}
