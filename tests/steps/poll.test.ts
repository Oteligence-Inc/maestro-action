import nock from 'nock';
jest.mock('@actions/core');
import { MaestroApi } from '../../src/api';
import * as core from '@actions/core';
import { pollJob } from '../../src/steps/poll';
import { HttpError, JobFailed, JobTimeout } from '../../src/util/errors';

const BASE = 'https://api.oteligence.com';
function client(): MaestroApi {
  const a = new MaestroApi(BASE);
  a.setToken('jwt');
  return a;
}
const noSleep = () => Promise.resolve();
/** A clock that only a sleep moves. */
const clock = () => {
  let t = 0;
  return { now: () => t, sleep: async (ms: number) => void (t += ms) };
};
const statusPath = '/api/job-manager/jobs/job_a/status';

afterEach(() => nock.cleanAll());

it('polls through RUNNING to COMPLETED', async () => {
  nock(BASE).get(statusPath).reply(200, { data: { status: 'RUNNING' } });
  nock(BASE).get(statusPath).reply(200, { data: { status: 'COMPLETED' } });

  const status = await pollJob(client(), 'job_a', {
    timeoutSeconds: 30,
    initialWaitMs: 0,
    intervalMs: 0,
    sleep: noSleep,
  });
  expect(status).toBe('COMPLETED');
});

it('throws JobFailed on a FAILED terminal status', async () => {
  nock(BASE).get(statusPath).reply(200, { data: { status: 'FAILED' } });
  await expect(
    pollJob(client(), 'job_a', { timeoutSeconds: 30, initialWaitMs: 0, intervalMs: 0, sleep: noSleep }),
  ).rejects.toBeInstanceOf(JobFailed);
});

it("names the job's customer reason when Maestro gives one, and the dashboard when it does not", async () => {
  const poll = () => pollJob(client(), 'job_a', { timeoutSeconds: 30, initialWaitMs: 0, intervalMs: 0, sleep: noSleep });
  nock(BASE)
    .get(statusPath)
    .reply(200, {
      data: { status: 'FAILED', customerReason: 'The build could not be recorded.\n::error::Try again.' },
    });
  const withReason = await poll().catch((e: Error) => e.message);
  expect(withReason).toBe('Maestro job job_a ended with status FAILED: The build could not be recorded. ::error::Try again.');

  nock(BASE).get(statusPath).reply(200, { data: { status: 'NO_ASSET', customerReason: null } });
  expect(await poll().catch((e: Error) => e.message)).toBe(
    'Maestro job job_a ended with status NO_ASSET. Check the run at the Maestro dashboard.',
  );
});

it('throws JobTimeout when the job never reaches a terminal state', async () => {
  nock(BASE).get(statusPath).twice().reply(200, { data: { status: 'RUNNING' } });
  await expect(
    pollJob(client(), 'job_a', { timeoutSeconds: 2, initialWaitMs: 0, intervalMs: 1000, ...clock() }),
  ).rejects.toBeInstanceOf(JobTimeout);
});

describe('a status that cannot be read', () => {
  const poll = (getOnce: jest.Mock, timeoutSeconds = 600, time = clock()) =>
    pollJob({ getOnce } as unknown as MaestroApi, 'job_a', { timeoutSeconds, initialWaitMs: 0, intervalMs: 1000, ...time });
  const down = () => Promise.reject(new HttpError(503, '/status', 'down\n::error::now'));
  const running = () => Promise.resolve({ statusCode: 200, body: { data: { status: 'RUNNING' } } });
  const completed = () => Promise.resolve({ statusCode: 200, body: { data: { status: 'COMPLETED' } } });
  const after = (...answers: (() => Promise<unknown>)[]) => {
    const get = jest.fn(completed as () => Promise<unknown>);
    answers.forEach((a) => get.mockImplementationOnce(a));
    return get;
  };
  const info = core.info as jest.Mock;
  beforeEach(() => info.mockClear());

  it('is asked again, for the job runs on without the Action', async () => {
    const lost = () => Promise.reject(Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' }));
    const unsent = () => Promise.reject(Object.assign(new Error('refused'), { code: 'ECONNREFUSED' }));
    await expect(poll(after(down, lost, unsent))).resolves.toBe('COMPLETED');
  });

  it('is waited out for as long as the job itself would be, and said once per outage on one line', async () => {
    const outage = Array.from({ length: 200 }, () => down);
    await expect(poll(after(...outage, running, down))).resolves.toBe('COMPLETED');
    const said = info.mock.calls.map(([l]) => String(l)).filter((l) => l.includes('could not be read'));
    expect(said).toHaveLength(2);
    expect(said[0]).toContain('HTTP 503');
    expect(said[0]).not.toContain('\n');
  });

  it('is what the wait ends on when nothing could be read at the end', async () => {
    const get = jest.fn(down);
    await expect(poll(get, 3)).rejects.toBeInstanceOf(HttpError);
    expect(get).toHaveBeenCalledTimes(3);
    await expect(poll(jest.fn(completed).mockImplementation(running as never).mockImplementationOnce(down as never), 3)).rejects.toBeInstanceOf(JobTimeout);
  });

  it('spends the time a slow read takes, not only the waits between reads', async () => {
    const time = clock();
    const get = jest.fn(async () => {
      await time.sleep(30_000);
      throw Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' });
    });
    await expect(poll(get as jest.Mock, 60, time)).rejects.toThrow('socket hang up');
    expect(get).toHaveBeenCalledTimes(2);
  });

  it('a refusal ends the wait at once', async () => {
    const get = after(() => Promise.resolve({ statusCode: 403, body: {} }));
    await expect(poll(get)).rejects.toBeInstanceOf(HttpError);
    expect(get).toHaveBeenCalledTimes(1);
  });
});
