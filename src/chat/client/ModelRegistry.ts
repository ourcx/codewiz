import type { ProviderConfig } from '../config/providerConfig.js';
import type { ModelConfig } from '../config/modelConfig.js';
import { LLMError } from '../basics/error.js';

/** 注册表：集中管理 provider 配置与模型映射。 */
export class ModelRegistry {
  private readonly providers = new Map<string, ProviderConfig>();
  private readonly models = new Map<string, ModelConfig>();

  constructor(providers: ProviderConfig[] = [], models: ModelConfig[] = []) {
    for (const provider of providers) this.registerProvider(provider);
    for (const model of models) this.registerModel(model);
  }

  registerProvider(provider: ProviderConfig): this {
    this.providers.set(provider.id, provider);
    return this;
  }

  registerModel(model: ModelConfig): this {
    this.models.set(model.model, model);
    return this;
  }

  getModel(model: string): ModelConfig {
    const config = this.models.get(model);
    if (!config) {
      throw new LLMError(`未注册的模型: ${model}`, 'MODEL_NOT_FOUND');
    }
    return config;
  }

  getProvider(providerId: string): ProviderConfig {
    const config = this.providers.get(providerId);
    if (!config) {
      throw new LLMError(`未注册的 provider: ${providerId}`, 'MODEL_NOT_FOUND');
    }
    return config;
  }

  listModels(): string[] {
    return [...this.models.keys()];
  }
}
