/**
 * One operating system on a real Incus: everything a student does with one machine, and the same walls as for all others. Needs nothing in the
 * machine but sh, bash, sudo and curl. LIVE_IMAGE=<id>; dev/test-machine.sh systems runs it for one system after the other.
 */
import { mkdtemp, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Bastion } from '../../src/bastion.js';
import { instanceName } from '../../src/incus/policy.js';
import { SYSTEMS } from '../../src/systems.js';
import { IMAGE, type Lab, type Machine, cfg, incus, ioMax, live, run, sh, startLab } from './lab.js';
import { plan } from '../helpers.js';

const INSTALL: Record<string, string> = {
  apt: 'sudo apt-get -q update && sudo DEBIAN_FRONTEND=noninteractive apt-get -qy install tree', dnf: 'sudo dnf -qy install tree',
  zypper: 'sudo zypper -nq install tree', pacman: 'sudo pacman -Syu --noconfirm tree', apk: 'sudo apk -q add -U tree',
};
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe.skipIf(!live || !cfg.bastionInstance)(`${IMAGE} (live Incus)`, { timeout: 120_000 }, () => {
  let lab: Lab;
  let a: Machine;
  let b: Machine;
  let keys: string;
  let seconds = 0;
  const system = SYSTEMS[IMAGE]!;
  const pub = (k: string) => readFile(join(keys, `${k}.pub`), 'utf8');
  /** The student's own way in: through the jump host with their key. */
  const login = async (cmd: string, key = 'a', user = 'student', m = a) => {
    const o = ['-i', join(keys, key), '-o', 'IdentitiesOnly=yes', '-o', 'BatchMode=yes', '-o', 'StrictHostKeyChecking=no', '-o', 'UserKnownHostsFile=/dev/null', '-o', 'LogLevel=ERROR', '-o', 'ConnectTimeout=10'];
    try {
      return { code: 0, out: (await run('ssh', [...o, '-o', `ProxyCommand=ssh ${o.join(' ')} -p 2222 -W %h:%p jump@${process.env.HOST_MGMT_IP}`, `${user}@${m.view.endpoints[0]!.host}`, cmd], { timeout: 60_000 })).stdout };
    } catch (e) {
      return { code: 1, out: String((e as { stderr?: string }).stderr) };
    }
  };
  const until = async (what: string, ok: () => Promise<boolean>, tries = 120) => { for (let i = 0; i < tries; i++) { if (await ok()) return; await wait(1000); } throw new Error(`${what}: not in time`); };
  const reach = async (host: string, port: number) => (await sh(a, `timeout 5 bash -c 'echo > /dev/tcp/${host}/${port}'`)).code === 0;

  beforeAll(async () => {
    lab = await startLab();
    keys = await mkdtemp(join(tmpdir(), 'keys-'));
    for (const k of ['a', 'other', 'new']) await run('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-f', join(keys, k)]);
    const t = Date.now();
    a = await lab.rent({ key: await pub('a'), plan: plan({ storage_gib: 5 }), ready: false });
    await new Bastion(incus, cfg.bastionInstance!).sync();
    await until('first login', async () => (await login('true')).code === 0, 180);
    seconds = Math.round((Date.now() - t) / 1000);
    // The other student, with a key for the jump host too.
    b = await lab.rent({ key: await pub('other'), plan: plan({ storage_gib: 5 }) });
    await sh(a, 'cloud-init status --wait >/dev/null || true', 300_000);
    await new Bastion(incus, cfg.bastionInstance!).sync();
  }, 900_000);
  afterAll(() => lab.close(), 300_000);

  it('starts cleanly, says what it must say, and nobody else gets in', async () => {
    const image = (await run('incus', ['image', 'list', cfg.images[IMAGE]!.alias, '-f', 'csv', '-c', 's'])).stdout.trim();
    const used = (await sh(a, 'df -Pm / | tail -1')).out.trim().split(/\s+/)[2];
    console.log(`SYSTEM ${IMAGE} | image ${image} | ${used} MB used in a new machine | first login after ${seconds} s`);
    expect((await sh(a, 'cloud-init status --long')).out).toMatch(/^status: done/m);
    expect((await sh(a, 'cat /etc/motd')).out).toContain('This machine is not backed up.');
    if (system.login) expect((await sh(a, 'cat /etc/motd')).out).toContain(system.login);
    expect((await login('true', 'other')).code).not.toBe(0); // the jump host refuses
    expect((await login('true', 'a', 'root')).code).not.toBe(0);
    const rules = (await sh(a, 'sudo sh -c "PATH=$PATH:/usr/sbin:/sbin; sshd -T"')).out.toLowerCase();
    for (const line of ['passwordauthentication no', 'kbdinteractiveauthentication no', 'permitrootlogin no', 'authenticationmethods publickey', 'allowusers student']) expect(rules).toContain(line);
    // Nobody has a password that could be guessed.
    expect((await sh(a, `sudo awk -F: '$2 !~ /^[!*]/ {print $1}' /etc/shadow`)).out.trim()).toBe('');
  });

  it('sudo works, a package installs, names and the internet work', async () => {
    expect((await login('sudo id -u')).out.trim()).toBe('0');
    const manager = /Packages: (\w+)/.exec(system.note)?.[1] ?? 'apt';
    const r = await sh(a, INSTALL[manager]!, 900_000);
    expect(r.code, r.out.slice(-800)).toBe(0);
    expect((await sh(a, 'tree --version')).code).toBe(0);
    expect((await sh(a, 'curl -s -o /dev/null -m 20 https://deb.debian.org/')).code).toBe(0);
  }, 960_000);

  it('updates itself, or says that it does not', async () => {
    const on = await sh(a, 'if [ -d /run/systemd/system ]; then systemctl is-enabled apt-daily-upgrade.timer dnf-automatic.timer dnf5-automatic.timer 2>/dev/null; dpkg -s unattended-upgrades 2>/dev/null | grep ^Status; else rc-service crond status; ls /etc/periodic/daily/updates; fi');
    if (system.login) expect(on.out).not.toMatch(/install ok|dnf/);
    else expect(on.out).toMatch(/^enabled$|install ok|started[^]*updates/m);
  });

  it('the walls: other students, the host, private networks, mail, borrowed addresses', async () => {
    const other = b.view.endpoints[0]!.host;
    const gw = cfg.gatewayCidr.split('/')[0]!;
    expect(await reach('1.1.1.1', 443)).toBe(true);
    for (const [host, port] of [[other, 22], [gw, 22], [gw, 8443], [process.env.HOST_MGMT_IP!, 22], [process.env.HOST_MGMT_IP!, 8443], ['169.254.169.254', 80], ['192.168.1.1', 80], ['10.0.0.1', 80],
      ['smtp.gmail.com', 25], ['smtp.gmail.com', 465], ['smtp.gmail.com', 587]] as const) expect(await reach(host, port), `${host}:${port}`).toBe(false);
    expect((await sh(a, `sudo ip addr add ${other}/32 dev eth0`)).code).toBe(0);
    expect((await sh(a, `curl -s -m 5 --interface ${other} https://1.1.1.1`)).code).not.toBe(0);
    await sh(a, `sudo ip addr del ${other}/32 dev eth0`);
  });

  it('the limits, and root inside is not root outside', async () => {
    expect((await sh(a, 'cat /sys/fs/cgroup/cpu.max /sys/fs/cgroup/memory.max /sys/fs/cgroup/pids.max')).out.trim().split('\n')).toEqual(['50000 100000', String(1024 ** 3), '512']);
    expect((await sh(a, 'cat /sys/fs/cgroup/io.max')).out).toMatch(ioMax());
    const full = await sh(a, 'dd if=/dev/zero of=$HOME/fill bs=1M count=7000', 400_000);
    expect(full.out).toMatch(/No space left|quota/i);
    await sh(a, 'rm -f $HOME/fill');
    expect((await sh(a, 'head -c 3G /dev/zero | tail > /dev/null', 120_000)).code).not.toBe(0);
    expect((await sh(a, 'echo alive')).out.trim()).toBe('alive');
    const maps = await Promise.all([a, b].map(async (m) => (await sh(m, 'cat /proc/self/uid_map')).out.trim().split(/\s+/)[1]));
    expect(maps[0]).not.toBe('0');
    expect(maps[0]).not.toBe(maps[1]);
    expect((await sh(a, 'ls /dev/incus/sock')).code).not.toBe(0);
    expect((await sh(a, 'sudo sh -c "echo b > /proc/sysrq-trigger"')).code).not.toBe(0);
  }, 600_000);

  it('no two machines share SSH host keys, a machine id or a secret key of the package manager', async () => {
    for (const f of ['/etc/ssh/ssh_host_ed25519_key.pub', ...(IMAGE.startsWith('alpine') ? [] : ['/etc/machine-id']), ...(IMAGE === 'archlinux' ? ['/etc/pacman.d/gnupg/pubring.gpg'] : [])]) {
      const [x, y] = await Promise.all([a, b].map(async (m) => (await sh(m, `sudo sha256sum ${f} && sudo test -s ${f}`))));
      expect([x!.code, y!.code], f).toEqual([0, 0]);
      expect(x!.out, f).not.toBe(y!.out);
    }
  });

  it('a new key replaces the old one, also after a restart', async () => {
    const hostKey = async () => (await sh(a, 'cat /etc/ssh/ssh_host_ed25519_key.pub')).out;
    const before = await hostKey();
    await wait(Math.max(0, 125_000 - (Date.now() - Date.parse(a.view.created_at!))));
    await lab.rentals.put(a.id, { owner_sub: a.owner, plan: plan({ storage_gib: 5 }), spec: { image: IMAGE, ssh_public_key: await pub('new') } });
    await new Bastion(incus, cfg.bastionInstance!).sync();
    expect((await login('true')).code).not.toBe(0);
    expect((await login('hostname; sudo id -u', 'new')).out).toBe(`${instanceName(a.id)}\n0\n`);
    expect((await lab.rentals.restart(a.id)).state).toBe('running');
    await until('login after the restart', async () => (await login('sudo id -u', 'new')).out === '0\n');
    await sh(a, 'cloud-init status --wait >/dev/null || true', 300_000);
    expect((await login('true', 'new')).code).toBe(0);
    expect((await login('true')).code).not.toBe(0);
    expect(await hostKey()).toBe(before);
    expect(await reach(b.view.endpoints[0]!.host, 22)).toBe(false);
    expect((await sh(a, 'cat /sys/fs/cgroup/io.max')).out).toMatch(ioMax());
  }, 500_000);

  it('is gone after a delete', async () => {
    await lab.rentals.delete(a.id);
    while (lab.rentals.background.size) await Promise.all([...lab.rentals.background]);
    expect((await lab.rentals.get(a.id)).state).toBe('deleted');
    expect(await incus.findInstance(instanceName(a.id))).toBeNull();
  });
});
