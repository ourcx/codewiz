import type { ProviderConfig } from '../config/providerConfig.js';
import { LLMError } from '../basics/error.js';
import type { BaseLLMProvider } from './BaseLLMProvider.js';
import { OpenAICompatibleProvider } from '../providers/openai-compatible/OpenAICompatibleProvider.js';
import { AnthropicProvider } from '../providers/anthropic/AnthropicProvider.js';
import { GoogleProvider } from '../providers/google/GoogleProvider.js';

/**
 * 工厂：按 wireApi 实例化具体 Provider（各 Provider 内部使用对应官方 SDK）。
 *
 * 新增“OpenAI 兼容”的厂商（Azure / OpenRouter / Doubao-Ark / Ollama 兼容模式）：
 *   不用改这里，只需新增一份 wireApi = 'openai_chat_completions' 的 ProviderConfig。
 * 新增“非兼容协议”的厂商：
 *   新建对应 Provider 子类，并在此登记一个 case。
 */
export class ProviderFactory {
  static create(config: ProviderConfig): BaseLLMProvider {
    switch (config.wireApi) {
      case 'openai_chat_completions':
        return new OpenAICompatibleProvider(config);
      case 'anthropic_messages':
        return new AnthropicProvider(config);
      case 'gemini_generate_content':
        return new GoogleProvider(config);
      // Ollama 原生协议可复用 openai_chat_completions（Ollama 的 /v1 兼容模式），
      // 如需对接 /api/chat 原生端点，再新增 OllamaProvider。
      default:
        throw new LLMError(
          `暂未实现的 wireApi: ${config.wireApi}`,
          'INVALID_REQUEST',
          { provider: config.type },
        );
    }
  }
}
