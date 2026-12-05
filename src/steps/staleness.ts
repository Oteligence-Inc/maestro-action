import * as core from '@actions/core';
import { MaestroApi } from '../api';
import { Inputs, ResolvedConfig, ServiceStaleness } from '../types';
import { UserError } from '../util/errors';
import { envPath } from './resolveConfig';

/**
 * After the build, report which PEER services this run made stale. Each registration's current signature keeps the
 * job id of the analysis that last changed it, so this run's analysis made a peer stale when the peer's
 * `triggeredBy.jobId` is that analysis and the analysis also changed this run's own service. This is the only
 * staleness signal that reaches CI/CD-only users.
 *
 * Best-effort: a staleness read failure (e.g. the feature flag is off) is logged at debug
 * and never fails the build, unless `fail-on-warnings` is set and real peers were staled.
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

  // A peer's signature can change without this service changing (another service's registration, or another run's
  // analysis), so this run blames only when its own analysis changed its own service's signature. A service with no
  // signature to compare yet (absent, or unknown) is a first deploy, whose calls are all new.
  const own = services.find((s) => s.service === inputs.service);
  const changedOwn =
    own === undefined ||
    own.status === 'unknown' ||
    (own.status === 'stale' && own.triggeredBy?.jobId === analysisJobId);
  const stalePeers = changedOwn
    ? services
        .filter(
          (s) => s.status === 'stale' && s.service !== inputs.service && s.triggeredBy?.jobId === analysisJobId,
        )
        .map((s) => s.service)
    : [];

  if (stalePeers.length === 0) {
    core.info('No peer services were made stale by this run.');
    return;
  }

  const staled = `This run changed the cross-service graph and made these peer services stale: ${stalePeers.join(', ')}. `;
  const rerun = `re-run each one's CI (e.g. \`gh workflow run deploy.yml\`) to refresh its instrumentation.`;
  if (failOnWarnings) {
    // The check runs before registration, so this run leaves the JAR unregistered; the next run blames no peer.
    const msg = `${staled}This service's JAR was not registered: run this workflow again to register it, then ${rerun}`;
    core.warning(msg);
    throw new UserError(`fail-on-warnings: ${msg}`);
  }
  core.warning(`${staled}Once this service's JAR is registered, ${rerun}`);
}
