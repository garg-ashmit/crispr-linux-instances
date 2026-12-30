/**
 * One big file written without a pause, to the end of the disk, with different settings: does the machine live, and how fast is it? The first
 * case is how it was, and the machine is expected to die: then the service and deploy/walls.sh must get it running again and delete it.
 * About 25 minutes, so only with PRESSURE=1 (dev/test-machine.sh pressure). Changes settings of the host and puts them back.
 */
import { readFile, writeFile } from 'node:fs/promises';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { instanceName, projectName } from '../../src/incus/policy.js';
import { plan } from '../helpers.js';
import { type Lab, type Machine, cfg, incus, live, run, sh, startLab } from './lab.js';

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
const DEFAULT = ['vm.dirty_ratio=20', 'vm.dirty_background_ratio=10'];
const SMALL = ['vm.dirty_bytes=67108864', 'vm.dirty_background_bytes=16777216'];

describe.skipIf(!live || process.env.PRESSURE !== '1')('one big file (live Incus)', { timeout: 1_500_000 }, () => {
  let lab: Lab;
  const table: string[] = [];
  // Not in the PATH of the tests.
  const sysctl = (values: readonly string[]) => run('/usr/sbin/sysctl', ['-q', '-w', ...values]);
  const guard = (action: string) => run('systemctl', [action, 'crisper-walls']);
  beforeAll(async () => { lab = await startLab(); }, 60_000);
  afterAll(async () => {
    console.log(table.join('\n'));
    // Whatever went wrong before: no machine may stay, the next tests need the room.
    await sysctl(SMALL).catch(() => undefined);
    await guard('restart').catch(() => undefined);
    await lab.close();
  }, 600_000);

  it('a program that wants too much memory is killed, and the machine goes on', async () => {
    const m = await lab.rent();
    // Time for crisper-walls to do with the machine what it does with every machine.
    await wait(35_000);
    const t = Date.now();
    const hog = await sh(m, 'head -c 3G /dev/zero | tail > /dev/null', 120_000);
    const seconds = Math.round((Date.now() - t) / 1000);
    const alive = (await sh(m, 'echo alive', 30_000)).out.trim() === 'alive';
    table.push(`PRESSURE memory hog | ${alive ? 'machine lives' : 'MACHINE DOES NOT ANSWER'} after ${seconds} s`);
    await lab.rentals.delete(m.id);
    expect(alive).toBe(true);
    expect(hog.code).not.toBe(0);
    expect(seconds).toBeLessThan(110);
  });

  it.each([
    ['as before', '100iops', DEFAULT], ['small dirty only', '100iops', SMALL], ['as shipped', '', SMALL],
  ] as const)('%s', async (name, limit, dirty) => {
    const m: Machine = await lab.rent({ plan: plan({ storage_gib: 5 }) });
    const [project, inst] = [projectName(m.owner), instanceName(m.id)];
    const cg = `/sys/fs/cgroup/lxc.payload.${project}_${inst}`;
    await sysctl(dirty);
    if (limit) {
      // Without the guard: it would add its own operations again and help a dead machine.
      await guard('stop');
      await run('incus', ['config', 'device', 'set', inst, 'root', `limits.write=${limit}`, '--project', project]);
      await writeFile(`${cg}/io.max`, `${(await readFile(`${cg}/io.max`, 'utf8')).split(' ')[0]} wbps=max`);
    } else {
      await guard('restart');
      await wait(5000);
    }
    const io = (await readFile(`${cg}/io.max`, 'utf8')).trim();
    const t = Date.now();
    const full = await sh(m, 'dd if=/dev/zero of=$HOME/fill bs=1M', 1_200_000);
    const seconds = (Date.now() - t) / 1000;
    const alive = (await sh(m, 'echo alive')).out.trim() === 'alive';
    const mb = Number((await sh(m, 'stat -c %s $HOME/fill')).out) / 1e6;
    table.push(`PRESSURE ${name} | ${io} | ${alive ? `lives, ${Math.round(mb)} MB, ${(mb / seconds).toFixed(1)} MB per second` : `DIED after ${Math.round(seconds)} s`}`);
    await guard('start');
    if (name === 'as before' && !alive) {
      const back = Date.now();
      for (let i = 0; i < 40 && (await sh(m, 'true')).code !== 0; i++) { await lab.rentals.reconcileOnce().catch(() => undefined); await wait(10_000); }
      expect((await sh(m, 'echo alive')).out.trim()).toBe('alive');
      table.push(`PRESSURE a dead machine ran again after ${Math.round((Date.now() - back) / 1000)} s`);
    } else if (name === 'as shipped') {
      expect(alive).toBe(true);
      expect(full.out).toMatch(/No space left|quota/i);
    }
    await lab.rentals.delete(m.id);
    for (let i = 0; i < 40 && (await lab.rentals.get(m.id)).state !== 'deleted'; i++) { await wait(10_000); await lab.rentals.reconcileOnce().catch(() => undefined); }
    expect((await lab.rentals.get(m.id)).state).toBe('deleted');
    expect(await incus.findInstance(inst)).toBeNull();
    expect(cfg.diskWrite).toBeTruthy();
  });
});
