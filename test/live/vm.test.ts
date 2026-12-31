/** Virtual machines. Needs KVM on the Incus host and an image with a VM variant; run with ALLOW_VMS=1. */
import { mkdtemp, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Bastion } from '../../src/bastion.js';
import { Exports, type ObjectStore } from '../../src/exports.js';
import { KEY, instanceName } from '../../src/incus/policy.js';
import { reading } from '../../src/usage.js';
import { IMAGE, type Lab, type Machine, cfg, incus, live, log, run, sh, startLab } from './lab.js';
import { plan } from '../helpers.js';

const vm = (over: object = {}) => plan({ cpu_millicores: 1000, memory_mib: 1024, storage_gib: 5, extra: { instance_type: 'vm' }, ...over });
const reach = async (m: Machine, host: string, port: number) => (await sh(m, `timeout 5 bash -c 'echo > /dev/tcp/${host}/${port}'`)).code;

describe.skipIf(!live || !cfg.allowVms)('virtual machine (live Incus)', { timeout: 120_000 }, () => {
  let lab: Lab;
  let v: Machine;
  let c: Machine;
  let keys: string;
  const usage = async () => reading((await incus.listAllInstances(true)).find((i) => i.config[KEY.rentalId] === v.id)!).running!;
  const up = async () => { for (let i = 0; i < 90 && (await sh(v, 'true')).code !== 0; i++) await new Promise((r) => setTimeout(r, 1000)); };

  beforeAll(async () => {
    lab = await startLab();
    keys = await mkdtemp(join(tmpdir(), 'keys-'));
    for (const k of ['a', 'new']) await run('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-f', join(keys, k)]);
    [v, c] = await Promise.all([lab.rent({ key: await readFile(join(keys, 'a.pub'), 'utf8'), plan: vm() }), lab.rent()]);
  }, 1_200_000);
  afterAll(() => lab.close(), 300_000);

  it('is a real VM with the size of the plan', async () => {
    expect((await sh(v, 'systemd-detect-virt')).out.trim()).toMatch(/kvm|qemu/);
    expect((await sh(v, 'nproc')).out.trim()).toBe('1');
    const mib = Number((await sh(v, "awk '/MemTotal/ {print int($2/1024)}' /proc/meminfo")).out);
    expect(mib).toBeGreaterThan(800);
    expect(mib).toBeLessThanOrEqual(1024);
    const gib = Number((await sh(v, "df --output=size -BG / | tail -1 | tr -dc 0-9")).out);
    expect(gib).toBeGreaterThanOrEqual(4);
    expect(gib).toBeLessThanOrEqual(5);
  });

  it('has the same network walls as a container', async () => {
    expect(await reach(v, '1.1.1.1', 443)).toBe(0);
    const gw = cfg.gatewayCidr.split('/')[0]!;
    for (const [host, port] of [[c.view.endpoints[0]!.host, 22], [gw, 22], [gw, 8443], ['169.254.169.254', 80], ['192.168.1.1', 80], ['10.0.0.1', 80], [process.env.HOST_MGMT_IP!, 22]] as const)
      expect(await reach(v, host, port), `${host}:${port}`).not.toBe(0);
    expect(await reach(c, v.view.endpoints[0]!.host, 22)).not.toBe(0);
    // Root inside changes the address and the MAC: nothing gets out.
    const nic = (await sh(v, "ip -o route get 1.1.1.1 | sed 's/.* dev \\([^ ]*\\).*/\\1/'")).out.trim();
    await sh(v, `sudo ip addr add ${c.view.endpoints[0]!.host}/32 dev ${nic}`);
    expect((await sh(v, `curl -s -m 5 --interface ${c.view.endpoints[0]!.host} https://1.1.1.1`)).code).not.toBe(0);
    await sh(v, `sudo ip addr del ${c.view.endpoints[0]!.host}/32 dev ${nic}`);
    expect(await reach(v, '1.1.1.1', 443)).toBe(0);
  });

  it('has no Incus socket inside', async () => {
    expect((await sh(v, 'sudo curl -s -m 5 --unix-socket /dev/incus/sock http://x/1.0')).code).not.toBe(0);
  });

  it('usage is counted by the host, also when the student stops the agent', async () => {
    const before = await usage();
    expect(before.memoryBytes).toBeGreaterThan(0);
    await sh(v, 'timeout 5 sh -c "while :; do :; done"; curl -s -o /dev/null https://deb.debian.org/');
    await new Promise((r) => setTimeout(r, 9000)); // Incus keeps the figures for 8 seconds
    const after = await usage();
    expect(after.cpuNs - before.cpuNs).toBeGreaterThan(3e9);
    expect(after.txBytes).toBeGreaterThan(before.txBytes);
    await sh(v, 'sudo systemd-run --on-active=1 systemctl stop incus-agent');
    await new Promise((r) => setTimeout(r, 12_000));
    const blind = await usage();
    expect(blind.cpuNs).toBeGreaterThanOrEqual(after.cpuNs);
    expect(blind.memoryBytes).toBeGreaterThan(0);
    expect(blind.txBytes).toBeGreaterThanOrEqual(after.txBytes);
    expect((await lab.rentals.restart(v.id)).state).toMatch(/running|pending/);
    while (lab.rentals.background.size) await Promise.all([...lab.rentals.background]);
    await up();
  }, 240_000);

  it('logs in through the bastion, and with a changed key', async () => {
    const o = ['-i', join(keys, 'a'), '-o', 'BatchMode=yes', '-o', 'StrictHostKeyChecking=no', '-o', 'UserKnownHostsFile=/dev/null', '-o', 'LogLevel=ERROR', '-o', 'ConnectTimeout=10'];
    const login = () => run('ssh', [...o, '-o', `ProxyCommand=ssh ${o.join(' ')} -p 2222 -W %h:%p jump@${process.env.HOST_MGMT_IP}`, `student@${v.view.endpoints[0]!.host}`, 'hostname']);
    await new Bastion(incus, cfg.bastionInstance!).sync();
    expect((await login()).stdout.trim()).toBe(instanceName(v.id));
    const age = Date.now() - Date.parse(v.view.created_at!);
    if (age < 125_000) await new Promise((r) => setTimeout(r, 125_000 - age));
    await lab.rentals.put(v.id, { owner_sub: v.owner, plan: vm(), spec: { image: IMAGE, ssh_public_key: await readFile(join(keys, 'new.pub'), 'utf8') } });
    await new Bastion(incus, cfg.bastionInstance!).sync();
    await expect(login()).rejects.toThrow();
    o[1] = join(keys, 'new');
    expect((await login()).stdout.trim()).toBe(instanceName(v.id));
  }, 240_000);

  it('gets bigger while stopped and keeps its files', async () => {
    await sh(v, 'echo keep > $HOME/marker; sync');
    await lab.rentals.suspend(v.id);
    while (lab.rentals.background.size) await Promise.all([...lab.rentals.background]);
    expect((await lab.rentals.get(v.id)).state).toBe('suspended');
    const key = (await incus.findInstance(instanceName(v.id)))!.config[KEY.sshKey];
    await lab.rentals.put(v.id, { owner_sub: v.owner, plan: vm({ memory_mib: 1536, storage_gib: 6 }), spec: { image: IMAGE, ssh_public_key: key } });
    await lab.rentals.resume(v.id);
    while (lab.rentals.background.size) await Promise.all([...lab.rentals.background]);
    await up();
    expect((await sh(v, 'cat $HOME/marker')).out.trim()).toBe('keep');
    expect(Number((await sh(v, "awk '/MemTotal/ {print int($2/1024)}' /proc/meminfo")).out)).toBeGreaterThan(1200);
  }, 300_000);

  it('exports', async () => {
    let bytes = 0;
    const objects: ObjectStore = { put: async (_k, s) => { for await (const x of s) bytes += (x as Buffer).length; }, get: () => Promise.reject(new Error('unused')), delete: async () => undefined };
    const exports = new Exports(incus, lab.store, lab.rentals, objects, 'test', log);
    const x = await exports.start(v.id);
    await exports.step();
    expect((await exports.get(v.id, x.id)).state).toBe('ready');
    expect(bytes).toBeGreaterThan(50e6);
  }, 900_000);
});
