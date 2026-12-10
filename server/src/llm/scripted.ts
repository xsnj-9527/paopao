/**
 * 脚本化模型客户端：按预设剧本逐轮返回。
 *
 * 服务端版本的测试**完全不联网** —— 工具、循环、SSE、trace 全部可以在
 * 本地确定性地验证。真实模型的随机性留给评测去处理。
 */
import type { ChatMessage, ChatResponse, LlmClient } from '../types.ts'

export interface ScriptedTurn {
  text?: string
  reasoning?: string
  toolCalls?: { id?: string; name: string; argumentsJson?: string }[]
}

export class ScriptedClient implements LlmClient {
  private index = 0
  readonly calls: { messages: ChatMessage[]; tools: unknown[] }[] = []

  private readonly script: ScriptedTurn[]
  constructor(script: ScriptedTurn[]) {
    this.script = script
  }

  get callCount(): number {
    return this.calls.length
  }

  async chat(
    messages: ChatMessage[],
    tools: unknown[],
    onDelta: (text: string) => void,
    onReasoning: (text: string) => void = () => {},
  ): Promise<ChatResponse> {
    this.calls.push({ messages: [...messages], tools })
    const turn = this.script[Math.min(this.index, this.script.length - 1)] ?? { text: '' }
    this.index += 1

    const text = turn.text ?? ''
    if (text !== '') onDelta(text)
    if (turn.reasoning !== undefined && turn.reasoning !== '') onReasoning(turn.reasoning)

    return {
      text,
      reasoningText: turn.reasoning ?? '',
      toolCalls: (turn.toolCalls ?? []).map((c, i) => ({
        id: c.id ?? `call_${i}`,
        name: c.name,
        argumentsJson: c.argumentsJson ?? '{}',
      })),
    }
  }
}

/** 便捷构造：调一次工具，然后给最终回复。 */
export function toolThenText(
  name: string,
  argumentsJson: string,
  finalText: string,
): ScriptedClient {
  return new ScriptedClient([{ toolCalls: [{ name, argumentsJson }] }, { text: finalText }])
}
