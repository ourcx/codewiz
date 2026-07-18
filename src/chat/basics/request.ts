import type { LLMMessage } from './message.js';
import type { LLMTool, LLMToolChoice } from './tool.js';

/**
 * 统一请求结构。上层只构造这个对象，不关心底层是哪家模型。
 */
export interface LLMChatRequest {
  /** 逻辑模型名（可以是别名，如 'coding-fast'），由 Registry 解析到具体 provider。 */
  model: string;
  messages: LLMMessage[];
  tools?: LLMTool[];
  toolChoice?: LLMToolChoice;
  temperature?: number;
  topP?: number;
  maxTokens?: number;
  /** 是否流式。LLMClient.streamChat 会强制置为 true。 */
  stream?: boolean;
  /** 取消信号，透传到底层 fetch。 */
  signal?: AbortSignal;
  /** 透传的业务元数据（trace id、用户 id 等），不会发给模型。 */
  metadata?: Record<string, unknown>;
}
