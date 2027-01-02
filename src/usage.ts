import type { AbuseSettings } from './config.js';
import type { Incus, Instance } from './incus/client.js';
import { KEY, type Plan, instanceName } from './incus/policy.js';
import { type RentalState, type Rentals, lostInit } from './rentals.js';
import type { Activity, Reading, Store } from './store.js';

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
export interface SuspicionHit { rental_id: string; kind: Suspicion; facts: Record<string, number> }
export interface ConfirmedRestriction { rental_id: string; kind: Suspicion; since: string; facts: Record<string, number> }
export const CONFIRM_GAP_MS = 10 * 60_000;

/**
 * Patterns worth a look by an admin.
 * mining: CPU near the plan's limit for the whole window (default 6 h * 0.9 = 5.4 h, so a 30-min compile does not trigger).
 * scanning: many small packets sent, few answers.
 */
export function suspicions(all: Activity[], plans: Map<string, Plan>, a: Pick<AbuseSettings, 'hours' | 'cpuShare' | 'packetsPerSecond'>): SuspicionHit[] {
  return all.flatMap((u) => {
    const plan = plans.get(u.rental_id);
    if (!plan || !u.seconds) return [];
    const out: SuspicionHit[] = [];
    const cpuShare = u.cpu / (u.seconds * (plan.cpu_millicores / 1000));
    const txPps = u.txPackets / u.seconds;
    if (u.seconds >= a.hours * 3600 * 0.9 && cpuShare >= a.cpuShare) {
      out.push({ rental_id: u.rental_id, kind: 'mining', facts: { seconds: Math.round(u.seconds), cpu_share: Math.round(cpuShare * 1000) / 1000, window_hours: a.hours } });
    }
    if (u.seconds >= 600 && txPps >= a.packetsPerSecond && u.egressBytes / u.txPackets < 120 && u.rxPackets < u.txPackets / 4) {
      out.push({ rental_id: u.rental_id, kind: 'scanning', facts: { seconds: Math.round(u.seconds), tx_pps: Math.round(txPps * 10) / 10, rx_packets: u.rxPackets, tx_packets: u.txPackets } });
    }
    return out;
  });
}

/** Requires a suspicion to hold across TWO checks at least 10 minutes apart before confirming a restriction. */
export class AbuseTracker {
  private readonly firstSeen = new Map<string, number>();

  check(hits: SuspicionHit[], nowMs: number, gapMs = CONFIRM_GAP_MS): ConfirmedRestriction[] {
    const active = new Set<string>();
    const confirmed: ConfirmedRestriction[] = [];
    for (const h of hits) {
      const k = `${h.kind}:${h.rental_id}`;
      active.add(k);
      const first = this.firstSeen.get(k);
      if (first === undefined) {
        this.firstSeen.set(k, nowMs);
      } else if (nowMs - first >= gapMs) {
        confirmed.push({ rental_id: h.rental_id, kind: h.kind, since: new Date(nowMs).toISOString(), facts: h.facts });
      }
    }
    for (const k of this.firstSeen.keys()) if (!active.has(k)) this.firstSeen.delete(k);
    return confirmed;
  }
}

/** GET /v1/rentals/{id}/usage. Percent of the plan, 0 to 100; null while the machine does not run. */
export interface LiveView {
  rental_id: string;
  state: RentalState;
  cpu_percent: number | null;
  memory_percent: number | null;
  measured_at: string;
  week: { starts_at: string; seconds_running: number };
}

const percent = (part: number): number => Math.max(0, Math.min(100, Math.round(part * 100)));

/** What a machine does right now, for the bars on its page. */
export class LiveUsage {
  private readonly last = new Map<string, { at: number; boot: string; cpuNs: number }>();
  private readonly answers = new Map<string, { at: number; view: Promise<LiveView> }>();

  /** `pauseMs`: time between two readings when there is no recent one to compare with. */
  constructor(private readonly incus: Incus, private readonly store: Store, private readonly rentals: Rentals, private readonly pauseMs = 1000) {}

  /** Several open pages of the same machine share one measurement for a moment. */
  get(rentalId: string): Promise<LiveView> {
    const now = Date.now();
    for (const [id, a] of this.answers) if (now - a.at > 5000) this.answers.delete(id);
    for (const [id, l] of this.last) if (now - l.at > 120_000) this.last.delete(id);
    const known = this.answers.get(rentalId);
    if (known) return known.view;
    const view = this.measure(rentalId);
    this.answers.set(rentalId, { at: now, view });
    view.catch(() => this.answers.delete(rentalId));
    return view;
  }

  private async measure(rentalId: string): Promise<LiveView> {
    const { state } = await this.rentals.get(rentalId);
    const inst = state === 'deleted' ? null : await this.incus.findInstance(instanceName(rentalId));
    const bars = inst?.status === 'Running' ? await this.bars(inst, rentalId) : undefined;
    const week = await this.store.week(inst ? running([inst]) : [], rentalId);
    return {
      rental_id: rentalId, state, cpu_percent: bars?.cpu ?? null, memory_percent: bars?.memory ?? null, measured_at: week.until.toISOString(),
      week: { starts_at: week.week_start.toISOString(), seconds_running: week.items[0]?.seconds_running ?? 0 },
    };
  }

  private async bars(inst: Instance, rentalId: string): Promise<{ cpu: number; memory: number } | undefined> {
    const plan = JSON.parse(inst.config[KEY.plan]!) as Plan;
    const read = async () => {
      const at = Date.now();
      const now = reading(await this.incus.withState(inst)).running;
      return now && { at, boot: now.boot, cpuNs: now.cpuNs, memory: now.memoryBytes };
    };
    try {
      let now = await read();
      let before = this.last.get(rentalId);
      if (now && before?.boot !== now.boot) {
        before = now;
        await new Promise((r) => { setTimeout(r, this.pauseMs); });
        now = await read();
      }
      if (!now || !before) return undefined;
      this.last.set(rentalId, now);
      const memory = inst.type === 'virtual-machine' ? now.memory : await this.incus.programMemory(inst.project, inst.name) ?? now.memory;
      return { cpu: percent((now.cpuNs - before.cpuNs) / 1e6 / Math.max(1, now.at - before.at) / (plan.cpu_millicores / 1000)), memory: percent(memory / 1024 ** 2 / plan.memory_mib) };
    } catch (e) {
      // It has died; the reconcile loop starts it again.
      if (lostInit(e)) return undefined;
      throw e;
    }
  }

  /** GET /v1/usage/week: every rental that ran this week, for the hours of a plan. */
  async week() {
    return this.store.week(running(await this.incus.listAllInstances()));
  }
}

const running = (list: Instance[]) => list.filter((i) => i.config[KEY.rentalId] && i.status === 'Running')
  .map((i) => ({ rentalId: i.config[KEY.rentalId]!, ownerSub: i.config[KEY.ownerSub]!, startedAt: new Date(i.last_used_at ?? i.created_at) }));
