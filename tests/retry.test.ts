import { withRetry, isTransient } from '../src/util/retry';
import { HttpError, UserError } from '../src/util/errors';

const noSleep = () => Promise.resolve();

describe('withRetry', () => {
  it('retries transient 5xx then succeeds', async () => {
    let calls = 0;
    const result = await withRetry(
      async () => {
        calls++;
        if (calls < 3) throw new HttpError(503, '/x');
        return 'ok';
      },
      { attempts: 3, baseMs: 1, maxMs: 1, sleep: noSleep },
    );
    expect(result).toBe('ok');
    expect(calls).toBe(3);
  });

  it('does NOT retry a 4xx and rethrows immediately', async () => {
    let calls = 0;
    await expect(
      withRetry(
        async () => {
          calls++;
          throw new HttpError(404, '/x');
        },
        { attempts: 3, baseMs: 1, maxMs: 1, sleep: noSleep },
      ),
    ).rejects.toBeInstanceOf(HttpError);
    expect(calls).toBe(1);
  });

  it('gives up after the configured attempts on persistent 5xx', async () => {
    let calls = 0;
    await expect(
      withRetry(
        async () => {
          calls++;
          throw new HttpError(500, '/x');
        },
        { attempts: 2, baseMs: 1, maxMs: 1, sleep: noSleep },
      ),
    ).rejects.toBeInstanceOf(HttpError);
    expect(calls).toBe(2);
  });

  it('does not retry non-HTTP errors', async () => {
    let calls = 0;
    await expect(
      withRetry(
        async () => {
          calls++;
          throw new UserError('nope');
        },
        { attempts: 3, baseMs: 1, maxMs: 1, sleep: noSleep },
      ),
    ).rejects.toBeInstanceOf(UserError);
    expect(calls).toBe(1);
  });
});

describe('withRetry on a connection that failed', () => {
  const failing = (e: unknown, repeatable?: boolean) => {
    let calls = 0;
    const done = withRetry(
      async () => {
        calls++;
        if (calls < 3) throw e;
        return 'ok';
      },
      { attempts: 3, baseMs: 1, maxMs: 1, sleep: noSleep, repeatable },
    );
    return done.then(() => calls, () => calls);
  };
  const coded = (code: string) => Object.assign(new Error(code), { code });

  it.each(['ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN', 'EHOSTUNREACH', 'ENETUNREACH'])(
    'sends again after %s, which reached no server, whatever the request',
    async (code) => {
      expect(await failing(coded(code))).toBe(3);
      expect(await failing(coded(code), false)).toBe(3);
    },
  );

  it.each([
    ['ECONNRESET', coded('ECONNRESET')],
    ['ETIMEDOUT', coded('ETIMEDOUT')],
    ['EPIPE', coded('EPIPE')],
    ['ECONNABORTED', coded('ECONNABORTED')],
    ["the client's own timeout", new Error('Request timeout: /api/x')],
    ["the gateway's word that no answer came (504)", new HttpError(504, '/api/x')],
  ])('after %s sends again only what may be sent twice', async (_name, e) => {
    expect(await failing(e)).toBe(3);
    expect(await failing(e, false)).toBe(1);
  });

  it.each([
    ['timed out while connecting', Object.assign(new Error('connect ETIMEDOUT 10.0.0.1:443'), { code: 'ETIMEDOUT', syscall: 'connect' })],
    ['failed on every address', Object.assign(new Error(''), { code: 'ETIMEDOUT', errors: [coded('ETIMEDOUT'), coded('ECONNREFUSED')] })],
    ['got no tunnel from the proxy', Object.assign(new Error('tunneling socket could not be established, cause=refused'), { code: 'ECONNRESET' })],
    ['broke before TLS was up', Object.assign(new Error('Client network socket disconnected before secure TLS connection was established'), { code: 'ECONNRESET' })],
  ])('sends any request again when the connection %s', async (_name, e) => {
    expect(await failing(e, false)).toBe(3);
  });

  it('sends any request again after a 503, which reached no service', async () => {
    expect(await failing(new HttpError(503, '/api/x'), false)).toBe(3);
  });

  it('never sends again for a certificate that is not trusted', async () => {
    expect(await failing(coded('DEPTH_ZERO_SELF_SIGNED_CERT'))).toBe(1);
  });
});

describe('isTransient', () => {
  it('classifies 5xx/429/408 as transient and 4xx as not', () => {
    expect(isTransient(new HttpError(500, '/'))).toBe(true);
    expect(isTransient(new HttpError(429, '/'))).toBe(true);
    expect(isTransient(new HttpError(408, '/'))).toBe(true);
    expect(isTransient(new HttpError(404, '/'))).toBe(false);
    expect(isTransient(new Error('boom'))).toBe(false);
  });
});
