import { LLMError } from '../basics/error.js';

export interface RetryOptions {
  /** 最大尝试次数（含首次）。默认 3。 */
  maxAttempts?: number;
  /** 初始退避毫秒。默认 500。 */
  baseDelayMs?: number;
  /** 最大退避毫秒。默认 8000。 */
  maxDelayMs?: number;
  /** 自定义是否可重试；默认读取 LLMError.retryable。 */
  isRetryable?: (err: unknown) => boolean;
  /** 每次重试前回调，便于打点/日志。 */
  onRetry?: (err: unknown, attempt: number, delayMs: number) => void;
  signal?: AbortSignal;
}

/**
 * 带指数退避 + 抖动的重试包装器。
 * 仅对“可重试错误”重试；AUTH_ERROR / INVALID_REQUEST 等不会重试。
 */
export async function withRetry<T>(
  fn: () => Promise<T>,
  options: RetryOptions = {},
): Promise<T> {
  const {
    maxAttempts = 3,
    baseDelayMs = 500,
    maxDelayMs = 8000,
    isRetryable = defaultIsRetryable,
    onRetry,
    signal,
  } = options;

  let lastError: unknown;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      return await fn();
    } catch (err) {
      lastError = err;
      const canRetry = attempt < maxAttempts && isRetryable(err);
      if (!canRetry) throw err;

      const backoff = Math.min(maxDelayMs, baseDelayMs * 2 ** (attempt - 1));
      const jitter = Math.random() * backoff * 0.3;
      const delayMs = Math.round(backoff + jitter);

      onRetry?.(err, attempt, delayMs);
      await sleep(delayMs, signal);
    }
  }
  throw lastError;
}

function defaultIsRetryable(err: unknown): boolean {
  return err instanceof LLMError ? err.retryable : false;
}

/** 可被 AbortSignal 打断的 sleep。 */
function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new LLMError('请求已被取消', 'ABORTED', { retryable: false }));
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(new LLMError('请求已被取消', 'ABORTED', { retryable: false }));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}
