import type { ModelProviderType } from '../config/providerConfig.js';
import type { LLMToolCall } from './message.js';
import type { LLMError } from './error.js';

/** Token 用量（字段可能缺失，取决于厂商是否返回）。 */
export interface LLMUsage {
  inputTokens?: number;
  outputTokens?: number;
  totalTokens?: number;
}

/** 结束原因，归一化后的枚举。 */
export type LLMFinishReason =
  | 'stop'
  | 'length'
  | 'tool_calls'
  | 'content_filter'
  | 'error'
  | 'unknown';

/** 非流式完整响应。 */
export interface LLMResponse {
  id?: string;
  model: string;
  provider: ModelProviderType;
  /** 归并后的完整文本。 */
  content: string;
  /** 本轮模型发起的工具调用（如有）。 */
  toolCalls?: LLMToolCall[];
  usage?: LLMUsage;
  finishReason?: LLMFinishReason;
  /** 原始响应，调试用，业务层不应依赖。 */
  raw?: unknown;
}

/**
 * 流式事件。所有 Provider 都把各家 SSE / JSONL 归一成这一组事件。
 * 上层只需 for await 消费，无需理解具体协议。
 */
export type LLMStreamEvent =
  | { type: 'text_delta'; delta: string }
  | { type: 'tool_call_delta'; toolCall: PartialToolCall }
  | { type: 'tool_call_done'; toolCall: LLMToolCall }
  | { type: 'usage'; usage: LLMUsage }
  | { type: 'done'; response: LLMResponse }
  | { type: 'error'; error: LLMError };

/** 工具调用的增量片段（arguments 可能是尚未拼接完的字符串）。 */
export interface PartialToolCall {
  /** 同一个 id 的多个增量属于同一次调用。 */
  id: string;
  index?: number;
  name?: string;
  argumentsDelta?: string;
}
