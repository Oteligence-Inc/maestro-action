import nock from 'nock';
jest.mock('@actions/core');
import * as core from '@actions/core';
import { MaestroApi } from '../../src/api';
import { warnStalePeers } from '../../src/steps/staleness';
import { UserError } from '../../src/util/errors';
import { Inputs, ResolvedConfig } from '../../src/types';

const BASE = 'https://api.oteligence.com';
function client(): MaestroApi {
  const a = new MaestroApi(BASE);
  a.setToken('jwt');
  return a;
}
const inputs = { service: 'payment-service', environment: 'dev' } as Inputs;
const cfg = { projectUid: 'proj_1' } as ResolvedConfig;
const stalenessPath = '/api/job-manager/projects/proj_1/envs/dev/staleness';

function reply(services: any[]) {
  nock(BASE).get(stalenessPath).reply(200, { data: { services } });
}

afterEach(() => nock.cleanAll());

it('warns about a peer this run made stale (triggeredBy.jobId === analysis job)', async () => {
  // Before the registration stamps it, the run's own service reads stale too when its calls changed.
  reply([
    { service: 'order-service', status: 'stale', triggeredBy: { service: 'payment-service', jobId: 'job_a' } },
    { service: 'payment-service', status: 'stale', triggeredBy: { service: 'payment-service', jobId: 'job_a' } },
  ]);
  await warnStalePeers(client(), inputs, cfg, 'job_a', false);
  expect(core.warning).toHaveBeenCalledTimes(1);
  expect((core.warning as jest.Mock).mock.calls[0][0]).toContain('order-service');
});

it('blames no peer when the run\'s own calls did not change: its own signature is fresh', async () => {
  // The analysis read order-service at its newly registered JAR, a change of order-service's own.
  reply([
    { service: 'order-service', status: 'stale', triggeredBy: { jobId: 'job_a' } },
    { service: 'payment-service', status: 'fresh' },
  ]);
  await warnStalePeers(client(), inputs, cfg, 'job_a', true);
  expect(core.warning).not.toHaveBeenCalled();
  expect(core.info).toHaveBeenCalledWith('No peer services were made stale by this run.');
});

it('blames no peer whose staleness names no job when the run\'s own service is fresh', async () => {
  // job-manager names no job when the row has none or its job row is gone.
  reply([
    { service: 'order-service', status: 'stale', triggeredBy: null },
    { service: 'audit-service', status: 'stale' },
    { service: 'payment-service', status: 'fresh' },
  ]);
  await warnStalePeers(client(), inputs, cfg, 'job_a', true);
  expect(core.warning).not.toHaveBeenCalled();
});

it('blames no peer when its own service is stale by another analysis: this run changed none of its calls', async () => {
  reply([
    { service: 'order-service', status: 'stale', triggeredBy: { jobId: 'job_a' } },
    { service: 'payment-service', status: 'stale', triggeredBy: { jobId: 'job_older' } },
  ]);
  await warnStalePeers(client(), inputs, cfg, 'job_a', true);
  expect(core.warning).not.toHaveBeenCalled();
});

it('lets a re-run of a run that stopped before registering pass, since its analysis changed nothing', async () => {
  // The first run's analysis changed both signatures; the re-run's analysis recomputed the same ones, so both rows
  // keep the first run's job id, and fail-on-warnings lets the re-run register.
  reply([
    { service: 'order-service', status: 'stale', triggeredBy: { jobId: 'job_first' } },
    { service: 'payment-service', status: 'stale', triggeredBy: { jobId: 'job_first' } },
  ]);
  await expect(warnStalePeers(client(), inputs, cfg, 'job_rerun', true)).resolves.toBeUndefined();
  expect(core.warning).not.toHaveBeenCalled();
});

it('blames no peer another service\'s change made stale along with this one', async () => {
  // order-service's own run changed its calls and staled both callers; this run changed none of its own.
  reply([
    { service: 'order-service', status: 'fresh' },
    { service: 'payment-service', status: 'stale', triggeredBy: { jobId: 'job_order' } },
    { service: 'shipping-service', status: 'stale', triggeredBy: { jobId: 'job_order' } },
  ]);
  await expect(warnStalePeers(client(), inputs, cfg, 'job_mine', true)).resolves.toBeUndefined();
  expect(core.warning).not.toHaveBeenCalled();
});

it('blames no peer when its own stale service names no job: this run\'s analysis would have named itself', async () => {
  reply([
    { service: 'order-service', status: 'stale', triggeredBy: { jobId: 'job_a' } },
    { service: 'payment-service', status: 'stale' },
  ]);
  await warnStalePeers(client(), inputs, cfg, 'job_a', true);
  expect(core.warning).not.toHaveBeenCalled();
});

it('blames the peer when the run\'s own service has no recorded signature to compare', async () => {
  reply([
    { service: 'order-service', status: 'stale', triggeredBy: { jobId: 'job_a' } },
    { service: 'payment-service', status: 'unknown' },
  ]);
  await warnStalePeers(client(), inputs, cfg, 'job_a', false);
  expect(core.warning).toHaveBeenCalledTimes(1);
});

it('does NOT warn about peers staled by an EARLIER run (different jobId)', async () => {
  reply([{ service: 'order-service', status: 'stale', triggeredBy: { jobId: 'some_older_job' } }]);
  await warnStalePeers(client(), inputs, cfg, 'job_a', false);
  expect(core.warning).not.toHaveBeenCalled();
});

it('ignores the service itself even if stale', async () => {
  reply([{ service: 'payment-service', status: 'stale', triggeredBy: { jobId: 'job_a' } }]);
  await warnStalePeers(client(), inputs, cfg, 'job_a', false);
  expect(core.warning).not.toHaveBeenCalled();
});

it('throws when fail-on-warnings is set and a peer was staled', async () => {
  reply([{ service: 'order-service', status: 'stale', triggeredBy: { jobId: 'job_a' } }]);
  await expect(warnStalePeers(client(), inputs, cfg, 'job_a', true)).rejects.toBeInstanceOf(UserError);
});

it('with fail-on-warnings, says the JAR was not registered and that running the workflow again registers it', async () => {
  reply([{ service: 'order-service', status: 'stale', triggeredBy: { jobId: 'job_a' } }]);
  const err = await warnStalePeers(client(), inputs, cfg, 'job_a', true).catch((e: Error) => e);
  expect(err).toBeInstanceOf(UserError);
  expect((err as Error).message).toMatch(/order-service/);
  expect((err as Error).message).toMatch(/JAR was not registered: run this workflow again to register it, then re-run/);
  expect((err as Error).message).not.toMatch(/Once this service's JAR is registered/);
});

it('without fail-on-warnings, the warning says to re-run each peer once this JAR is registered', async () => {
  reply([{ service: 'order-service', status: 'stale', triggeredBy: { jobId: 'job_a' } }]);
  await warnStalePeers(client(), inputs, cfg, 'job_a', false);
  expect(core.warning).toHaveBeenCalledWith(expect.stringMatching(/Once this service's JAR is registered, re-run each one's CI/));
});

it('is best-effort: a 404 (flag off / env missing) does not throw or warn', async () => {
  nock(BASE).get(stalenessPath).reply(404, { message: 'not found' });
  await expect(warnStalePeers(client(), inputs, cfg, 'job_a', false)).resolves.toBeUndefined();
  expect(core.warning).not.toHaveBeenCalled();
});
