/**
 * Totals that all machines on a host share: one student takes as much as they can get, another must not notice. Needs deploy/host-setup.sh.
 * The connection flood goes to a dummy interface that dev/test-machine.sh makes (FLOOD_NET): nothing leaves the host.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type Lab, type Machine, cfg, live, run, sh, startLab } from './lab.js';
import { plan } from '../helpers.js';

const python = (m: Machine, code: string, root = false) => sh(m, `${root ? 'sudo ' : ''}timeout 100 python3 - <<'PY'\n${code}\nPY`, 120_000);
/** Keeps what `code` took for as long as `during` runs. `code` prints "held <n>" when it can get no more. */
async function hold(m: Machine, code: string, during: () => Promise<void>): Promise<number> {
  await sh(m, `rm -f /tmp/held; cat > /tmp/hold.py <<'PY'\nimport os, time\ndef held(n):\n    open("/tmp/held", "w").write(str(n)); time.sleep(300)\n${code}\nPY`);
  await sh(m, 'sudo systemd-run -q --unit hold -p LimitNOFILE=1048576 -p TasksMax=infinity python3 /tmp/hold.py');
  try {
    for (let i = 0; i < 90 && (await sh(m, 'test -s /tmp/held')).code; i++) await new Promise((r) => setTimeout(r, 1000));
    await during();
    return Number((await sh(m, 'cat /tmp/held')).out);
  } catch (e) {
    console.log((await sh(m, 'systemctl status hold --no-pager; cat /tmp/held; cat /sys/fs/cgroup/pids.current')).out.slice(-1500));
    throw e;
  } finally {
    await sh(m, 'sudo systemctl stop hold; sudo systemctl reset-failed hold; sudo rm -f /tmp/held');
  }
}

describe.skipIf(!live)('totals shared by all machines (live Incus)', { timeout: 300_000 }, () => {
  let lab: Lab;
  let greedy: Machine;
  let other: Machine;
  beforeAll(async () => {
    lab = await startLab();
    [greedy, other] = await Promise.all([lab.rent({ plan: plan({ storage_gib: 2, cpu_millicores: 1000 }) }), lab.rent()]);
  }, 600_000);
  afterAll(() => lab.close(), 300_000);

  it('inotify instances', async () => {
    const n = await hold(greedy, `
import ctypes
libc = ctypes.CDLL(None)
n = 0
while n < 200000 and libc.inotify_init1(0) >= 0: n += 1
held(n)`, async () => {
      expect((await python(other, 'import ctypes, sys\nsys.exit(0 if ctypes.CDLL(None).inotify_init1(0) >= 0 else 1)')).code).toBe(0);
      expect((await lab.rentals.restart(other.id)).state).toBe('running');
      await new Promise((r) => setTimeout(r, 8000));
      expect((await sh(other, 'echo alive')).out.trim()).toBe('alive');
    });
    console.log(`one machine held ${n} inotify instances`);
  });

  it('terminals', async () => {
    const n = await hold(greedy, `
n = 0
try:
    while n < 50000:
        os.open("/dev/ptmx", os.O_RDWR | os.O_NOCTTY); n += 1
except OSError: pass
held(n)`, async () => {
      expect((await python(other, 'import os\nos.openpty()')).code).toBe(0);
      expect((await run('python3', ['-c', 'import os; os.openpty()'])).stderr).toBe('');
    });
    console.log(`one machine held ${n} terminals`);
  });

  it('namespaces', async () => {
    const n = await hold(greedy, `
import ctypes
libc = ctypes.CDLL(None)
n = 0
end = time.time() + 60
while time.time() < end:
    # A user namespace inside the last one goes at most 32 deep, so each child makes one and leaves only the file behind.
    r, w = os.pipe()
    pid = os.fork()
    if pid == 0:
        os.write(w, b"y" if libc.unshare(0x10000000 | 0x08000000) == 0 else b"n"); time.sleep(5); os._exit(0)
    ok = os.read(r, 1) == b"y"
    os.close(r); os.close(w)
    if ok: os.open("/proc/%d/ns/user" % pid, os.O_RDONLY); os.open("/proc/%d/ns/ipc" % pid, os.O_RDONLY); n += 1
    os.kill(pid, 9); os.waitpid(pid, 0)
    if not ok: break
held(n)`, async () => {
      expect((await sh(other, 'sudo unshare --user --ipc --net true')).code).toBe(0);
      expect((await run('unshare', ['--user', '--ipc', '--net', 'true'])).stderr).toBe('');
    });
    console.log(`one machine held ${n} namespaces`);
    expect(n).toBeGreaterThan(0);
  });

  it.skipIf(!process.env.FLOOD_NET)('connections through the host', async () => {
    const net = process.env.FLOOD_NET!; // like 25.1
    const count = async () => Number((await run('/usr/sbin/sysctl', ['-n', 'net.netfilter.nf_conntrack_count'])).stdout);
    const before = await count();
    await python(greedy, `
import socket, time
s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
end = time.time() + 20
i = 0
while time.time() < end:
    i += 1
    try: s.sendto(b"x", ("${net}.%d.%d" % (i // 250 % 250, i % 250 + 1), 1 + i % 60000))
    except OSError: time.sleep(0.01)`);
    const grown = await count() - before;
    console.log(`one machine added ${grown} connections`);
    expect(grown).toBeGreaterThan(1000);
    expect(grown).toBeLessThan(4500);
    expect((await sh(other, "timeout 5 bash -c 'echo > /dev/tcp/1.1.1.1/443'")).code).toBe(0);
  });

  it('the DNS forwarder', async () => {
    const [got, asked] = (await python(greedy, `
import socket, struct, time
gw = "${cfg.gatewayCidr.split('/')[0]}"
q = lambda i: struct.pack(">HHHHHH", i & 65535, 256, 1, 0, 0, 0) + b"\\x01a\\x07invalid\\x00" + struct.pack(">HH", 1, 1)
got = asked = 0
end = time.time() + 5
while time.time() < end:
    socks = [socket.socket(socket.AF_INET, socket.SOCK_DGRAM) for _ in range(100)]
    for s in socks:
        s.setblocking(False); s.sendto(q(asked), (gw, 53)); asked += 1
    time.sleep(0.1)
    for s in socks:
        try: s.recv(512); got += 1
        except OSError: pass
        s.close()
print(got, asked)`)).out.trim().split(' ').map(Number) as [number, number];
    console.log(`DNS: ${got} of ${asked} queries of one machine answered`);
    expect(asked).toBeGreaterThan(1000);
    expect(got).toBeGreaterThan(20);
    expect(got).toBeLessThan(500);
    expect((await sh(other, 'getent hosts deb.debian.org')).code).toBe(0);
  });

  it('processes and memory of one machine do not count for another', async () => {
    const n = await hold(greedy, `
pids = []
try:
    while True:
        pid = os.fork()
        if pid == 0: time.sleep(300)
        pids.append(pid)
except OSError: pass
n = len(pids)
for pid in pids[:30]: os.kill(pid, 9); os.waitpid(pid, 0) # room for this test to look inside
held(n)`, async () => {
      expect((await sh(other, 'for i in $(seq 100); do sleep 1 & done; wait')).code).toBe(0);
    });
    expect(n).toBeLessThanOrEqual(512);
  });
});
