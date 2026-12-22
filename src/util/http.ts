import { HttpClient, HttpClientResponse } from '@actions/http-client';
import type { RequestOptions } from '@actions/http-client/lib/interfaces';

/** A client whose User-Agent is exactly this name: the library appends the workflow run's orchestration id to it. */
export function httpClient(name: string, options: RequestOptions): HttpClient {
  const client = new HttpClient(name, [], options);
  client.userAgent = name;
  return client;
}

/** The library's own socket timeout, which it stops watching once the answer's headers are in. */
const IDLE_MS = 180_000;

/**
 * The whole body of an answer. Rejects when the connection breaks or goes quiet part way: the library's readBody never
 * settles then, and node ends a step that waits on nothing with exit code 0.
 */
export function readBytes(res: HttpClientResponse, idleMs = IDLE_MS): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    const lost = (why: string) => () => reject(Object.assign(new Error(why), { code: 'ECONNRESET' }));
    const quiet = lost('The answer stopped before it was complete');
    let idle = setTimeout(quiet, idleMs);
    res.message.on('data', (c: Buffer) => {
      clearTimeout(idle);
      idle = setTimeout(quiet, idleMs);
      chunks.push(Buffer.from(c));
    });
    res.message.on('end', () => resolve(Buffer.concat(chunks)));
    res.message.on('error', reject);
    res.message.on('close', () => {
      clearTimeout(idle);
      lost('The connection closed before the answer was complete')();
    });
  });
}

export async function readText(res: HttpClientResponse, idleMs?: number): Promise<string> {
  return (await readBytes(res, idleMs)).toString('utf8');
}
