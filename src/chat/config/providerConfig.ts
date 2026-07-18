/** 支持的模型提供方类型。 */
export enum ModelProviderType {
    OPENAI = 'openai',
    AZURE = 'azure',
    OPENROUTER = 'openrouter',
    ANTHROPIC = 'anthropic',
    GOOGLE = 'google',
    DOUBAO = 'doubao',
    OLLAMA = 'ollama',
}

/**
 * 底层协议（wire api）。决定用哪个 Provider 实现来对接。
 * 注意：provider 类型和 wire api 是两个维度——
 * 例如 Doubao / Ollama 都可以走 openai_chat_completions。
 */
export type WireApiType =
    | 'openai_chat_completions'
    | 'anthropic_messages'
    | 'gemini_generate_content'
    | 'ollama_chat';

/** 单个提供方的连接配置。 */
export interface ProviderConfig {
    /** 唯一 id，ModelConfig 通过它引用。 */
    id: string;
    type: ModelProviderType;
    displayName?: string;
    /** API 根地址，例如 https://api.openai.com/v1 */
    baseUrl: string;
    /** 鉴权密钥；Ollama 等本地服务可为空。 */
    apiKey?: string;
    /** 额外请求头，如 Anthropic 的 anthropic-version、Azure 的 api-key。 */
    defaultHeaders?: Record<string, string>;
    /** 请求超时（毫秒），默认 60s。 */
    timeoutMs?: number;
    /** 决定用哪个 Provider 实现。 */
    wireApi: WireApiType;
}
