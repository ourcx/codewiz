/** 模型能力声明，供上层做兼容性判断（是否支持工具、多模态等）。 */
export interface ModelCapabilities {
    /** 是否支持流式输出。 */
  streaming?: boolean;
  /** 是否支持工具调用。 */
  toolCalling?: boolean;
  /** 是否支持视觉理解。 */
  vision?: boolean;
  /** 是否支持 JSON 模式。 */
  jsonMode?: boolean;
  /** 最大上下文 token 数量。 */
  maxContextTokens?: number;
  /** 最大输出 token 数量。 */
  maxOutputTokens?: number;
}

/** 逻辑模型配置。把“上层用的模型名”映射到“某个 provider + 真实模型名”。 */
export interface ModelConfig {
  /** 上层引用的逻辑名，可以是别名，如 'coding-fast'。 */
  model: string;
  /** 关联的 ProviderConfig.id。 */
  providerId: string;
  /** 真正发给厂商 API 的模型名；缺省时等于 model。 */
  actualModelName?: string;
  capabilities?: ModelCapabilities;
  /** 主模型不可用时的降级模型（逻辑名），供 Router 使用。 */
  fallbackModels?: string[];
}

/** 取真实模型名。 */
export function resolveModelName(config: ModelConfig): string {
  return config.actualModelName ?? config.model;
}
