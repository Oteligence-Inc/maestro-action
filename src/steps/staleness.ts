import * as core from '@actions/core';
import { MaestroApi } from '../api';
import { Inputs, ResolvedConfig, ServiceStaleness } from '../types';
import { UserError } from '../util/errors';
import { envPath } from './resolveConfig';

/**
 * After the build, report which PEER services this run made stale. The analysis stamps each registration's current
 * signature and keeps the job id of the analysis that last changed it, so a peer is "made stale by this run" when its
 * staleness `triggeredBy.jobId` equals our analysis job id. This is the only staleness signal that reaches
 * CI/CD-only users.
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

  // The peers read at their registered JARs, so an analysis also sees a peer's own change that no earlier analysis
  // saw. A run whose own service's calls did not change (its signature fresh, or changed by another analysis) made
  // no peer stale.
  const own = services.find((s) => s.service === inputs.service);
  const ownUnchanged =
    own !== undefined &&
    (own.status === 'fresh' || (own.status === 'stale' && own.triggeredBy?.jobId !== analysisJobId));
  const stalePeers = ownUnchanged
    ? []
    : services
        .filter((s) => s.status === 'stale' && s.service !== inputs.service && s.triggeredBy?.jobId === analysisJobId)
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
