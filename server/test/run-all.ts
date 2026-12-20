/**
 * 一键跑全部测试。
 *
 * 第一步是 `tsc --noEmit`：Node 直接跑 .ts 走的是**类型擦除**，
 * 不做任何类型检查 —— 也就是说语法能跑不等于类型是对的。
 * 所以把类型检查单独作为一道门禁。
 */
import { spawnSync } from 'node:child_process'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const root = join(here, '..')

const steps: { name: string; cmd: string; args: string[] }[] = [
  { name: '类型检查', cmd: join(root, 'node_modules/.bin/tsc'), args: ['--noEmit'] },
  { name: 'LLM 客户端（手写 SSE）', cmd: process.execPath, args: [join(here, 'llm-client.test.ts')] },
  { name: '工具层', cmd: process.execPath, args: [join(here, 'tools.test.ts')] },
  { name: 'Agent 循环', cmd: process.execPath, args: [join(here, 'agent-loop.test.ts')] },
  { name: 'HTTP + SSE 端到端', cmd: process.execPath, args: [join(here, 'sse.test.ts')] },
  { name: '边界回归（personaId=-1 / baseUrl 尾斜杠 / 400 / 413 / 异常轨迹裁剪）', cmd: process.execPath, args: [join(here, 'boundary.test.ts')] },
  { name: '双端同步协议（配对 / push / pull / LWW）', cmd: process.execPath, args: [join(here, 'sync.test.ts')] },
  { name: '跨实现差分（复用泡泡用例集）', cmd: process.execPath, args: [join(here, 'eval-parity.test.ts')] },
]

let bad = 0
for (const step of steps) {
  console.log(`\n${'─'.repeat(56)}\n▶ ${step.name}\n${'─'.repeat(56)}`)
  const r = spawnSync(step.cmd, step.args, { stdio: 'inherit', cwd: root })
  if (r.status !== 0) {
    bad += 1
    console.error(`✗ ${step.name} 失败`)
  }
}

console.log(bad === 0 ? '\n全部步骤通过。' : `\n有 ${bad} 个步骤失败。`)
process.exit(bad === 0 ? 0 : 1)
