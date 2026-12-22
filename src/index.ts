import * as core from '@actions/core';
import { parseInputs } from './inputs';
import { MaestroApi } from './api';
import { auth } from './steps/auth';
import { resolveLockedConfig } from './steps/resolveConfig';
import { uploadJar } from './steps/upload';
import { submitAnalysis, submitBuild, buildProfileFromLocked } from './steps/submitJob';
import { pollJob } from './steps/poll';
import { downloadArtifacts } from './steps/download';
import { verifyBuild } from './steps/verify';
import { readAnalysisOfUpload } from './steps/analysisService';
import { registerJarForEnv } from './steps/register';
import { warnStalePeers } from './steps/staleness';
import { reportDrift, reportNewSensitive } from './steps/drift';
import { syncDriftIssue } from './steps/driftIssue';
import { reportReleaseNote } from './steps/releaseNote';
import { reportDeployRun } from './steps/reportDeployRun';
import { logPolicyCheck } from './steps/ciCheck';
import { checkOnly } from './steps/checkOnly';
import { reportDeploy } from './steps/reportDeploy';
import { formatError, RemovedServiceError, SubscriptionInactiveError } from './util/errors';
import { Inputs } from './types';

/**
 * Maestro CI/CD GitHub Action — orchestrates the Step-6 9-step flow:
 * auth → resolve locked config → upload → analyse → build → download → register,
 * then emits a core.warning for any peer services this run made stale.
 *
 * Once the project is resolved, the run is reported to Maestro's CI run history
 * (in_progress at start, completed+conclusion at the end) — best-effort, never fatal. A run the
 * job stops before it completes is closed by the post step (src/post.ts).
 */
export async function run(): Promise<void> {
  let inputs: Inputs;
  try {
    inputs = parseInputs();
  } catch (err) {
    core.setFailed(formatError(err));
    return;
  }
  core.info(
    inputs.reportDeploy
      ? `Maestro: deploy report of build ${inputs.buildJobId} to ${inputs.project || inputs.projectId} @ ${inputs.environment}`
      : `Maestro: ${inputs.project || inputs.projectId}/${inputs.service} @ ${inputs.environment}`,
  );
  const api = new MaestroApi(inputs.apiUrl);
  let projectUid: string | undefined;

  try {
    await auth(api, inputs); // [1]
    if (inputs.checkOnly) {
      await checkOnly(api, inputs, workspace());
      return;
    }
    if (inputs.reportDeploy) {
      await reportDeploy(api, inputs);
      return;
    }
    const cfg = await resolveLockedConfig(api, inputs); // [2]
    projectUid = cfg.projectUid;

    // [2b] Early removed-service guard: if this service isn't in the env's locked config it was removed
    // from the project. Detect it HERE — before upload/analyse/build — so a removed service never re-runs
    // the pipeline, re-registers, or re-bills. Only trip when registeredJars is populated (a lock exists)
    // and the service is genuinely absent.
    const registered = cfg.locked.registeredJars;
    if (registered && Object.keys(registered).length > 0 && !(inputs.service in registered)) {
      throw new RemovedServiceError(inputs.service, inputs.environment, Object.keys(registered));
    }

    await reportDeployRun(api, inputs, projectUid, 'in_progress', null); // CI run: start

    // [2c] Before the upload, so a build the environment's log policy refuses costs no analysis.
    const root = workspace();
    const ciCheck = await logPolicyCheck(api, projectUid, inputs.environment, inputs.service, root, cfg.lockedVersionUid, {
      validate: inputs.collectorValidate, image: inputs.collectorImage, results: new Map(),
    });

    const upload = await uploadJar(api, inputs, cfg); // [3-5]

    const analysisJobId = await submitAnalysis(api, cfg, upload); // [6a]
    await pollJob(api, analysisJobId, { timeoutSeconds: inputs.timeoutSeconds }); // [7a]

    const analysis = await readAnalysisOfUpload(api, analysisJobId, upload.artifactUid);
    for (const notice of analysis.notices) {
      core.warning(`The analysis left part of ${inputs.service} out: ${notice}`);
    }
    for (const warning of analysis.warnings) {
      core.warning(`Before you deploy ${inputs.service}: ${warning}`);
    }
    const analysisNames = analysis.names;

    const profile = buildProfileFromLocked(cfg.locked);
    const build = await submitBuild(api, cfg, upload, analysisJobId, profile, inputs.service, ciCheck); // [6b]
    const buildJobId = build.jobId;
    // Before the build runs, so a build that fails still says how its inputs drifted from the lock.
    reportDrift(build.drift, analysisNames);
    reportNewSensitive(build.drift, analysisNames);
    reportReleaseNote(build.releaseNote);
    await pollJob(api, buildJobId, { timeoutSeconds: inputs.timeoutSeconds }); // [7b]
    const paths = await downloadArtifacts(api, buildJobId, inputs.service, analysisNames); // [8]
    // [8b] Every downloaded file against the record of the build's inputs, before anything registers or deploys it.
    const verified = await verifyBuild({
      ...paths,
      uploadSha: upload.sha,
      serviceKey: analysisNames[0],
      signingKey: inputs.signingKey,
      lockedVersionUid: cfg.lockedVersionUid,
    });
    core.info(`Verified the build's files against its record (${verified.record}).`);
    core.info(SIGNATURE_LINES[verified.signature]);
    // Before registering, so a run that fail-on-warnings stops leaves the environment's JAR as it was.
    await warnStalePeers(api, inputs, cfg, analysisJobId, inputs.failOnWarnings);
    await registerJarForEnv(api, inputs, cfg, upload, buildJobId, analysisNames); // [9]
    // Once the build is the environment's: the issue says what its registered JAR drifts by.
    if (inputs.driftIssue) {
      await syncDriftIssue(build.drift, {
        token: inputs.githubToken, allowPublic: inputs.driftIssuePublic, projectUid: cfg.projectUid,
        environment: inputs.environment, service: inputs.service, ownNames: analysisNames, buildJobId, env: process.env,
      });
    }

    core.setOutput('extension-dir', paths.extensionDir);
    core.setOutput('config-path', paths.configPath);
    core.setOutput('collector-config-path', paths.collectorConfigPath);
    core.setOutput('locked-version', String(cfg.locked.version));
    core.setOutput('jar-sha', upload.sha);
    core.setOutput('job-id', buildJobId);
    core.setOutput('build-record', verified.record);
    core.setOutput('build-signature', verified.signature);
    core.setOutput('generated', 'true');

    await reportDeployRun(api, inputs, projectUid, 'completed', 'success'); // CI run: done
    core.info('Maestro instrumentation complete.');
  } catch (err) {
    // Graceful degradation (opt-in): the service was removed from the project (not in the env's locked
    // config). With skip-on-removed-service set, DON'T fail — skip generation and let the pipeline
    // continue (deploy runs without a newly generated extension) rather than breaking CI for a service
    // that no longer exists. Default off: a removed/typo'd service hard-fails with the clear message.
    if (err instanceof RemovedServiceError && inputs.skipOnRemovedService) {
      core.warning(
        `Skipping instrumentation — ${formatError(err)} (skip-on-removed-service is set). ` +
          'The pipeline will continue WITHOUT a newly generated extension JAR.',
      );
      core.setOutput('generated', 'false');
      core.setOutput('extension-dir', '');
      core.setOutput('config-path', '');
      core.setOutput('collector-config-path', '');
      core.setOutput('build-record', '');
      core.setOutput('build-signature', '');
      await reportDeployRun(api, inputs, projectUid, 'completed', 'success');
      return; // exit 0 — removed service is not a failure when opted in
    }
    // Graceful degradation (opt-in): when the subscription is inactive (402 subscription_inactive)
    // and skip-generate-on-inactive is set, DON'T fail the step — skip extension-JAR generation and
    // let the pipeline continue so the deploy still runs (just without a newly generated extension).
    // The generated=false output lets the workflow omit the OTel layer. Only a genuine 402 reaches
    // here; any other error still fails the step.
    if (err instanceof SubscriptionInactiveError && inputs.skipGenerateOnInactive) {
      core.warning(
        "Your organization's Maestro trial has ended or its plan is inactive: skipping extension-JAR generation. The pipeline will " +
          'continue and deploy WITHOUT a newly generated extension JAR. ' +
          formatError(err),
      );
      core.setOutput('generated', 'false');
      // Clear the extension outputs so the workflow's assemble/bake step can gate on `generated`.
      core.setOutput('extension-dir', '');
      core.setOutput('config-path', '');
      core.setOutput('collector-config-path', '');
      core.setOutput('build-record', '');
      core.setOutput('build-signature', '');
      // Telemetry only (never fatal); records that this run reached completion in a degraded mode.
      await reportDeployRun(api, inputs, projectUid, 'completed', 'success');
      return; // exit 0 — the step succeeds; deploy is not blocked
    }
    await reportDeployRun(api, inputs, projectUid, 'completed', 'failure'); // CI run: failed (best-effort)
    core.setFailed(formatError(err));
  }
}

/** The repository the workflow checked out. */
function workspace(): string {
  return process.env.GITHUB_WORKSPACE || process.cwd();
}

const SIGNATURE_LINES = {
  verified: "Verified the build's signature with signing-public-key.",
  'not-checked': 'The build is signed, but signing-public-key is not set, so its signature was not checked.',
  unsigned: 'The build is unsigned: the Maestro platform that built it holds no signing key.',
} as const;

/** Runs the step, and fails it when node ends before it does: with nothing left to wait on, node exits 0. */
export function finishing(step: () => Promise<void>): Promise<void> {
  let done = false;
  process.on('exit', () => {
    if (!done) core.setFailed('The Maestro step stopped before it finished; run it again.');
  });
  return step().finally(() => {
    done = true;
  });
}

// Only auto-run outside the test harness.
if (require.main === module) {
  void finishing(run);
}
