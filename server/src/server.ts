/**
 * HTTP 服务：SSE 流式对话 + 轨迹查询。
 *
 * 只依赖 `node:http` —— 服务端版本要证明的是「Agent 循环能被写成服务」这件事，
 * 不是「我会用某个 Web 框架」。路由少到不需要框架。
 */
import { createServer as createHttpServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'

import { AgentEngine } from './agent/loop.ts'
import { OpenAiCompatClient } from './llm/client.ts'
import { inMemoryPorts, type Ports } from './ports.ts'
import { SyncError, SyncService, type SyncStore } from './sync.ts'
import { buildTools } from './tools/index.ts'
import { Trace } from './trace.ts'
import { DEFAULT_CONFIG, type AgentConfig, type ChatMessage, type LlmClient } from './types.ts'

/** 带 HTTP 状态码的请求错误：非法 JSON → 400、请求体过大 → 413，由顶层捕获映射为响应状态而非 500。 */
class HttpError extends Error {
  readonly status: number
  constructor(status: number, message: string) {
    super(message)
    this.name = 'HttpError'
    this.status = status
  }
}

export interface ServerOptions {
  ports?: Ports
  config?: Partial<AgentConfig>
  /** 注入模型客户端（测试用）。不给就用真实的 OpenAI 兼容客户端。 */
  clientFactory?: (config: AgentConfig) => LlmClient
  /** 每个会话保留多少条历史。 */
  historyLimit?: number
  timeZone?: string
  /** 注入式时钟（测试冻结时间用）；不给就用 Date.now。 */
  now?: () => number
  /** 注入同步存储适配器（默认内存实现，可换 SQLite）。 */
  syncStore?: SyncStore
}

interface Session {
  id: string
  history: ChatMessage[]
  traces: Trace[]
}

export interface PaopaoServer {
  server: Server
  sessions: Map<string, Session>
  sync: SyncService
  close(): Promise<void>
}

export function createPaopaoServer(options: ServerOptions = {}): PaopaoServer {
  const config: AgentConfig = { ...DEFAULT_CONFIG, apiKey: '', ...options.config }
  const ports = options.ports ?? inMemoryPorts()
  const registry = buildTools(ports)
  const engine = new AgentEngine(
    registry,
    options.clientFactory ?? ((c) => new OpenAiCompatClient(c)),
  )
  const sessions = new Map<string, Session>()
  const sync = new SyncService({ store: options.syncStore, now: options.now })
  const historyLimit = options.historyLimit ?? 20
  const timeZone = options.timeZone ?? 'Asia/Shanghai'

  const server = createHttpServer((req, res) => {
    handle(req, res).catch((e: unknown) => {
      if (!res.headersSent) {
        const status = e instanceof SyncError ? e.status : e instanceof HttpError ? e.status : 500
        res.writeHead(status, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ error: e instanceof Error ? e.message : String(e) }))
      } else {
        res.end()
      }
    })
  })

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? '/', `http://${req.headers.host ?? 'localhost'}`)

    if (req.method === 'GET' && url.pathname === '/health') {
      json(res, 200, { ok: true, model: config.model, tools: registry.all.map((t) => t.name) })
      return
    }

    if (req.method === 'GET' && url.pathname.startsWith('/v1/trace/')) {
      const runId = decodeURIComponent(url.pathname.slice('/v1/trace/'.length))
      for (const session of sessions.values()) {
        const trace = session.traces.find((t) => t.runId === runId)
        if (trace !== undefined) {
          json(res, 200, trace.snapshot())
          return
        }
      }
      json(res, 404, { error: `没有找到轨迹 ${runId}` })
      return
    }

    if (req.method === 'GET' && url.pathname.startsWith('/v1/sessions/')) {
      const id = decodeURIComponent(url.pathname.slice('/v1/sessions/'.length))
      const session = sessions.get(id)
      if (session === undefined) {
        json(res, 404, { error: `没有找到会话 ${id}` })
        return
      }
      json(res, 200, {
        sessionId: id,
        messages: session.history.length,
        runs: session.traces.map((t) => ({
          runId: t.runId,
          ...t.snapshot().summary,
        })),
      })
      return
    }

    if (req.method === 'POST' && url.pathname === '/v1/chat') {
      await handleChat(req, res)
      return
    }

    if (req.method === 'POST' && url.pathname === '/v1/sync/pair') {
      const body = await readJson(req)
      const code = body.code ?? body.shortCode
      const result = await sync.exchangePairingCode(code)
      json(res, 200, result)
      return
    }

    if (req.method === 'POST' && url.pathname === '/v1/sync/push') {
      if (!(await sync.verifyAuthHeader(req.headers.authorization))) {
        json(res, 401, { error: '未配对或 token 无效' })
        return
      }
      const body = await readJson(req)
      const result = await sync.push(body.records)
      json(res, 200, result)
      return
    }

    if (req.method === 'GET' && url.pathname === '/v1/sync/pull') {
      if (!(await sync.verifyAuthHeader(req.headers.authorization))) {
        json(res, 401, { error: '未配对或 token 无效' })
        return
      }
      const result = await sync.pull(url.searchParams.get('since'))
      json(res, 200, result)
      return
    }

    json(res, 404, { error: 'not found' })
  }

  async function handleChat(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const body = await readJson(req)
    const sessionId = typeof body.sessionId === 'string' && body.sessionId !== '' ? body.sessionId : 'default'
    const text = typeof body.text === 'string' ? body.text.trim() : ''
    if (text === '') {
      json(res, 400, { error: 'text 不能为空' })
      return
    }
    if (config.apiKey === '' && options.clientFactory === undefined) {
      json(res, 500, { error: '服务端没有配置模型 API Key（用 --api-key 或环境变量 DEEPSEEK_API_KEY）' })
      return
    }

    const session = sessions.get(sessionId) ?? { id: sessionId, history: [], traces: [] }
    sessions.set(sessionId, session)

    // ── SSE 头。写完就 flush，否则客户端要等到第一个事件才看到连接建立 ──
    res.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-cache, no-transform',
      connection: 'keep-alive',
      'x-accel-buffering': 'no',
    })
    res.flushHeaders?.()

    // 客户端断开 → 取消本次运行，别让模型请求空转。
    // 必须绑 res 而非 req：req 已在 readJson 时读完，close 多半已错过；
    // res 的 close 在正常 res.end() 后也会触发，所以用 writableEnded 区分真断连与正常结束。
    const controller = new AbortController()
    res.on('close', () => {
      if (!res.writableEnded) controller.abort()
    })

    const trace = new Trace(sessionId)
    const personaId = typeof body.personaId === 'string' ? body.personaId : '1'

    try {
      const { answer, trace: finished } = await engine.run({
        config,
        history: session.history,
        userText: text,
        systemPrompt: typeof body.systemPrompt === 'string' && body.systemPrompt !== ''
          ? body.systemPrompt
          : '你是泡泡，一个运行在服务端的 AI 助手。',
        personaId,
        signal: controller.signal,
        trace,
        timeZone,
        now: options.now,
        onDelta: (t) => sse(res, 'delta', { text: t }),
        onReasoning: (t) => sse(res, 'reasoning', { text: t }),
        // 工具事件在执行过程中即时推送（与 README 承诺一致），不再等 run() 返回后事后补推
        onToolCall: (name, argumentsJson) => sse(res, 'tool_call', { name, argumentsJson }),
        onToolResult: (name, success, message, durationMs) =>
          sse(res, 'tool_result', { name, success, message, durationMs }),
        onConfirmRequest: async () => true,
      })

      session.history.push({ role: 'user', content: text })
      session.history.push({ role: 'assistant', content: answer })
      if (session.history.length > historyLimit) {
        session.history.splice(0, session.history.length - historyLimit)
      }
      session.traces.push(finished)
      if (session.traces.length > 20) session.traces.shift()

      sse(res, 'done', { answer, runId: finished.runId, summary: finished.snapshot().summary })
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e)
      trace.error(message)
      session.traces.push(trace)
      // 与成功分支同一裁剪：异常轨迹也只保留最近 20 条，避免失败运行无限堆积
      while (session.traces.length > 20) session.traces.shift()
      sse(res, 'error', { message })
    } finally {
      res.end()
    }
  }

  return {
    server,
    sessions,
    sync,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()))
      }),
  }
}

// ── 小工具 ────────────────────────────────────────────────────────────────

function sse(res: ServerResponse, event: string, data: unknown): void {
  // 客户端已断开时别再往已销毁的响应上写
  if (res.writableEnded || res.destroyed) return
  res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`)
}

function json(res: ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body)
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' })
  res.end(payload)
}

async function readJson(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of req) {
    const buf = chunk as Buffer
    size += buf.length
    if (size > 1_000_000) throw new HttpError(413, '请求体过大')
    chunks.push(buf)
  }
  if (chunks.length === 0) return {}
  try {
    const parsed: unknown = JSON.parse(Buffer.concat(chunks).toString('utf8'))
    return parsed !== null && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : {}
  } catch {
    throw new HttpError(400, '请求体不是合法 JSON')
  }
}
