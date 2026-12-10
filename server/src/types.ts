/**
 * 与 DeepSeek API 交互的数据模型（OpenAI 兼容格式）。
 *
 * 与 `agent-core` 的 Kotlin 版 `ChatModels.kt` 一一对应 —— 服务端版本不是另起炉灶，
 * 而是同一套契约的第二种实现。
 */

export type Role = 'system' | 'user' | 'assistant' | 'tool'

export interface ToolCall {
  id: string
  name: string
  /** 模型给的原始参数串。**故意保持字符串**：非法 JSON 也要能原样回填给模型看。 */
  argumentsJson: string
}

export interface ChatMessage {
  role: Role
  content: string | null
  toolCallId?: string | null
  toolCalls?: ToolCall[] | null
}

export interface AgentConfig {
  baseUrl: string
  apiKey: string
  model: string
  temperature: number
  /** 单次任务最多重入几轮，防止工具调用不收敛时死循环。 */
  maxToolIterations: number
}

export const DEFAULT_CONFIG: Omit<AgentConfig, 'apiKey'> = {
  baseUrl: 'https://api.deepseek.com/v1',
  model: 'deepseek-v4-flash',
  temperature: 1.2,
  maxToolIterations: 5,
}

export interface ChatResponse {
  text: string
  reasoningText: string
  toolCalls: ToolCall[]
}

/** 模型客户端契约。抽出接口是为了让测试与离线回放能注入替身。 */
export interface LlmClient {
  chat(
    messages: ChatMessage[],
    tools: unknown[],
    onDelta: (text: string) => void,
    onReasoning?: (text: string) => void,
    signal?: AbortSignal,
  ): Promise<ChatResponse>
}
