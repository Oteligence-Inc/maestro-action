import { HttpError } from './errors';

export interface RetryOpts {
  attempts: number;
  baseMs: number;
  maxMs: number;
  /** Injectable sleep so tests don't wait real time. */
  sleep?: (ms: number) => Promise<void>;
  /** False for a request that must not be done twice: not sent again once the server may have acted on it. */
  repeatable?: boolean;
}

export const DEFAULT_RETRY: RetryOpts = { attempts: 3, baseMs: 500, maxMs: 5000 };

const defaultSleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/**
 * Exponential backoff for transient failures (Build Spec §5.3): 5xx / 429 / 408 and a connection that failed
 * are retried, except where the server may have acted (mayHaveActed) on a request that is not repeatable;
 * 4xx (user/build-fixable) fail fast. Caps the delay at maxMs.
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
      const again = mayHaveActed(e) ? opts.repeatable !== false : isTransient(e) || neverSent(e);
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

/** How @actions/http-client reports its own socket timeout: a plain Error naming the path. */
export const TIMEOUT_PREFIX = 'Request timeout: ';

const codeOf = (e: unknown): string => String((e as { code?: unknown } | null)?.code ?? '');

/**
 * The connection was never made, so the server saw no request: it was refused or timed out while connecting, on every
 * address when there are several, or the proxy or TLS in front of it never opened.
 */
export function neverSent(e: unknown): boolean {
  const { syscall, errors, message } = (e ?? {}) as { syscall?: string; errors?: unknown; message?: string };
  return (
    NEVER_SENT.has(codeOf(e)) || syscall === 'connect' || syscall === 'getaddrinfo' || Array.isArray(errors) ||
    /^tunneling socket could not be established|before secure TLS connection was established/.test(message ?? '')
  );
}

/**
 * The request went out and no answer came: the connection broke or timed out, or the gateway says so of the service
 * behind it (504). The server may have acted on it, and may still be acting.
 */
export function mayHaveActed(e: unknown): boolean {
  if (neverSent(e)) return false;
  return (
    (e instanceof HttpError && e.status === 504) ||
    LOST.has(codeOf(e)) || (e instanceof Error && e.message.startsWith(TIMEOUT_PREFIX))
  );
}
