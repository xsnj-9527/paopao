/**
 * OpenAI 兼容的流式客户端，手写 SSE 解析。
 *
 * 两个容易写错、这里专门处理的地方：
 *
 * 1. **工具调用的参数是分片到达的**。模型可能把
 *    `{"title":"开会","triggerAt":"..."}` 拆成十几个 delta 逐步吐出来，
 *    还可能中途才补上 `id` 和 `name`。所以必须按 `index` 归并，
 *    不能一看到 tool_calls 就当完整调用处理。
 *
 * 2. **`data:` 行可能被 TCP 分片截断**。一行 JSON 未必落在同一个 chunk 里，
 *    所以要维护一个跨 chunk 的缓冲区，只处理完整行。
 */
import type { AgentConfig, ChatMessage, ChatResponse, LlmClient, ToolCall } from '../types.ts'

export class LlmHttpError extends Error {
  readonly status: number
  constructor(status: number, detail: string) {
    super(`模型接口返回 ${status}：${detail}`)
    this.name = 'LlmHttpError'
    this.status = status
  }
}

interface ToolCallAccumulator {
  id: string
  name: string
  args: string
}

export class OpenAiCompatClient implements LlmClient {
  private readonly config: AgentConfig
  constructor(config: AgentConfig) {
    this.config = config
  }

  async chat(
    messages: ChatMessage[],
    tools: unknown[],
    onDelta: (text: string) => void,
    onReasoning: (text: string) => void = () => {},
    signal?: AbortSignal,
  ): Promise<ChatResponse> {
    const body = {
      model: this.config.model,
      temperature: this.config.temperature,
      stream: true,
      messages: messages.map(toWire),
      ...(tools.length > 0 ? { tools } : {}),
    }

    // baseUrl 可能带尾斜杠，去掉后再拼，避免出现 //chat/completions
    const res = await fetch(`${this.config.baseUrl.replace(/\/+$/, '')}/chat/completions`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${this.config.apiKey}`,
      },
      body: JSON.stringify(body),
      ...(signal === undefined ? {} : { signal }),
    })

    if (!res.ok) {
      const detail = await res.text().catch(() => '')
      throw new LlmHttpError(res.status, detail.slice(0, 500))
    }
    if (res.body === null) {
      throw new Error('模型接口没有返回响应体')
    }

    let text = ''
    let reasoning = ''
    const calls = new Map<number, ToolCallAccumulator>()

    for await (const payload of sseLines(res.body)) {
      if (payload === '[DONE]') break
      let chunk: WireChunk
      try {
        chunk = JSON.parse(payload) as WireChunk
      } catch {
        continue // 不完整或非 JSON 的心跳行，跳过而不是整轮失败
      }
      const delta = chunk.choices?.[0]?.delta
      if (delta === undefined) continue

      if (typeof delta.content === 'string' && delta.content.length > 0) {
        text += delta.content
        onDelta(delta.content)
      }
      if (typeof delta.reasoning_content === 'string' && delta.reasoning_content.length > 0) {
        reasoning += delta.reasoning_content
        onReasoning(delta.reasoning_content)
      }
      for (const frag of delta.tool_calls ?? []) {
        const slot = calls.get(frag.index) ?? { id: '', name: '', args: '' }
        if (typeof frag.id === 'string' && frag.id !== '') slot.id = frag.id
        if (typeof frag.function?.name === 'string' && frag.function.name !== '') {
          slot.name += frag.function.name
        }
        if (typeof frag.function?.arguments === 'string') slot.args += frag.function.arguments
        calls.set(frag.index, slot)
      }
    }

    const toolCalls: ToolCall[] = [...calls.entries()]
      .sort((a, b) => a[0] - b[0])
      .map(([index, c]) => ({
        // 少数情况下模型不给 id —— 补一个稳定的，保证 assistant/tool 消息能配对
        id: c.id === '' ? `call_${index}` : c.id,
        name: c.name,
        argumentsJson: c.args === '' ? '{}' : c.args,
      }))
      .filter((c) => c.name !== '')

    return { text, reasoningText: reasoning, toolCalls }
  }
}

// ── SSE 行读取 ────────────────────────────────────────────────────────────

/** 把 ReadableStream 切成完整的 `data:` 负载。跨 chunk 的残行留在缓冲区里。 */
export async function* sseLines(stream: ReadableStream<Uint8Array>): AsyncGenerator<string> {
  const decoder = new TextDecoder()
  const reader = stream.getReader()
  let buffer = ''
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      buffer += decoder.decode(value, { stream: true })
      let newline = buffer.indexOf('\n')
      while (newline !== -1) {
        const line = buffer.slice(0, newline).replace(/\r$/, '')
        buffer = buffer.slice(newline + 1)
        if (line.startsWith('data:')) yield line.slice(5).trim()
        newline = buffer.indexOf('\n')
      }
    }
    const rest = buffer.trim()
    if (rest.startsWith('data:')) yield rest.slice(5).trim()
  } finally {
    reader.releaseLock()
  }
}

interface WireChunk {
  choices?: {
    delta?: {
      content?: string
      reasoning_content?: string
      tool_calls?: {
        index: number
        id?: string
        function?: { name?: string; arguments?: string }
      }[]
    }
  }[]
}

function toWire(m: ChatMessage): Record<string, unknown> {
  const wire: Record<string, unknown> = { role: m.role, content: m.content }
  if (m.toolCallId !== undefined && m.toolCallId !== null) wire.tool_call_id = m.toolCallId
  if (m.toolCalls !== undefined && m.toolCalls !== null) {
    wire.tool_calls = m.toolCalls.map((c) => ({
      id: c.id,
      type: 'function',
      function: { name: c.name, arguments: c.argumentsJson },
    }))
  }
  return wire
}
