/**
 * Sleep on a real machine: does one that nobody uses really get quiet enough, with all that a system does by itself? And do a login and a
 * running job keep it awake? Four minutes stand for the hour, readings come every 20 seconds; what counts as use is as in the service.
 */
import { spawn } from 'node:child_process';
import { mkdtemp, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Bastion } from '../../src/bastion.js';
import { KEY, instanceName } from '../../src/incus/policy.js';
import { Sleep } from '../../src/sleep.js';
import { reading } from '../../src/usage.js';
import { type Lab, type Machine, cfg, incus, live, log, run, sh, startLab } from './lab.js';

const IDLE = 4;
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe.skipIf(!live || !cfg.bastionInstance)('sleep (live Incus)', { timeout: 60_000 }, () => {
  const mine = { ...cfg, idleMinutes: IDLE, usage: { ...cfg.usage, intervalSeconds: 20 } };
  let lab: Lab;
  let quiet: Machine;
  let login: Machine;
  let job: Machine;
  let keys: string;
  let ssh: string[];
  let timer: NodeJS.Timeout;
  const faults: unknown[] = [];
  const state = async (m: Machine) => (await lab.rentals.get(m.id)).state;
  const asleep = async (m: Machine, minutes: number) => { for (let i = 0; i < minutes * 6; i++) { if (await state(m) === 'suspended') return true; await wait(10_000); } return false; };

  beforeAll(async () => {
    lab = await startLab(mine);
    keys = await mkdtemp(join(tmpdir(), 'keys-'));
    await run('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-f', join(keys, 'k')]);
    const key = await readFile(join(keys, 'k.pub'), 'utf8');
    [quiet, login, job] = await Promise.all([lab.rent({ key }), lab.rent({ key }), lab.rent()]) as [Machine, Machine, Machine];
    await new Bastion(incus, cfg.bastionInstance!).sync();
    const o = ['-i', join(keys, 'k'), '-o', 'BatchMode=yes', '-o', 'StrictHostKeyChecking=no', '-o', 'UserKnownHostsFile=/dev/null', '-o', 'LogLevel=ERROR', '-o', 'ConnectTimeout=10'];
    ssh = [...o, '-o', `ProxyCommand=ssh ${o.join(' ')} -p 2222 -W %h:%p jump@${process.env.HOST_MGMT_IP}`];
    const sleep = new Sleep(incus, lab.store, lab.rentals, mine, log);
    const ours = new Set([quiet, login, job].map((m) => m.id));
    let busy = false;
    timer = setInterval(() => {
      if (busy) return;
      busy = true;
      void (async () => {
        await lab.store.addUsage((await incus.listAllInstances(true)).filter((i) => ours.has(i.config[KEY.rentalId] ?? '')).map(reading));
        await sleep.pass();
      })().catch((e: unknown) => faults.push(e)).finally(() => { busy = false; });
    }, 20_000);
  }, 900_000);
  afterAll(async () => { clearInterval(timer); await lab.close(); }, 300_000);

  it('stops the unused machine, not the one with a login and not the one with a job', async () => {
    // A login that only waits, and a job of a fifth of a processor that nobody watches.
    const open = spawn('ssh', [...ssh, `student@${login.view.endpoints[0]!.host}`, 'cat'], { stdio: ['pipe', 'ignore', 'inherit'] });
    await sh(job, 'nohup sh -c "while :; do timeout 0.2 sh -c \'while :; do :; done\'; sleep 0.8; done" >/dev/null 2>&1 &');
    await sh(quiet, 'echo keep > $HOME/marker; sync');
    const t = Date.now();
    try {
      expect(await asleep(quiet, 25)).toBe(true);
      console.log(`SLEEP the unused machine was stopped after ${((Date.now() - t) / 60_000).toFixed(1)} minutes, setting ${IDLE}`);
      expect(await lab.rentals.get(quiet.id)).toMatchObject({ reason: 'idle', endpoints: [] });
      expect((await incus.findInstance(instanceName(quiet.id)))!.status).toBe('Stopped');
      // The others had at least as long.
      await wait(Math.max(0, (IDLE + 2) * 60_000 - (Date.now() - t)));
      expect([await state(login), await state(job)]).toEqual(['running', 'running']);
      expect(open.exitCode).toBeNull();
    } finally {
      open.kill();
    }
  }, 2_400_000);

  it('a start wakes it with its files, and the student gets in again', async () => {
    const t = Date.now();
    await lab.rentals.resume(quiet.id);
    await new Bastion(incus, cfg.bastionInstance!).sync();
    let out = '';
    for (let i = 0; i < 60 && !out; i++) { out = (await run('ssh', [...ssh, `student@${quiet.view.endpoints[0]!.host}`, 'cat marker'], { timeout: 30_000 }).catch(() => ({ stdout: '' }))).stdout; if (!out) await wait(1000); }
    console.log(`SLEEP awake again, login after ${Math.round((Date.now() - t) / 1000)} s`);
    expect(out.trim()).toBe('keep');
  }, 300_000);

  it('after the logout and the end of the job the others sleep too', async () => {
    await sh(job, 'pkill -f "while :"; true');
    expect(await asleep(login, 25)).toBe(true);
    expect(await asleep(job, 25)).toBe(true);
    expect(faults).toEqual([]);
  }, 3_100_000);
});
