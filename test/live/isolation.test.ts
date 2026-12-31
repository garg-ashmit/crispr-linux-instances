/**
 * Isolation and quota tests against a REAL Incus. The definition of done for this backend.
 * Run by dev/test-machine.sh inside the test VM:   INCUS_LIVE=1 HOST_MGMT_IP=<vm address> TEST_PG_URL=... npm run test:live
 * Needs: the incus CLI, PostgreSQL, internet access, the `students` pool, and the student network and bastion from bootstrap.
 */
import { mkdtemp, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { zstdDecompressSync } from 'node:zlib';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Bastion } from '../../src/bastion.js';
import { Exports, type ObjectStore } from '../../src/exports.js';
import { KEY, instanceName, projectName } from '../../src/incus/policy.js';
import { reading } from '../../src/usage.js';
import { IMAGE, type Lab, type Machine, cfg, incus, ioMax, live, log, run, sh, startLab } from './lab.js';
import { plan } from '../helpers.js';

const reach = (m: Machine, host: string, port: number) => sh(m, `timeout 5 bash -c 'echo > /dev/tcp/${host}/${port}'`);


describe.skipIf(!live)('isolation (live Incus)', { timeout: 60_000 }, () => {
  let lab: Lab;
  let a: Machine;
  let b: Machine;
  let keys: string;

  beforeAll(async () => {
    lab = await startLab();
    keys = await mkdtemp(join(tmpdir(), 'keys-'));
    await run('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-f', join(keys, 'a')]);
    [a, b] = await Promise.all([lab.rent({ key: await readFile(join(keys, 'a.pub'), 'utf8') }), lab.rent()]);
  }, 900_000);

  afterAll(() => lab.close(), 300_000);

  describe('quotas', () => {
    it('cgroup limits match the plan', async () => {
      expect((await sh(a, 'cat /sys/fs/cgroup/cpu.max')).out.trim()).toBe('50000 100000');
      expect((await sh(a, 'cat /sys/fs/cgroup/memory.max')).out.trim()).toBe(String(1024 * 1024 * 1024));
      expect((await sh(a, 'cat /sys/fs/cgroup/pids.max')).out.trim()).toBe('512');
    });

    it('a fork bomb is held at max_processes and the machine survives', async () => {
      await sh(a, 'for i in $(seq 1 2000); do (sleep 20 &) 2>/dev/null; done; true', 120_000);
      const n = Number((await sh(a, 'cat /sys/fs/cgroup/pids.current')).out.trim());
      expect(n).toBeLessThanOrEqual(512);
      await sh(a, 'pkill sleep; true');
      expect((await sh(a, 'echo alive')).out.trim()).toBe('alive');
    }, 180_000);

    it('memory hog is killed inside the machine, not on the host', async () => {
      const r = await sh(a, 'head -c 3G /dev/zero | tail > /dev/null', 120_000);
      expect(r.code).not.toBe(0);
      expect((await sh(a, 'echo alive')).out.trim()).toBe('alive');
    }, 180_000);

    it('cannot fill more disk than the plan', async () => {
      const r = await sh(a, 'dd if=/dev/zero of=$HOME/fill bs=1M count=4096 status=none', 300_000);
      expect(r.code).not.toBe(0);
      expect(r.out).toMatch(/No space left|Disk quota exceeded/);
      await sh(a, 'rm -f $HOME/fill');
    }, 360_000);

    it('a CPU hog gets at most its share', async () => {
      // 4 busy loops for 5 seconds on a 0.5 CPU plan: usage_usec grows by about 2.5 s, never by 20 s
      const before = Number(/usage_usec (\d+)/.exec((await sh(a, 'cat /sys/fs/cgroup/cpu.stat')).out)![1]);
      await sh(a, 'for i in 1 2 3 4; do timeout 5 sh -c "while :; do :; done" & done; wait', 60_000);
      const after = Number(/usage_usec (\d+)/.exec((await sh(a, 'cat /sys/fs/cgroup/cpu.stat')).out)![1]);
      expect((after - before) / 1e6).toBeLessThan(3.5);
    }, 90_000);
  });

  describe('disk speed', () => {
    const limits = async (m: Machine) => (await sh(m, 'cat /sys/fs/cgroup/io.max')).out;
    /** Runs dd past the cache; seconds it took. */
    const seconds = async (m: Machine, dd: string) => { const t = Date.now(); const r = await sh(m, `dd ${dd} status=none`, 120_000); expect(r.code, r.out).toBe(0); return (Date.now() - t) / 1000; };

    it('one machine stays under its limit, however fast the disk is', async () => {
      expect(await limits(b)).toMatch(ioMax());
      await seconds(b, 'if=/dev/zero of=$HOME/speed bs=1M count=120 oflag=direct');
      for (const [what, limit, dd] of [['writes', cfg.diskWrite, 'if=/dev/zero of=$HOME/speed conv=notrunc oflag=direct'], ['reads', cfg.diskRead, 'if=$HOME/speed of=/dev/null iflag=direct']] as const) {
        if (!limit) continue;
        const n = parseInt(limit, 10);
        // For about 6 seconds: small blocks for a limit in operations, large ones for a speed.
        const [bs, count, unit] = limit.endsWith('iops') ? ['4k', n * 6, 'operations'] : ['1M', Math.min(120, n * 6), 'MiB'];
        const rate = count / await seconds(b, `${dd} bs=${bs} count=${count}`);
        console.log(`one machine ${what} ${Math.round(rate)} ${unit} per second, limit ${limit}`);
        expect(rate).toBeLessThan(n * 1.2);
      }
      await sh(b, 'rm -f $HOME/speed');
    }, 180_000);

    it('a new plan and a restart keep it', async () => {
      const m = await lab.rent();
      await lab.rentals.put(m.id, { owner_sub: m.owner, plan: plan({ storage_gib: 2, memory_mib: 512 }), spec: { image: IMAGE, ssh_public_key: (await incus.findInstance(instanceName(m.id)))!.config[KEY.sshKey]! } });
      expect(await limits(m)).toMatch(ioMax());
      await lab.rentals.restart(m.id);
      for (let i = 0; i < 60 && (await sh(m, 'true')).code !== 0; i++) await new Promise((r) => setTimeout(r, 1000));
      expect(await limits(m)).toMatch(ioMax());
      await lab.rentals.delete(m.id);
    }, 300_000);
  });

  describe('network', () => {
    it('reaches the public internet', async () => {
      expect((await reach(a, '1.1.1.1', 443)).code).toBe(0);
    });

    it('cannot send mail: the ports of mail servers are shut', async () => {
      const server = 'smtp.gmail.com';
      // When the host itself gets there, a refusal comes from our rules. Behind an outer firewall that shuts mail too, only the way of the
      // refusal tells: our rule answers at once, the firewall outside is another matter.
      const host = await run('timeout', ['10', 'bash', '-c', `echo > /dev/tcp/${server}/587`]).then(() => true, () => false);
      if (!host) console.log('the host itself cannot reach a mail server: looking for the answer of our own rule');
      for (const port of [25, 465, 587]) {
        const r = await reach(a, server, port);
        expect(r.code).not.toBe(0);
        if (!host) expect(r.out).toMatch(/refused/i);
      }
      expect((await reach(a, 'deb.debian.org', 80)).code).toBe(0);
    }, 90_000);

    it('cannot reach another student machine', async () => {
      expect((await reach(a, b.view.endpoints[0]!.host, 22)).code).not.toBe(0);
      expect((await sh(a, `ping -c 2 -W 2 ${b.view.endpoints[0]!.host}`)).code).not.toBe(0);
    });

    it('cannot reach the host: Incus API, ssh, anything but DNS', async () => {
      const gw = (await sh(a, "ip route | awk '/default/ {print $3}'")).out.trim();
      expect((await reach(a, gw, 8443)).code).not.toBe(0);
      expect((await reach(a, gw, 22)).code).not.toBe(0);
      expect((await sh(a, 'getent hosts deb.debian.org')).code).toBe(0);
    });

    it('cannot reach the metadata address or private networks', async () => {
      expect((await reach(a, '169.254.169.254', 80)).code).not.toBe(0);
      expect((await reach(a, '192.168.1.1', 80)).code).not.toBe(0);
      expect((await reach(a, '10.0.0.1', 80)).code).not.toBe(0);
    });

    it.skipIf(!process.env.HOST_MGMT_IP)('cannot reach the host management address', async () => {
      expect((await reach(a, process.env.HOST_MGMT_IP!, 22)).code).not.toBe(0);
      expect((await reach(a, process.env.HOST_MGMT_IP!, 8443)).code).not.toBe(0);
    });

    it('cannot reach the network the host is on', async () => {
      const { stdout } = await run('sh', ['-c', "ip route | awk '/default/ {print $3; exit}'"]);
      const router = stdout.trim();
      await run('ping', ['-c', '1', '-W', '2', router]); // the host itself can
      expect((await sh(a, `ping -c 2 -W 2 ${router}`)).code).not.toBe(0);
    });

    it('cannot get around the rules with IPv6 link-local addresses', async () => {
      const ll = async (cmd: Promise<{ stdout: string }>) => /inet6 (fe80::[0-9a-f:]+)/.exec((await cmd).stdout)?.[1];
      const host = await ll(run('ip', ['-6', 'addr', 'show', 'dev', cfg.network]));
      const other = await ll(run('incus', ['exec', '--project', projectName(b.owner), instanceName(b.id), '--', 'ip', '-6', 'addr', 'show', 'dev', 'eth0']));
      for (const [who, address] of [['host', host], ['other student', other]]) {
        if (!address) continue; // no IPv6 there at all
        expect((await sh(a, `ping -6 -c 2 -W 2 ${address}%eth0`)).code, `ping ${who}`).not.toBe(0);
        expect((await sh(a, `timeout 5 bash -c 'echo > /dev/tcp/${address}%eth0/22'`)).code, `ssh ${who}`).not.toBe(0);
      }
    });

    it('cannot take over another address', async () => {
      await sh(a, `sudo ip addr add ${b.view.endpoints[0]!.host}/32 dev eth0; true`);
      // spoofed source is dropped by ipv4_filtering: traffic from the stolen address goes nowhere
      expect((await sh(a, `timeout 5 bash -c 'curl -s --interface ${b.view.endpoints[0]!.host} https://1.1.1.1'`)).code).not.toBe(0);
      await sh(a, `sudo ip addr del ${b.view.endpoints[0]!.host}/32 dev eth0; true`);
    });
  });

  describe('platform', () => {
    it('no two machines share SSH host keys or a machine id', async () => {
      for (const f of ['/etc/ssh/ssh_host_ed25519_key.pub', '/etc/machine-id']) {
        const [x, y] = await Promise.all([a, b].map(async (m) => (await sh(m, `cat ${f}`)).out.trim()));
        expect(x!.length, f).toBeGreaterThan(20);
        expect(x, f).not.toBe(y);
      }
    });

    it('no Incus socket, and root inside is not root outside', async () => {
      expect((await sh(a, 'ls /var/lib/incus/unix.socket')).code).not.toBe(0);
      expect((await sh(a, 'ls /dev/incus/sock')).code).not.toBe(0);
      expect((await sh(a, 'sudo id -u')).out.trim()).toBe('0');
      expect((await sh(a, "awk '{print $2}' /proc/self/uid_map")).out.trim()).not.toBe('0');
      const maps = await Promise.all([a, b].map(async (m) => (await sh(m, 'cat /proc/self/uid_map')).out.trim()));
      expect(maps[0]).not.toBe(maps[1]);
      for (const cmd of ['modprobe dummy', 'sh -c "echo b > /proc/sysrq-trigger"', 'sh -c "mknod /tmp/d b 254 0 && dd if=/tmp/d of=/dev/null count=1"'])
        expect((await sh(a, `sudo ${cmd}`)).code, cmd).not.toBe(0);
      // sysctl reports success even when the kernel refuses, so look at the host's value.
      const host = async () => (await readFile('/proc/sys/kernel/panic', 'utf8')).trim();
      const before = await host();
      const r = await sh(a, 'sudo sysctl -w kernel.panic=77; sudo sh -c "echo 77 > /proc/sys/kernel/panic"');
      expect(r.code).not.toBe(0);
      expect(await host()).toBe(before);
      // From inside it reads "unconfined"; the host sees the profile around the whole machine.
      const pid = (await incus.getState(projectName(a.owner), instanceName(a.id)))!.pid;
      expect(await readFile(`/proc/${pid}/attr/current`, 'utf8')).toMatch(/^incus-.*_r.*\(enforce\)/);
    });

    it('the project refuses a privileged container even if the backend asked for one', async () => {
      await expect(incus.call('POST', `/1.0/instances?project=${projectName(a.owner)}`, {
        name: 'evil', type: 'container', source: { type: 'none' }, profiles: [], config: { 'security.privileged': 'true' },
        devices: { root: { type: 'disk', path: '/', pool: cfg.storagePool, size: '1GiB' } },
      })).rejects.toThrow();
      await expect(incus.call('POST', `/1.0/instances?project=${projectName(a.owner)}`, {
        name: 'evil2', type: 'container', source: { type: 'none' }, profiles: [],
        devices: { root: { type: 'disk', path: '/', pool: cfg.storagePool, size: '1GiB' }, host: { type: 'disk', source: '/', path: '/host' } },
      })).rejects.toThrow();
    });

    it('suspend stops compute and keeps files; resume brings them back', async () => {
      await sh(b, 'echo keep > $HOME/marker');
      expect((await lab.rentals.suspend(b.id)).state).toBe('suspended');
      expect((await lab.rentals.resume(b.id)).state).toMatch(/running|pending/);
      for (let i = 0; i < 30 && (await lab.rentals.get(b.id)).state !== 'running'; i++) await new Promise((r) => setTimeout(r, 1000));
      expect((await sh(b, 'cat $HOME/marker')).out.trim()).toBe('keep');
    }, 120_000);

    it('the address is the one we gave out, and usage counters move', async () => {
      expect((await sh(a, 'hostname -I')).out).toContain(a.view.endpoints[0]!.host);
      const mine = async () => reading((await incus.listAllInstances(true)).find((i) => i.config[KEY.rentalId] === a.id)!).running!;
      const before = await mine();
      expect(before.boot).not.toBe('0');
      await sh(a, 'curl -s -o /dev/null https://deb.debian.org/; timeout 2 sh -c "while :; do :; done"');
      const after = await mine();
      expect(after.cpuNs).toBeGreaterThan(before.cpuNs);
      expect(after.txBytes).toBeGreaterThan(before.txBytes);
      expect(after.txPackets).toBeGreaterThan(before.txPackets);
      expect(after.memoryBytes).toBeGreaterThan(0);
    }, 60_000);

    it('an export is a complete archive and leaves nothing on the host', async () => {
      await sh(b, 'echo mine > $HOME/in-the-copy');
      const got: Buffer[] = [];
      const objects: ObjectStore = { put: async (_k, s) => { for await (const c of s) got.push(c as Buffer); }, get: () => Promise.reject(new Error('unused')), delete: async () => undefined };
      const exports = new Exports(incus, lab.store, lab.rentals, objects, 'test', log);
      const x = await exports.start(b.id);
      await exports.step();
      expect((await exports.get(b.id, x.id)).state).toBe('ready');
      const tar = zstdDecompressSync(Buffer.concat(got)).toString('latin1');
      for (const name of ['student/in-the-copy', 'machine/packages.txt']) expect(tar.includes(name), name).toBe(true);
      expect((await sh(b, 'sudo ls -A /var/tmp')).out).not.toContain('crisper-copy');
      expect((await incus.call<string[]>('GET', `/1.0/instances/${instanceName(b.id)}/backups?project=${projectName(b.owner)}`)).metadata ?? []).toEqual([]);
    }, 600_000);

    it.skipIf(!cfg.bastionInstance)('the bastion gets the key list', async () => {
      await new Bastion(incus, cfg.bastionInstance!).sync();
      const { stdout } = await run('incus', ['exec', cfg.bastionInstance!, '--', 'cat', '/etc/ssh/jump_keys']);
      expect(stdout).toContain(`permitopen="${a.view.endpoints[0]!.host}:22"`);

      // The student's own way in, from outside: through the bastion with their key.
      const o = ['-i', join(keys, 'a'), '-o', 'BatchMode=yes', '-o', 'StrictHostKeyChecking=no', '-o', 'UserKnownHostsFile=/dev/null', '-o', 'LogLevel=ERROR', '-o', 'ConnectTimeout=10'];
      const login = (m: Machine) => run('ssh', [...o, '-o', `ProxyCommand=ssh ${o.join(' ')} -p 2222 -W %h:%p jump@${process.env.HOST_MGMT_IP}`, `student@${m.view.endpoints[0]!.host}`, 'hostname && sudo id -u']);
      expect((await login(a)).stdout).toBe(`${instanceName(a.id)}\n0\n`);
      await expect(login(b)).rejects.toThrow();

      // Someone who opens connections and never logs in does not keep others out.
      const idle = run('python3', ['-c', `import socket, time
c = []
for i in range(300):
    try: s = socket.create_connection(("${process.env.HOST_MGMT_IP}", 2222), 2); c.append(s)
    except OSError: pass
time.sleep(12)`]);
      await new Promise((r) => setTimeout(r, 4000));
      const held = Number((await run('incus', ['exec', cfg.bastionInstance!, '--', 'sh', '-c', "ss -Htn state established '( sport = :22 )' | wc -l"])).stdout);
      expect(held).toBeGreaterThan(10);
      expect(held).toBeLessThanOrEqual(60);
      await idle;

      // The login message, in a session with a terminal.
      const tty = await run('sh', ['-c', 'echo exit | timeout 30 ssh -tt "$@"; true', 'sh', ...o, '-o', `ProxyCommand=ssh ${o.join(' ')} -p 2222 -W %h:%p jump@${process.env.HOST_MGMT_IP}`, `student@${a.view.endpoints[0]!.host}`]);
      expect(tty.stdout).toContain('This machine is not backed up.');

      // A new key on a machine that runs: the old one is out at once, the host key stays the same.
      const hostKey = async () => (await sh(a, 'cat /etc/ssh/ssh_host_ed25519_key.pub')).out;
      const before = await hostKey();
      await run('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-f', join(keys, 'new')]);
      const age = Date.now() - Date.parse(a.view.created_at!);
      if (age < 125_000) await new Promise((r) => setTimeout(r, 125_000 - age));
      await lab.rentals.put(a.id, { owner_sub: a.owner, plan: plan({ storage_gib: 2 }), spec: { image: IMAGE, ssh_public_key: await readFile(join(keys, 'new.pub'), 'utf8') } });
      expect((await sh(a, 'cat /etc/ssh/crisper_keys')).out.split(' ')[1]!.trim()).toBe((await readFile(join(keys, 'new.pub'), 'utf8')).split(' ')[1]);
      await new Bastion(incus, cfg.bastionInstance!).sync();
      await expect(login(a)).rejects.toThrow();
      o[1] = join(keys, 'new');
      expect((await login(a)).stdout).toBe(`${instanceName(a.id)}\n0\n`);

      // Also after a restart, when cloud-init runs again.
      expect((await lab.rentals.restart(a.id)).state).toBe('running');
      await sh(a, 'cloud-init status --wait >/dev/null; for i in $(seq 30); do systemctl is-active -q ssh && break; sleep 1; done');
      expect((await login(a)).stdout).toBe(`${instanceName(a.id)}\n0\n`);
      expect(await hostKey()).toBe(before);
    }, 300_000);
  });
});
