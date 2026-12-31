import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { Readable } from 'node:stream';
import { Ajv2020 } from 'ajv/dist/2020.js';
import addFormats from 'ajv-formats';
import { buildApp } from '../src/app.js';
import { type Config, loadConfig } from '../src/config.js';
import { jumpKeys } from '../src/bastion.js';
import { Exports, type ObjectStore } from '../src/exports.js';
import { Incus } from '../src/incus/client.js';
import { KEY, instanceName, projectName } from '../src/incus/policy.js';
import { Rentals } from '../src/rentals.js';
import type { Store } from '../src/store.js';
import { Sleep } from '../src/sleep.js';
import { LiveUsage, reading } from '../src/usage.js';
import { FakeIncus } from './fake-incus.js';
import { ISSUER, freshStore, issuerKeys, newOwner, newRental, plan, rsaKey, sshKey } from './helpers.js';

class MemoryObjects implements ObjectStore {
  readonly all = new Map<string, number>();
  /** So many bytes are missing when it is read. */
  short = 0;
  async put(key: string, body: Readable): Promise<void> {
    let n = 0;
    for await (const c of body) n += (c as Buffer).length;
    this.all.set(key, n);
  }
  async get(key: string): Promise<Readable> {
    if (!this.all.has(key)) throw new Error('NoSuchKey');
    return Readable.from([Buffer.alloc(this.all.get(key)! - this.short)]);
  }
  async delete(key: string): Promise<void> { this.all.delete(key); }
}

let fake: FakeIncus;
let keys: Awaited<ReturnType<typeof issuerKeys>>;
let app: FastifyInstance;
let rentals: Rentals;
let exports: Exports;
let objects: MemoryObjects;
let incus: Incus;
let auth: { authorization: string };
let store: Store;
let drop: () => Promise<void>;
let cfg: Config;

beforeAll(async () => {
  ({ store, drop } = await freshStore());
  keys = await issuerKeys();
  auth = { authorization: `Bearer ${await keys.token()}` };
});
afterAll(() => drop());

beforeEach(async () => {
  await store.pool.query('TRUNCATE rentals, outbox, exports, usage_counters, usage_samples');
  fake = new FakeIncus();
  await fake.start();
  cfg = loadConfig({ ENV_NAME: 'dev', OIDC_ISSUER: ISSUER, OIDC_JWKS: JSON.stringify(keys.jwks), DATABASE_URL: 'unused', INCUS_SOCKET: fake.socket, BASTION_HOST: 'jump.example', ANSWER_MS: '1000', IDLE_MINUTES: '60' });
  incus = new Incus(cfg.incusSocket, 1);
  objects = new MemoryObjects();
  const built = buildApp({
    logLevel: 'silent', store, exportsBucket: 'exports', issuer: ISSUER, jwks: cfg.jwks, allowedClients: cfg.allowedClients,
    services: (log) => {
      const r = new Rentals(incus, store, cfg, log);
      return { rentals: r, live: new LiveUsage(incus, store, r, 200), exports: new Exports(incus, store, r, objects, 'test', log) };
    },
    checks: { incus: () => incus.call('GET', '/1.0'), database: () => store.ping() },
  });
  ({ app, rentals } = built);
  exports = built.exports!;
  rentals.hooks = {
    sample: async (id) => {
      const inst = await incus.findInstance(instanceName(id));
      if (inst) await store.addUsage([reading(await incus.withState(inst))]);
    },
    cancelExport: (id) => exports.cancel(id),
    restorable: (owner, id) => exports.restorable(owner, id),
    restore: (inst, id, signal) => exports.restore(inst, id, signal),
  };
});
afterEach(async () => {
  fake.release();
  await settle();
  await app.close();
  await incus.close();
  await fake.stop();
});

const body = (owner: string, over: Record<string, unknown> = {}) => ({ owner_sub: owner, plan: plan(), spec: { image: 'ubuntu-24.04', ssh_public_key: sshKey() }, ...over });
const put = (id: string, b: unknown) => app.inject({ method: 'PUT', url: `/v1/rentals/${id}`, headers: auth, payload: b as object });
const get = (id: string, rest = '') => app.inject({ method: 'GET', url: `/v1/rentals/${id}${rest}`, headers: auth });
const post = (id: string, what: string) => app.inject({ method: 'POST', url: `/v1/rentals/${id}/${what}`, headers: auth });
const del = (id: string) => app.inject({ method: 'DELETE', url: `/v1/rentals/${id}`, headers: auth });
const usage = async (since: string) => (await app.inject({ url: `/v1/usage?since=${encodeURIComponent(since)}`, headers: auth })).json();
const settle = async () => { while (rentals.background.size) await Promise.all([...rentals.background]); };
const machine = (id: string) => fake.instance(instanceName(id))!;
const events = async (id: string) => (await store.pool.query(`SELECT payload FROM outbox WHERE payload->'data'->>'rental_id' = $1 ORDER BY n`, [id])).rows.map((r) => r.payload);
const states = async (id: string) => (await events(id)).map((e) => e.data.state);

/** A rental that runs. */
async function rent(over: Record<string, unknown> = {}, owner = newOwner()): Promise<{ id: string; owner: string; b: ReturnType<typeof body> }> {
  const id = newRental();
  const b = body(owner, over);
  expect((await put(id, b)).statusCode).toBe(202);
  await settle();
  return { id, owner, b };
}

describe('standard endpoints', () => {
  it('healthz, readyz, metrics and X-Request-Id', async () => {
    const h = await app.inject({ url: '/healthz', headers: { 'x-request-id': 'abc' } });
    expect(h.statusCode).toBe(200);
    expect(h.headers['x-request-id']).toBe('abc');
    expect((await app.inject({ url: '/readyz' })).statusCode).toBe(200);
    expect((await app.inject({ url: '/metrics' })).body).toMatch(/^outbox_pending\{.*\} 0$/m);
  });
});

describe('authentication', () => {
  const as = async (claims: Record<string, unknown>, aud?: string) =>
    (await app.inject({ url: `/v1/rentals/${newRental()}`, headers: { authorization: `Bearer ${await keys.token(claims, aud)}` } })).statusCode;

  it('needs a token with the right audience, scope and client', async () => {
    expect((await app.inject({ url: `/v1/rentals/${newRental()}` })).statusCode).toBe(401);
    expect((await app.inject({ url: '/v1/usage?since=2026-01-01T00:00:00Z' })).statusCode).toBe(401);
    expect(await as({}, 'urn:crisper:ledger')).toBe(401);
    expect(await as({ scope: 'ledger:read' })).toBe(403);
    expect(await as({ client_id: 'content-portal' })).toBe(403);
    expect(await as({})).toBe(404);
  });
});

describe('when the sign-in service cannot be reached', () => {
  it('answers 503, not "bad token", and works again as soon as it is back', async () => {
    const idp = createServer((_q, r) => (down ? r.writeHead(502).end() : r.setHeader('content-type', 'application/json').end(JSON.stringify(keys.jwks)))).listen(0, '127.0.0.1');
    let down = true;
    await new Promise((r) => idp.once('listening', r));
    const built = buildApp({
      logLevel: 'silent', store, issuer: ISSUER, jwksUrl: `http://127.0.0.1:${(idp.address() as AddressInfo).port}/jwks`, allowedClients: ['rental-service'],
      services: () => ({ rentals, exports: undefined, live: new LiveUsage(incus, store, rentals) }), checks: {},
    });
    const ask = async (headers: object) => (await built.app.inject({ url: `/v1/rentals/${newRental()}`, headers: { ...headers } })).statusCode;
    expect(await ask(auth)).toBe(503);
    expect(await ask({ authorization: 'Bearer x' })).toBe(401);
    down = false;
    expect(await ask(auth)).toBe(404);
    await built.app.close();
    idp.close();
  });
});

describe('lifecycle', () => {
  it('create -> running with an ssh command through the bastion, in a restricted project of its own', async () => {
    const id = newRental();
    const owner = newOwner();
    const r = await put(id, body(owner));
    expect(r.statusCode).toBe(202);
    expect(r.json().state).toBe('pending');
    await settle();
    const g = (await get(id)).json();
    expect(g.state).toBe('running');
    expect(g.endpoints).toEqual([{ kind: 'ssh', host: '10.210.0.16', port: 22, user: 'student', command: 'ssh -J jump@jump.example student@10.210.0.16' }]);

    const inst = machine(id);
    expect(inst.project).toBe(projectName(owner));
    expect(inst.profiles).toEqual([]);
    expect(inst.config['limits.cpu.allowance']).toBe('50ms/100ms');
    expect(inst.config['cloud-init.user-data']).toContain('ssh-ed25519');
    expect(inst.devices.eth0!['ipv4.address']).toBe('10.210.0.16');
    expect(fake.projects.get(projectName(owner))!.config.restricted).toBe('true');
  });

  it('gives every machine its own address and reuses one after a delete', async () => {
    const all = await Promise.all([rent(), rent(), rent()]);
    const ips = all.map((r) => machine(r.id).devices.eth0!['ipv4.address']);
    expect(new Set(ips).size).toBe(3);
    await del(all[0].id);
    const again = await rent();
    expect(machine(again.id).devices.eth0!['ipv4.address']).toBe(ips[0]);
  });

  it('after an older database was restored: no address that a machine still has is given out again', async () => {
    const old = await rent();
    const known = await rent();
    // The dump was older than `old`, and `known` has the address there that `old` got later.
    await store.pool.query('DELETE FROM rentals WHERE rental_id = $1', [old.id]);
    const used = machine(old.id).devices.eth0!['ipv4.address']!;
    await store.pool.query('UPDATE rentals SET address = $2 WHERE rental_id = $1', [known.id, used]);
    fake.instances.delete(`${projectName(known.owner)}/${instanceName(known.id)}`);
    await put(known.id, known.b);
    const fresh = await rent();
    await settle();
    const all = [old, known, fresh].map((r) => machine(r.id).devices.eth0!['ipv4.address']);
    expect(new Set(all).size).toBe(3);
  });

  it('machines created at the same moment get host uid ranges of their own', async () => {
    fake.createDelay = 100;
    const all = await Promise.all([rent(), rent(), rent()]);
    for (const r of all) expect((await get(r.id)).json().state).toBe('running');
    expect(new Set(all.map((r) => machine(r.id).config['volatile.idmap.base'])).size).toBe(3);
  });

  it('a machine that shares its host uid range never starts', async () => {
    const a = await rent();
    fake.sameIdmap = true;
    const b = await rent();
    expect((await get(b.id)).json().state).toBe('failed');
    expect(machine(b.id)).toBeUndefined();
    expect(machine(a.id).status).toBe('Running');
  });

  it('PUT again is idempotent and a new plan is applied in place', async () => {
    const { id, b } = await rent();
    expect((await put(id, b)).json().state).toBe('running');
    expect(fake.calls.filter((c) => c === 'POST /1.0/instances')).toHaveLength(1);
    expect((await put(id, { ...b, plan: plan({ memory_mib: 2048 }) })).statusCode).toBe(202);
    expect(machine(id).config['limits.memory']).toBe('2048MiB');
    expect(machine(id).devices.eth0!['ipv4.address']).toBe('10.210.0.16');
    expect(machine(id).devices.root).toMatchObject({ 'limits.read': '40MB', 'limits.write': '20MB' });
    await post(id, 'restart');
    await post(id, 'suspend');
    await post(id, 'resume');
    expect(machine(id).devices.root).toMatchObject({ 'limits.read': '40MB', 'limits.write': '20MB' });
    expect((await put(id, { ...b, plan: plan({ storage_gib: 5 }) })).statusCode).toBe(409);
  });

  it('refuses another owner or another image on an existing rental', async () => {
    const { id, b } = await rent();
    expect((await put(id, { ...b, owner_sub: newOwner() })).statusCode).toBe(409);
    expect((await put(id, { ...b, spec: { ...b.spec, image: 'debian-12' } })).statusCode).toBe(409);
  });

  describe('a new SSH key', () => {
    const file = (id: string) => fake.files.get(`${instanceName(id)}:/etc/ssh/crisper_keys`);
    const change = async (id: string, b: ReturnType<typeof body>) => {
      const key = sshKey('new laptop');
      expect((await put(id, { ...b, spec: { ...b.spec, ssh_public_key: key } })).json().state).not.toBe('failed');
      return key.split(' ').slice(0, 2).join(' ');
    };
    const old = (id: string) => { machine(id).created_at = new Date(Date.now() - 600_000).toISOString(); };

    it('goes into the machine and to the bastion at once, without a restart', async () => {
      const { id, b } = await rent();
      old(id);
      const pid = machine(id).pid;
      const key = await change(id, b);
      expect(file(id)).toBe(`${key}\n`);
      expect(jumpKeys(await incus.listAllInstances())).toContain(key);
      expect(jumpKeys(await incus.listAllInstances())).not.toContain(b.spec.ssh_public_key.split(' ')[1]);
      expect(machine(id).pid).toBe(pid);
      // cloud-init would run again, and make new host keys, if its data changed.
      expect(machine(id).config['cloud-init.user-data']).toContain(b.spec.ssh_public_key.split(' ')[1]);
    });

    it('waits for the first boot, and is tried again when it fails', async () => {
      const { id, b } = await rent();
      const key = await change(id, b);
      expect(file(id)).toBeUndefined();
      old(id);
      fake.failFiles = true;
      await rentals.reconcileOnce();
      expect(file(id)).toBeUndefined();
      expect((await get(id)).json().state).toBe('running');
      fake.failFiles = false;
      await rentals.reconcileOnce();
      expect(file(id)).toBe(`${key}\n`);
      fake.files.clear();
      await rentals.reconcileOnce();
      expect(file(id)).toBeUndefined(); // once is enough
    });
  });

  describe('PUT ssh-key', () => {
    const setKey = (id: string, key: unknown) => app.inject({ method: 'PUT', url: `/v1/rentals/${id}/ssh-key`, headers: auth, payload: { ssh_public_key: key } });
    const file = (id: string) => fake.files.get(`${instanceName(id)}:/etc/ssh/crisper_keys`);
    const plain = (key: string) => key.split(' ').slice(0, 2).join(' ');

    it('replaces the key in the machine and at the jump host, touches no other file, and is safe to repeat', async () => {
      const { id, b } = await rent();
      machine(id).created_at = new Date(Date.now() - 600_000).toISOString();
      const key = sshKey('new laptop');
      for (let i = 0; i < 2; i++) {
        const r = await setKey(id, key);
        expect([r.statusCode, r.json().state, r.json().message]).toEqual([200, 'running', 'The machine is running.']);
      }
      expect([...fake.files]).toEqual([[`${instanceName(id)}:/etc/ssh/crisper_keys`, `${plain(key)}\n`]]);
      const jump = jumpKeys(await incus.listAllInstances());
      expect(jump).toContain(plain(key));
      expect(jump).not.toContain(plain(b.spec.ssh_public_key));
    });

    it('says so when the machine cannot take it yet, and brings it later', async () => {
      const { id } = await rent();
      const key = sshKey();
      expect((await setKey(id, key)).json()).toMatchObject({ state: 'running', message: expect.stringContaining('in a few minutes') });
      expect(file(id)).toBeUndefined();
      machine(id).created_at = new Date(Date.now() - 600_000).toISOString();
      await rentals.reconcileOnce();
      expect(file(id)).toBe(`${plain(key)}\n`);
    });

    it('refuses what the order refuses, a paused machine and an unknown one, and then changes nothing', async () => {
      const { id, b } = await rent();
      for (const bad of [undefined, 'hello', `command="x" ${sshKey()}`, `${sshKey()}\n${sshKey()}`, rsaKey(2048)]) expect((await setKey(id, bad)).statusCode).toBe(422);
      expect((await app.inject({ method: 'PUT', url: `/v1/rentals/${id}/ssh-key`, headers: auth })).statusCode).toBe(422);
      await post(id, 'suspend');
      const r = await setKey(id, sshKey());
      expect([r.statusCode, r.json().code]).toEqual([409, 'suspended']);
      expect(r.json().title).toContain('Resume first');
      expect(machine(id).config[KEY.sshKey]).toBe(plain(b.spec.ssh_public_key));
      expect((await setKey(newRental(), sshKey())).json().code).toBe('unknown_rental');
      await del(id);
      expect((await setKey(id, sshKey())).json().code).toBe('deleted');
    });
  });

  it('restart keeps the state and the runtime limit, and needs a running machine', async () => {
    const { id } = await rent();
    const { pid, config } = machine(id);
    const started = config[KEY.startedAt];
    expect((await post(id, 'restart')).json().state).toBe('running');
    expect(machine(id).pid).not.toBe(pid);
    expect(machine(id).config[KEY.startedAt]).toBe(started);
    expect(await states(id)).toEqual(['pending', 'running']);
    await post(id, 'suspend');
    const r = await post(id, 'restart');
    expect([r.statusCode, r.json().code]).toEqual([409, 'suspended']);
    expect(machine(id).status).toBe('Stopped');
    expect((await post(newRental(), 'restart')).statusCode).toBe(404);
  });

  it('validates input with problem+json', async () => {
    const r = await put(newRental(), body(newOwner(), { spec: { image: 'ubuntu-24.04', ssh_public_key: 'nope' } }));
    expect(r.statusCode).toBe(422);
    expect(r.headers['content-type']).toContain('application/problem+json');
    expect((await put('Bad_Id', body(newOwner()))).statusCode).toBe(400);
    expect((await put(newRental(), body('not-a-uuid'))).statusCode).toBe(422);
    expect(await store.openRentals()).toEqual([]);
  });

  it('suspend and resume, both safe to repeat', async () => {
    const { id } = await rent();
    expect((await post(id, 'suspend')).json().state).toBe('suspended');
    expect((await post(id, 'suspend')).json().state).toBe('suspended');
    expect(machine(id).config['boot.autostart']).toBe('false');
    expect((await post(id, 'resume')).json().state).toBe('running');
    expect((await post(id, 'resume')).json().state).toBe('running');
    expect(await states(id)).toEqual(['pending', 'running', 'suspended', 'running']);
  });

  it('answers in time when the machine stops slowly, and finishes in the background', async () => {
    const { id } = await rent();
    fake.stopDelay = 2500;
    const t = Date.now();
    const r = await post(id, 'suspend');
    expect(Date.now() - t).toBeLessThan(2000);
    expect(r.json()).toMatchObject({ state: 'pending', endpoints: [] });
    await settle();
    expect((await get(id)).json().state).toBe('suspended');
    expect((await states(id)).at(-1)).toBe('suspended');
  });

  it('suspends without the database', async () => {
    const { id } = await rent();
    const announce = store.announce;
    store.announce = () => Promise.reject(new Error('database down'));
    try {
      expect((await post(id, 'suspend')).json().state).toBe('suspended');
    } finally {
      store.announce = announce;
    }
    await rentals.reconcileOnce();
    expect((await states(id)).at(-1)).toBe('suspended');
  });

  it('delete is safe to repeat and cannot be undone by a late PUT', async () => {
    const { id, b } = await rent();
    expect((await del(id)).json().state).toBe('deleted');
    expect(machine(id)).toBeUndefined();
    expect((await del(id)).json().state).toBe('deleted');
    expect((await get(id)).json().state).toBe('deleted');
    expect((await put(id, b)).statusCode).toBe(409);
    expect((await post(id, 'resume')).statusCode).toBe(409);
    expect(await states(id)).toEqual(['pending', 'running', 'deleted']);
  });

  it('a delete during creation wins: the machine never starts', async () => {
    fake.holdCreates = true;
    const id = newRental();
    await put(id, body(newOwner()));
    const d = await del(id);
    expect(d.json()).toMatchObject({ state: 'pending', message: 'The machine is being deleted.' });
    fake.release();
    await settle();
    expect(machine(id)).toBeUndefined();
    expect(await states(id)).toEqual(['pending', 'deleted']);
  });

  it('a delete that comes while the create waits in the queue leaves no machine', async () => {
    fake.holdCreates = true;
    const [first, second] = [newRental(), newRental()];
    await put(first, body(newOwner()));
    const waiting = put(second, body(newOwner()));
    await new Promise((r) => setTimeout(r, 200));
    const gone = del(second);
    fake.holdCreates = false;
    await new Promise((r) => setTimeout(r, 200));
    fake.release();
    await Promise.all([waiting, gone]);
    await settle();
    expect((await get(second)).json().state).toBe('deleted');
    expect(machine(second)).toBeUndefined();
    expect((await get(first)).json().state).toBe('running');
  });

  it('unknown rental: 404, and DELETE is a success', async () => {
    const r = await get(newRental());
    expect(r.statusCode).toBe(404);
    expect(r.json().code).toBe('unknown_rental');
    expect((await post(newRental(), 'suspend')).statusCode).toBe(404);
    expect((await del(newRental())).json().state).toBe('deleted');
  });

  it('a failed create is reported in plain words, and PUT retries it', async () => {
    fake.failCreate.set('ubuntu/24.04/cloud', 'Failed getting image: no route to host');
    const { id, b } = await rent();
    const g = (await get(id)).json();
    expect(g.state).toBe('failed');
    expect(g.message).not.toContain('no route to host');
    fake.failCreate.clear();
    await put(id, b);
    await settle();
    expect((await get(id)).json().state).toBe('running');
    expect(await states(id)).toEqual(['pending', 'failed', 'pending', 'running']);
  });

  it('waits for a download that takes longer than one wait request', async () => {
    fake.holdCreates = true;
    const id = newRental();
    await put(id, body(newOwner()));
    await new Promise((r) => setTimeout(r, 1500));
    expect((await get(id)).json().state).toBe('pending');
    fake.release();
    await settle();
    expect((await get(id)).json().state).toBe('running');
  });

  it('a machine that is busy for a moment still starts', async () => {
    fake.busy = 2;
    const { id } = await rent();
    expect((await get(id)).json().state).toBe('running');
    expect(await states(id)).toEqual(['pending', 'running']);
  });

  it('a failed start is reported and resume clears it', async () => {
    const id = newRental();
    fake.failStart.add(instanceName(id));
    await put(id, body(newOwner()));
    await settle();
    expect((await get(id)).json().state).toBe('failed');
    fake.failStart.clear();
    expect((await post(id, 'resume')).json().state).toBe('running');
  });
});

describe('events', () => {
  it('match the shared schema', async () => {
    const { id } = await rent();
    await del(id);
    const dir = new URL('./schemas/', import.meta.url);
    const ajv = new Ajv2020({ strict: false });
    (addFormats as unknown as (a: Ajv2020) => void)(ajv);
    ajv.addSchema(JSON.parse(readFileSync(new URL('envelope.schema.json', dir), 'utf8')));
    const ok = ajv.compile(JSON.parse(readFileSync(new URL('rental.state_changed.schema.json', dir), 'utf8')));
    const all = await events(id);
    expect(all).toHaveLength(3);
    for (const e of all) expect(ok(e), JSON.stringify(ok.errors)).toBe(true);
  });
});

describe('usage', () => {
  it('counts running time, cpu, memory and egress once, also across a reboot, and bills nothing while stopped', async () => {
    const { id, owner } = await rent();
    const sample = async () => store.addUsage((await incus.listAllInstances(true)).filter((i) => i.config[KEY.rentalId]).map(reading));
    await sample();
    const start = await usage('2026-01-01T00:00:00Z');
    expect(start.items).toHaveLength(1);

    // An hour passes.
    const back = (hours: number) => store.pool.query('UPDATE usage_samples SET period_end = period_end - make_interval(hours => $1)', [hours]);
    await back(1);
    machine(id).usage = { cpu: 1800e9, memory: 1000, cache: 0, tx: 5000, txp: 50, rxp: 40 };
    await sample();
    const one = await usage(start.until);
    expect(one.items).toMatchObject([{ rental_id: id, owner_sub: owner, cpu_seconds: 1800, egress_bytes: 5000, storage_bytes: 10 * 1024 ** 3 }]);
    expect(one.items[0].seconds_running).toBeGreaterThanOrEqual(3600);
    expect(one.items[0].seconds_running).toBeLessThan(3610);
    expect(one.items[0].memory_byte_seconds).toBeGreaterThanOrEqual(3_600_000);

    // The cursor is exclusive: nothing twice.
    expect((await usage(one.until)).items).toEqual([]);

    // The student reboots just before the next sample: the time still counts and the counters start again.
    await store.pool.query(`UPDATE usage_samples SET period_end = period_end - interval '5 minutes'`);
    Object.assign(machine(id), { pid: 99, last_used_at: new Date().toISOString(), usage: { cpu: 7e9, memory: 0, tx: 100, txp: 1, rxp: 1 } });
    await sample();
    const two = await usage(one.until);
    expect(two.items[0]).toMatchObject({ cpu_seconds: 7, egress_bytes: 100 });
    expect(two.items[0].seconds_running).toBeGreaterThanOrEqual(300);

    // Suspended for an hour: storage only.
    await post(id, 'suspend');
    const three = await usage(two.until);
    await back(1);
    await post(id, 'resume');
    await sample();
    const four = await usage(three.until);
    expect(four.items[0].seconds_running).toBeLessThan(5);
    expect(four.items[0].storage_bytes).toBe(10 * 1024 ** 3);
  });

  it('refuses a bad since', async () => {
    expect((await app.inject({ url: '/v1/usage', headers: auth })).statusCode).toBe(400);
  });
});

describe('exports', () => {
  it('stores the copy in the bucket, reports it, and removes it from the machine', async () => {
    const { id } = await rent();
    const x = (await post(id, 'export')).json();
    expect(x.state).toBe('running');
    expect((await post(id, 'export')).json().export_id).toBe(x.export_id);
    await exports.step();
    const g = (await get(id, `/exports/${x.export_id}`)).json();
    expect(g).toMatchObject({ export_id: x.export_id, state: 'ready', bucket: 'exports', bytes: 3_000_000 });
    expect(g.key).toMatch(new RegExp(`^test/linux-instances/${id}/[0-9a-f-]+\\.tar\\.zst$`));
    expect(objects.all.get(g.key)).toBe(3_000_000);
    expect(fake.execs).toEqual([`${instanceName(id)}: copy`, `${instanceName(id)}: rm -rf /var/tmp/.crisper-copy.tar.zst`]);
    // The student may still fetch it after deleting the machine; another rental may not see it.
    await del(id);
    expect((await get(id, `/exports/${x.export_id}`)).json().state).toBe('ready');
    expect((await get(newRental(), `/exports/${x.export_id}`)).json().code).toBe('unknown_export');
    await store.pool.query(`UPDATE exports SET updated_at = now() - interval '8 days'`);
    await exports.expire();
    expect(objects.all.size).toBe(0);
    expect((await get(id, `/exports/${x.export_id}`)).statusCode).toBe(404);
  });

  it.each(['script', 'stream'] as const)('a fault in the %s: fails, stores nothing, and can be tried again', async (what) => {
    const { id } = await rent();
    if (what === 'script') fake.copyCode = 6; else fake.cutCopy = true;
    const x = (await post(id, 'export')).json();
    await expect(exports.step()).rejects.toThrow();
    expect((await get(id, `/exports/${x.export_id}`)).json().state).toBe('failed');
    expect(objects.all.size).toBe(0);
    fake.copyCode = 0;
    fake.cutCopy = false;
    const y = (await post(id, 'export')).json();
    expect(y.export_id).not.toBe(x.export_id);
    await exports.step();
    expect((await get(id, `/exports/${y.export_id}`)).json().state).toBe('ready');
  });

  it('a machine that is paused while it is copied is copied again from the start', async () => {
    const { id } = await rent();
    fake.holdCopies = true;
    fake.copyCode = 5;
    const x = (await post(id, 'export')).json();
    const step = exports.step();
    await expect.poll(() => fake.execs.length).toBe(1);
    await post(id, 'suspend');
    fake.holdCopies = false;
    const { release } = fake;
    release.call(fake);
    await expect.poll(() => fake.execs.filter((e) => e.endsWith('copy')).length).toBe(2);
    await step;
    // Twice the same answer: now it is true.
    expect((await get(id, `/exports/${x.export_id}`)).json()).toMatchObject({ state: 'failed', message: expect.stringContaining('too full') });
    expect(machine(id).status).toBe('Stopped');
  });

  it('a delete cancels a running export', async () => {
    const { id } = await rent();
    fake.holdCopies = true;
    const x = (await post(id, 'export')).json();
    const step = exports.step();
    await expect.poll(() => fake.execs.length).toBe(1);
    expect((await del(id)).json().state).toBe('deleted');
    await step;
    expect((await get(id, `/exports/${x.export_id}`)).json().state).toBe('failed');
    expect(objects.all.size).toBe(0);
  });

  it('too big: the student reads why, and it is not a fault of the service', async () => {
    const { id } = await rent();
    fake.copyCode = 3;
    const x = (await post(id, 'export')).json();
    await exports.step();
    expect((await get(id, `/exports/${x.export_id}`)).json()).toMatchObject({ state: 'failed', message: expect.stringContaining('more than 2 GB') });
  });

  it('a stopped machine runs for its copy only, also when it is deleted meanwhile', async () => {
    const { id } = await rent();
    await post(id, 'suspend');
    await post(id, 'export');
    await exports.step();
    expect(objects.all.size).toBe(1);
    expect(machine(id).status).toBe('Stopped');
    expect((await get(id)).json().state).toBe('suspended');
    fake.holdCopies = true;
    await post(id, 'export');
    const step = exports.step();
    await expect.poll(() => fake.execs.filter((e) => e.endsWith('copy')).length).toBe(2);
    expect((await del(id)).json().state).toBe('deleted');
    await step;
    expect(objects.all.size).toBe(1);
  });

  it('delete permanently leaves no copy, not even an older one', async () => {
    const { id } = await rent();
    await post(id, 'export');
    await exports.step();
    expect(objects.all.size).toBe(1);
    expect((await app.inject({ method: 'DELETE', url: `/v1/rentals/${id}?permanent=true`, headers: auth })).json().state).toBe('deleted');
    expect(objects.all.size).toBe(0);
  });
});

describe('a new machine from the copy of an old one', () => {
  const copied = async () => {
    const old = await rent();
    const x = (await post(old.id, 'export')).json().export_id as string;
    await exports.step();
    await del(old.id);
    fake.execs.length = 0;
    return { owner: old.owner, x };
  };
  const refill = async (owner: string, x: unknown, id = newRental()) => { const r = await put(id, body(owner, { restore_from: x })); await settle(); return { id, r }; };

  it('is pending until the files are in it, then runs', async () => {
    const { owner, x } = await copied();
    fake.holdRestores = true;
    const id = newRental();
    expect((await put(id, body(owner, { restore_from: x }))).statusCode).toBe(202);
    await expect.poll(() => fake.execs.at(-1)).toBe(`${instanceName(id)}: restore`);
    expect((await get(id)).json()).toMatchObject({ state: 'pending', endpoints: [], message: expect.stringContaining('Your files are being put') });
    expect(fake.files.get(`${instanceName(id)}:/var/tmp/.crisper-restore.tar.zst`)).toHaveLength(3_000_000);
    fake.holdRestores = false;
    fake.release();
    await settle();
    expect((await get(id)).json().state).toBe('running');
    expect(await states(id)).toEqual(['pending', 'running']);
    // Sent again by the core, also when the copy is gone meanwhile: nothing happens twice.
    await store.pool.query('DELETE FROM exports');
    expect((await refill(owner, x, id)).r.statusCode).toBe(202);
    expect(fake.execs.filter((e) => e.endsWith('restore'))).toHaveLength(1);
  });

  it('refuses a copy of somebody else, an unknown, a failed and an unfinished one, and makes no machine', async () => {
    const { owner, x } = await copied();
    const code = async (o: string, v: unknown) => (await refill(o, v)).r.json().code;
    expect(await code(newOwner(), x)).toBe('unknown_export');
    expect(await code(owner, newRental())).toBe('unknown_export');
    expect((await refill(owner, '../x')).r.statusCode).toBe(400);
    await store.pool.query(`UPDATE exports SET state = 'running'`);
    expect(await code(owner, x)).toBe('export_not_ready');
    expect(await code(newOwner(), x)).toBe('unknown_export');
    await store.pool.query(`UPDATE exports SET state = 'failed'`);
    expect(await code(owner, x)).toBe('unknown_export');
    rentals.hooks = {};
    expect((await refill(owner, x)).r.statusCode).toBe(501);
    expect(fake.instances.size).toBe(0);
  });

  it('too small a disk: fails with a reason and stops; a larger plan and a resume bring the files', async () => {
    const { owner, x } = await copied();
    fake.restoreCode = 5;
    const { id } = await refill(owner, x);
    expect((await get(id)).json()).toMatchObject({ state: 'failed', message: expect.stringContaining('does not fit') });
    expect(machine(id).status).toBe('Stopped');
    fake.restoreCode = 0;
    await post(id, 'resume');
    expect((await get(id)).json().state).toBe('pending');
    await rentals.reconcileOnce();
    await settle();
    expect((await get(id)).json().state).toBe('running');
  });

  it('a copy that breaks off is not unpacked; it is tried again, five times at most', async () => {
    const { owner, x } = await copied();
    objects.short = 5;
    const { id } = await refill(owner, x);
    expect(fake.execs.filter((e) => e.endsWith('restore'))).toEqual([]);
    expect((await get(id)).json().state).toBe('pending');
    for (let i = 0; i < 4; i++) { await rentals.reconcileOnce(); await settle(); }
    expect((await get(id)).json()).toMatchObject({ state: 'failed', message: expect.stringContaining('The backup is still there') });
  });

  it('a delete or a suspend does not wait for it, and a suspend forgets nothing', async () => {
    const { owner, x } = await copied();
    fake.holdRestores = true;
    const start = async () => { const id = newRental(); const n = fake.execs.length; await put(id, body(owner, { restore_from: x })); await expect.poll(() => fake.execs.slice(n).some((e) => e.endsWith('restore'))).toBe(true); return id; };
    const a = await start();
    expect((await del(a)).json().state).toBe('deleted');
    const b = await start();
    expect((await post(b, 'suspend')).json().state).toBe('suspended');
    fake.holdRestores = false;
    await post(b, 'resume');
    await rentals.reconcileOnce();
    await settle();
    expect((await get(b)).json().state).toBe('running');
  });

  it('keeps an old copy while a machine is filled from it, but not one that must go', async () => {
    const { owner, x } = await copied();
    fake.holdRestores = true;
    const id = newRental();
    await put(id, body(owner, { restore_from: x }));
    await expect.poll(() => fake.execs.some((e) => e.endsWith('restore'))).toBe(true);
    await store.pool.query(`UPDATE exports SET updated_at = now() - interval '8 days'`);
    await exports.expire();
    expect(objects.all.size).toBe(1);
    await store.pool.query(`UPDATE exports SET state = 'failed'`);
    await exports.expire();
    expect(objects.all.size).toBe(0);
  });
});

describe('capacity, bars and weekly hours', () => {
  const capacity = async () => (await app.inject({ url: '/v1/capacity', headers: auth })).json();
  const bars = async (id: string) => (await get(id, '/usage')).json();
  const week = async () => (await app.inject({ url: '/v1/usage/week', headers: auth })).json();
  const calm = () => { rentals.capacity.load = () => ({ perCpu: 0.2, freeMemory: 0.5 }); };
  /** Monday 00:00 in India, computed another way than the service does. */
  const monday = () => { const t = new Date(Date.now() + 5.5 * 3_600_000); return Date.UTC(t.getUTCFullYear(), t.getUTCMonth(), t.getUTCDate() - (t.getUTCDay() + 6) % 7) - 5.5 * 3_600_000; };

  it('normal, busy and full, with the places that run', async () => {
    calm();
    expect(await capacity()).toEqual({ state: 'normal', used: 0, total: 15 });
    const { id } = await rent();
    rentals.capacity.load = () => ({ perCpu: 1.2, freeMemory: 0.5 });
    expect(await capacity()).toEqual({ state: 'busy', used: 1, total: 15 });
    rentals.capacity.load = () => ({ perCpu: 0.2, freeMemory: 0.05 });
    expect((await capacity()).state).toBe('busy');
    cfg.capacity.maxMachines = 1;
    expect(await capacity()).toEqual({ state: 'full', used: 1, total: 1 });
    await post(id, 'suspend');
    calm();
    expect(await capacity()).toEqual({ state: 'normal', used: 0, total: 1 });
    cfg.capacity.maxRented = 1;
    expect((await capacity()).state).toBe('full');
    cfg.capacity.maxRented = 30;
    fake.pool.total = 18 * 1024 ** 3; // 80 percent less 10 GiB: not even 5 GiB left
    expect((await capacity()).state).toBe('full');
  });

  it('reads the real load of this computer', () => {
    const l = rentals.capacity.load();
    expect(l.perCpu).toBeGreaterThanOrEqual(0);
    expect(l.freeMemory).toBeGreaterThan(0);
    expect(l.freeMemory).toBeLessThan(1);
  });

  it('processor and memory in percent of the plan, without files in the cache; paused: null', async () => {
    const { id } = await rent();
    const u = machine(id).usage;
    Object.assign(u, { memory: 900 * 1024 ** 2, cache: 389 * 1024 ** 2 });
    const busy = setInterval(() => { u.cpu += 0.02 * 1e9 * 0.25; }, 20); // a quarter of a processor, half of the plan
    const v = await bars(id);
    clearInterval(busy);
    expect(v).toMatchObject({ rental_id: id, state: 'running', memory_percent: 50 });
    expect(v.cpu_percent).toBeGreaterThan(20);
    expect(v.cpu_percent).toBeLessThan(80);
    u.cpu += 1e15;
    expect(await bars(id)).toEqual(v); // the second page gets the same measurement
    await post(id, 'suspend');
    await new Promise((r) => setTimeout(r, 5100));
    expect(await bars(id)).toMatchObject({ state: 'suspended', cpu_percent: null, memory_percent: null });
    expect((await get(newRental(), '/usage')).json().code).toBe('unknown_rental');
  }, 15_000);

  it('a dead machine has no bars, and that is no error', async () => {
    const { id } = await rent();
    fake.dead.add(instanceName(id));
    expect(await bars(id)).toMatchObject({ cpu_percent: null, memory_percent: null });
    fake.dead.clear();
  });

  it('counts running seconds of this week up to now, splits a sample at Monday, and keeps deleted rentals', async () => {
    const { id, owner } = await rent();
    const start = monday();
    const since = Date.now() - start;
    const ago = Math.min(since, 600_000);
    machine(id).last_used_at = new Date(Date.now() - ago).toISOString();
    let w = await week();
    expect(Date.parse(w.week_start)).toBe(start);
    expect(w.items).toHaveLength(1);
    expect(Math.abs(w.items[0].seconds_running - ago / 1000)).toBeLessThan(5);
    // A sample of one hour that ended ten minutes after midnight, and one of last week.
    const add = (end: number, seconds: number) => store.pool.query(
      `INSERT INTO usage_samples (rental_id, owner_sub, period_end, seconds_running, cpu_seconds, memory_byte_seconds, storage_bytes, egress_bytes, tx_packets, rx_packets) VALUES ($1, $2, $3, $4, 0, 0, 0, 0, 0, 0)`, [id, owner, new Date(end), seconds]);
    await del(id);
    await store.pool.query('TRUNCATE usage_samples, usage_counters');
    await add(start - 1000, 5000);
    if (since > 600_000) await add(start + 600_000, 3600);
    w = await week();
    expect(w.items).toEqual(since > 600_000 ? [{ rental_id: id, owner_sub: owner, seconds_running: 600 }] : []);
    expect((await bars(id)).week).toEqual({ starts_at: new Date(start).toISOString(), seconds_running: since > 600_000 ? 600 : 0 });
  });

  it('a stop and a start do not lose or double seconds', async () => {
    const { id } = await rent();
    const now = Date.now();
    if (now - monday() < 1_000_000) return; // the numbers below need a quarter of an hour of this week
    machine(id).last_used_at = new Date(now - 900_000).toISOString();
    await post(id, 'suspend');
    expect(Math.abs((await week()).items[0].seconds_running - 900)).toBeLessThan(5);
    await post(id, 'resume');
    expect(Math.abs((await week()).items[0].seconds_running - 900)).toBeLessThan(5);
  });

  it('needs the token of the core', async () => {
    for (const url of ['/v1/capacity', '/v1/usage/week', `/v1/rentals/${newRental()}/usage`]) expect((await app.inject({ url })).statusCode).toBe(401);
  });
});

describe('sleep, time limit and dead machines', () => {
  const HOUR = 3_600_000;
  const sleeper = () => new Sleep(incus, store, rentals, cfg, app.log);
  /** Unused since `ms` ago, with one quiet reading. */
  const quiet = async (id: string, ms: number, cpu = 1e9) => {
    const past = new Date(Date.now() - ms).toISOString();
    Object.assign(machine(id), { created_at: past, last_used_at: past, usage: { cpu, memory: 1, cache: 0, tx: 1000, txp: 20, rxp: 20 } });
    machine(id).config[KEY.startedAt] = past;
    await store.pool.query('UPDATE rentals SET active_at = $2 WHERE rental_id = $1', [id, past]);
    await store.addUsage([reading({ ...(await incus.withState((await incus.findInstance(instanceName(id)))!)) })]);
  };

  it('stops a machine nobody uses, says so, and a start wakes it', async () => {
    const { id } = await rent();
    await quiet(id, 30 * 60_000);
    await sleeper().pass();
    const v = (await get(id)).json();
    expect(v.state).toBe('running');
    expect(Date.parse(v.sleeps_at) - Date.parse(v.idle_since)).toBe(HOUR);
    await quiet(id, HOUR + 1000);
    await sleeper().pass();
    expect((await get(id)).json()).toMatchObject({ state: 'suspended', reason: 'idle', idle_since: null, sleeps_at: null, message: expect.stringContaining('sleeps') });
    const { rows } = await store.pool.query('SELECT payload FROM outbox ORDER BY n DESC LIMIT 1');
    expect(rows[0].payload.data).toMatchObject({ state: 'suspended', reason: 'idle' });
    await rentals.reconcileOnce();
    expect(machine(id).status).toBe('Stopped');
    expect((await post(id, 'start')).json()).toMatchObject({ state: 'running', reason: null });
    await sleeper().pass();
    expect(machine(id).status).toBe('Running');
  });

  it('a login, a running job or a missing reading keeps it awake; 0 switches sleep off', async () => {
    const { id } = await rent();
    cfg.bastionInstance = 'bastion';
    await quiet(id, 2 * HOUR);
    fake.connections = `0 0 10.210.0.2:51000 ${machine(id).devices.eth0!['ipv4.address']}:22\n`;
    await sleeper().pass();
    expect(machine(id).status).toBe('Running');
    fake.connections = '';
    await quiet(id, 2 * HOUR, 2 * 3600 * 1e9 * 0.2);
    await sleeper().pass();
    expect(machine(id).status).toBe('Running');
    await quiet(id, 2 * HOUR);
    await store.pool.query('TRUNCATE usage_samples');
    await sleeper().pass();
    expect(machine(id).status).toBe('Running');
    await quiet(id, 2 * HOUR);
    cfg.idleMinutes = 0;
    await sleeper().pass();
    expect(machine(id).status).toBe('Running');
  });

  it('sleep stops the clock of a session but does not wind it back', async () => {
    const { id } = await rent({ plan: plan({ max_runtime_seconds: 7200 }) });
    await quiet(id, HOUR + 60_000);
    await sleeper().pass();
    machine(id).config[KEY.sleptAt] = new Date(Date.now() - 5 * HOUR).toISOString();
    machine(id).config[KEY.startedAt] = new Date(Date.now() - 6 * HOUR).toISOString();
    await post(id, 'start');
    expect(Math.round((Date.now() - Date.parse(machine(id).config[KEY.startedAt]!)) / 60_000)).toBe(60);
  });

  it('warns 15 and 5 minutes before the end, once each, and then stops with a reason', async () => {
    const { id } = await rent({ plan: plan({ max_runtime_seconds: 3600 }) });
    const left = async (min: number) => { machine(id).config[KEY.startedAt] = new Date(Date.now() - HOUR + min * 60_000).toISOString(); await rentals.reconcileOnce(); };
    await left(20);
    expect(fake.execs).toEqual([]);
    await left(14);
    await rentals.reconcileOnce();
    expect(fake.execs).toEqual([expect.stringContaining('ends in about 14 minutes')]);
    await left(4);
    expect(fake.execs).toHaveLength(2);
    await left(0);
    expect((await get(id)).json()).toMatchObject({ state: 'suspended', reason: 'time_over' });
  });

  it('starts a machine again whose first process is dead, also when Incus needs more than one attempt', async () => {
    const { id } = await rent();
    const { pid } = machine(id);
    fake.dead.add(instanceName(id));
    fake.stuck = 1;
    await expect(rentals.reconcileOnce()).rejects.toThrow('timed out');
    expect((await states(id)).at(-1)).toBe('pending');
    await rentals.reconcileOnce();
    expect(machine(id).pid).not.toBe(pid);
    expect((await get(id)).json().state).toBe('running');
  });

  it('deletes a dead machine', async () => {
    const { id } = await rent();
    fake.dead.add(instanceName(id));
    fake.stuck = 1;
    await del(id);
    await settle();
    await rentals.reconcileOnce();
    expect((await get(id)).json().state).toBe('deleted');
    expect(machine(id)).toBeUndefined();
  });

  it('counts machines that are awake, and all rented ones, separately', async () => {
    cfg.capacity.maxMachines = 1;
    cfg.capacity.maxRented = 2;
    const a = await rent();
    expect((await put(newRental(), body(newOwner()))).json().code).toBe('full');
    await post(a.id, 'suspend');
    const b = await rent();
    const r = await post(a.id, 'start');
    expect([r.statusCode, r.json().code]).toEqual([409, 'full']);
    expect(r.json().title).toContain('Your files are safe');
    await post(b.id, 'suspend');
    expect((await put(newRental(), body(newOwner()))).json().code).toBe('full');
    expect((await post(a.id, 'start')).json().state).toBe('running');
  });

  it('public pages are locked', async () => {
    const c = (await app.inject({ url: '/v1/capabilities', headers: auth })).json();
    expect(c.public_exposure).toBe(false);
    const spec = (exposure: string) => ({ image: 'ubuntu-24.04', ssh_public_key: sshKey(), exposure });
    expect((await put(newRental(), body(newOwner(), { spec: spec('public') }))).json()).toMatchObject({ status: 409, code: 'exposure_locked' });
    expect((await put(newRental(), body(newOwner(), { spec: spec('campus') }))).statusCode).toBe(202);
  });
});

describe('reconciler', () => {
  it('stops a suspended machine someone started, and starts one that should run', async () => {
    const a = await rent();
    const b = await rent();
    await post(a.id, 'suspend');
    machine(a.id).status = 'Running'; // started by hand
    machine(b.id).status = 'Stopped'; // the student typed poweroff
    await rentals.reconcileOnce();
    expect(machine(a.id).status).toBe('Stopped');
    expect(machine(b.id).status).toBe('Running');
  });

  it('does not restart a machine that was suspended after the list was read', async () => {
    const { id } = await rent();
    const list = incus.listAllInstances.bind(incus);
    incus.listAllInstances = async () => {
      const old = await list();
      old.find((i) => i.name === instanceName(id))!.status = 'Stopped';
      await post(id, 'suspend');
      return old;
    };
    await rentals.reconcileOnce();
    expect((await get(id)).json().state).toBe('suspended');
  });

  it('finishes a create, a delete and a missing machine after a crash', async () => {
    const created = await rent();
    const deleted = await rent();
    const lost = await rent();
    const never = newRental();
    machine(created.id).status = 'Stopped';
    await store.pool.query(`UPDATE rentals SET state = 'pending' WHERE rental_id = $1`, [created.id]);
    await store.markDeleting(deleted.id);
    fake.instances.delete(`${projectName(lost.owner)}/${instanceName(lost.id)}`);
    await store.announce(never, newOwner(), 'pending', 'x');
    const restarted = new Rentals(incus, store, cfg, app.log);
    await restarted.reconcileOnce();
    expect((await get(created.id)).json().state).toBe('running');
    expect((await get(deleted.id)).json().state).toBe('deleted');
    expect(machine(deleted.id)).toBeUndefined();
    expect((await get(lost.id)).json().state).toBe('failed');
    expect((await get(never)).json().state).toBe('failed');
  });

  it('one broken rental does not stop the others', async () => {
    const a = await rent();
    const b = await rent();
    machine(a.id).config[KEY.plan] = 'broken';
    machine(b.id).status = 'Stopped';
    await expect(rentals.reconcileOnce()).rejects.toThrow();
    expect(machine(b.id).status).toBe('Running');
  });

  it('suspends after max_runtime_seconds, counted from the last resume', async () => {
    const { id } = await rent({ plan: plan({ max_runtime_seconds: 3600 }) });
    await rentals.reconcileOnce();
    expect(machine(id).status).toBe('Running');
    machine(id).config[KEY.startedAt] = new Date(Date.now() - 3_601_000).toISOString();
    // Repeating resume on a running machine does not buy more time.
    await post(id, 'resume');
    await rentals.reconcileOnce();
    expect((await get(id)).json().state).toBe('suspended');
    await post(id, 'resume');
    await rentals.reconcileOnce();
    expect((await get(id)).json().state).toBe('running');
  });
});

describe('capacity of the host', () => {
  const gib = 1024 ** 3;
  const full = async (r: ReturnType<typeof put>) => { const x = await r; return [x.statusCode, x.json().code]; };

  it('refuses a machine the memory does not cover, also when asked for at the same moment', async () => {
    fake.hostMemory = 5 * gib; // 80 % = 4 machines of 1 GiB
    const all = await Promise.all(Array.from({ length: 6 }, () => put(newRental(), body(newOwner()))));
    await settle();
    expect(all.map((r) => r.statusCode).sort()).toEqual([202, 202, 202, 202, 409, 409]);
    expect(all.find((r) => r.statusCode === 409)!.json().code).toBe('full');
    expect((await store.openRentals()).filter((r) => r.state === 'failed').map((r) => r.reason)).toEqual(Array(2).fill(expect.stringContaining('no room')));
  });

  it('takes no more machines than MAX_RENTED, stopped ones included, and leaves the others alone', async () => {
    cfg.capacity.maxRented = 2;
    const a = await rent();
    const b = await rent();
    await post(a.id, 'suspend');
    expect(await full(put(newRental(), body(newOwner())))).toEqual([409, 'full']);
    expect((await post(a.id, 'resume')).json().state).toBe('running');
    await app.inject({ method: 'DELETE', url: `/v1/rentals/${b.id}`, headers: auth });
    await settle();
    expect((await put(newRental(), body(newOwner()))).statusCode).toBe(202);
  });

  it('a suspended machine gives its memory back and needs room to resume', async () => {
    fake.hostMemory = 1.5 * gib;
    const a = await rent();
    await post(a.id, 'suspend');
    const b = await rent();
    expect(await full(post(a.id, 'resume'))).toEqual([409, 'full']);
    expect((await get(a.id)).json().state).toBe('suspended');
    await rentals.reconcileOnce();
    expect(machine(a.id).status).toBe('Stopped');
    await post(b.id, 'suspend');
    expect((await post(a.id, 'resume')).json().state).toBe('running');
  });

  it('counts disks of suspended machines, and a bigger plan but not a smaller one', async () => {
    fake.pool.total = 25 * gib; // 80 % = 20 GiB
    const a = await rent();
    await post(a.id, 'suspend');
    const b = await rent();
    expect(await full(put(newRental(), body(newOwner())))).toEqual([409, 'full']);
    expect(await full(put(b.id, { ...b.b, plan: plan({ storage_gib: 11 }) }))).toEqual([409, 'full']);
    fake.pool.total = 10 * gib; // over the limit already: what takes nothing more still works
    expect((await put(b.id, { ...b.b, plan: plan({ memory_mib: 512 }) })).statusCode).toBe(202);
    expect((await post(a.id, 'resume')).statusCode).toBe(200);
  });

  it('removes the oldest day of snapshots when the pool runs low, and only then', async () => {
    const a = await rent();
    const b = await rent();
    for (const m of [machine(a.id), machine(b.id)]) m.snapshots = ['2026-01-01', '2026-01-02'].map((d) => ({ name: `daily-${d}`, created_at: `${d}T00:00:00Z` }));
    fake.pool = { used: 80, total: 100 };
    const pass = async () => rentals.capacity.relieve((await rentals.capacity.shares(await incus.listAllInstances())).pool);
    expect(await pass()).toBe(0);
    fake.pool.used = 90;
    expect(await pass()).toBe(2);
    expect([a, b].map((m) => machine(m.id).snapshots.map((s) => s.name))).toEqual([['daily-2026-01-02'], ['daily-2026-01-02']]);
  });
});

describe('a machine that is being deleted while Incus reads the list', () => {
  it('comes without its config and does not stop anything', async () => {
    const { id } = await rent();
    const gone = await rent();
    (machine(gone.id) as { config: unknown }).config = null;
    expect((await incus.listAllInstances(true)).map((i) => i.name)).toEqual([instanceName(id)]);
    expect(await incus.findInstance(instanceName(gone.id))).toBeNull();
    await rentals.capacity.relieve(1);
    expect((await get(id)).json().state).toBe('running');
  });
});

describe('operating systems', () => {
  const images = async () => (await app.inject({ url: '/v1/images', headers: auth })).json().items as { id: string; name: string; note: string }[];
  const wish = (image: unknown) => ({ image, ssh_public_key: sshKey() });

  it('lists only what is in the settings and really on this machine', async () => {
    expect((await app.inject({ url: '/v1/images' })).statusCode).toBe(401);
    expect((await images()).map((i) => i.id)).toEqual(['ubuntu-24.04', 'debian-12']); // development: from a remote server
    cfg.images = { kali: { alias: 'c/kali' }, 'debian-13': { alias: 'c/debian-13' }, 'fedora-44': { alias: 'c/fedora' } };
    fake.images = ['c/kali', 'c/debian-13', 'c/something-else'];
    const list = await images();
    expect(list.map((i) => i.id)).toEqual(['debian-13', 'kali']);
    expect(Object.keys(list[0]!)).toEqual(['id', 'name', 'note']);
    // The image is missing here: refused at once, and nothing is left behind.
    const r = await put(newRental(), body(newOwner(), { spec: wish('fedora-44') }));
    expect([r.statusCode, r.json().code]).toEqual([400, 'unknown_image']);
    expect(r.json().title).toContain('"fedora-44" is not offered');
    for (const bad of ['windows', '../x', 'A', '', 7, undefined, '__proto__']) expect((await put(newRental(), body(newOwner(), { spec: wish(bad) }))).statusCode, String(bad)).toBe(400);
    expect(fake.instances.size).toBe(0);
  });

  it('a machine keeps its system when that leaves the list', async () => {
    const { id, b } = await rent();
    cfg.images = { 'debian-12': cfg.images['debian-12']! };
    expect((await put(id, { ...b, plan: plan({ memory_mib: 2048 }) })).statusCode).toBe(202);
    expect(machine(id).config['limits.memory']).toBe('2048MiB');
    expect((await put(id, { ...b, spec: { ...b.spec, image: 'debian-12' } })).statusCode).toBe(409);
    expect((await put(newRental(), body(newOwner()))).statusCode).toBe(400);
  });

  it('says so when Incus does not answer, instead of an empty list', async () => {
    await fake.stop();
    expect((await app.inject({ url: '/v1/images', headers: auth })).statusCode).toBeGreaterThanOrEqual(500);
    await fake.start();
  });
});

describe('virtual machines', () => {
  const vm = (over: Record<string, unknown> = {}) => plan({ cpu_millicores: 1000, extra: { instance_type: 'vm' }, ...over });
  beforeEach(() => { cfg.allowVms = true; });

  it('uses the VM image and settings, and refuses an image without one', async () => {
    cfg.images = { 'ubuntu-24.04': { alias: 'c/ubuntu', vmAlias: 'c/ubuntu-vm' }, 'debian-12': { alias: 'c/debian' } };
    fake.images = ['c/ubuntu', 'c/debian'];
    const { id } = await rent({ plan: vm() });
    expect(machine(id)).toMatchObject({ type: 'virtual-machine', source: { alias: 'c/ubuntu-vm' }, status: 'Running' });
    expect(machine(id).config).toMatchObject({ 'limits.cpu': '1', 'security.secureboot': 'true', 'security.agent.metrics': 'false', 'security.guestapi': 'false' });
    expect((await put(newRental(), body(newOwner(), { plan: vm(), spec: { image: 'debian-12', ssh_public_key: sshKey() } }))).statusCode).toBe(422);
  });

  it('usage comes from the metrics of the host, not from the state', async () => {
    const { id } = await rent({ plan: vm() });
    machine(id).usage = { cpu: 7_000_000_000, memory: 300_000_000, cache: 0, tx: 5, txp: 1, rxp: 1 };
    const r = reading((await incus.listAllInstances(true)).find((i) => i.name === instanceName(id))!).running!;
    expect(r).toMatchObject({ cpuNs: 7_000_000_000, memoryBytes: 300_000_000, txBytes: 5 });
    expect(reading(await incus.withState((await incus.findInstance(instanceName(id)))!)).running).toMatchObject({ cpuNs: 7_000_000_000 });
  });

  it('changes its size only while stopped', async () => {
    const { id, b } = await rent({ plan: vm() });
    const r = await put(id, { ...b, plan: vm({ memory_mib: 2048 }) });
    expect([r.statusCode, r.json().code]).toEqual([409, 'must_be_stopped']);
    await post(id, 'suspend');
    expect((await put(id, { ...b, plan: vm({ memory_mib: 2048 }) })).statusCode).toBe(202);
    expect(machine(id).config['limits.memory']).toBe('2048MiB');
  });
});
