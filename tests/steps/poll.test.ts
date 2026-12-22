import nock from 'nock';
jest.mock('@actions/core');
import { MaestroApi } from '../../src/api';
import { MAX_POLL_FAILURES, pollJob } from '../../src/steps/poll';
import { HttpError, JobFailed, JobTimeout } from '../../src/util/errors';

const BASE = 'https://api.oteligence.com';
function client(): MaestroApi {
  const a = new MaestroApi(BASE);
  a.setToken('jwt');
  return a;
}
const noSleep = () => Promise.resolve();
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
  // timeoutSeconds=2, intervalMs=1000 → maxAttempts=2, both RUNNING → timeout
  await expect(
    pollJob(client(), 'job_a', { timeoutSeconds: 2, initialWaitMs: 0, intervalMs: 1000, sleep: noSleep }),
  ).rejects.toBeInstanceOf(JobTimeout);
});

describe('a status that cannot be read', () => {
  const poll = (get: jest.Mock, timeoutSeconds = 600) =>
    pollJob({ get } as unknown as MaestroApi, 'job_a', { timeoutSeconds, initialWaitMs: 0, intervalMs: 1000, sleep: noSleep });
  const down = () => Promise.reject(new HttpError(503, '/status'));
  const running = () => Promise.resolve({ statusCode: 200, body: { data: { status: 'RUNNING' } } });
  const completed = () => Promise.resolve({ statusCode: 200, body: { data: { status: 'COMPLETED' } } });
  const after = (...answers: (() => Promise<unknown>)[]) => {
    const get = jest.fn(completed as () => Promise<unknown>);
    answers.forEach((a) => get.mockImplementationOnce(a));
    return get;
  };
  const times = (n: number) => Array.from({ length: n }, () => down);

  it('is asked again, for the job runs on without the Action', async () => {
    const lost = () => Promise.reject(Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' }));
    const unsent = () => Promise.reject(Object.assign(new Error('refused'), { code: 'ECONNREFUSED' }));
    await expect(poll(after(down, lost, unsent))).resolves.toBe('COMPLETED');
  });

  it('ends the wait once it has failed more times in a row than an outage is given', async () => {
    await expect(poll(after(...times(MAX_POLL_FAILURES)))).resolves.toBe('COMPLETED');
    const get = after(...times(MAX_POLL_FAILURES + 1));
    await expect(poll(get)).rejects.toBeInstanceOf(HttpError);
    expect(get).toHaveBeenCalledTimes(MAX_POLL_FAILURES + 1);
  });

  it('counts failures in a row, not in all', async () => {
    const get = after(...times(MAX_POLL_FAILURES), running, ...times(MAX_POLL_FAILURES));
    await expect(poll(get)).resolves.toBe('COMPLETED');
  });

  it('a refusal ends the wait at once', async () => {
    const get = after(() => Promise.resolve({ statusCode: 403, body: {} }));
    await expect(poll(get)).rejects.toBeInstanceOf(HttpError);
    expect(get).toHaveBeenCalledTimes(1);
  });

  it('never outlasts the timeout', async () => {
    const get = jest.fn(down);
    await expect(poll(get, 3)).rejects.toBeInstanceOf(JobTimeout);
    expect(get).toHaveBeenCalledTimes(3);
  });
});
