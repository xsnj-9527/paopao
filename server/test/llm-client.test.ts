/**
 * 手写 SSE 客户端的测试。
 *
 * 这是全项目最该被测、却最容易漏测的一块：工具调用的参数是**分片到达**的，
 * 模型可能把 `{"title":"开会","triggerAt":"..."}` 拆成十几个 delta 逐步吐出来，
 * 还可能中途才补上 id 和 name。而 `data:` 行也可能被 TCP 切断。
 *
 * 这里起一个真实的 HTTP 服务，**故意用刁钻的切分方式**吐 SSE，
 * 然后断言解析结果 —— 而不是喂一段规整的字符串自欺欺人。
 */
import { createServer, type Server } from 'node:http'

import { LlmHttpError, OpenAiCompatClient, sseLines } from '../src/llm/client.ts'
import { DEFAULT_CONFIG, type AgentConfig, type ChatMessage } from '../src/types.ts'
import { check, deepEq, eq, section, summary, throws } from './helpers.ts'

/** 起一个假的模型服务：按给定分片逐段写出，可选在每个分片之间让出事件循环。 */
async function withFakeLlm(
  chunks: string[],
  opts: { status?: number; body?: string; delayMs?: number } = {},
  fn: (baseUrl: string) => Promise<void>,
): Promise<void> {
  const server: Server = createServer((req, res) => {
    if (opts.status !== undefined && opts.status !== 200) {
      res.writeHead(opts.status, { 'content-type': 'application/json' })
      res.end(opts.body ?? '{"error":"boom"}')
      return
    }
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' })
    void (async () => {
      for (const c of chunks) {
        res.write(c)
        // 让出事件循环，制造「一个 data 行跨多个 TCP 包」的真实情形
        if (opts.delayMs !== undefined) await new Promise((r) => setTimeout(r, opts.delayMs))
      }
      res.end()
    })()
  })
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
  const addr = server.address()
  if (addr === null || typeof addr === 'string') throw new Error('拿不到端口')
  try {
    await fn(`http://127.0.0.1:${addr.port}/v1`)
  } finally {
    await new Promise<void>((r) => server.close(() => r()))
  }
}

function sse(payload: unknown): string {
  return `data: ${JSON.stringify(payload)}\n\n`
}
function delta(d: Record<string, unknown>): string {
  return sse({ choices: [{ delta: d }] })
}

const MSGS: ChatMessage[] = [{ role: 'user', content: '你好' }]
const client = (baseUrl: string): OpenAiCompatClient =>
  new OpenAiCompatClient({ ...DEFAULT_CONFIG, apiKey: 'k', baseUrl } as AgentConfig)

section('[1] 纯文本流')
{
  await withFakeLlm(
    [delta({ content: '你' }), delta({ content: '好' }), delta({ content: '呀' }), 'data: [DONE]\n\n'],
    {},
    async (baseUrl) => {
      const seen: string[] = []
      const resp = await client(baseUrl).chat(MSGS, [], (t) => seen.push(t))
      eq('文本被累积', resp.text, '你好呀')
      deepEq('onDelta 逐片回调', seen, ['你', '好', '呀'])
      eq('没有工具调用', resp.toolCalls.length, 0)
    },
  )
}

section('[2] reasoning 走独立通道')
{
  await withFakeLlm(
    [delta({ reasoning_content: '先想' }), delta({ reasoning_content: '一下' }), delta({ content: '答案' }), 'data: [DONE]\n\n'],
    {},
    async (baseUrl) => {
      const reasonings: string[] = []
      const resp = await client(baseUrl).chat(MSGS, [], () => {}, (t) => reasonings.push(t))
      eq('reasoning 单独累积', resp.reasoningText, '先想一下')
      eq('正文不含 reasoning', resp.text, '答案')
      deepEq('onReasoning 逐片回调', reasonings, ['先想', '一下'])
    },
  )
}

section('[3] 工具调用参数分片归并（最关键的一条）')
{
  // 真实模型就是这样吐的：id 先来，name 分两段，arguments 拆成好几天
  await withFakeLlm(
    [
      delta({ tool_calls: [{ index: 0, id: 'call_abc', type: 'function', function: { name: 'create_', arguments: '' } }] }),
      delta({ tool_calls: [{ index: 0, function: { name: 'reminder' } }] }),
      delta({ tool_calls: [{ index: 0, function: { arguments: '{"title"' } }] }),
      delta({ tool_calls: [{ index: 0, function: { arguments: ':"开会",' } }] }),
      delta({ tool_calls: [{ index: 0, function: { arguments: '"triggerAt":"2026-09-15T09:00:00+08:00"}' } }] }),
      sse({ choices: [{ delta: {} }] }),
      'data: [DONE]\n\n',
    ],
    { delayMs: 1 },
    async (baseUrl) => {
      const resp = await client(baseUrl).chat(MSGS, [], () => {})
      eq('归并成一个调用', resp.toolCalls.length, 1)
      eq('id 保留', resp.toolCalls[0]?.id, 'call_abc')
      eq('name 跨片拼回', resp.toolCalls[0]?.name, 'create_reminder')
      eq('参数跨片拼回', resp.toolCalls[0]?.argumentsJson,
        '{"title":"开会","triggerAt":"2026-09-15T09:00:00+08:00"}')
      // 拼回来的必须是能解析的 JSON —— 这才是真正要保证的
      const parsed = JSON.parse(resp.toolCalls[0]?.argumentsJson ?? '') as { title?: string }
      eq('拼回的参数是合法 JSON', parsed.title, '开会')
    },
  )
}

section('[4] 多个工具调用按 index 排序')
{
  await withFakeLlm(
    [
      // 故意乱序到达：先 index 1，再 index 0
      delta({ tool_calls: [{ index: 1, id: 'c1', function: { name: 'create_note', arguments: '{}' } }] }),
      delta({ tool_calls: [{ index: 0, id: 'c0', function: { name: 'get_time', arguments: '{}' } }] }),
      'data: [DONE]\n\n',
    ],
    {},
    async (baseUrl) => {
      const resp = await client(baseUrl).chat(MSGS, [], () => {})
      eq('两个调用都在', resp.toolCalls.length, 2)
      deepEq('按 index 升序排列', resp.toolCalls.map((c) => c.name), ['get_time', 'create_note'])
      deepEq('id 与 index 对应', resp.toolCalls.map((c) => c.id), ['c0', 'c1'])
    },
  )
}

section('[5] data 行被 TCP 切断')
{
  // 把一个完整的 SSE 帧切成三段，且切点落在 JSON 中间
  const full = delta({ content: '被切开的文本' })
  const a = full.slice(0, 20)
  const b = full.slice(20, 40)
  const c = full.slice(40)
  await withFakeLlm([a, b, c, 'data: [DONE]\n\n'], { delayMs: 2 }, async (baseUrl) => {
    const resp = await client(baseUrl).chat(MSGS, [], () => {})
    eq('跨 TCP 包的帧被正确还原', resp.text, '被切开的文本')
  })
}

section('[6] 容错')
{
  await withFakeLlm(
    [
      ': 这是注释行\n\n',
      'data: {这不是合法 JSON\n\n',
      '\n',
      'data: not-json-at-all\n\n',
      delta({ content: '仍然正常' }),
      'data: [DONE]\n\n',
    ],
    {},
    async (baseUrl) => {
      const resp = await client(baseUrl).chat(MSGS, [], () => {})
      eq('非法行被跳过而不是整轮失败', resp.text, '仍然正常')
    },
  )

  // 缺 id 的工具调用要补一个稳定 id，否则 assistant/tool 消息配不上对
  await withFakeLlm(
    [delta({ tool_calls: [{ index: 0, function: { name: 'get_time' } }] }), 'data: [DONE]\n\n'],
    {},
    async (baseUrl) => {
      const resp = await client(baseUrl).chat(MSGS, [], () => {})
      eq('缺 id 时补一个', resp.toolCalls[0]?.id, 'call_0')
      eq('缺 arguments 时补空对象', resp.toolCalls[0]?.argumentsJson, '{}')
    },
  )

  // 没有 name 的碎片应当被丢掉（半截调用没法执行）
  await withFakeLlm(
    [delta({ tool_calls: [{ index: 0, id: 'x', function: { arguments: '{}' } }] }), 'data: [DONE]\n\n'],
    {},
    async (baseUrl) => {
      const resp = await client(baseUrl).chat(MSGS, [], () => {})
      eq('没有 name 的碎片被丢弃', resp.toolCalls.length, 0)
    },
  )

  // 没有 [DONE] 直接断流，也该正常返回已收到的内容
  await withFakeLlm([delta({ content: '半截' })], {}, async (baseUrl) => {
    const resp = await client(baseUrl).chat(MSGS, [], () => {})
    eq('断流时返回已收到的内容', resp.text, '半截')
  })
}

section('[7] HTTP 错误')
{
  await withFakeLlm([], { status: 401, body: '{"error":{"message":"invalid key"}}' }, async (baseUrl) => {
    let caught: unknown = null
    try {
      await client(baseUrl).chat(MSGS, [], () => {})
    } catch (e) {
      caught = e
    }
    check('抛出 LlmHttpError', caught instanceof LlmHttpError, String(caught))
    eq('带状态码', (caught as LlmHttpError)?.status, 401)
    check('错误信息含响应体片段', (caught as LlmHttpError)?.message.includes('invalid key'),
      (caught as LlmHttpError)?.message)
  })

  await withFakeLlm([delta({ content: 'x' })], {}, async (baseUrl) => {
    const controller = new AbortController()
    controller.abort()
    await throws('已取消的信号会中止请求', () => client(baseUrl).chat(MSGS, [], () => {}, () => {}, controller.signal))
  })
}

section('[8] 请求体形状')
{
  await withFakeLlm(['data: [DONE]\n\n'], {}, async (baseUrl) => {
    // 用一个记录请求体的服务替代：直接看 client 发了什么
    const seen: { body: Record<string, unknown> }[] = []
    const spy = createServer((req, res) => {
      const bufs: Buffer[] = []
      req.on('data', (b: Buffer) => bufs.push(b))
      req.on('end', () => {
        seen.push({ body: JSON.parse(Buffer.concat(bufs).toString()) as Record<string, unknown> })
        res.writeHead(200, { 'content-type': 'text/event-stream' })
        res.end('data: [DONE]\n\n')
      })
    })
    await new Promise<void>((r) => spy.listen(0, '127.0.0.1', r))
    const addr = spy.address()
    if (addr === null || typeof addr === 'string') throw new Error('拿不到端口')
    try {
      const c = new OpenAiCompatClient({
        ...DEFAULT_CONFIG, apiKey: 'k', baseUrl: `http://127.0.0.1:${addr.port}/v1`,
      } as AgentConfig)
      // 带历史与工具调用的完整请求
      await c.chat(
        [
          { role: 'system', content: 'sys' },
          { role: 'user', content: 'q' },
          { role: 'assistant', content: null, toolCalls: [{ id: 'c1', name: 'get_time', argumentsJson: '{}' }] },
          { role: 'tool', content: '成功：22:30', toolCallId: 'c1' },
        ],
        [{ type: 'function', function: { name: 'get_time', description: 'd', parameters: {} } }],
        () => {},
      )
      const body = seen[0]?.body ?? {}
      eq('stream 打开', body.stream, true)
      eq('模型名带上', body.model, DEFAULT_CONFIG.model)
      const msgs = body.messages as Record<string, unknown>[]
      eq('消息条数', msgs.length, 4)
      check('assistant 的工具调用被序列化',
        JSON.stringify(msgs[2]).includes('"tool_calls"') && JSON.stringify(msgs[2]).includes('get_time'))
      check('tool 消息带 tool_call_id', JSON.stringify(msgs[3]).includes('"tool_call_id":"c1"'))
      check('tools 被发出', Array.isArray(body.tools) && (body.tools as unknown[]).length === 1)
    } finally {
      await new Promise<void>((r) => spy.close(() => r()))
    }
  })

  // 没有工具时不该带 tools 字段（省 token）
  await withFakeLlm(['data: [DONE]\n\n'], {}, async (baseUrl) => {
    const seen: Record<string, unknown>[] = []
    const spy = createServer((req, res) => {
      const bufs: Buffer[] = []
      req.on('data', (b: Buffer) => bufs.push(b))
      req.on('end', () => {
        seen.push(JSON.parse(Buffer.concat(bufs).toString()) as Record<string, unknown>)
        res.writeHead(200, { 'content-type': 'text/event-stream' })
        res.end('data: [DONE]\n\n')
      })
    })
    await new Promise<void>((r) => spy.listen(0, '127.0.0.1', r))
    const addr = spy.address()
    if (addr === null || typeof addr === 'string') throw new Error('拿不到端口')
    try {
      await new OpenAiCompatClient({
        ...DEFAULT_CONFIG, apiKey: 'k', baseUrl: `http://127.0.0.1:${addr.port}/v1`,
      } as AgentConfig).chat(MSGS, [], () => {})
      eq('没有工具时不带 tools 字段', 'tools' in (seen[0] ?? {}), false)
    } finally {
      await new Promise<void>((r) => spy.close(() => r()))
    }
  })
}

section('[9] sseLines 单独测：跨 chunk 残行')
{
  const enc = new TextEncoder()
  function streamOf(parts: string[]): ReadableStream<Uint8Array> {
    return new ReadableStream({
      start(controller) {
        for (const p of parts) controller.enqueue(enc.encode(p))
        controller.close()
      },
    })
  }

  const out: string[] = []
  for await (const line of sseLines(streamOf(['data: a\n', 'data: b\ndata: c', '\n\n']))) out.push(line)
  deepEq('残行被正确拼接', out, ['a', 'b', 'c'])

  const crlf: string[] = []
  for await (const line of sseLines(streamOf(['data: x\r\n', 'data: y\r\n']))) crlf.push(line)
  deepEq('CRLF 被正确处理', crlf, ['x', 'y'])

  const none: string[] = []
  for await (const line of sseLines(streamOf([': keep-alive\n\n', 'event: ping\n\n']))) none.push(line)
  deepEq('非 data 行被忽略', none, [])
}

summary('LLM 客户端（手写 SSE）')
