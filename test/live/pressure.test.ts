/**
 * One big file written without a pause, to the end of the disk, with different settings: does the machine live, and how fast is it? The first
 * case is how it was, and the machine is expected to die: then the service and deploy/walls.sh must get it running again and delete it.
 * About 30 minutes, so only with PRESSURE=1 (dev/test-machine.sh pressure). Changes settings of the host and puts them back.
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
  const guard = (action: string) => run('systemctl', [action, 'crisper-walls']);
  beforeAll(async () => { lab = await startLab(); }, 60_000);
  afterAll(async () => {
    await run('sysctl', ['-q', '-w', ...SMALL]);
    await guard('restart');
    console.log(table.join('\n'));
    await lab.close();
  }, 600_000);

  it.each([
    ['as before', '100iops', 'max', DEFAULT], ['brake only', '100iops', '85', DEFAULT], ['small dirty only', '100iops', 'max', SMALL], ['both', '100iops', '85', SMALL], ['as shipped', '', '85', SMALL],
  ] as const)('%s', async (name, limit, high, dirty) => {
    const m: Machine = await lab.rent({ plan: plan({ storage_gib: 5 }) });
    const [project, inst] = [projectName(m.owner), instanceName(m.id)];
    const cg = `/sys/fs/cgroup/lxc.payload.${project}_${inst}`;
    const first = (await readFile(`${cg}/memory.high`, 'utf8')).trim();
    await guard('stop');
    await run('sysctl', ['-q', '-w', ...dirty]);
    if (limit) {
      await run('incus', ['config', 'device', 'set', inst, 'root', `limits.write=${limit}`, '--project', project]);
      await writeFile(`${cg}/io.max`, `${(await readFile(`${cg}/io.max`, 'utf8')).split(' ')[0]} wbps=max`);
    }
    if (high === 'max') await writeFile(`${cg}/memory.high`, 'max'); else await guard('start').then(() => wait(5000));
    const io = (await readFile(`${cg}/io.max`, 'utf8')).trim();
    const t = Date.now();
    const full = await sh(m, 'dd if=/dev/zero of=$HOME/fill bs=1M', 1_200_000);
    const seconds = (Date.now() - t) / 1000;
    const alive = (await sh(m, 'echo alive')).out.trim() === 'alive';
    const mb = Number((await sh(m, 'stat -c %s $HOME/fill')).out) / 1e6;
    table.push(`PRESSURE ${name} | ${io} | memory.high ${first} -> ${high} | ${alive ? `lives, ${Math.round(mb)} MB, ${(mb / seconds).toFixed(1)} MB per second` : `DIED after ${Math.round(seconds)} s`}`);
    if (name === 'as before' && !alive) {
      await guard('start');
      const back = Date.now();
      for (let i = 0; i < 40 && (await sh(m, 'true')).code !== 0; i++) { await lab.rentals.reconcileOnce().catch(() => undefined); await wait(10_000); }
      expect((await sh(m, 'echo alive')).out.trim()).toBe('alive');
      table.push(`PRESSURE a dead machine ran again after ${Math.round((Date.now() - back) / 1000)} s`);
    } else if (name !== 'as before' && name !== 'small dirty only' && name !== 'brake only') {
      expect(alive).toBe(true);
      expect(full.out).toMatch(/No space left|quota/i);
    }
    await guard('start');
    await lab.rentals.delete(m.id);
    for (let i = 0; i < 40 && (await lab.rentals.get(m.id)).state !== 'deleted'; i++) { await wait(10_000); await lab.rentals.reconcileOnce().catch(() => undefined); }
    expect((await lab.rentals.get(m.id)).state).toBe('deleted');
    expect(await incus.findInstance(inst)).toBeNull();
    expect(cfg.diskWrite).toBeTruthy();
  });
});
