/**
 * Real load against the abuse detection. Takes 12 minutes, so only with ABUSE=1. The "scan" goes to private addresses, which the
 * host drops: nothing leaves the machine it runs on. A slow machine scans slowly: with half a processor of 2013 this scanner sent 80 packets
 * per second instead of the 330 it tries. The limit comes from the setting ABUSE_PACKETS_PER_SECOND, as in the service.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { KEY, type Plan } from '../../src/incus/policy.js';
import { reading, suspicions } from '../../src/usage.js';
import { type Lab, type Machine, cfg, incus, live, sh, startLab } from './lab.js';
import { plan } from '../helpers.js';

describe.skipIf(!live || process.env.ABUSE !== '1')('abuse detection (live Incus)', () => {
  let lab: Lab;
  let miner: Machine;
  let scanner: Machine;
  let normal: Machine;
  beforeAll(async () => {
    lab = await startLab();
    const p = plan({ storage_gib: 2 });
    [miner, scanner, normal] = await Promise.all([lab.rent({ plan: p }), lab.rent({ plan: p }), lab.rent({ plan: p })]);
  }, 900_000);
  afterAll(() => lab.close(), 300_000);

  it('finds the miner and the scanner, and leaves a normal machine alone', async () => {
    const ours = [miner, scanner, normal].map((m) => m.id);
    const sample = async () => {
      const list = (await incus.listAllInstances(true)).filter((i) => ours.includes(i.config[KEY.rentalId] ?? ''));
      await lab.store.addUsage(list.map(reading));
      return list;
    };
    await sample();
    await lab.store.pool.query('DELETE FROM usage_samples'); // the boot does not count
    await sample();
    await lab.store.pool.query('UPDATE usage_samples SET seconds_running = 0, cpu_seconds = 0');
    void sh(miner, 'timeout 690 sh -c "while :; do :; done"', 720_000);
    void sh(scanner, `timeout 690 python3 -c '
import socket, time
s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
i = 0
while True:
    i += 1
    try: s.sendto(b"x", ("10.99.%d.%d" % (i // 250 % 250, i % 250 + 1), 1 + i % 60000))
    except OSError: pass
    time.sleep(0.003)'`, 720_000);
    void sh(normal, 'for i in $(seq 60); do curl -s -o /dev/null https://deb.debian.org/debian/dists/stable/InRelease; sleep 10; done', 720_000);
    for (let i = 0; i < 11; i++) {
      await new Promise((r) => setTimeout(r, 60_000));
      await sample();
    }
    const list = await sample();
    const plans = new Map(list.map((i) => [i.config[KEY.rentalId]!, JSON.parse(i.config[KEY.plan]!) as Plan]));
    const activity = await lab.store.activity(1);
    console.log(activity.map((a) => ({ who: ['miner', 'scanner', 'normal'][ours.indexOf(a.rental_id)], ...a })));
    // The window in production is 6 hours; here 0.2.
    const found = suspicions(activity, plans, { hours: 0.2, cpuShare: cfg.abuse.cpuShare, packetsPerSecond: cfg.abuse.packetsPerSecond });
    const kinds = (m: Machine) => found.filter((f) => f.rental_id === m.id).map((f) => f.kind);
    expect(kinds(miner)).toEqual(['mining']);
    // This scanner may also keep its half CPU busy all the time; then both are true.
    expect(kinds(scanner)).toContain('scanning');
    expect(kinds(normal)).toEqual([]);
  }, 900_000);
});
