import * as core from '@actions/core';
import { MaestroApi, expectOk } from '../api';
import { Inputs, Session } from '../types';
import { UserError } from '../util/errors';

/**
 * [1] Exchange the long-lived API key for a short-lived JWT.
 * POST /api/auth/cli/token with `Authorization: Bearer ak_<api-key>` → { token, ... }, plus `orgId` when the
 * `org-id` input names the organization. The JWT is then used as the Bearer for every later call.
 */
export async function auth(api: MaestroApi, inputs: Inputs): Promise<Session> {
  api.setToken(inputs.apiKey); // the cli/token endpoint authenticates the ak_ key as Bearer
  const query = inputs.orgId ? `?orgId=${encodeURIComponent(inputs.orgId)}` : '';
  const res = await api.post<ExchangeResponse>(`/api/auth/cli/token${query}`, {}, true);
  const refusal = typeof res.body?.message === 'string' ? res.body.message : '';
  if (res.body?.code === 'org_required') {
    throw new UserError(`${refusal}. Set the "org-id" input to the id of the organization to act for.`);
  }
  if (res.statusCode === 403 && refusal) {
    throw new UserError(`Maestro refused this API key: ${refusal}.`);
  }
  // A key whose owner's account is gone is refused with its own reason; any other 401 is the key itself.
  if (res.statusCode === 401 && res.body?.code === 'key_owner_gone' && refusal) {
    throw new UserError(`${refusal} Then update the MAESTRO_API_KEY GitHub Secret.`);
  }
  if (res.statusCode === 401 || res.statusCode === 403) {
    throw new UserError(`Maestro API key is invalid or has been revoked. ${NEW_KEY}`);
  }
  expectOk(res, '/api/auth/cli/token');
  const token = res.body?.token;
  if (!token) throw new UserError('Auth succeeded but no session token was returned by Maestro.');
  api.setToken(token);
  // The session outlives most runs, not all: two long waits can pass its hour.
  api.renewWith(() => auth(api, inputs));
  core.setSecret(token); // the JWT is also a credential — mask it
  core.info(`Authenticated with Maestro${scopeClause(res.body)}.`);
  return { token };
}

const NEW_KEY =
  "Create a new key on the CI/CD step of the project's instrumentation, or under Manage Account > API Keys, and " +
  'update the MAESTRO_API_KEY GitHub Secret.';

interface ExchangeResponse {
  token?: string;
  code?: string;
  message?: string;
  scopeKind?: string;
  scopeProjectUid?: string;
  scopeEnvName?: string;
}

/** What the key may act on, so a later key_scope refusal reads against it. */
function scopeClause(body: ExchangeResponse | undefined): string {
  if (body?.scopeKind === 'environment' && body.scopeProjectUid && body.scopeEnvName) {
    return `; this key works only for environment ${body.scopeEnvName} of project ${body.scopeProjectUid}`;
  }
  if (body?.scopeKind === 'project' && body.scopeProjectUid) {
    return `; this key works only for project ${body.scopeProjectUid}`;
  }
  return '';
}
