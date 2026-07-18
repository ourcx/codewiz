import type { ModelProviderType, ProviderConfig } from '../config/providerConfig.js';
import type { ModelConfig } from '../config/modelConfig.js';
import type { LLMChatRequest } from '../basics/request.js';
import type { LLMResponse, LLMStreamEvent } from '../basics/response.js';

/**
 * 所有具体 Provider 的统一契约。
 *
 * Provider 只做三件事：
 *   1. 把统一 LLMChatRequest 翻译成厂商 SDK 的入参；
 *   2. 把厂商 SDK 的返回/流翻译回统一 LLMResponse / LLMStreamEvent；
 *   3. 把厂商 SDK 抛出的错误翻译成统一 LLMError。
 *
 * 底层 HTTP、SSE、重试等由各家官方 SDK 负责，Provider 不再手写这些逻辑。
 */
export interface BaseLLMProvider {
  readonly providerType: ModelProviderType;

  /** 非流式一次性返回。 */
  chat(request: LLMChatRequest, modelConfig: ModelConfig): Promise<LLMResponse>;

  /** 流式返回，产出归一化事件。 */
  streamChat(
    request: LLMChatRequest,
    modelConfig: ModelConfig,
  ): AsyncIterable<LLMStreamEvent>;
}

/** 抽象基类，仅收敛「持有配置」这一通用能力。 */
export abstract class AbstractLLMProvider implements BaseLLMProvider {
  abstract readonly providerType: ModelProviderType;

  constructor(protected readonly config: ProviderConfig) {}

  abstract chat(
    request: LLMChatRequest,
    modelConfig: ModelConfig,
  ): Promise<LLMResponse>;

  abstract streamChat(
    request: LLMChatRequest,
    modelConfig: ModelConfig,
  ): AsyncIterable<LLMStreamEvent>;
}
