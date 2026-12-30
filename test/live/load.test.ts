/** Many students at the same moment, and what happens to the storage pool. Set LOAD=<machines> for more than 12. */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type Lab, type Machine, cfg, incus, live, run, sh, startLab } from './lab.js';
import { instanceName, projectName } from '../../src/incus/policy.js';
import { newOwner, plan } from '../helpers.js';

const N = Number(process.env.LOAD ?? 12);
const small = plan({ cpu_millicores: 200, memory_mib: 256, storage_gib: 2, max_processes: 200 });
const mine = async (ms: Machine[]) => (await incus.listAllInstances()).filter((i) => ms.some((m) => i.name === instanceName(m.id)));

describe.skipIf(!live)('many machines (live Incus)', () => {
  let lab: Lab;
  let all: Machine[];
  beforeAll(async () => {
    lab = await startLab();
    const owners = Array.from({ length: Math.ceil(N / 2) }, newOwner);
    const t = Date.now();
    all = await Promise.all(Array.from({ length: N }, (_, i) => lab.rent({ plan: small, owner: owners[i >> 1]!, ready: false })));
    console.log(`${N} machines running after ${Math.round((Date.now() - t) / 1000)} s`);
  }, 1_800_000);
  afterAll(() => lab.close(), 900_000);

  it('all run, each with its own address and host uid range', async () => {
    const list = await mine(all);
    for (const i of list.filter((x) => x.status !== 'Running')) {
      console.log('NOT RUNNING', i.name, new Date().toISOString(), i.last_used_at, JSON.stringify((await incus.getInstance(i.project, i.name))?.status), JSON.stringify(await incus.getState(i.project, i.name)));
      console.log((await run('sh', ['-c', `incus info ${i.name} --project ${i.project} --show-log | tail -30; journalctl -u incus --since -3min --no-pager | tail -40; dmesg | grep -iE 'oom|killed' | tail`])).stdout);
    }
    expect(list.map((i) => i.status)).toEqual(Array(N).fill('Running'));
    expect(new Set(list.map((i) => i.devices.eth0!['ipv4.address'])).size).toBe(N);
    expect(new Set(list.map((i) => i.config['volatile.idmap.base'])).size).toBe(N);
  });

  it('two machines of the same student cannot reach each other either', async () => {
    expect((await sh(all[0]!, `timeout 5 bash -c 'echo > /dev/tcp/${all[1]!.view.endpoints[0]!.host}/22'`)).code).not.toBe(0);
  }, 60_000);

  it('suspend, resume, restart and reconcile all at once end in the right state', async () => {
    const work = all.map((m, i) => i % 3 === 0 ? lab.rentals.suspend(m.id) : i % 3 === 1 ? lab.rentals.restart(m.id) : lab.rentals.suspend(m.id).then(() => lab.rentals.resume(m.id)));
    await Promise.all([...work, lab.rentals.reconcileOnce(), lab.rentals.reconcileOnce()]);
    while (lab.rentals.background.size) await Promise.all([...lab.rentals.background]);
    await lab.rentals.reconcileOnce();
    const states = await Promise.all(all.map(async (m) => (await lab.rentals.get(m.id)).state));
    expect(states).toEqual(all.map((_, i) => (i % 3 === 0 ? 'suspended' : 'running')));
  }, 900_000);

  it('snapshots survive neither the pool alarm nor the machine, and the pool gets its space back', async () => {
    const m = all[1]!;
    const used = async () => (await incus.poolSpace(cfg.storagePool)).used;
    // The pool is shared: what the others write would be counted here.
    await Promise.all(all.filter((x) => x !== m).map((x) => lab.rentals.suspend(x.id)));
    while (lab.rentals.background.size) await Promise.all([...lab.rentals.background]);
    await sh(m, 'head -c 300M /dev/urandom > $HOME/big; sync');
    await incus.wait((await incus.call('POST', `/1.0/instances/${instanceName(m.id)}/snapshots?project=${projectName(m.owner)}`, { name: 'daily-x' })).operation);
    await sh(m, 'head -c 300M /dev/urandom > $HOME/big; sync');
    const before = await used();
    const free = await lab.rentals.capacity.relieve(0.99);
    expect(free).toBe(1);
    for (let i = 0; i < 60 && before - await used() < 200 * 1024 ** 2; i++) await new Promise((r) => setTimeout(r, 1000));
    expect(before - await used()).toBeGreaterThan(200 * 1024 ** 2);
    expect((await sh(m, 'ls -s $HOME/big')).code).toBe(0);
  }, 300_000);

  it('a full host says so and touches nothing', async () => {
    const share = cfg.capacity.memoryShare;
    cfg.capacity.memoryShare = 0.01;
    try {
      const before = (await incus.listAllInstances()).length;
      await expect(lab.rent({ plan: small })).rejects.toThrow(/no room/);
      expect((await incus.listAllInstances()).length).toBe(before);
    } finally {
      cfg.capacity.memoryShare = share;
    }
  });

  it('deletes them all at once and leaves nothing', async () => {
    await Promise.all(all.map((m) => lab.rentals.delete(m.id)));
    while (lab.rentals.background.size) await Promise.all([...lab.rentals.background]);
    expect(await mine(all)).toEqual([]);
    const { stdout } = await run('incus', ['storage', 'volume', 'list', cfg.storagePool, '--all-projects', '--format', 'csv']);
    for (const m of all) expect(stdout).not.toContain(instanceName(m.id));
  }, 900_000);
});
