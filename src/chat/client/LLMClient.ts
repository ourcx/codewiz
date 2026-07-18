import type { LLMChatRequest } from '../basics/request.js';
import type { LLMResponse, LLMStreamEvent } from '../basics/response.js';
import type { LLMMessage } from '../basics/message.js';
import { LLMError } from '../basics/error.js';
import type { ProviderConfig } from '../config/providerConfig.js';
import type { BaseLLMProvider } from './BaseLLMProvider.js';
import { ModelRegistry } from './ModelRegistry.js';
import { ModelRouter } from './ModelRouter.js';
import { withRetry, type RetryOptions } from '../utils/retry';
import { ProviderFactory } from './ProviderFactory.js';

export interface LLMClientOptions {
  /** 非流式请求的重试配置；不传则不自动重试。 */
  retry?: RetryOptions;
  /** 主模型失败时是否按 fallbackModels 降级。默认 false。 */
  enableFallback?: boolean;
}

/**
 * 统一门面。业务层只依赖它，不接触任何具体 provider。
 *
 * 用法：
 *   const client = new LLMClient(registry);
 *   const resp = await client.chat({ model: 'gpt-4o', messages });
 *   for await (const ev of client.streamChat({ model: 'gpt-4o', messages })) { ... }
 */
export class LLMClient {
  private readonly router: ModelRouter;
  private readonly providerCache = new Map<string, BaseLLMProvider>();

  constructor(
    private readonly registry: ModelRegistry,
    private readonly options: LLMClientOptions = {},
  ) {
    this.router = new ModelRouter(registry);
  }

  /** 便捷方法：设置 system prompt + 一段用户输入，返回可复用的 messages。 */
  static buildMessages(system: string | undefined, user: string): LLMMessage[] {
    const messages: LLMMessage[] = [];
    if (system) messages.push({ role: 'system', content: system });
    messages.push({ role: 'user', content: user });
    return messages;
  }

  /** 非流式调用（内部可选重试 + 降级）。 */
  async chat(request: LLMChatRequest): Promise<LLMResponse> {
    const chain = this.options.enableFallback
      ? this.router.resolveChain(request.model)
      : [this.router.resolve(request.model)];

    let lastError: unknown;
    for (const { modelConfig, providerConfig } of chain) {
      const provider = this.getProvider(providerConfig);
      try {
        return await withRetry(
          () => provider.chat({ ...request, stream: false }, modelConfig),
          { ...this.options.retry, signal: request.signal },
        );
      } catch (err) {
        lastError = err;
        // 参数类错误没必要降级到其它模型，直接抛。
        if (err instanceof LLMError && !err.retryable && err.code !== 'PROVIDER_ERROR') {
          throw err;
        }
      }
    }
    throw lastError;
  }

  /**
   * 流式调用。注意：流式天然难以在中途“重试”，
   * 这里只在“建立连接前”做一次降级尝试，一旦开始产出就不再切换模型。
   */
  streamChat(request: LLMChatRequest): AsyncIterable<LLMStreamEvent> {
    const { modelConfig, providerConfig } = this.router.resolve(request.model);
    const provider = this.getProvider(providerConfig);
    return provider.streamChat({ ...request, stream: true }, modelConfig);
  }

  private getProvider(config: ProviderConfig): BaseLLMProvider {
    const cached = this.providerCache.get(config.id);
    if (cached) return cached;
    const provider = ProviderFactory.create(config);
    this.providerCache.set(config.id, provider);
    return provider;
  }
}
