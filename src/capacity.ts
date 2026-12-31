import os from 'node:os';
import type { FastifyBaseLogger } from 'fastify';
import type { Config } from './config.js';
import type { Incus, Instance } from './incus/client.js';
import { KEY, PolicyError, type Plan } from './incus/policy.js';

const MIB = 1024 ** 2;
const GIB = 1024 ** 3;
/** What qemu itself needs beside the memory of the VM. */
const VM_OVERHEAD_MIB = 256;

const full = (): PolicyError => new PolicyError('The server has no room for this machine at the moment. Try again later or choose a smaller plan.', 409, 'full');

/** GET /v1/capacity. `used` and `total` are places for running machines; the state also knows memory, disk and load. */
export interface Room { state: 'normal' | 'busy' | 'full'; used: number; total: number }

export interface Need { memoryMib: number; storageGib: number }

/** What a plan takes from the host. A suspended machine keeps its disk and gives its memory back. */
export function need(plan: Plan, running: boolean): Need {
  return { memoryMib: running ? plan.memory_mib + (plan.extra?.instance_type === 'vm' ? VM_OVERHEAD_MIB : 0) : 0, storageGib: plan.storage_gib };
}

export function reserved(instances: Instance[], except?: string): Need {
  const sum = { memoryMib: 0, storageGib: 0 };
  for (const i of instances) {
    if (!i.config[KEY.rentalId] || i.config[KEY.rentalId] === except) continue;
    let plan: Plan;
    try {
      plan = JSON.parse(i.config[KEY.plan]!) as Plan;
    } catch {
      continue; // damaged by hand; must not stop everybody else
    }
    const n = need(plan, i.config[KEY.desired] === 'running');
    sum.memoryMib += n.memoryMib;
    sum.storageGib += n.storageGib;
  }
  return sum;
}

/**
 * Keeps the host from being oversold. Without swap, promised memory that does not exist ends in the kernel killing processes of
 * whoever it likes, and a thin pool that runs full breaks the disks of every student at once.
 */
export class Capacity {
  private last: Promise<unknown> = Promise.resolve();

  constructor(private readonly incus: Incus, private readonly cfg: Config, private readonly log: FastifyBaseLogger) {}

  /** What may be promised in total. */
  private async limits(): Promise<Need> {
    const [host, pool] = await Promise.all([this.incus.hostMemory(), this.incus.poolSpace(this.cfg.storagePool)]);
    return { memoryMib: (host / MIB) * this.cfg.capacity.memoryShare, storageGib: (pool.total / GIB) * this.cfg.capacity.storageShare };
  }

  /**
   * Runs `claim` if the rental fits. One at a time, and `claim` must leave the plan and the desired state in Incus, so that the next
   * caller counts it. A change that takes nothing more always passes, also on a host that is over its limit.
   */
  async reserve<T>(rentalId: string, want: Need, claim: () => Promise<T>): Promise<T> {
    const run = this.last.then(async () => {
      const [limits, instances] = await Promise.all([this.limits(), this.incus.listAllInstances()]);
      const others = reserved(instances, rentalId);
      const all = reserved(instances);
      const machines = instances.filter((i) => i.config[KEY.rentalId]);
      const { maxMachines, maxRented } = this.cfg.capacity;
      const own = machines.find((i) => i.config[KEY.rentalId] === rentalId);
      const awake = machines.filter((i) => i.config[KEY.desired] === 'running');
      const kind = !own && machines.length >= maxRented ? 'rented' : want.memoryMib > 0 && !awake.includes(own!) && awake.length >= maxMachines ? 'awake' : undefined;
      if (kind) {
        this.log.warn({ rental_id: rentalId, kind, limit: kind === 'rented' ? maxRented : maxMachines }, 'the host is full');
        throw full();
      }
      for (const k of ['memoryMib', 'storageGib'] as const) {
        if (want[k] > all[k] - others[k] && others[k] + want[k] > limits[k]) {
          this.log.warn({ rental_id: rentalId, kind: k, reserved: others[k], wanted: want[k], limit: Math.floor(limits[k]) }, 'the host is full');
          throw full();
        }
      }
      return claim();
    });
    this.last = run.catch(() => undefined);
    return run;
  }

  /**
   * What the host has to do at the moment: processes that want to run per processor (average of 5 minutes) and the share of memory that is
   * free. A container sees the numbers of the whole host here.
   */
  load = (): { perCpu: number; freeMemory: number } => ({ perCpu: os.loadavg()[1]! / os.cpus().length, freeMemory: os.freemem() / os.totalmem() });

  /** full: not even the smallest plan fits. busy: it fits, but what runs already is slow. */
  async room(): Promise<Room> {
    const [limits, instances] = await Promise.all([this.limits(), this.incus.listAllInstances()]);
    const { maxMachines, maxRented, smallest, busyLoad, busyMemory } = this.cfg.capacity;
    const machines = instances.filter((i) => i.config[KEY.rentalId]);
    const used = machines.filter((i) => i.config[KEY.desired] === 'running').length;
    const r = reserved(instances);
    const full = used >= maxMachines || machines.length >= maxRented || r.memoryMib + smallest.memoryMib > limits.memoryMib || r.storageGib + smallest.storageGib > limits.storageGib;
    const now = this.load();
    return { state: full ? 'full' : now.perCpu >= busyLoad || now.freeMemory < busyMemory ? 'busy' : 'normal', used, total: maxMachines };
  }

  /** Shares for the metrics; 1 = nothing left. */
  async shares(instances: Instance[]): Promise<{ memory: number; storage: number; pool: number }> {
    const [limits, pool] = await Promise.all([this.limits(), this.incus.poolSpace(this.cfg.storagePool)]);
    const r = reserved(instances);
    return { memory: r.memoryMib / limits.memoryMib, storage: r.storageGib / limits.storageGib, pool: pool.used / pool.total };
  }

  /**
   * Snapshots on LVM take space beyond the plan's disk size. When the pool runs low, the oldest day of snapshots goes, on all
   * machines: yesterday's copy is worth less than everybody's disk. One day per pass, because some drivers free space later.
   */
  async relieve(poolShare: number): Promise<number> {
    if (poolShare < this.cfg.capacity.poolAlarm) return 0;
    const all = (await this.incus.listSnapshots()).filter((s) => s.rental);
    const oldest = all.map((s) => s.created_at.slice(0, 10)).sort()[0];
    const gone = all.filter((s) => s.created_at.startsWith(oldest ?? '-'));
    this.log.error({ pool_used: poolShare, day: oldest, snapshots: gone.length }, 'the storage pool is nearly full; removing the oldest snapshots');
    for (const s of gone) await this.incus.deleteSnapshot(s.project, s.instance, s.name);
    return gone.length;
  }
}
