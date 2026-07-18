import type { ModelProviderType } from '../config/providerConfig.js';


/**
 * 把厂商原始错误归一化成 LLMError。
 * 各 Provider 在解析失败响应时统一调用它。
 * @param err 厂始错误。
 * @param provider 关联的 Provider。
 * @returns 归一化后的错误。
 */


/** 归一化后的错误码。上层只对这组码做分支，不看厂商原始错误。 */
export type LLMErrorCode =
    | 'AUTH_ERROR'
    | 'RATE_LIMIT'
    | 'MODEL_NOT_FOUND'
    | 'INVALID_REQUEST'
    | 'CONTEXT_LENGTH_EXCEEDED'
    | 'CONTENT_FILTERED'
    | 'NETWORK_ERROR'
    | 'TIMEOUT'
    | 'PROVIDER_ERROR'
    | 'ABORTED'
    | 'UNKNOWN';

/** 统一异常类型。 */
export class LLMError extends Error {
    readonly code: LLMErrorCode;
    readonly provider?: ModelProviderType;
    readonly statusCode?: number;
    readonly retryable: boolean;
    readonly raw?: unknown;

    constructor(
        message: string,
        code: LLMErrorCode,
        options: {
            provider?: ModelProviderType;
            statusCode?: number;
            retryable?: boolean;
            raw?: unknown;
            cause?: unknown;
        } = {},
    ) {
        super(message);
        this.name = 'LLMError';
        this.code = code;
        this.provider = options.provider;
        this.statusCode = options.statusCode;
        this.retryable = options.retryable ?? defaultRetryable(code);
        this.raw = options.raw;
        if (options.cause !== undefined) {
            (this as { cause?: unknown }).cause = options.cause;
        }
    }
}

/** 默认的可重试判定：仅网络/超时/限流/5xx 类可重试。 */
function defaultRetryable(code: LLMErrorCode): boolean {
    return (
        code === 'NETWORK_ERROR' ||
        code === 'TIMEOUT' ||
        code === 'RATE_LIMIT' ||
        code === 'PROVIDER_ERROR'
    );
}

/**
 * 把 HTTP 状态码 + 厂商响应体归一成 LLMError。
 * 各 Provider 在解析失败响应时统一调用它。
 */
export function errorFromHttpStatus(
    status: number,
    provider: ModelProviderType,
    bodyText: string,
): LLMError {
    const base = { provider, statusCode: status, raw: bodyText };

    if (status === 401 || status === 403) {
        return new LLMError(`认证失败 (${status}): ${bodyText}`, 'AUTH_ERROR', base);
    }
    if (status === 404) {
        return new LLMError(`资源/模型不存在 (${status}): ${bodyText}`, 'MODEL_NOT_FOUND', base);
    }
    if (status === 429) {
        return new LLMError(`触发限流 (${status}): ${bodyText}`, 'RATE_LIMIT', base);
    }
    if (status === 400 || status === 422) {
        // 有些厂商把“上下文超长”也归到 400，这里做一次关键字兜底判断。
        if (/context|token|too long|maximum/i.test(bodyText)) {
            return new LLMError(`上下文超长 (${status}): ${bodyText}`, 'CONTEXT_LENGTH_EXCEEDED', base);
        }
        return new LLMError(`请求参数错误 (${status}): ${bodyText}`, 'INVALID_REQUEST', base);
    }
    if (status >= 500) {
        return new LLMError(`服务端错误 (${status}): ${bodyText}`, 'PROVIDER_ERROR', base);
    }
    return new LLMError(`未知错误 (${status}): ${bodyText}`, 'UNKNOWN', base);
}

/** 把底层网络异常（fetch reject）归一成 LLMError。 */
export function errorFromNetwork(err: unknown, provider: ModelProviderType): LLMError {
    if (err instanceof LLMError) return err;
    const name = (err as { name?: string })?.name;
    if (name === 'AbortError') {
        return new LLMError('请求已被取消', 'ABORTED', { provider, retryable: false, cause: err });
    }
    const message = err instanceof Error ? err.message : String(err);
    if (/timeout|timed out/i.test(message)) {
        return new LLMError(`请求超时: ${message}`, 'TIMEOUT', { provider, cause: err });
    }
    return new LLMError(`网络错误: ${message}`, 'NETWORK_ERROR', { provider, cause: err });
}

/**
 * 把官方 SDK（openai / @anthropic-ai/sdk / @google/generative-ai）抛出的错误
 * 归一成统一 LLMError。这些 SDK 的 APIError 都带有 `.status`（HTTP 状态码），
 * 用户主动取消时 `.name` 通常为 *AbortError；其余按网络错误处理。
 */
export function normalizeSdkError(err: unknown, provider: ModelProviderType): LLMError {
    if (err instanceof LLMError){
        return err;
    };

    const anyErr = err as { status?: number; name?: string; message?: string };
    const name = anyErr?.name ?? '';
    if (name.includes('Abort')) {
        return new LLMError('请求已被取消', 'ABORTED', { provider, retryable: false, cause: err });
    }

    const status = typeof anyErr?.status === 'number' ? anyErr.status : undefined;
    if (status !== undefined) {
        return errorFromHttpStatus(status, provider, anyErr.message ?? '');
    }

    return errorFromNetwork(err, provider);
}
