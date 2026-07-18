import type { ProviderConfig } from '../config/providerConfig.js';
import type { ModelConfig } from '../config/modelConfig.js';
import type { ModelRegistry } from './ModelRegistry.js';

export interface ResolvedModel {
  modelConfig: ModelConfig;
  providerConfig: ProviderConfig;
}

/**
 * 路由：根据逻辑模型名解析出“具体模型配置 + provider 配置”。
 * 这里只做“选择”，不做任何消息格式转换（那是 Provider 的职责）。
 */
export class ModelRouter {
  constructor(private readonly registry: ModelRegistry) {}

  resolve(model: string): ResolvedModel {
    const modelConfig = this.registry.getModel(model);
    const providerConfig = this.registry.getProvider(modelConfig.providerId);
    return { modelConfig, providerConfig };
  }

  /**
   * 解析出主模型 + 声明的降级链，按顺序返回。
   * LLMClient 可据此在主模型失败时依次尝试。
   */
  resolveChain(model: string): ResolvedModel[] {
    const chain: ResolvedModel[] = [];
    const seen = new Set<string>();

    const push = (name: string) => {
      // eslint-disable-next-line curly
      if (seen.has(name)) return;
      seen.add(name);
      chain.push(this.resolve(name));
    };

    push(model);
    const primary = this.registry.getModel(model);
    for (const fallback of primary.fallbackModels ?? []) {
      push(fallback);
    }
    return chain;
  }
}
