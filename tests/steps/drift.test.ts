jest.mock('@actions/core');
import * as core from '@actions/core';
import { reportDrift, reportNewSensitive } from '../../src/steps/drift';

const warning = core.warning as jest.Mock;
const info = core.info as jest.Mock;

beforeEach(() => jest.clearAllMocks());

function checked(services: Record<string, unknown>, extra: Record<string, unknown> = {}) {
  return { status: 'checked', lockVersion: 4, services, ...extra };
}

function svc(rec: string[], gone: string[], recCount = rec.length, goneCount = gone.length) {
  return { recommendedNotInLock: { count: recCount, keys: rec }, lockedNotInJar: { count: goneCount, keys: gone } };
}

it("warns on the run's own service, naming each kind of drift", () => {
  reportDrift(checked({ 'fund-transfer-service': svc(['fts::a.B.added'], ['fts::a.B.gone']) }), ['fund-transfer-service']);

  expect(warning).toHaveBeenCalledWith(expect.stringMatching(
    /^Drift against lock v4 in fund-transfer-service: 1 method\(s\) the analysis now recommends are not in the lock: fts::a\.B\.added\./));
  expect(warning).toHaveBeenCalledWith(expect.stringMatching(
    /1 locked method\(s\) are no longer in the JAR or can no longer be instrumented: fts::a\.B\.gone\./));
  expect(info).not.toHaveBeenCalledWith(expect.stringContaining('No drift'));
});

it("prints the server's full count beside the names it sent", () => {
  const keys = Array.from({ length: 10 }, (_, i) => `s::a.B.m${i}`);
  reportDrift(checked({ s: svc(keys, [], 120) }), ['s']);

  expect(warning).toHaveBeenCalledWith(expect.stringContaining('120 method(s)'));
  expect(warning).toHaveBeenCalledWith(expect.stringContaining('s::a.B.m9 and 110 more'));
});

it('says no drift when the check found none, naming nothing', () => {
  reportDrift(checked({}), ['s']);

  expect(warning).not.toHaveBeenCalled();
  expect(info).toHaveBeenCalledWith('No drift against lock v4.');
});

it('says no drift while recommendations are hidden, and that they are not shown', () => {
  reportDrift(checked({}, { recommendedHidden: true }), ['s']);

  expect(warning).not.toHaveBeenCalled();
  expect(info).toHaveBeenCalledWith('No drift against lock v4 (recommendations are not shown).');
});

it("gives peers' drift as one count line, without their names", () => {
  reportDrift(checked({ other: svc(['other::x.Y.z'], []) }), ['mine']);

  expect(warning).not.toHaveBeenCalled();
  expect(info).toHaveBeenCalledWith(expect.stringMatching(/^Other services of this environment drift from lock v4 by 1 method/));
  expect(info.mock.calls.flat().join('\n')).not.toContain('x.Y.z');
});

it('names lock services the analysis has none for, and never says no drift then', () => {
  reportDrift({ status: 'unmatched', lockVersion: 4, services: {}, unmatchedServices: ['billing'] }, ['mine']);

  expect(warning).toHaveBeenCalledWith(expect.stringContaining('holds no methods for billing, which the'));
  expect(info).not.toHaveBeenCalledWith(expect.stringContaining('No drift'));
});

it("says when the engine changed since the lock", () => {
  reportDrift(checked({ s: svc(['s::a.B.n'], []) }, { engineChanged: true }), ['s']);

  expect(warning).toHaveBeenCalledWith(expect.stringContaining('The analysis engine changed since the lock'));
});

it.each([
  ['same_analysis', /Built from lock v4's own analysis/],
  ['unreadable', /Drift against lock v4 was not checked \(unreadable\)/],
  ['lock_has_no_analysis', /not checked \(lock has no analysis\)/],
  ['no_lock', /not checked \(no lock\)/],
])('reports %s as information', (status, line) => {
  reportDrift({ status, lockVersion: 4 }, ['s']);

  expect(info).toHaveBeenCalledWith(expect.stringMatching(line));
  expect(warning).not.toHaveBeenCalled();
});

it('warns when the analysis was not made from the build', () => {
  reportDrift({ status: 'unbound', lockVersion: 4 }, ['s']);

  expect(warning).toHaveBeenCalledWith(expect.stringContaining("not made from this build's JARs"));
});

it.each([undefined, null, 'x', 7, {}, { status: 'later_status' }, { status: 'checked', services: 'x' }])(
  'prints nothing it cannot read and never throws (%p)', (drift) => {
    expect(() => reportDrift(drift, ['s'])).not.toThrow();
    expect(warning).not.toHaveBeenCalled();
  });

it('reads a malformed group as what it holds', () => {
  reportDrift(checked({ s: { recommendedNotInLock: { count: 'many', keys: ['s::a.B.k', 5] }, lockedNotInJar: null } }), ['s']);

  expect(warning).toHaveBeenCalledWith(expect.stringContaining('1 method(s) the analysis now recommends are not in the lock: s::a.B.k.'));
});

it('says when the goals changed since the lock, and not otherwise', () => {
  reportDrift(checked({ s: svc(['s::a.B.n'], []) }, { goalsChanged: true }), ['s']);
  expect(warning).toHaveBeenCalledWith(expect.stringContaining('The goals changed since the lock'));

  jest.clearAllMocks();
  reportDrift(checked({ s: svc(['s::a.B.n'], []) }, { goalsChanged: false, engineChanged: false }), ['s']);
  expect(warning.mock.calls.flat().join('\n')).not.toMatch(/changed since the lock/);
});

it.each([
  ['missing', undefined],
  ['a list', [svc(['s::a.B.n'], [])]],
  ['a string', 'services'],
])('prints nothing for a compared drift whose services are %s, never "No drift"', (_label, services) => {
  reportDrift({ status: 'checked', lockVersion: 4, services }, ['s']);

  expect(info).not.toHaveBeenCalled();
  expect(warning).not.toHaveBeenCalled();
});

it('treats every service as its own when the run knows no names of its own', () => {
  reportDrift(checked({ a: svc(['a::x.Y.z'], []), b: svc([], ['b::p.Q.r']) }), []);

  expect(warning).toHaveBeenCalledWith(expect.stringContaining('in a: 1 method(s)'));
  expect(warning).toHaveBeenCalledWith(expect.stringContaining('in b: 1 locked method(s)'));
  expect(info).not.toHaveBeenCalledWith(expect.stringContaining('Other services'));
});

describe('new sensitive log statements', () => {
  const at = (method: string, line?: number) => ({ className: 'a.B', method, level: 'DEBUG', ...(line === undefined ? {} : { line }) });
  const drift = (services: Record<string, unknown>, extra: Record<string, unknown> = {}) =>
    checked({}, { newSensitive: { count: 1, services, ...extra } });

  it("warns on the run's own service with where each is, never what it logs, against its last completed build", () => {
    reportNewSensitive(drift({ fts: { count: 2, since: 'build', statements: [at('added', 30), at('other')] } }), ['fts']);

    expect(warning).toHaveBeenCalledTimes(1);
    expect(warning).toHaveBeenCalledWith('New sensitive log statements in fts, not in its last completed build: 2: '
      + 'a.B.added line 30 (DEBUG), a.B.other (DEBUG). Each logs a value that reads as sensitive; check what it writes '
      + 'before it ships.');
  });

  it("names the lock's analysis when that is what the statements were compared with", () => {
    reportNewSensitive(drift({ fts: { count: 1, since: 'lock', statements: [at('added', 30)] } }), ['fts']);

    expect(warning).toHaveBeenCalledWith(expect.stringMatching(/^New sensitive log statements in fts, not in the lock's analysis: 1: /));
  });

  it("prints the server's full count beside the statements it listed", () => {
    reportNewSensitive(drift({ fts: { count: 14, since: 'build', statements: [at('a', 1)] } }), ['fts']);

    expect(warning).toHaveBeenCalledWith(expect.stringContaining(': 14: a.B.a line 1 (DEBUG) and 13 more.'));
  });

  it('treats every service as its own when the run knows no names, as the drift report does', () => {
    reportNewSensitive(drift({ peer: { count: 1, since: 'lock', statements: [at('x')] } }), []);

    expect(warning).toHaveBeenCalledWith(expect.stringContaining('in peer, not in'));
  });

  it("names nothing for another service, a service with none, or a drift that carries none", () => {
    reportNewSensitive(drift({ peer: { count: 1, statements: [at('x')] }, fts: { count: 0, since: 'build', statements: [] } }), ['fts']);
    reportNewSensitive(checked({}), ['fts']);
    reportNewSensitive({ status: 'unreadable' }, ['fts']);
    reportNewSensitive(undefined, ['fts']);

    expect(warning).not.toHaveBeenCalled();
    expect(info).not.toHaveBeenCalled();
  });

  it('says so when the service was not compared, and only for its own', () => {
    reportNewSensitive(drift({}, { notCompared: ['fts', 'peer'] }), ['fts']);

    expect(warning).not.toHaveBeenCalled();
    expect(info).toHaveBeenCalledWith('Sensitive log statements in fts were not compared: neither a completed build nor '
      + "the lock's analysis recorded them.");
  });

  it('skips a statement it cannot place, shows one with no level without it, and never counts fewer than it lists', () => {
    reportNewSensitive(drift({ fts: { count: 0, since: 'build',
      statements: [at('ok', 3), { className: 'a.B', method: 'nolevel' }, { className: 'a.B' }, 'x'] } }), ['fts']);

    expect(warning).toHaveBeenCalledWith(expect.stringContaining(': 2: a.B.ok line 3 (DEBUG), a.B.nolevel. Each'));
  });

  it('is called with the build drift on every run', () => {
    const index = require('fs').readFileSync(require('path').join(__dirname, '../../src/index.ts'), 'utf8') as string;
    expect(index).toMatch(/reportDrift\(build\.drift, analysisNames\);\n\s*reportNewSensitive\(build\.drift, analysisNames\);/);
  });
});
