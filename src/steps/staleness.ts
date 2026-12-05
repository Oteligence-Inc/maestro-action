import * as core from '@actions/core';
import { MaestroApi } from '../api';
import { Inputs, ResolvedConfig, ServiceStaleness } from '../types';
import { UserError } from '../util/errors';
import { envPath } from './resolveConfig';

/**
 * After the build, report which PEER services this run made stale. The analysis stamps each registration's current
 * signature and keeps the job id of the analysis that last changed it, so a peer is "made stale by this run" when its
 * staleness `triggeredBy.jobId` equals the one this run's own service is stale by. This is the only staleness signal
 * that reaches CI/CD-only users.
 *
 * Best-effort: a staleness read failure (e.g. the feature flag is off) is logged at debug
 * and never fails the build — unless `fail-on-warnings` is set and real peers were staled.
 */
export async function warnStalePeers(
  api: MaestroApi,
  inputs: Inputs,
  cfg: ResolvedConfig,
  analysisJobId: string,
  failOnWarnings: boolean,
): Promise<void> {
  let services: ServiceStaleness[] = [];
  try {
    const res = await api.get<{ data?: { services?: ServiceStaleness[] } }>(
      `${envPath(cfg.projectUid, inputs.environment)}/staleness`,
    );
    if (res.statusCode >= 400) {
      core.debug(`Staleness check skipped (HTTP ${res.statusCode}).`);
      return;
    }
    services = res.body?.data?.services ?? [];
  } catch (e) {
    core.debug(`Staleness check failed (non-fatal): ${(e as Error).message}`);
    return;
  }

  // The service this run builds stays stale until its JAR registers, and each signature keeps the job id of the
  // analysis that last changed it. So the peers made stale with this service share its job id, also on a re-run of a
  // run that stopped before registering, whose analysis changes nothing further. A fresh service means the calls
  // around it did not change, so no peer was made stale with it.
  const own = services.find((s) => s.service === inputs.service);
  const changedBy =
    own === undefined || own.status === 'unknown'
      ? analysisJobId
      : own.status === 'stale'
        ? (own.triggeredBy?.jobId ?? analysisJobId)
        : undefined;
  const stalePeers =
    changedBy === undefined
      ? []
      : services
          .filter((s) => s.status === 'stale' && s.service !== inputs.service && s.triggeredBy?.jobId === changedBy)
          .map((s) => s.service);

  if (stalePeers.length === 0) {
    core.info('No peer services were made stale by this run.');
    return;
  }

  const msg =
    `This run changed the cross-service graph and made these peer services stale: ${stalePeers.join(', ')}. ` +
    `Re-run each one's CI (e.g. \`gh workflow run deploy.yml\`) to refresh its instrumentation.`;
  core.warning(msg);
  if (failOnWarnings) {
    throw new UserError(`fail-on-warnings: ${msg}`);
  }
}
