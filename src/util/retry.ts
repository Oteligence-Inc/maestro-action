import { HttpError } from './errors';

export interface RetryOpts {
  attempts: number;
  baseMs: number;
  maxMs: number;
  /** Injectable sleep so tests don't wait real time. */
  sleep?: (ms: number) => Promise<void>;
  /** False for a request that must not be sent twice: only a failure that never reached the server is then retried. */
  repeatable?: boolean;
}

export const DEFAULT_RETRY: RetryOpts = { attempts: 3, baseMs: 500, maxMs: 5000 };

const defaultSleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/**
 * Exponential backoff for transient failures (Build Spec §5.3): 5xx / 429 / 408 and a connection that failed
 * are retried; 4xx (user/build-fixable) fail fast. Caps the delay at maxMs.
 */
export async function withRetry<T>(
  fn: () => Promise<T>,
  opts: RetryOpts = DEFAULT_RETRY,
): Promise<T> {
  const sleep = opts.sleep ?? defaultSleep;
  let lastErr: unknown;
  for (let i = 0; i < opts.attempts; i++) {
    try {
      return await fn();
    } catch (e) {
      lastErr = e;
      const again = isTransient(e) || neverSent(e) || (opts.repeatable !== false && connectionLost(e));
      if (!again || i === opts.attempts - 1) throw e;
      const wait = Math.min(opts.maxMs, opts.baseMs * 2 ** i);
      await sleep(wait);
    }
  }
  throw lastErr;
}

export function isTransient(e: unknown): boolean {
  if (!(e instanceof HttpError)) return false;
  return e.status >= 500 || e.status === 429 || e.status === 408;
}

const NEVER_SENT = new Set(['ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN', 'EHOSTUNREACH', 'ENETUNREACH']);
const LOST = new Set(['ECONNRESET', 'ETIMEDOUT', 'EPIPE', 'ECONNABORTED']);

const codeOf = (e: unknown): string => String((e as { code?: unknown } | null)?.code ?? '');

/** The connection was never made, so the server saw no request. */
export function neverSent(e: unknown): boolean {
  return NEVER_SENT.has(codeOf(e));
}

/** The connection broke or timed out with the request out: the server may have acted on it. */
export function connectionLost(e: unknown): boolean {
  // @actions/http-client reports its own socket timeout as a plain Error.
  return LOST.has(codeOf(e)) || (e instanceof Error && e.message.startsWith('Request timeout: '));
}
