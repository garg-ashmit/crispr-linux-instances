import type { AbuseSettings } from './config.js';
import type { Instance } from './incus/client.js';
import { KEY, type Plan } from './incus/policy.js';
import type { Activity, Reading } from './store.js';

/** One usage reading from an instance listed with its state. */
export function reading(inst: Instance): Reading {
  const plan = JSON.parse(inst.config[KEY.plan]!) as Plan;
  const st = inst.state;
  const net = st?.network?.eth0?.counters;
  return {
    rentalId: inst.config[KEY.rentalId]!,
    ownerSub: inst.config[KEY.ownerSub]!,
    // Reserved for the student whether it is full or not, and also while suspended.
    storageBytes: plan.storage_gib * 1024 ** 3,
    running: st?.status === 'Running'
      ? {
          boot: String(st.pid ?? 0),
          startedAt: new Date(inst.last_used_at ?? inst.created_at),
          cpuNs: st.cpu?.usage ?? 0,
          memoryBytes: st.memory?.usage ?? 0,
          txBytes: net?.bytes_sent ?? 0,
          txPackets: net?.packets_sent ?? 0,
          rxPackets: net?.packets_received ?? 0,
        }
      : undefined,
  };
}

export type Suspicion = 'mining' | 'scanning';

/**
 * Patterns worth a look by an admin. Reports only: suspending is their decision, through the core.
 * mining: CPU near the plan's limit for the whole window. scanning: many small packets sent, few answers.
 */
export function suspicions(all: Activity[], plans: Map<string, Plan>, a: AbuseSettings): { rental_id: string; kind: Suspicion }[] {
  return all.flatMap((u) => {
    const plan = plans.get(u.rental_id);
    if (!plan || !u.seconds) return [];
    const out: { rental_id: string; kind: Suspicion }[] = [];
    if (u.seconds >= a.hours * 3600 * 0.9 && u.cpu / (u.seconds * (plan.cpu_millicores / 1000)) >= a.cpuShare) out.push({ rental_id: u.rental_id, kind: 'mining' });
    if (u.seconds >= 600 && u.txPackets / u.seconds >= a.packetsPerSecond && u.egressBytes / u.txPackets < 120 && u.rxPackets < u.txPackets / 4) out.push({ rental_id: u.rental_id, kind: 'scanning' });
    return out;
  });
}
