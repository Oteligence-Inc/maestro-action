import * as http from 'http';
import { AddressInfo } from 'net';
import { gzipSync } from 'zlib';
import { HttpClient } from '@actions/http-client';
import nock from 'nock';
jest.mock('@actions/core');
import { MaestroApi, requireHttps } from '../src/api';
import { UserError } from '../src/util/errors';

const SIGNED = 'X-Amz-Signature=s3cr3tsig';

beforeAll(() => nock.disableNetConnect());
afterAll(() => nock.enableNetConnect());
afterEach(() => nock.cleanAll());

async function rejection(call: () => Promise<unknown>): Promise<unknown> {
  return call().then(
    () => undefined,
    (e: unknown) => e,
  );
}

describe('signed storage URLs travel over https only', () => {
  it('refuses any other scheme by name, without echoing the URL, and makes no request', async () => {
    const api = new MaestroApi('https://api.oteligence.com');
    for (const scheme of ['http', 'ftp']) {
      const url = `${scheme}://minio.local:9000/b/k?${SIGNED}`;
      for (const call of [() => api.putBytes(url, Buffer.from('jar')), () => api.getSignedBytes(url)]) {
        const err = await rejection(call);
        expect(err).toBeInstanceOf(UserError);
        expect((err as Error).message).toContain(`storage URL over ${scheme}://; `);
        expect((err as Error).message).not.toMatch(/s3cr3tsig|minio\.local/);
      }
    }
  });

  it('reads an https signed URL', async () => {
    nock('https://bucket.s3.amazonaws.com').get('/b/k').query(true).reply(200, 'bundle');
    const api = new MaestroApi('https://api.oteligence.com');
    const body = await api.getSignedBytes(`https://bucket.s3.amazonaws.com/b/k?${SIGNED}`);
    expect(body.toString()).toBe('bundle');
  });

  it('undoes the compression storage names, and leaves a .gz file nobody names as it is', async () => {
    const packed = gzipSync('{"services":[]}');
    const store = nock('https://bucket.s3.amazonaws.com').get('/b/k').query(true);
    store.reply(200, packed, { 'Content-Encoding': 'gzip' });
    nock('https://bucket.s3.amazonaws.com').get('/b/raw.gz').query(true).reply(200, packed);
    const api = new MaestroApi('https://api.oteligence.com');
    expect((await api.getSignedBytes(`https://bucket.s3.amazonaws.com/b/k?${SIGNED}`)).toString()).toBe('{"services":[]}');
    expect(await api.getSignedBytes(`https://bucket.s3.amazonaws.com/b/raw.gz?${SIGNED}`)).toEqual(packed);
  });

  it('names a redirect from https to http, and never follows it', async () => {
    nock('https://bucket.s3.amazonaws.com')
      .get('/b/k')
      .query(true)
      .reply(307, '', { Location: 'http://evil.local/k' });
    const api = new MaestroApi('https://api.oteligence.com');
    const err = await rejection(() => api.getSignedBytes(`https://bucket.s3.amazonaws.com/b/k?${SIGNED}`));
    expect(err).toBeInstanceOf(UserError);
    expect((err as Error).message).toMatch(/redirected the Action from https to http/);
  });

  it('refuses an upload answered with a redirect, to any scheme, and never sends it again', async () => {
    for (const location of ['http://evil.local/k', 'https://bucket.s3.eu-west-1.amazonaws.com/b/k']) {
      const scope = nock('https://bucket.s3.amazonaws.com')
        .put('/b/k')
        .query(true)
        .reply(307, '', { Location: location });
      const api = new MaestroApi('https://api.oteligence.com');
      const url = `https://bucket.s3.amazonaws.com/b/k?${SIGNED}`;
      const err = await rejection(() => api.putBytes(url, Buffer.from('jar')));
      expect(err).toBeInstanceOf(UserError);
      expect((err as Error).message).toMatch(/answered the upload with a redirect \(HTTP 307\)/);
      expect(scope.isDone()).toBe(true);
    }
  });

  it('uploads to an https signed URL', async () => {
    const scope = nock('https://bucket.s3.amazonaws.com').put('/b/k', 'jar').query(true).reply(200);
    const api = new MaestroApi('https://api.oteligence.com');
    await api.putBytes(`https://bucket.s3.amazonaws.com/b/k?${SIGNED}`, Buffer.from('jar'));
    expect(scope.isDone()).toBe(true);
  });

  it('refuses a URL that does not parse', () => {
    expect(() => requireHttps('not a url')).toThrow(/cannot read/);
  });
});

it("names itself and nothing of the workflow's run", async () => {
  const before = process.env.ACTIONS_ORCHESTRATION_ID;
  process.env.ACTIONS_ORCHESTRATION_ID = 'run-7.deploy.__default';
  try {
    const seen: unknown[] = [];
    nock('https://api.oteligence.com').get('/x').reply(function () {
      seen.push(this.req.headers['user-agent']);
      return [200, '{}'];
    });
    await new MaestroApi('https://api.oteligence.com').get('/x');
    expect(seen.flat()).toEqual(['maestro-action/0.1']);
  } finally {
    if (before === undefined) delete process.env.ACTIONS_ORCHESTRATION_ID;
    else process.env.ACTIONS_ORCHESTRATION_ID = before;
  }
});

describe('a connection that breaks', () => {
  const BASE = 'https://api.oteligence.com';
  const reset = Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' });
  afterEach(() => nock.cleanAll());

  it('repeats a GET, and never a POST the server may have acted on', async () => {
    nock(BASE).get('/a').replyWithError(reset);
    nock(BASE).get('/a').reply(200, { ok: true });
    expect((await new MaestroApi(BASE).get('/a')).body).toEqual({ ok: true });

    nock(BASE).post('/a').replyWithError(reset);
    const again = nock(BASE).post('/a').reply(200, {});
    await expect(new MaestroApi(BASE).post('/a', {})).rejects.toThrow('socket hang up');
    expect(again.isDone()).toBe(false);
  });

  it('repeats a POST whose answer never reached the gateway only when doing it twice does no harm', async () => {
    const message = 'Job Manager stopped before it answered. It may still finish: check before you try again.';
    nock(BASE).post('/a').reply(504, { message });
    const again = nock(BASE).post('/a').reply(200, { ok: true });
    await expect(new MaestroApi(BASE).post('/a', {})).rejects.toMatchObject({ status: 504, serverMessage: message });
    expect(again.isDone()).toBe(false);

    nock.cleanAll();
    nock(BASE).post('/a').reply(504, { message });
    nock(BASE).post('/a').reply(200, { ok: true });
    expect((await new MaestroApi(BASE).post('/a', {}, true)).body).toEqual({ ok: true });
  });

  it('keeps the trace id of a server error, so the log can be matched to it', async () => {
    nock(BASE).post('/a').reply(504, { error: 'Job Manager stopped before it answered.', traceId: 'abc123' });
    await expect(new MaestroApi(BASE).post('/a', {})).rejects.toThrow('stopped before it answered. [trace: abc123]');
  });
});

describe('an answer that is cut off', () => {
  /** A server that answers part of a body and drops the connection for the first `cuts` requests. */
  async function withServer(cuts: number, run: (base: string, seen: string[]) => Promise<void>): Promise<void> {
    const seen: string[] = [];
    const server = http.createServer((req, res) => {
      seen.push(req.method ?? '');
      if (seen.length > cuts) return void res.end('{"ok":true}');
      res.writeHead(200, { 'content-length': '100' });
      res.write('{"ok"');
      setTimeout(() => res.destroy(), 20);
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    nock.enableNetConnect('127.0.0.1');
    try {
      await run(`http://127.0.0.1:${(server.address() as AddressInfo).port}`, seen);
    } finally {
      nock.disableNetConnect();
      await new Promise((r) => server.close(r));
    }
  }

  it('is asked for again, where the library would wait for its end for ever', async () => {
    await withServer(1, async (base, seen) => {
      expect((await new MaestroApi(base).get('/a')).body).toEqual({ ok: true });
      expect(seen).toEqual(['GET', 'GET']);
    });
  });

  it('fails a POST, which the server has acted on', async () => {
    await withServer(9, async (base, seen) => {
      await expect(new MaestroApi(base).post('/a', {})).rejects.toMatchObject({ code: 'ECONNRESET' });
      expect(seen).toEqual(['POST']);
    });
  });
});

describe('a session that expires', () => {
  const BASE = 'https://api.oteligence.com';
  const asked = (token: string, status: number) =>
    nock(BASE, { reqheaders: { authorization: `Bearer ${token}` } }).post('/a').reply(status, { status });

  it('is renewed once, and the call it refused is sent again', async () => {
    const api = new MaestroApi(BASE);
    api.setToken('old');
    const renew = jest.fn(async () => api.setToken('new'));
    api.renewWith(renew);
    asked('old', 401);
    asked('new', 200);
    expect((await api.post('/a', {})).statusCode).toBe(200);
    asked('new', 401);
    asked('new', 401);
    expect((await api.post('/a', {})).statusCode).toBe(401);
    expect(renew).toHaveBeenCalledTimes(2);
  });

  it('a renewal that is itself refused is its own answer, never renewed', async () => {
    const api = new MaestroApi(BASE);
    api.setToken('old');
    let calls = 0;
    api.renewWith(async () => {
      calls++;
      asked('old', 401);
      expect((await api.post('/a', {})).statusCode).toBe(401);
      throw new UserError('revoked');
    });
    asked('old', 401);
    await expect(api.post('/a', {})).rejects.toThrow('revoked');
    expect(calls).toBe(1);
  });
});

it('a storage timeout never prints the signed URL', async () => {
  const api = new MaestroApi('https://api.oteligence.com');
  const url = `https://bucket.s3.amazonaws.com/b/k?${SIGNED}`;
  const timeout = new Error(`Request timeout: /b/k?${SIGNED}`);
  const put = jest.spyOn(HttpClient.prototype, 'request').mockRejectedValue(timeout);
  const get = jest.spyOn(HttpClient.prototype, 'get').mockRejectedValue(timeout);
  const noWait = jest.spyOn(global, 'setTimeout').mockImplementation(((f: () => void) => void f()) as never);
  try {
    for (const call of [() => api.putBytes(url, Buffer.from('jar')), () => api.getSignedBytes(url)]) {
      expect(((await rejection(call)) as Error).message).toBe('Request timeout: Maestro storage did not answer');
    }
    expect([put.mock.calls.length, get.mock.calls.length]).toEqual([3, 3]);
  } finally {
    [put, get, noWait].forEach((m) => m.mockRestore());
  }
});
