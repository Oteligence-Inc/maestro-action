import nock from 'nock';
jest.mock('@actions/core');
import * as core from '@actions/core';
import { MaestroApi } from '../../src/api';
import { OPEN_RUN_STATE, PENDING_CONCLUSION_STATE, reportDeployRun } from '../../src/steps/reportDeployRun';
import { Inputs } from '../../src/types';

const BASE = 'https://api.oteligence.com';
function client(): MaestroApi {
  const a = new MaestroApi(BASE);
  a.setToken('jwt');
  return a;
}
const inputs = { service: 'order-service', environment: 'dev' } as Inputs;
const PATH = '/api/job-manager/projects/proj_1/deploy-runs';

// GITHUB_* env the runner sets — reportDeployRun reads these for run metadata.
const GH: Record<string, string> = {
  GITHUB_RUN_ID: '123456',
  GITHUB_RUN_NUMBER: '7',
  GITHUB_RUN_ATTEMPT: '1',
  GITHUB_REPOSITORY: 'Oteligence-Inc/order-service',
  GITHUB_SERVER_URL: 'https://github.com',
  GITHUB_REF_NAME: 'main',
  GITHUB_SHA: 'deadbeef',
  GITHUB_EVENT_NAME: 'push',
  GITHUB_ACTOR: 'octocat',
  GITHUB_WORKFLOW_REF: 'Oteligence-Inc/order-service/.github/workflows/maestro-deploy.yml@refs/heads/main',
  GITHUB_WORKFLOW: 'Maestro Deploy',
};
let saved: Record<string, string | undefined>;

beforeEach(() => {
  saved = {};
  for (const k of Object.keys(GH)) {
    saved[k] = process.env[k];
    process.env[k] = GH[k];
  }
});
afterEach(() => {
  for (const k of Object.keys(GH)) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
  nock.cleanAll();
});

it('POSTs the run metadata to the project deploy-runs endpoint (in_progress)', async () => {
  let seen: any;
  nock(BASE).post(PATH, (b) => { seen = b; return true; }).reply(200, { status: 'OK', data: {} });

  await reportDeployRun(client(), inputs, 'proj_1', 'in_progress', null);

  expect(seen.serviceName).toBe('order-service');
  expect(seen.runId).toBe(123456);
  expect(seen.envName).toBe('dev');
  expect(seen.provider).toBe('github');
  expect(seen.repository).toBe('Oteligence-Inc/order-service');
  expect(seen.workflow).toBe('maestro-deploy.yml'); // derived from GITHUB_WORKFLOW_REF
  expect(seen.runNumber).toBe(7);
  expect(seen.runAttempt).toBe(1);
  expect(seen.refName).toBe('main');
  expect(seen.commitSha).toBe('deadbeef');
  expect(seen.event).toBe('push');
  expect(seen.actor).toBe('octocat');
  expect(seen.htmlUrl).toBe('https://github.com/Oteligence-Inc/order-service/actions/runs/123456');
  expect(seen.status).toBe('in_progress');
  expect(seen.startedAt).toBeDefined();
  expect(seen.completedAt).toBeUndefined();
});

it('sends the completed report again when no answer came, so the run is not left in progress', async () => {
  nock(BASE).post(PATH).reply(504, { message: 'Job Manager stopped before it answered.' });
  const again = nock(BASE).post(PATH, (b) => b.status === 'completed').reply(200, {});
  await reportDeployRun(client(), inputs, 'proj_1', 'completed', 'success');
  expect(again.isDone()).toBe(true);
});

it('sends conclusion + completedAt on the completed report', async () => {
  let seen: any;
  nock(BASE).post(PATH, (b) => { seen = b; return true; }).reply(200, {});

  await reportDeployRun(client(), inputs, 'proj_1', 'completed', 'success');

  expect(seen.status).toBe('completed');
  expect(seen.conclusion).toBe('success');
  expect(seen.completedAt).toBeDefined();
  expect(seen.startedAt).toBeUndefined();
  expect(core.info).toHaveBeenCalledWith('Maestro: recorded CI run 123456 (completed/success).');
});

it('is best-effort: does not throw when the endpoint returns an error', async () => {
  nock(BASE).post(PATH).reply(400, { message: 'bad' });
  await expect(reportDeployRun(client(), inputs, 'proj_1', 'in_progress', null)).resolves.toBeUndefined();
});

it('skips (no HTTP call) when projectUid is missing', async () => {
  // No nock interceptor registered — a stray POST would throw "no match for request".
  await expect(reportDeployRun(client(), inputs, undefined, 'in_progress', null)).resolves.toBeUndefined();
});

it('skips when not inside a GitHub Actions run (no GITHUB_RUN_ID)', async () => {
  delete process.env.GITHUB_RUN_ID;
  await expect(reportDeployRun(client(), inputs, 'proj_1', 'in_progress', null)).resolves.toBeUndefined();
});

describe('the run state the post step reads', () => {
  const stateWrites = () => (core.saveState as jest.Mock).mock.calls;

  it('records the project as open before the in_progress report is sent, and leaves it open', async () => {
    let savedFirst = false;
    nock(BASE).post(PATH, () => {
      savedFirst = stateWrites().some(([k, v]) => k === OPEN_RUN_STATE && v === 'proj_1');
      return true;
    }).reply(200, {});

    await reportDeployRun(client(), inputs, 'proj_1', 'in_progress', null);

    expect(savedFirst).toBe(true);
    expect(core.saveState).toHaveBeenLastCalledWith(OPEN_RUN_STATE, 'proj_1');
  });

  it('records the conclusion before the completed report and clears the open run once Maestro accepts it', async () => {
    let pendingFirst = false;
    nock(BASE).post(PATH, () => {
      pendingFirst = stateWrites().some(([k, v]) => k === PENDING_CONCLUSION_STATE && v === 'success');
      return true;
    }).reply(200, {});

    await reportDeployRun(client(), inputs, 'proj_1', 'completed', 'success');

    expect(pendingFirst).toBe(true);
    expect(core.saveState).toHaveBeenLastCalledWith(OPEN_RUN_STATE, '');
  });

  it('keeps the run open when Maestro refuses the completed report', async () => {
    nock(BASE).post(PATH).reply(404, {});

    await reportDeployRun(client(), inputs, 'proj_1', 'completed', 'failure');

    expect(core.warning).toHaveBeenCalledWith(expect.stringContaining('returned 404'));
    expect(core.saveState).toHaveBeenCalledWith(PENDING_CONCLUSION_STATE, 'failure');
    expect(core.saveState).not.toHaveBeenCalledWith(OPEN_RUN_STATE, '');
  });

  it('keeps the run open when the completed report cannot be sent', async () => {
    nock(BASE).post(PATH).replyWithError('socket hang up');

    await reportDeployRun(client(), inputs, 'proj_1', 'completed', 'success');

    expect(core.warning).toHaveBeenCalledWith(expect.stringContaining('failed to record the CI run'));
    expect(core.saveState).not.toHaveBeenCalledWith(OPEN_RUN_STATE, '');
  });

  it('still reports when the state cannot be written', async () => {
    (core.saveState as jest.Mock).mockImplementationOnce(() => { throw new Error('Missing file at path: /x'); });
    let sent = false;
    nock(BASE).post(PATH, () => { sent = true; return true; }).reply(200, {});

    await expect(reportDeployRun(client(), inputs, 'proj_1', 'in_progress', null)).resolves.toBeUndefined();

    expect(sent).toBe(true);
    expect(core.warning).toHaveBeenCalledWith(expect.stringContaining('could not record CI run state'));
  });

  it('records nothing outside a GitHub Actions run, where no post step will report', async () => {
    delete process.env.GITHUB_RUN_ID;
    await reportDeployRun(client(), inputs, 'proj_1', 'in_progress', null);
    expect(core.saveState).not.toHaveBeenCalled();
  });

  it('sends a cancelled conclusion as given', async () => {
    let seen: any;
    nock(BASE).post(PATH, (b) => { seen = b; return true; }).reply(200, {});

    await reportDeployRun(client(), inputs, 'proj_1', 'completed', 'cancelled');

    expect(seen.status).toBe('completed');
    expect(seen.conclusion).toBe('cancelled');
  });
});
