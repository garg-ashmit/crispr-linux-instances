/** The network rules must be there before student code runs and come back when something removes them. */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type Lab, type Machine, cfg, live, run, sh, startLab } from './lab.js';
import { instanceName, projectName } from '../../src/incus/policy.js';

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
const nft = async (...a: string[]) => (await run('/usr/sbin/nft', a)).stdout;

describe.skipIf(!live)('network rules (live Incus)', { timeout: 300_000 }, () => {
  let lab: Lab;
  let a: Machine;
  let b: Machine;
  const gw = cfg.gatewayCidr.split('/')[0]!;
  const reach = async (host: string, port: number) => (await sh(a, `timeout 2 bash -c 'echo > /dev/tcp/${host}/${port}'`)).code === 0;
  const spoof = async () => {
    const stolen = b.view.endpoints[0]!.host;
    await sh(a, `sudo ip addr add ${stolen}/32 dev eth0`);
    const r = await sh(a, `curl -s -m 3 --interface ${stolen} https://1.1.1.1`);
    await sh(a, `sudo ip addr del ${stolen}/32 dev eth0`);
    return r.code === 0;
  };

  beforeAll(async () => {
    lab = await startLab();
    [a, b] = await Promise.all([lab.rent(), lab.rent()]);
  }, 600_000);
  afterAll(() => lab.close(), 300_000);

  it('are active before anything inside the machine runs', async () => {
    // A student's own service, first in the boot, sets its address itself and tries as fast as it can.
    const own = a.view.endpoints[0]!.host;
    const targets = [`${b.view.endpoints[0]!.host}:22`, `${gw}:22`, `${gw}:8443`, `${process.env.HOST_MGMT_IP}:22`, '192.168.1.1:80'];
    await sh(a, `sudo tee /usr/local/bin/early >/dev/null <<'PY'
#!/usr/bin/python3
import os, socket, subprocess, time
r = lambda c: subprocess.run(c, shell=True, stderr=subprocess.DEVNULL)
log = open("/var/log/early", "a")
end = time.time() + 12
n = 0
while time.time() < end:
    r("ip link set eth0 up; ip addr add ${own}/22 dev eth0; ip route add default via ${gw}")
    for t in "${targets.join(' ')}".split():
        h, p = t.split(":")
        s = socket.socket(); s.settimeout(0.15)
        try: s.connect((h, int(p))); log.write("OPEN %s\\n" % t)
        except OSError: pass
        s.close(); n += 1
log.write("boot %d tries\\n" % n); log.close()
PY
sudo chmod +x /usr/local/bin/early
sudo tee /etc/systemd/system/early.service >/dev/null <<'U'
[Unit]
DefaultDependencies=no
Before=sysinit.target
[Service]
ExecStart=/usr/local/bin/early
[Install]
WantedBy=sysinit.target
U
sudo systemctl daemon-reload; sudo systemctl enable -q early`);
    // The next start only when this one has written its line: a stop in between would take the line away, and prove nothing.
    const boots = async (n: number) => {
      for (let i = 0; i < 150; i++) {
        while (lab.rentals.background.size) await Promise.all([...lab.rentals.background]);
        if (((await sh(a, 'cat /var/log/early')).out.match(/boot [1-9]\d* tries/g) ?? []).length >= n) return;
        await wait(1000);
      }
      throw new Error(`start ${n} did not write its line`);
    };
    await sh(a, 'sync');
    await lab.rentals.restart(a.id);
    await boots(1);
    await sh(a, 'sync; sudo reboot'); // from inside
    await boots(2);
    await sh(a, 'sync');
    await lab.rentals.suspend(a.id);
    while (lab.rentals.background.size) await Promise.all([...lab.rentals.background]);
    await lab.rentals.resume(a.id);
    await boots(3);
    const out = (await sh(a, 'cat /var/log/early')).out;
    console.log(out);
    expect(out.match(/boot [1-9]\d* tries/g)).toHaveLength(3);
    expect(out).not.toContain('OPEN');
    await sh(a, 'sudo systemctl disable early');
  });

  it('come back by themselves when the host firewall is reloaded, also for machines that run', async () => {
    expect(await reach(gw, 22)).toBe(false);
    expect(await spoof()).toBe(false);
    // Tries the host all the time, and keeps any connection it gets.
    void sh(a, `python3 -c '
import socket, time
end = time.time() + 45
got = []
while time.time() < end:
    s = socket.socket(); s.settimeout(0.2)
    try: s.connect(("${gw}", 22)); got.append(s)
    except OSError: s.close()
alive = 0
for s in got[-8:]:
    try:
        # What came before the block does not count; only an answer to something new does.
        s.settimeout(1)
        try:
            while s.recv(4096): pass
            continue
        except socket.timeout: pass
        s.settimeout(4); s.sendall(b"SSH-2.0-x\\r\\n")
        alive += len(s.recv(4096)) > 0
    except OSError: pass
open("/tmp/gap", "w").write("%d %d" % (len(got), alive))'`, 200_000);
    await wait(3000);
    // The host's own firewall, if it has one as a table of its own: the flush takes that away too.
    const guard = await nft('list', 'table', 'inet', 'guard').catch(() => '');
    const t = Date.now();
    await nft('flush', 'ruleset');
    for (let i = 0; i < 120; i++) {
      await wait(500);
      const all = await nft('list', 'ruleset');
      if (!all.includes('crisper_block') && all.includes(`acl.${cfg.network}`) && all.includes(`prert.${cfg.bastionInstance}.ssh`) && all.includes(`in.${projectName(a.owner)}_${instanceName(a.id)}.eth0`) && all.includes(`in.${projectName(b.owner)}_${instanceName(b.id)}.eth0`)) break;
    }
    console.log(`all rules back after ${Date.now() - t} ms`);
    expect(await reach(gw, 22)).toBe(false);
    expect(await spoof()).toBe(false);
    expect(await reach('1.1.1.1', 443)).toBe(true);
    expect((await run('bash', ['-c', `exec 3<>/dev/tcp/${process.env.HOST_MGMT_IP}/2222; head -c 7 <&3`])).stdout).toBe('SSH-2.0');
    await wait(Math.max(0, 60_000 - (Date.now() - t)));
    for (let i = 0; i < 90 && (await sh(a, 'test -s /tmp/gap')).code; i++) await wait(1000);
    const [opened, alive] = (await sh(a, 'cat /tmp/gap')).out.split(' ').map(Number);
    console.log(`${opened} connections to the host opened in the gap, ${alive} still usable`);
    expect(alive).toBe(0);
    expect((await run('sh', ['-c', 'systemctl is-active crisper-walls'])).stdout.trim()).toBe('active');
    if (guard) {
      const back = await nft('list', 'table', 'inet', 'guard').catch(() => '');
      if (!back) await run('sh', ['-c', 'printf %s "$1" | /usr/sbin/nft -f -', 'sh', guard]); // never leave the host open
      expect(back.match(/chain \w+/g)).toEqual(guard.match(/chain \w+/g));
    }
  });

  it('cut off a machine without an address filter, and only that one', async () => {
    const image = (await run('incus', ['config', 'get', '--project', projectName(a.owner), instanceName(a.id), 'volatile.base_image'])).stdout.trim();
    await run('sh', ['-c', `incus launch ${image} byhand --no-profiles --storage ${cfg.storagePool} --device root,size=2GiB --network ${cfg.network} </dev/null`]);
    try {
      await wait(8000);
      const inside = (host: string, port: number) => run('incus', ['exec', 'byhand', '--', 'timeout', '3', 'bash', '-c', `echo > /dev/tcp/${host}/${port}`]).then(() => true, () => false);
      expect(await inside('1.1.1.1', 443)).toBe(false);
      expect(await inside(b.view.endpoints[0]!.host, 22)).toBe(false);
      expect(await reach('1.1.1.1', 443)).toBe(true);
    } finally {
      await run('incus', ['delete', '--force', 'byhand']);
    }
    for (let i = 0; i < 70 && /crisper_cut/.test(await nft('list', 'tables')); i++) await wait(1000);
    expect(await nft('list', 'tables')).not.toMatch(/crisper_(block|cut)/);
    expect(await reach('1.1.1.1', 443)).toBe(true);
  });
});
