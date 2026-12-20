/**
 * 边界回归测试：personaId='-1' 拒绝、baseUrl 尾斜杠、非法 JSON 400、>1MB 413、异常轨迹 20 条裁剪。
 */
import { createServer, type Server } from 'node:http'

import { OpenAiCompatClient } from '../src/llm/client.ts'
import { ScriptedClient } from '../src/llm/scripted.ts'
import { inMemoryPorts } from '../src/ports.ts'
import { createPaopaoServer } from '../src/server.ts'
import { RememberFactTool } from '../src/tools/index.ts'
import type { AgentConfig, LlmClient } from '../src/types.ts'
import { DEFAULT_CONFIG } from '../src/types.ts'
import { check, eq, section, summary } from './helpers.ts'

section('[1] remember_fact 拒绝 personaId=-1（无角色哨兵）')
{
  const ports = inMemoryPorts()
  const tool = new RememberFactTool(ports.memories)
  const base = { now: () => Date.parse('2026-09-14T22:30:00+08:00'), timeZone: 'Asia/Shanghai' }
  const r = await tool.execute({ content: '秘密' }, { ...base, personaId: '-1' })
  eq('personaId=-1 时拒绝', r.success, false)
  check('拒绝文案与群聊同一策略', r.message.includes('群聊'), r.message)
  eq('未落库', (await ports.memories.list('-1')).length, 0)
  const okR = await tool.execute({ content: '我养猫了' }, { ...base, personaId: '1' })
  eq('正常 personaId 仍成功', okR.success, true)
  eq('正常落库 1 条', (await ports.memories.list('1')).length, 1)
}

section('[2] baseUrl 尾斜杠被去除')
{
  const seenUrls: string[] = []
  const fake: Server = createServer((req, res) => {
    seenUrls.push(req.url ?? '')
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    res.end('data: [DONE]\n\n')
  })
  await new Promise<void>((r) => fake.listen(0, '127.0.0.1', r))
  const addr = fake.address()
  if (addr === null || typeof addr === 'string') throw new Error('拿不到端口')
  try {
    const origin = `http://127.0.0.1:${addr.port}`
    for (const baseUrl of [`${origin}/v1/`, `${origin}/v1///`, `${origin}/v1`]) {
      await new OpenAiCompatClient({ ...DEFAULT_CONFIG, apiKey: 'k', baseUrl } as AgentConfig)
        .chat([{ role: 'user', content: '你好' }], [], () => {})
    }
    eq('三种写法均请求到 /v1/chat/completions', seenUrls.join(','),
      '/v1/chat/completions,/v1/chat/completions,/v1/chat/completions')
  } finally {
    await new Promise<void>((r) => fake.close(() => r()))
  }
}

section('[3] 非法 JSON → 400、>1MB → 413、恰好 1MB 合法 JSON 仍可对话')
{
  const factory = (_c: AgentConfig): LlmClient => new ScriptedClient([{ text: '好的' }])
  const app = createPaopaoServer({ ports: inMemoryPorts(), clientFactory: factory })
  await new Promise<void>((r) => app.server.listen(0, '127.0.0.1', r))
  const a = app.server.address()
  if (a === null || typeof a === 'string') throw new Error('拿不到端口')
  const base = `http://127.0.0.1:${a.port}`
  try {
    const bad = await fetch(`${base}/v1/chat`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: '{这不是 JSON',
    })
    eq('非法 JSON 返回 400', bad.status, 400)
    check('400 文案说明不是合法 JSON', JSON.stringify(await bad.json()).includes('合法 JSON'))

    const big = await fetch(`${base}/v1/chat`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ sessionId: 'big', text: 'x'.repeat(1_000_001) }),
    })
    eq('>1MB 返回 413', big.status, 413)
    check('413 文案为请求体过大', JSON.stringify(await big.json()).includes('请求体过大'))

    // 恰好 1_000_000 字节的合法 JSON 不应被拒：阈值是严格大于
    const skeleton = JSON.stringify({ sessionId: 'exact', text: '' })
    const exactBody = JSON.stringify({ sessionId: 'exact', text: 'y'.repeat(1_000_000 - skeleton.length) })
    eq('构造体恰好 1MB', Buffer.byteLength(exactBody), 1_000_000)
    const exact = await fetch(`${base}/v1/chat`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: exactBody,
    })
    eq('恰好 1MB 返回 200（SSE）', exact.status, 200)
    check('恰好 1MB 正常完成', (await exact.text()).includes('done'))
  } finally {
    await app.close()
  }
}

section('[4] 异常分支 trace 同样裁剪到最近 20 条')
{
  const failing = (_c: AgentConfig): LlmClient => ({
    async chat() { throw new Error('模型炸了') },
  })
  const app = createPaopaoServer({ ports: inMemoryPorts(), clientFactory: failing })
  await new Promise<void>((r) => app.server.listen(0, '127.0.0.1', r))
  const a = app.server.address()
  if (a === null || typeof a === 'string') throw new Error('拿不到端口')
  const base = `http://127.0.0.1:${a.port}`
  try {
    for (let i = 0; i < 25; i += 1) {
      const res = await fetch(`${base}/v1/chat`, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ sessionId: 'fail-sess', text: `第${i}问` }),
      })
      check(`第 ${i + 1} 次失败仍走 SSE error 而非崩溃`, res.status === 200 && (await res.text()).includes('error'))
    }
    eq('异常轨迹被裁剪为 20 条', app.sessions.get('fail-sess')?.traces.length, 20)
    const overview = (await (await fetch(`${base}/v1/sessions/fail-sess`)).json()) as { runs: unknown[] }
    eq('会话概览同样只剩 20 条运行记录', overview.runs.length, 20)
  } finally {
    await app.close()
  }
}

summary('边界回归')
