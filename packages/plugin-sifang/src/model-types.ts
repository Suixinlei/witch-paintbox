export type ModelTransport = 'nonstream' | 'stream' | 'compatible' | 'toolcall';

export const MODEL_THINKING_MODES = ['default', 'off', 'low', 'high'] as const;
export type ModelThinkingMode = typeof MODEL_THINKING_MODES[number];

export type ModelThinkingProvider = 'deepseek' | 'glm';

/** Endpoints whose thinking controls this extension knows how to drive. */
export function thinkingProvider(address: string): ModelThinkingProvider | null {
  try {
    const url = new URL(address.trim());
    if (url.protocol !== 'https:') return null;
    if (url.hostname === 'api.deepseek.com') return 'deepseek';
    if (url.hostname === 'open.bigmodel.cn') return 'glm';
    return null;
  } catch { return null; }
}

export function supportsDeepSeekThinking(address: string): boolean {
  return thinkingProvider(address) === 'deepseek';
}

export interface ModelApiSettings {
  mode: 'tavern' | 'custom';
  url: string;
  key: string;
  model: string;
  /** The most tokens an answer may use, thinking included; 0 leaves that to the provider. */
  maxTokens: number;
  temperature: number;
  transport: ModelTransport;
  thinkingMode?: ModelThinkingMode;
  /** Legacy import field; illustration plans always use ToolCall. */
  jsonOutput?: boolean;
}

export interface ModelMessage {
  role: 'system' | 'user' | 'assistant';
  content: string;
}

export interface ModelRequestOptions {
  signal?: AbortSignal;
  /** Stream: text received so far. Nonstream/compatible: final text only. Excludes reasoning-only fields. */
  onText?: (text: string) => void;
  /** Called once with the token counts the provider reports for the finished request. */
  onUsage?: (usage: ModelUsage) => void;
  /** Called once with why the model stopped, as the provider names it: "length" when the output cap cut the answer. */
  onFinish?: (reason: string | null) => void;
}

/** `hit` is the part of the prompt the provider served from its cache; omitted when it does not say. */
export interface ModelUsage {
  prompt: number;
  completion: number;
  hit?: number;
}
