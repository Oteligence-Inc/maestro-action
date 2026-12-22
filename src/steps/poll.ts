import * as core from '@actions/core';
import { ApiResponse, MaestroApi, expectOk } from '../api';
import { JobFailed, JobTimeout } from '../util/errors';
import { connectionLost, isTransient, neverSent } from '../util/retry';

const TERMINAL = new Set(['COMPLETED', 'FAILED', 'NO_ASSET']);

export interface PollOpts {
  timeoutSeconds: number;
  initialWaitMs?: number;
  intervalMs?: number;
  sleep?: (ms: number) => Promise<void>;
}

/** Status reads that may fail in a row, each after its own retries: the job runs on without them. */
export const MAX_POLL_FAILURES = 5;

interface JobStatus {
  data?: { status?: string; customerReason?: string | null };
  status?: string;
}

const defaultSleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/**
 * [7] Poll GET /jobs/{id}/status until terminal. Logs only on status change.
 * COMPLETED → returns; FAILED/NO_ASSET → JobFailed; exhausted → JobTimeout.
 * A read that Maestro or the network failed is asked again, up to {@link MAX_POLL_FAILURES} in a row.
 */
export async function pollJob(api: MaestroApi, jobId: string, opts: PollOpts): Promise<string> {
  const sleep = opts.sleep ?? defaultSleep;
  const initialWaitMs = opts.initialWaitMs ?? 2000;
  const intervalMs = opts.intervalMs ?? 3000;
  const maxAttempts = Math.max(1, Math.floor((opts.timeoutSeconds * 1000) / intervalMs));

  await sleep(initialWaitMs);
  let lastStatus = '';
  let failures = 0;
  for (let i = 0; i < maxAttempts; i++) {
    let res: ApiResponse<JobStatus>;
    try {
      res = await api.get<JobStatus>(`/api/job-manager/jobs/${encodeURIComponent(jobId)}/status`);
      expectOk(res, `/jobs/${jobId}/status`);
      failures = 0;
    } catch (e) {
      if (!(isTransient(e) || neverSent(e) || connectionLost(e)) || ++failures > MAX_POLL_FAILURES) throw e;
      core.info(`Job ${jobId}: its status could not be read (${(e as Error).message}); asking again.`);
      await sleep(intervalMs);
      continue;
    }
    const status = (res.body?.data?.status as string) || '';
    if (status && status !== lastStatus) {
      core.info(`Job ${jobId}: ${status}`);
      lastStatus = status;
    }
    if (TERMINAL.has(status)) {
      if (status === 'COMPLETED') return status;
      throw new JobFailed(jobId, status, res.body?.data?.customerReason);
    }
    await sleep(intervalMs);
  }
  throw new JobTimeout(jobId, opts.timeoutSeconds);
}
