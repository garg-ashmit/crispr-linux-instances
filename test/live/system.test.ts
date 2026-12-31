/**
 * One operating system on a real Incus: everything a student does with one machine, and the same walls as for all others. Needs nothing in the
 * machine but sh, bash, sudo and curl. LIVE_IMAGE=<id>; dev/test-machine.sh systems runs it for one system after the other.
 */
import { mkdtemp, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { Bastion } from '../../src/bastion.js';
import { instanceName, projectName } from '../../src/incus/policy.js';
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
  // The machine is gone after the run: what a failed test needs for an explanation must be printed now.
  afterEach(async (t) => {
    if (t.task.result?.state !== 'fail' || !a) return;
    const host = async (cmd: string, args: string[]) => run(cmd, args, { timeout: 30_000 }).then((r) => r.stdout + r.stderr, (e: Error) => String(e));
    console.log(`--- ${IMAGE}, after "${t.task.name}"`);
    console.log((await host('incus', ['info', '--show-log', '--project', projectName(a.owner), instanceName(a.id)])).slice(-3500));
    console.log((await sh(a, 'export PATH=$PATH:/usr/sbin:/sbin; ip addr show eth0; (ss -ltn || netstat -ltn) 2>/dev/null; ps -ef 2>/dev/null | tail -40; df -m /; sudo sh -c "tail -n 30 /var/log/messages 2>/dev/null; journalctl -n 40 --no-pager 2>/dev/null"', 40_000)).out.slice(-7000));
    console.log((await host('dmesg', ['-T'])).split('\n').filter((l) => !/audit/.test(l)).slice(-25).join('\n'));
  }, 180_000);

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
    const on = await sh(a, 'if [ -d /run/systemd/system ]; then for t in apt-daily-upgrade dnf-automatic dnf5-automatic; do systemctl is-enabled $t.timer 2>/dev/null; done; dpkg -s unattended-upgrades 2>/dev/null | grep ^Status; fi');
    if (system.login) expect(on.out).not.toMatch(/install ok|dnf/);
    else expect(on.out).toMatch(/^enabled$|install ok/m);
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
    // Asks for the space without writing it: at the disk speed of one machine, writing takes ten minutes (next test).
    const full = await sh(a, 'fallocate -l 7516192768 $HOME/fill');
    expect(full.code).not.toBe(0);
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

  // Long, so only on the default system and on the one that did not survive it once.
  it.skipIf(!['ubuntu-24.04', 'debian-12'].includes(IMAGE))('writes without a pause until its disk is full, and lives', async () => {
    const t = Date.now();
    const full = await sh(a, 'dd if=/dev/zero of=$HOME/fill bs=1M', 1_200_000);
    const mb = Number((await sh(a, 'stat -c %s $HOME/fill')).out) / 1e6;
    console.log(`${IMAGE}: wrote ${Math.round(mb)} MB in one go, ${(mb / ((Date.now() - t) / 1000)).toFixed(1)} MB per second`);
    expect(full.out).toMatch(/No space left|quota/i);
    expect((await sh(a, 'rm -f $HOME/fill; echo alive')).out.trim()).toBe('alive');
  }, 1_300_000);

  it('no two machines share SSH host keys, a machine id or a secret key of the package manager', async () => {
    for (const f of ['/etc/ssh/ssh_host_ed25519_key.pub', '/etc/machine-id', ...(IMAGE === 'archlinux' ? ['/etc/pacman.d/gnupg/pubring.gpg'] : [])]) {
      const [x, y] = await Promise.all([a, b].map(async (m) => (await sh(m, `sudo sha256sum ${f} && sudo test -s ${f}`))));
      expect([x!.code, y!.code], f).toEqual([0, 0]);
      expect(x!.out, f).not.toBe(y!.out);
    }
  });

  it('a new key replaces the old one, also after a restart', async () => {
    const hostKey = async () => (await sh(a, 'cat /etc/ssh/ssh_host_ed25519_key.pub')).out;
    const before = await hostKey();
    await wait(Math.max(0, 125_000 - (Date.now() - Date.parse(a.view.created_at!))));
    // One the student added: it must stay.
    await sh(a, 'mkdir -p -m 700 .ssh; echo "# my own line" >> .ssh/authorized_keys; chmod 600 .ssh/authorized_keys');
    await lab.rentals.setKey(a.id, { ssh_public_key: await pub('new') });
    await new Bastion(incus, cfg.bastionInstance!).sync();
    expect((await login('true')).code).not.toBe(0);
    expect((await login('hostname; sudo id -u', 'new')).out).toBe(`${instanceName(a.id)}\n0\n`);
    expect((await sh(a, 'tail -n 1 .ssh/authorized_keys')).out).toBe('# my own line\n');
    // The answer comes after 10 seconds at the latest; a slow machine is "pending" until then.
    expect(['running', 'pending']).toContain((await lab.rentals.restart(a.id)).state);
    await until('running after the restart', async () => (await lab.rentals.get(a.id)).state === 'running');
    await until('login after the restart', async () => (await login('sudo id -u', 'new')).out === '0\n');
    await sh(a, 'cloud-init status --wait >/dev/null || true', 300_000);
    expect((await login('true', 'new')).code).toBe(0);
    expect((await login('true')).code).not.toBe(0);
    expect(await hostKey()).toBe(before);
    expect(await reach(b.view.endpoints[0]!.host, 22)).toBe(false);
    expect((await sh(a, 'cat /sys/fs/cgroup/io.max')).out).toMatch(ioMax());
  }, 500_000);

  it('is gone after a delete, also while it writes', async () => {
    await sh(a, 'nohup dd if=/dev/zero of=$HOME/fill bs=1M >/dev/null 2>&1 &');
    await wait(30_000);
    const t = Date.now();
    await lab.rentals.delete(a.id);
    // What the service does: if Incus is not done in time, the loop tries again.
    let passes = 0;
    await until('deleted', async () => {
      while (lab.rentals.background.size) await Promise.all([...lab.rentals.background]);
      if ((await lab.rentals.get(a.id)).state === 'deleted') return true;
      passes++;
      await lab.rentals.reconcileOnce().catch(() => undefined);
      return false;
    }, 60);
    console.log(`${IMAGE}: deleted while writing after ${Math.round((Date.now() - t) / 1000)} s, ${passes} more passes of the loop`);
    expect(await incus.findInstance(instanceName(a.id))).toBeNull();
  }, 900_000);
});
