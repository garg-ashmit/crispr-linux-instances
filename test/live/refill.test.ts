/** A copy made while the machine runs, a new machine filled from it, and the bars of a page, on a real Incus. */
import { Readable } from 'node:stream';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Exports, type ObjectStore } from '../../src/exports.js';
import { LiveUsage } from '../../src/usage.js';
import { type Lab, type Machine, incus, live, log, sh, startLab } from './lab.js';

describe.skipIf(!live)('a new machine from an old copy (live Incus)', { timeout: 60_000 }, () => {
  let lab: Lab;
  let exports: Exports;
  let old: Machine;
  const kept = new Map<string, Buffer[]>();
  const objects: ObjectStore = {
    put: async (k, s) => { const b: Buffer[] = []; for await (const c of s) b.push(c as Buffer); kept.set(k, b); },
    get: async (k) => Readable.from(kept.get(k)!), delete: async (k) => { kept.delete(k); },
  };
  beforeAll(async () => {
    lab = await startLab();
    exports = new Exports(incus, lab.store, lab.rentals, objects, 'test', log);
    lab.rentals.hooks = { restorable: (o, id) => exports.restorable(o, id), restore: (i, id, s) => exports.restore(i, id, s), cancelExport: (id) => exports.cancel(id) };
    old = await lab.rent();
  }, 600_000);
  afterAll(() => lab.close(), 300_000);

  it('brings the files home, with owner and rights, and leaves nothing behind', async () => {
    await sh(old, 'mkdir -m 700 work; echo mine > "work/a file"; chmod 640 "work/a file"; head -c 50M /dev/urandom > big; sha256sum big > big.sum; sudo sh -c "echo setting > /etc/mine.conf"');
    const x = await exports.start(old.id);
    await exports.step();
    expect((await exports.get(old.id, x.id)).state).toBe('ready');
    expect((await lab.rentals.get(old.id)).state).toBe('running');
    await lab.rentals.delete(old.id);
    const t = Date.now();
    const m = await lab.rent({ owner: old.owner, from: x.id });
    console.log(`REFILL ${Math.round([...kept.values()][0]!.reduce((n, b) => n + b.length, 0) / 1e6)} MB, running after ${Math.round((Date.now() - t) / 1000)} s`);
    expect((await sh(m, 'cat "work/a file"; stat -c "%U %a" work "work/a file"')).out).toBe('mine\nstudent 700\nstudent 640\n');
    expect((await sh(m, 'sha256sum -c --quiet big.sum')).code).toBe(0);
    expect((await sh(m, 'test -s last-machine/packages.txt && tar -xOf last-machine/etc.tar etc/mine.conf')).out.trim()).toBe('setting');
    expect((await sh(m, 'sudo ls -A /var/tmp')).out).not.toContain('crisper');
    old = m;
  }, 900_000);

  it('bars: low when quiet, processor red under load, files in the cache do not count', async () => {
    const usage = new LiveUsage(incus, lab.store, lab.rentals);
    await sh(old, 'cat big > /dev/null; head -c 400M /dev/zero > zero; cat zero > /dev/null', 200_000);
    await new Promise((r) => setTimeout(r, 10_000));
    const quiet = await usage.get(old.id);
    const work = sh(old, 'timeout 25 sh -c "while :; do :; done"');
    await new Promise((r) => setTimeout(r, 15_000));
    const busy = await usage.get(old.id);
    await work;
    const cached = (await incus.getState((await lab.rentals.mustFind(old.id)).project, (await lab.rentals.mustFind(old.id)).name))!.memory!.usage / 1024 ** 2;
    console.log(`BARS quiet ${JSON.stringify(quiet)} busy ${JSON.stringify(busy)}, memory with files ${Math.round(cached)} MiB of 1024`);
    expect(quiet.memory_percent).toBeLessThan(40);
    expect(busy.cpu_percent).toBeGreaterThan(70);
    expect(busy.week.seconds_running).toBeGreaterThan(quiet.week.seconds_running);
    expect((await lab.rentals.capacity.room()).used).toBeGreaterThan(0);
  }, 400_000);
});
