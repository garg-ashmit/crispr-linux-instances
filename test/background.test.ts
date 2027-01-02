import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import Fastify from 'fastify';
import { runner } from 'node-pg-migrate';
import { Registry } from 'prom-client';
import { bastionUserData, Bastion, JUMP_KEYS, jumpKeys } from '../src/bastion.js';
import { Incus, type Instance } from '../src/incus/client.js';
import { KEY, type Plan, instanceName } from '../src/incus/policy.js';
import { Loops } from '../src/loops.js';
import { relayOnce } from '../src/outbox.js';
import { Leader } from '../src/store.js';
import { suspicions } from '../src/usage.js';
import { FakeIncus } from './fake-incus.js';
import { freshStore, newOwner, newRental, plan } from './helpers.js';

let db: Awaited<ReturnType<typeof freshStore>>;
beforeAll(async () => { db = await freshStore(); });
afterAll(() => db.drop());

describe('leader and loops', () => {
  it('only one copy leads, and another takes over when it goes', async () => {
    const a = new Leader(db.url);
    const b = new Leader(db.url);
    expect(await a.hold()).toBe(true);
    expect(await a.hold()).toBe(true);
    expect(await b.hold()).toBe(false);
    await a.release();
    expect(await b.hold()).toBe(true);
    expect(await a.hold()).toBe(false);
    await b.release();
  });

  it('notices a lost connection', async () => {
    const a = new Leader(db.url);
    await a.hold();
    await db.store.pool.query(`SELECT pg_terminate_backend(pid) FROM pg_locks WHERE locktype = 'advisory' AND database = (SELECT oid FROM pg_database WHERE datname = current_database()) AND pid <> pg_backend_pid()`);
    const b = new Leader(db.url);
    await expect.poll(() => b.hold()).toBe(true);
    expect(await a.hold()).toBe(false);
    await b.release();
  });

  it('a pass that did nothing is not a success', async () => {
    const metrics = new Registry();
    const loops = new Loops(new Leader(db.url), Fastify({ logger: false }).log, metrics);
    let n = 0;
    loops.start('x', 0.01, async () => { n++; return false; });
    await expect.poll(() => n).toBeGreaterThan(1);
    await loops.stop();
    expect(await metrics.metrics()).not.toContain('loop_last_success_timestamp_seconds{');
  });

  it('a failing pass is counted and tried again', async () => {
    const metrics = new Registry();
    const loops = new Loops(new Leader(db.url), Fastify({ logger: false }).log, metrics);
    let n = 0;
    loops.start('x', 0.01, async () => { if (++n < 3) throw new Error('boom'); });
    await expect.poll(() => n).toBeGreaterThan(3);
    await loops.stop();
    const text = await metrics.metrics();
    expect(text).toContain('loop_errors_total{loop="x"} 2');
    expect(text).toMatch(/loop_last_success_timestamp_seconds\{loop="x"\} \d+/);
    const after = n;
    await new Promise((r) => setTimeout(r, 50));
    expect(n).toBe(after);
  });
});

describe('outbox relay', () => {
  it('sends in order, and keeps what the broker did not confirm', async () => {
    const id = newRental();
    const owner = newOwner();
    for (const s of ['pending', 'running', 'suspended'] as const) await db.store.announce(id, owner, s, s);
    const sent: string[] = [];
    await expect(relayOnce(db.store.pool, async (_k, m) => {
      const state = JSON.parse(m.toString()).data.state;
      if (state === 'running') throw new Error('broker gone');
      sent.push(state);
    })).rejects.toThrow('broker gone');
    await relayOnce(db.store.pool, async (k, m) => { expect(k).toBe('rental.state_changed'); sent.push(JSON.parse(m.toString()).data.state); });
    expect(sent).toEqual(['pending', 'running', 'suspended']);
  });
});

describe('bastion', () => {
  const inst = (key: string, ip: string, over: Partial<Instance> = {}): Instance => ({
    name: instanceName(ip), project: 'p', status: 'Running', type: 'container', created_at: '', devices: { eth0: { 'ipv4.address': ip } },
    config: { [KEY.rentalId]: newRental(), [KEY.sshKey]: key, [KEY.desired]: 'running' }, ...over,
  });

  it('lets a key reach only its own running machines', () => {
    const out = jumpKeys([
      inst('ssh-ed25519 AAA', '10.210.0.17'), inst('ssh-ed25519 BBB', '10.210.0.18'), inst('ssh-ed25519 AAA', '10.210.0.16'),
      inst('ssh-ed25519 CCC', '10.210.0.19', { status: 'Stopped' }), inst('ssh-ed25519 DDD', '10.210.0.20', { config: {} }),
    ]);
    expect(out).toBe(
      'restrict,port-forwarding,permitopen="10.210.0.16:22",permitopen="10.210.0.17:22" ssh-ed25519 AAA\n'
      + 'restrict,port-forwarding,permitopen="10.210.0.18:22" ssh-ed25519 BBB\n');
  });

  it('is pushed only when something changed', async () => {
    const fake = new FakeIncus();
    await fake.start();
    const incus = new Incus(fake.socket);
    const b = new Bastion(incus, 'bastion');
    await b.sync();
    expect(fake.files.get(`bastion:${JUMP_KEYS}`)).toBe('');
    fake.files.clear();
    await b.sync();
    expect(fake.files.size).toBe(0);
    await incus.close();
    await fake.stop();
  });

  it('jump user gets no shell', () => {
    const conf = JSON.parse(bastionUserData('jump').replace('#cloud-config\n', '')).write_files[0].content;
    for (const line of ['MaxSessions 0', 'PasswordAuthentication no', 'AllowUsers jump', 'PermitTunnel no']) expect(conf).toContain(line);
  });
});

describe('abuse detection', () => {
  const a = { hours: 6, cpuShare: 0.9, packetsPerSecond: 100 };
  const row = (over: object) => ({ rental_id: 'x', seconds: 21_600, cpu: 100, egressBytes: 1e6, txPackets: 1e4, rxPackets: 1e4, ...over });
  const kinds = (over: object) => suspicions([row(over)], new Map([['x', plan() as Plan]]), a).map((s) => s.kind);

  it('reports mining and scanning, not normal use', () => {
    expect(kinds({})).toEqual([]);
    expect(kinds({ cpu: 21_600 * 0.5 * 0.95 })).toEqual(['mining']);
    expect(kinds({ cpu: 1700, seconds: 3600 })).toEqual([]); // one busy hour is a build
    expect(kinds({ txPackets: 5e6, egressBytes: 5e6 * 60, rxPackets: 1e5 })).toEqual(['scanning']);
    expect(kinds({ txPackets: 5e6, egressBytes: 5e6 * 60, rxPackets: 1e7 })).toEqual([]); // acknowledging a big download
  });

  it('ignores old mining usage after an admin allows the machine again, until it mines for a full new window', async () => {
    const rentalId = '00000000-0000-4000-8000-000000000099';
    const owner = '00000000-0000-4000-8000-000000000001';
    const p = new Map([[rentalId, plan() as Plan]]);
    const now = Date.now();
    const allowAt = new Date(now - 20 * 60_000); // allowed 20 minutes ago
    const addSample = (end: Date, seconds: number, cpu: number) => db.store.pool.query(
      `INSERT INTO usage_samples (rental_id, owner_sub, period_end, seconds_running, cpu_seconds, memory_byte_seconds, storage_bytes, egress_bytes, tx_packets, rx_packets)
       VALUES ($1,$2,$3,$4,$5,0,0,0,0,0)`,
      [rentalId, owner, end, seconds, cpu],
    );
    // Old 6 h mining before allowAt:
    await addSample(new Date(allowAt.getTime() - 60_000), 6 * 3600, 6 * 3600 * 0.5 * 0.96);
    // Without cutoff it triggers mining:
    expect(suspicions(await db.store.activity(6, undefined, now), p, a).map((s) => s.kind)).toEqual(['mining']);
    // 20 min normal use after allowAt: stays ON (old samples ignored!):
    await addSample(new Date(now - 5_000), 20 * 60, 20 * 60 * 0.1);
    const afterAllow = await db.store.activity(6, new Map([[rentalId, allowAt]]), now);
    expect(afterAllow).toHaveLength(1);
    expect(Math.round(afterAllow[0]!.seconds)).toBe(20 * 60);
    expect(suspicions(afterAllow, p, a)).toEqual([]);
    // Mining again for a full 6 h window after allowAt: triggers again!
    const later = now + 6 * 3600_000;
    await addSample(new Date(later - 5_000), 6 * 3600, 6 * 3600 * 0.5 * 0.96);
    const afterRemine = await db.store.activity(6, new Map([[rentalId, allowAt]]), later);
    expect(suspicions(afterRemine, p, a).map((s) => s.kind)).toEqual(['mining']);
  });
});

describe('migrations', () => {
  it('go down to an empty database and up again', async () => {
    const other = await freshStore();
    const tables = async () => (await other.store.pool.query("SELECT count(*)::int AS n FROM information_schema.tables WHERE table_schema = 'public' AND table_name <> 'pgmigrations'")).rows[0].n;
    const run = (direction: 'up' | 'down') => runner({ databaseUrl: other.url, dir: 'migrations', direction, count: Infinity, migrationsTable: 'pgmigrations', log: () => undefined });
    expect(await tables()).toBe(5);
    await run('down');
    expect(await tables()).toBe(0);
    await run('up');
    expect(await tables()).toBe(5);
    await other.drop();
  });
});
