import type { FastifyBaseLogger } from 'fastify';
import type { Config } from './config.js';
import type { Incus, Instance } from './incus/client.js';
import { KEY, type Plan } from './incus/policy.js';
import { type Rentals, sleepTimes } from './rentals.js';
import type { Activity, Store } from './store.js';

/** Below this a machine only keeps itself alive: its own services, name lookups, the check for updates. */
const CPU_SHARE = 0.02;
const EGRESS_PER_SECOND = 300;
const PACKETS_PER_SECOND = 2;

/** Did the student use the machine in the last reading? Processor above 2 percent of the plan, or more than a trickle of traffic. */
export function busy(u: Activity, plan: Plan): boolean {
  if (!u.seconds) return false;
  return u.cpu / u.seconds >= CPU_SHARE * (plan.cpu_millicores / 1000) || u.egressBytes / u.seconds >= EGRESS_PER_SECOND || (u.txPackets + u.rxPackets) / u.seconds >= PACKETS_PER_SECOND;
}

/**
 * Stops machines that nobody uses; their disk stays and a start wakes them. "Nobody" is measured from outside, where the student has no
 * hand in it: open connections of the jump host, processor time, traffic. What cannot be measured counts as used.
 */
export class Sleep {
  constructor(private readonly incus: Incus, private readonly store: Store, private readonly rentals: Rentals, private readonly cfg: Config, private readonly log: FastifyBaseLogger) {}

  async pass(): Promise<void> {
    if (!this.cfg.idleMinutes) return;
    const up = (await this.incus.listAllInstances()).filter((i) => i.config[KEY.rentalId] && i.status === 'Running' && i.config[KEY.desired] === 'running');
    if (!up.length) return;
    const connected = await this.connected();
    const last = new Map((await this.store.activity(this.cfg.usage.intervalSeconds * 1.5 / 3600)).map((a) => [a.rental_id, a]));
    const used = (i: Instance): boolean => {
      const u = last.get(i.config[KEY.rentalId]!);
      return connected.has(i.devices.eth0?.['ipv4.address'] ?? '') || !u || busy(u, JSON.parse(i.config[KEY.plan]!) as Plan);
    };
    await this.store.touch(up.filter(used).map((i) => i.config[KEY.rentalId]!));
    for (const i of up) {
      const id = i.config[KEY.rentalId]!;
      const times = sleepTimes(i, (await this.store.rental(id))?.active_at ?? null, this.cfg.idleMinutes);
      if (!times || Date.parse(times.sleeps_at) > Date.now()) continue;
      try {
        await this.rentals.sleep(id);
      } catch (err) {
        this.log.error({ err, rental_id: id }, 'an unused machine could not be stopped');
      }
    }
  }

  /** Addresses of machines somebody is logged in to, as the jump host sees it. Throws when it cannot say: then nobody is put to sleep. */
  private async connected(): Promise<Set<string>> {
    if (!this.cfg.bastionInstance) return new Set();
    const r = await this.incus.exec('default', this.cfg.bastionInstance, ['ss', '-Htn', 'state', 'established', 'dport', '=', ':22'], { timeoutSeconds: 20, output: true });
    if (r.code !== 0) throw new Error(`the jump host cannot list its connections (${r.code})`);
    return new Set([...r.out.matchAll(/(\d+\.\d+\.\d+\.\d+):22\b/g)].map((m) => m[1]!));
  }
}
