import * as core from '@actions/core';
import { ApiResponse, MaestroApi, expectOk } from '../api';
import { formatError, JobFailed, JobTimeout } from '../util/errors';
import { connectionLost, isTransient, neverSent } from '../util/retry';
import { printable } from './ciCheck';

const TERMINAL = new Set(['COMPLETED', 'FAILED', 'NO_ASSET']);

export interface PollOpts {
  timeoutSeconds: number;
  initialWaitMs?: number;
  intervalMs?: number;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
}

interface JobStatus {
  data?: { status?: string; customerReason?: string | null };
  status?: string;
}

const defaultSleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/**
 * [7] Poll GET /jobs/{id}/status until terminal. Logs only on status change.
 * COMPLETED → returns; FAILED/NO_ASSET → JobFailed; exhausted → JobTimeout.
 * A read that Maestro or the network failed is asked again until the time is up, for the job runs on without the
 * Action; when the last read failed too, that failure is what is reported.
 */
export async function pollJob(api: MaestroApi, jobId: string, opts: PollOpts): Promise<string> {
  const sleep = opts.sleep ?? defaultSleep;
  const now = opts.now ?? Date.now;
  const intervalMs = opts.intervalMs ?? 3000;

  await sleep(opts.initialWaitMs ?? 2000);
  const deadline = now() + opts.timeoutSeconds * 1000;
  let lastStatus = '';
  let unread: unknown = null;
  do {
    let res: ApiResponse<JobStatus>;
    try {
      res = await api.getOnce<JobStatus>(`/api/job-manager/jobs/${encodeURIComponent(jobId)}/status`);
      expectOk(res, `/jobs/${jobId}/status`);
      unread = null;
    } catch (e) {
      if (!(isTransient(e) || neverSent(e) || connectionLost(e))) throw e;
      if (!unread) core.info(`Job ${jobId}: its status could not be read (${printable(formatError(e))}); asking again.`);
      unread = e;
      await sleep(intervalMs);
      continue;
    }
    const status = (res.body?.data?.status as string) || '';
    if (status && status !== lastStatus) {
      core.info(`Job ${jobId}: ${printable(status)}`);
      lastStatus = status;
    }
    if (TERMINAL.has(status)) {
      if (status === 'COMPLETED') return status;
      throw new JobFailed(jobId, status, res.body?.data?.customerReason);
    }
    await sleep(intervalMs);
  } while (now() < deadline);
  throw unread ?? new JobTimeout(jobId, opts.timeoutSeconds);
}
