import { Readable } from 'stream';
import { gunzipSync } from 'zlib';
import { HttpError, KeyScopeError, ReaderKeyError, SubscriptionInactiveError, UserError } from './util/errors';
import { httpClient, readBytes, readText } from './util/http';
import { DEFAULT_RETRY, TIMEOUT_PREFIX, withRetry } from './util/retry';

const STATUS_IDLE_MS = 30_000;

export interface ApiResponse<T = any> {
  statusCode: number;
  body: T;
}

/**
 * Thin HTTP client for the Maestro API. Sends only `Authorization: Bearer <jwt>` —
 * the gateway injects the signed X-Context-Envelope downstream; the Action never
 * builds it. Transient failures (5xx / 429 / 408) retry with backoff, as does a connection
 * that failed; a POST the server may have acted on (a 504, or a connection lost after it was
 * sent) only when its caller says twice does no harm. 4xx returns normally so callers can
 * branch on 404 / 409. A 401 renews the session once and sends the call again. Response bodies
 * are never logged.
 */
export class MaestroApi {
  private readonly client = httpClient('maestro-action/0.1', { allowRetries: false });
  // A followed redirect would send the upload's stream again after it was read; a presigned PUT never moves.
  private readonly uploadClient = httpClient('maestro-action/0.1', {
    allowRetries: false,
    allowRedirects: false,
  });
  // A status read that hangs must not hold the wait past its limit.
  private readonly statusClient = httpClient('maestro-action/0.1', { allowRetries: false, socketTimeout: STATUS_IDLE_MS });
  private token: string | null = null;
  private renew: (() => Promise<unknown>) | null = null;

  constructor(private readonly baseUrl: string) {}

  setToken(token: string): void {
    this.token = token;
  }

  /** How a session that has expired is replaced. */
  renewWith(renew: () => Promise<unknown>): void {
    this.renew = renew;
  }

  get<T = any>(path: string): Promise<ApiResponse<T>> {
    return this.send<T>('GET', path);
  }
  /** One read with no retry of its own, for a caller that asks again itself. */
  getOnce<T = any>(path: string): Promise<ApiResponse<T>> {
    return this.renewing(() => this.exchange<T>('GET', path, undefined, true));
  }
  /** @param repeatable whether doing it twice does no harm, so it is sent again when no answer came */
  post<T = any>(path: string, body: unknown, repeatable = false): Promise<ApiResponse<T>> {
    return this.send<T>('POST', path, body, repeatable);
  }
  put<T = any>(path: string, body: unknown): Promise<ApiResponse<T>> {
    return this.send<T>('PUT', path, body);
  }

  /** Upload raw bytes to a presigned S3 URL — NO auth header (the URL is the credential). */
  async putBytes(presignedUrl: string, bytes: Buffer): Promise<void> {
    requireHttps(presignedUrl);
    await withRetry(async () => {
      const res = await this.uploadClient.request('PUT', presignedUrl, Readable.from(bytes), {
        'Content-Type': 'application/octet-stream',
        'Content-Length': String(bytes.length),
      }).catch(namedFailure);
      const status = res.message.statusCode ?? 0;
      await readBytes(res); // drain
      if (status >= 300 && status < 400) {
        throw new UserError(
          `Maestro storage answered the upload with a redirect (HTTP ${status}); the Action does not follow one.`,
        );
      }
      if (status >= 400) {
        // 5xx/429/408 are retried by withRetry; other 4xx fail fast.
        throw new HttpError(status, '<presigned-s3-url>');
      }
    });
  }

  /** GET a signed URL and return the file (the bundle, the analysis result), undoing what storage says it compressed. */
  async getSignedBytes(signedUrl: string): Promise<Buffer> {
    requireHttps(signedUrl);
    return withRetry(async () => {
      const res = await this.client.get(signedUrl).catch(namedFailure);
      const status = res.message.statusCode ?? 0;
      const bytes = await readBytes(res);
      if (status >= 400) throw new HttpError(status, '<signed-url>');
      return res.message.headers['content-encoding'] === 'gzip' ? gunzipSync(bytes) : bytes;
    });
  }

  private send<T>(method: string, path: string, body?: unknown, repeatable = true): Promise<ApiResponse<T>> {
    return this.renewing(() =>
      withRetry(() => this.exchange<T>(method, path, body), { ...DEFAULT_RETRY, repeatable }));
  }

  /** Sends a call, and once more under a new session when the one it carried has expired. */
  private async renewing<T>(call: () => Promise<ApiResponse<T>>): Promise<ApiResponse<T>> {
    const res = await call();
    const renew = this.renew;
    if (res.statusCode !== 401 || !renew) return res;
    this.renew = null; // a 401 on the renewal itself is its answer
    try {
      await renew();
    } finally {
      this.renew = renew;
    }
    return call();
  }

  /** One request and its answer; a transient status throws, for the caller to retry. */
  private async exchange<T>(method: string, path: string, body?: unknown, status = false): Promise<ApiResponse<T>> {
    const data = body != null ? JSON.stringify(body) : '';
    const client = status ? this.statusClient : this.client;
    const res = await client.request(method, this.url(path), data, this.headers(body != null));
    const code = res.message.statusCode ?? 0;
    const text = await readText(res, status ? STATUS_IDLE_MS : undefined);
    if (code >= 500 || code === 429 || code === 408) {
      const said = parse<any>(text);
      throw new HttpError(code, path, messageOf(said), traceOf(said));
    }
    return { statusCode: code, body: parse<T>(text) };
  }

  private url(path: string): string {
    return `${this.baseUrl}${path}`;
  }

  private headers(hasBody: boolean): Record<string, string> {
    const h: Record<string, string> = { 'X-Maestro-Client': 'github-action' };
    if (this.token) h['Authorization'] = `Bearer ${this.token}`;
    if (hasBody) h['Content-Type'] = 'application/json';
    return h;
  }
}

/** Throw a friendly HttpError carrying ONLY the server's short `message` (never the raw body). */
export function expectOk(res: ApiResponse, path: string): void {
  if (res.statusCode >= 400) {
    // Pull the gateway's correlation/trace id (if any) so it reaches the CI log on EVERY failure —
    // not just billing ones. Guards the 27 Jul incident (a bare status code with no trace).
    const traceId = traceOf(res.body);
    // v7: a 402 subscription_inactive is a distinct, user-fixable billing state — surface the tenant
    // status + billing URL rather than a generic "HTTP 402". Every gated call (auth token exchange,
    // resolve-config, generate, ...) routes through expectOk, so this covers them all. Two wire shapes:
    // auth returns { code, status, billing_url } FLAT; job-manager wraps it under an APIResponse `data`.
    if (res.statusCode === 402) {
      const nested = res.body?.data;
      const gate =
        nested && typeof nested === 'object' && nested.code ? nested : res.body;
      if (gate?.code === 'subscription_inactive') {
        throw new SubscriptionInactiveError(gate, traceId);
      }
    }
    // job-manager nests the code under data; file-service sends it at the top level.
    if (res.statusCode === 403) {
      const code = res.body?.data?.code ?? res.body?.code;
      if (code === 'reader_read_only') {
        throw new ReaderKeyError(traceId);
      }
      if (code === 'key_scope') {
        throw new KeyScopeError(messageOf(res.body), traceId);
      }
    }
    throw new HttpError(res.statusCode, path, messageOf(res.body), traceId);
  }
}

function parse<T>(text: string): T {
  if (!text) return undefined as unknown as T;
  try {
    return JSON.parse(text) as T;
  } catch {
    return undefined as unknown as T;
  }
}

/**
 * Extract a short, safe human message from a parsed body — never the whole body. Reads `message`
 * first, then falls back to `error`: the context-service gateway puts its reason under `error`
 * (job-manager/auth use `message`), and without this fallback a gateway failure reached CI as a bare
 * status code with no reason — the exact 27 Jul incident.
 */
export function messageOf(body: any): string | undefined {
  const m =
    body && typeof body.message === 'string' && body.message
      ? body.message
      : body && typeof body.error === 'string' && body.error
        ? body.error
        : undefined;
  return m ? m.slice(0, 200) : undefined;
}

/**
 * Extract the gateway's correlation/trace id from an error body so the CI log can be matched to a
 * server-side trace. The gateway emits `traceId` + `correlationId` at the top level; tolerate an
 * APIResponse `data` wrapper and snake_case variants.
 */
export function traceOf(body: any): string | undefined {
  if (!body || typeof body !== 'object') return undefined;
  const t =
    body.traceId ??
    body.correlationId ??
    body.trace_id ??
    body.correlation_id ??
    body.data?.traceId ??
    body.data?.correlationId;
  return typeof t === 'string' && t ? t.slice(0, 120) : undefined;
}

/** Artifacts and bundles travel over https only. The URL is a credential, so the refusal never echoes it. */
export function requireHttps(signedUrl: string): void {
  let protocol: string;
  try {
    protocol = new URL(signedUrl).protocol;
  } catch {
    throw new UserError('Maestro returned a storage URL the Action cannot read.');
  }
  if (protocol !== 'https:') {
    throw new UserError(
      `Maestro returned a storage URL over ${protocol}//; the Action moves JARs and bundles over https only. ` +
        'Serve the install\'s presigned storage URLs over https (AWS_PRESIGN_ENDPOINT_URL on a private-cloud install).',
    );
  }
}

/**
 * A storage failure in words fit for the log. http-client refuses a redirect from https to http with advice the Action
 * cannot follow, and its timeout names the whole path, whose query is the credential.
 */
function namedFailure(err: unknown): never {
  if (err instanceof Error && err.message.startsWith(TIMEOUT_PREFIX)) {
    throw new Error(`${TIMEOUT_PREFIX}Maestro storage did not answer`);
  }
  if (err instanceof Error && /Redirect from HTTPS to HTTP/.test(err.message)) {
    throw new UserError('Maestro storage redirected the Action from https to http; it follows https only.');
  }
  throw err;
}
