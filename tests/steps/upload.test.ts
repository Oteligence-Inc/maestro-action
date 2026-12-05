import nock from 'nock';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
jest.mock('@actions/core');
import { MaestroApi } from '../../src/api';
import * as core from '@actions/core';
import { pickJar, uploadJar } from '../../src/steps/upload';
import { UserError } from '../../src/util/errors';
import { sha256Buffer } from '../../src/util/sha';
import { Inputs, ResolvedConfig } from '../../src/types';

const BASE = 'https://api.oteligence.com';
function client(): MaestroApi {
  const a = new MaestroApi(BASE);
  a.setToken('jwt');
  return a;
}

const JAR_BYTES = Buffer.from('fake-jar-bytes-payment-v2');
const JAR_SHA = sha256Buffer(JAR_BYTES);
const jarFile = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'maestro-up-')), 'payment-service.jar');
fs.writeFileSync(jarFile, JAR_BYTES);
const jarsGlob = jarFile.replace(/\\/g, '/'); // glob wants forward slashes

afterEach(() => nock.cleanAll());

const cfg: ResolvedConfig = {
  projectUid: 'proj_1',
  envName: 'prod',
  lockedVersionUid: 'lv_9',
  locked: {
    version: 22,
    goals: [],
    selection: [],
    registeredJars: {
      'payment-service': { sha: 'oldpaymentsha', artifactUid: 'art_pay_old' }, // the service we're uploading
      'order-service': { sha: 'ordersha', artifactUid: 'art_order' }, // peer named by the uid the lock froze
      'inventory-service': { sha: 'invsha', artifactUid: 'art_inv_old' }, // registered now by SHA alone: referenced by that SHA
      'shipping-service': { artifactUid: 'art_ship' }, // uid with no SHA: still referenced
      'legacy-service': {}, // neither: nothing to reference
      'payment-old-name': { sha: 'oldpaymentsha', artifactUid: 'art_pay_old' }, // this service under a leftover name
      'unreadable-service': { sha: 'unreadsha' }, // registered now with neither SHA nor uid: nothing to reference
      'retired-service': { sha: 'retiredsha', artifactUid: 'art_retired' }, // in the lock, no longer registered
    },
  },
};
const inputs = { service: 'payment-service', environment: 'prod', jarsGlob } as Inputs;

// The environment's registrations now, which differ from the lock's snapshot above: order-service ships a newer JAR,
// audit-service was registered after the lock (so the lock neither builds nor bills it), and the lock's legacy-service
// is no longer registered.
const REGISTERED = [
  { serviceName: 'audit-service', sha: 'auditsha', artifactUid: 'art_audit' },
  { serviceName: 'inventory-service', sha: 'invsha-v2', artifactUid: null },
  { serviceName: 'order-service', sha: 'ordersha-v2', artifactUid: 'art_order_v2' },
  { serviceName: 'payment-old-name', sha: 'oldpaymentsha', artifactUid: 'art_pay_old' },
  { serviceName: 'payment-service', sha: 'oldpaymentsha', artifactUid: 'art_pay_old' },
  { serviceName: 'shipping-service', sha: null, artifactUid: 'art_ship' },
  { serviceName: 'unreadable-service', sha: null, artifactUid: null },
];

function registrations(rows: unknown = REGISTERED, status = 200): nock.Scope {
  return nock(BASE).get('/api/job-manager/projects/proj_1/envs/prod/services').reply(status, { data: rows });
}

it('uploads the changed JAR, names each peer by its registered artifactUid (else its SHA), and confirms UPLOADED', async () => {
  const read = registrations();
  let batchBody: any;
  nock(BASE)
    .post('/api/file/artifact/upload/batch', (b) => {
      batchBody = b;
      return true;
    })
    .reply(200, {
      artifactGroupUid: 'grp_1',
      uploads: [
        { artifactUid: 'art_0', preSignedUrl: 'https://s3.example.com/put' },
        { artifactUid: 'art_peer', preSignedUrl: null },
      ],
    });
  const s3 = nock('https://s3.example.com').put('/put').reply(200);
  let statusBody: any;
  nock(BASE)
    .put('/api/file/artifact/status', (b) => {
      statusBody = b;
      return true;
    })
    .reply(200, { status: 'UPLOADED' });

  const result = await uploadJar(client(), inputs, cfg);

  expect(result.artifactGroupUid).toBe('grp_1');
  expect(result.sha).toBe(JAR_SHA);
  expect(result.mustUpload).toBe(true);
  expect(s3.isDone()).toBe(true);
  expect(read.isDone()).toBe(true);
  // batch request shape: our jar uploads; each service the lock holds is referenced at the JAR the environment
  // registers now, by uid where it has one; not the lock's older JAR, not a lock entry no longer registered, and not a
  // service registered after the lock
  expect(batchBody.projectId).toBe('proj_1');
  expect(batchBody.files[0]).toMatchObject({ sha256: JAR_SHA, referenceExistingOnly: false });
  const peers = batchBody.files.filter((f: any) => f.referenceExistingOnly === true);
  expect(peers).toEqual([
    { fileName: 'inventory-service.jar', fileSizeInBytes: 1, sha256: 'invsha-v2', referenceExistingOnly: true },
    { fileName: 'order-service.jar', fileSizeInBytes: 1, sha256: 'ordersha-v2', referenceExistingOnly: true, artifactUid: 'art_order_v2' },
    { fileName: 'shipping-service.jar', fileSizeInBytes: 1, referenceExistingOnly: true, artifactUid: 'art_ship' },
  ]);
  // status confirm uses the changed jar's artifact + checksum
  expect(statusBody).toMatchObject({ artifactId: 'art_0', operation: 'UPLOAD', status: 'UPLOADED', checksum: JAR_SHA });
});

it('still skips the leftover name once this service has registered a newer JAR', async () => {
  const moved = REGISTERED.map((r) =>
    r.serviceName === 'payment-service' ? { ...r, sha: 'newpaymentsha', artifactUid: 'art_pay_new' } : r,
  );
  registrations(moved);
  let batchBody: any;
  nock(BASE)
    .post('/api/file/artifact/upload/batch', (b) => {
      batchBody = b;
      return true;
    })
    .reply(200, { artifactGroupUid: 'grp_3', uploads: [{ artifactUid: 'art_existing', preSignedUrl: null }] });

  await uploadJar(client(), inputs, cfg);

  const referenced = batchBody.files.filter((f: any) => f.referenceExistingOnly).map((f: any) => f.fileName);
  expect(referenced).toEqual(['inventory-service.jar', 'order-service.jar', 'shipping-service.jar']);
});

async function referencedWith(rows: unknown, config: ResolvedConfig = cfg): Promise<string[]> {
  registrations(rows);
  let batchBody: any;
  nock(BASE)
    .post('/api/file/artifact/upload/batch', (b) => {
      batchBody = b;
      return true;
    })
    .reply(200, { artifactGroupUid: 'grp_4', uploads: [{ artifactUid: 'art_existing', preSignedUrl: null }] });
  await uploadJar(client(), inputs, config);
  return batchBody.files.filter((f: any) => f.referenceExistingOnly).map((f: any) => f.fileName);
}

it('never references this service\'s own registration, even one registered by SHA alone', async () => {
  const bySha = REGISTERED.map((r) =>
    r.serviceName === 'payment-service' ? { ...r, sha: 'newpaymentsha', artifactUid: null } : r,
  );
  expect(await referencedWith(bySha)).toEqual(['inventory-service.jar', 'order-service.jar', 'shipping-service.jar']);
});

it('skips a leftover name holding the JAR this service registers now when the lock froze none for it', async () => {
  const noFrozenUid: ResolvedConfig = {
    ...cfg,
    locked: { ...cfg.locked, registeredJars: { ...cfg.locked.registeredJars, 'payment-service': { sha: 'oldpaymentsha' } } },
  };
  expect(await referencedWith(REGISTERED, noFrozenUid)).toEqual([
    'inventory-service.jar',
    'order-service.jar',
    'shipping-service.jar',
  ]);
});

it('names the services this analysis leaves out: registered after the lock, or locked and no longer registered', async () => {
  await referencedWith(REGISTERED);
  expect(core.info).toHaveBeenCalledWith('Not in this analysis, registered after the lock: audit-service.');
  expect(core.info).toHaveBeenCalledWith(
    'Not in this analysis, held by the lock but no longer registered: legacy-service, retired-service.',
  );
});

it('skips the byte upload on a SHA cache hit (mustUpload=false)', async () => {
  registrations();
  nock(BASE)
    .post('/api/file/artifact/upload/batch')
    .reply(200, { artifactGroupUid: 'grp_2', uploads: [{ artifactUid: 'art_existing', preSignedUrl: null }] });
  // no S3 PUT, no status PUT nocked → if the code tried them, nock would throw

  const result = await uploadJar(client(), inputs, cfg);
  expect(result.mustUpload).toBe(false);
  expect(result.artifactGroupUid).toBe('grp_2');
  expect(result.sha).toBe(JAR_SHA);
});

it('fails with file-service\'s reason when a registered peer is no longer stored', async () => {
  registrations();
  nock(BASE)
    .post('/api/file/artifact/upload/batch', (b) =>
      b.files.some((f: any) => f.artifactUid === 'art_order_v2' && f.referenceExistingOnly === true),
    )
    .reply(404, { message: 'No uploaded artifact art_order_v2 to reference for order-service.jar' });

  await expect(uploadJar(client(), inputs, cfg)).rejects.toThrow(
    /HTTP 404.*No uploaded artifact art_order_v2 to reference for order-service\.jar/,
  );
});

it('references no peer and uploads nothing when the registered services cannot be read', async () => {
  registrations(null, 404);
  // no batch nocked: an upload attempt would fail with nock's own error, not this one
  await expect(uploadJar(client(), inputs, cfg)).rejects.toThrow(/HTTP 404 on registered services/);
});

it('refuses a registered services answer that holds no list', async () => {
  registrations({ serviceName: 'order-service' });
  await expect(uploadJar(client(), inputs, cfg)).rejects.toThrow('The registered services response held no list.');
});

describe('pickJar: the runnable JAR when the glob matches several', () => {
  const dir = '/w/target';
  const at = (...names: string[]) => names.map((n) => `${dir}/${n}`);

  it('takes the shaded JAR a Maven shade build leaves beside original-*.jar', () => {
    expect(pickJar(at('app-1.0.jar', 'original-app-1.0.jar'))).toEqual({
      jar: `${dir}/app-1.0.jar`,
      setAside: [`${dir}/original-app-1.0.jar`],
    });
  });

  it('takes the boot JAR a Gradle Boot build leaves beside *-plain.jar, and the boot WAR beside *-plain.war', () => {
    expect(pickJar(at('app-plain.jar', 'app.jar')).jar).toBe(`${dir}/app.jar`);
    expect(pickJar(at('app.war', 'app-plain.war'))).toEqual({ jar: `${dir}/app.war`, setAside: [`${dir}/app-plain.war`] });
  });

  it('sets aside sources, javadoc and test JARs', () => {
    const picked = pickJar(at('svc-sources.jar', 'svc.jar', 'svc-javadoc.jar', 'svc-tests.jar', 'svc-test-sources.jar'));
    expect(picked.jar).toBe(`${dir}/svc.jar`);
    expect(picked.setAside).toHaveLength(4);
  });

  it('refuses two runnable JARs, naming both', () => {
    expect(() => pickJar(at('a.jar', 'b.jar', 'original-a.jar'))).toThrow(/matched 3 files.*a\.jar.*b\.jar/s);
    expect(() => pickJar(at('a.jar', 'b.jar'))).toThrow(UserError);
  });

  it('refuses when every match is a file a build leaves beside the JAR', () => {
    expect(() => pickJar(at('original-a.jar', 'a-plain.jar'))).toThrow(/original-a\.jar.*a-plain\.jar/s);
  });

  it('uploads a single match whatever its name', () => {
    expect(pickJar(at('original-app.jar'))).toEqual({ jar: `${dir}/original-app.jar`, setAside: [] });
  });

  it('reads the file name after a backslash too', () => {
    expect(pickJar(['C:\\w\\target\\app.jar', 'C:\\w\\target\\original-app.jar']).jar).toBe('C:\\w\\target\\app.jar');
  });

  it('does not set aside a JAR whose name only contains a marker', () => {
    expect(() => pickJar(at('plain-text-service.jar', 'sources-api.jar'))).toThrow('2 are runnable JARs');
    expect(() => pickJar(at('app.jar', 'my-original-app.jar'))).toThrow('2 are runnable JARs');
    expect(() => pickJar(at('app.jar', 'app-plain-text.jar', 'app-sources-x.jar'))).toThrow('3 are runnable JARs');
  });
});

it('uploads the shaded JAR when the glob also matches original-*.jar, and says which it set aside', async () => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'maestro-shade-'));
  fs.writeFileSync(path.join(d, 'payment-service.jar'), JAR_BYTES);
  fs.writeFileSync(path.join(d, 'original-payment-service.jar'), Buffer.from('thin'));
  registrations();
  let batchBody: any;
  nock(BASE)
    .post('/api/file/artifact/upload/batch', (b) => {
      batchBody = b;
      return true;
    })
    .reply(200, { artifactGroupUid: 'grp_1', uploads: [{ artifactUid: 'art_0', preSignedUrl: null }] });
  nock(BASE).put('/api/file/artifact/status').reply(200, {});
  const glob = `${d.replace(/\\/g, '/')}/*.jar`;
  await uploadJar(client(), { ...inputs, jarsGlob: glob } as Inputs, cfg).catch(() => undefined);
  expect(batchBody.files[0]).toMatchObject({ fileName: 'payment-service.jar', sha256: JAR_SHA });
  expect(core.info).toHaveBeenCalledWith(expect.stringMatching(/set aside .*original-payment-service\.jar/));
});
