import { HttpClient } from '@actions/http-client';
import type { RequestOptions } from '@actions/http-client/lib/interfaces';

/** A client whose User-Agent is exactly this name: the library appends the workflow run's orchestration id to it. */
export function httpClient(name: string, options: RequestOptions): HttpClient {
  const client = new HttpClient(name, [], options);
  client.userAgent = name;
  return client;
}
