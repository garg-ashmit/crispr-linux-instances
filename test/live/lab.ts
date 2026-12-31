/** Shared by the live tests: real machines through the real Rentals class. */
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import Fastify from 'fastify';
import { loadConfig } from '../../src/config.js';
import { Incus } from '../../src/incus/client.js';
import { Rentals, type RentalView } from '../../src/rentals.js';
import type { Store } from '../../src/store.js';
import { instanceName, projectName } from '../../src/incus/policy.js';
import { freshStore, newOwner, newRental, plan, sshKey } from '../helpers.js';

export const run = promisify(execFile);
export const live = process.env.INCUS_LIVE === '1';
export const IMAGE = process.env.LIVE_IMAGE ?? 'ubuntu-24.04';
export const cfg = loadConfig({ ENV_NAME: 'dev', MAX_MACHINES: '100', OIDC_ISSUER: 'http://unused', DATABASE_URL: 'unused', ...process.env });
export const log = Fastify({ logger: process.env.LIVE_LOG === '1' }).log;
export const incus = new Incus(cfg.incusSocket);

export interface Machine { id: string; owner: string; view: RentalView }

export interface Lab {
  rentals: Rentals;
  store: Store;
  rent: (o?: { key?: string; plan?: object; owner?: string; ready?: boolean; from?: string }) => Promise<Machine>;
  /** Restarts it and waits until it is up: the answer may be "pending" while it still stops. */
  restart: (m: Machine) => Promise<void>;
  close: () => Promise<void>;
}

export async function startLab(over: Partial<typeof cfg> = {}): Promise<Lab> {
  const db = await freshStore();
  const rentals = new Rentals(incus, db.store, { ...cfg, ...over }, log);
  const machines: Machine[] = [];
  return {
    rentals, store: db.store,
    async rent(o = {}) {
      const id = newRental();
      const owner = o.owner ?? newOwner();
      const m: Machine = { id, owner, view: undefined as never };
      machines.push(m);
      await rentals.put(id, { owner_sub: owner, plan: o.plan ?? plan({ storage_gib: 2 }), spec: { image: IMAGE, ssh_public_key: o.key ?? sshKey() }, ...(o.from && { restore_from: o.from }) });
      m.view = await rentals.get(id);
      for (let i = 0; i < 600 && !m.view.endpoints.length; i++) {
        await new Promise((r) => setTimeout(r, 1000));
        m.view = await rentals.get(id);
        if (m.view.state === 'failed') throw new Error(m.view.message);
      }
      if (!m.view.endpoints.length) throw new Error(`machine ${id} did not get an address`);
      // cloud-init finished = key installed, packages in place. A VM answers only when its agent is up.
      if (o.ready !== false) {
        for (let i = 0; i < 120 && (await sh(m, 'true')).code !== 0; i++) await new Promise((r) => setTimeout(r, 1000));
        await sh(m, 'cloud-init status --wait >/dev/null || true', 600_000);
      }
      return m;
    },
    async restart(m) {
      await rentals.restart(m.id);
      while (rentals.background.size) await Promise.all([...rentals.background]);
      for (let i = 0; i < 120; i++) {
        if ((await rentals.get(m.id)).state === 'running' && (await sh(m, 'test -S /run/dbus/system_bus_socket || test -d /run/sshd')).code === 0) return;
        await new Promise((r) => setTimeout(r, 1000));
      }
      throw new Error(`machine ${m.id} is not up after a restart`);
    },
    async close() {
      await Promise.allSettled(machines.map((m) => rentals.delete(m.id)));
      while (rentals.background.size) await Promise.all([...rentals.background]);
      // Empty projects of the throw-away owners.
      for (const owner of new Set(machines.map((m) => m.owner))) await incus.call('DELETE', `/1.0/projects/${projectName(owner)}`).catch(() => undefined);
      await incus.close();
      await db.drop();
    },
  };
}

/** What the kernel shows in io.max for the disk limits of the settings. */
export function ioMax(): RegExp {
  const part = (v: string | undefined, c: string) => (!v ? '' : v.endsWith('iops') ? `(?=.*\\b${c}iops=${parseInt(v, 10)}\\b)` : `(?=.*\\b${c}bps=${parseInt(v, 10)}000000\\b)`);
  return new RegExp(`${part(cfg.diskRead, 'r')}${part(cfg.diskWrite, 'w')}`);
}

/** Run a shell command inside the machine as the student (uid 1000). Never throws: returns the exit code. */
export async function sh(m: Machine, cmd: string, timeout = 120_000): Promise<{ code: number; out: string }> {
  try {
    const r = await run('incus', ['exec', '--project', projectName(m.owner), instanceName(m.id), '--user', '1000', '--group', '1000', '--env', 'HOME=/home/student', '--cwd', '/home/student', '--', 'sh', '-c', cmd], { timeout, maxBuffer: 1 << 24 });
    return { code: 0, out: r.stdout + r.stderr };
  } catch (e) {
    const err = e as { code?: number; stdout?: string; stderr?: string };
    return { code: typeof err.code === 'number' ? err.code : 1, out: `${err.stdout ?? ''}${err.stderr ?? ''}` };
  }
}
