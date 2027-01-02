import { createHash } from 'node:crypto';
import type { FastifyBaseLogger } from 'fastify';
import { Incus, IncusError, type Instance } from './incus/client.js';
import {
  KEY, PolicyError, addressPlan, checkId, checkPlan, checkRentalId, checkSpec, checkSshKey, instanceConfig, instanceDevices, instanceName, projectConfig, projectName,
  type Plan, type Spec,
} from './incus/policy.js';
import { Capacity, need } from './capacity.js';
import { KEY_FILE, STUDENT_USER, userData } from './cloudinit.js';
import type { Config, ImageSource } from './config.js';
import type { RentalRow, Store } from './store.js';
import { SYSTEMS } from './systems.js';

export type RentalState = 'pending' | 'running' | 'suspended' | 'failed' | 'deleted';

/** GET /v1/rentals/{id} answer. */
export interface RentalView {
  rental_id: string;
  backend: 'linux-instances';
  state: RentalState;
  /** Common shape for all backends; empty unless the machine runs. */
  endpoints: { kind: 'ssh'; host: string; port: number; user: string; command: string }[];
  message: string;
  /** Why the service stopped it by itself. */
  reason: 'idle' | 'time_over' | 'restricted' | null;
  /** Set when automatically stopped after confirmed abuse (files kept). */
  restricted?: { kind: string; since: string; facts: Record<string, unknown> } | null;
  /** Nobody uses it since, and it is stopped then (UTC). null: not running, or sleep is off. */
  idle_since: string | null;
  sleeps_at: string | null;
  created_at: string | null;
  updated_at: string | null;
}

export class Conflict extends PolicyError {
  constructor(message: string, code = 'conflict') {
    super(message, 409, code);
  }
}

export class NotFound extends PolicyError {
  constructor(what = 'rental') {
    super(`No such ${what}`, 404, `unknown_${what}`);
  }
}

/** What stopping or deleting a machine needs from the rest of the service. */
export interface Hooks {
  /** Takes a usage sample now, so the time since the last one is not lost. */
  sample?: (rentalId: string) => Promise<void>;
  /** Stops a running export of this rental. */
  cancelExport?: (rentalId: string) => Promise<void>;
  /** Throws when the student cannot fill a machine from this export. Without it exports are switched off. */
  restorable?: (ownerSub: string, exportId: string) => Promise<void>;
  /** Fills a new machine. A PolicyError is final and for the student. */
  restore?: (inst: Instance, exportId: string, signal: AbortSignal) => Promise<void>;
}

/** From when a running machine counts as unused, and when it is stopped for it. */
export function sleepTimes(inst: Instance, activeAt: Date | null, idleMinutes: number): { idle_since: string; sleeps_at: string } | undefined {
  if (!idleMinutes || inst.status !== 'Running' || inst.config[KEY.desired] !== 'running') return undefined;
  // A start from inside or by an admin counts as well, so that nobody is stopped right after it.
  const since = Math.max(...[inst.created_at, inst.last_used_at, inst.config[KEY.startedAt], activeAt?.toISOString()].map((t) => Date.parse(t ?? '') || 0));
  return { idle_since: new Date(since).toISOString(), sleeps_at: new Date(since + idleMinutes * 60_000).toISOString() };
}

/** Where Incus keeps the first host uid of a container. */
const IDMAP = 'volatile.idmap.base';

/** Longer than cloud-init needs to write its files on the first boot. */
const FIRST_BOOT_MS = 120_000;
/** So often files are put into a new machine before we give up. */
const RESTORE_TRIES = 5;

/** What Incus says when the first process of a container was killed but its monitor still waits. */
export const lostInit = (e: unknown): boolean => e instanceof IncusError && /invalid pid|failed to retrieve pid/i.test(e.message);

const MSG = {
  creating: 'The machine is being prepared and started.',
  createFailed: 'The machine could not be created. Try again, or delete it and rent a new one.',
  startFailed: 'The machine could not be started. Try to resume it, or ask the club admins for help.',
  running: 'The machine is running.',
  restoring: 'Your files are being put into the new machine. This can take some minutes.',
  restoreFailed: 'Your files could not be put into the new machine. The backup is still there. Try again, or ask the club admins for help.',
  suspended: 'The machine is stopped. Your files are kept.',
  stopping: 'The machine is stopping.',
  died: 'The machine stopped working and is being started again. Your files are safe.',
  idle: 'The machine sleeps because nobody used it. Your files are safe. Start it when you need it.',
  timeOver: 'The time of this session is over. The machine was stopped; your files are safe.',
  restricted: 'The machine was stopped automatically because of rule-breaking activity. Your files are kept. Contact the club.',
  deleting: 'The machine is being deleted.',
  deleted: 'The machine and its data were deleted.',
  gone: 'The machine no longer exists on the server.',
};

/** The value sshd logs for this key, so a login on the bastion can be matched to a rental. */
export const fingerprint = (key: string): string => `SHA256:${createHash('sha256').update(Buffer.from(key.split(' ')[1]!, 'base64')).digest('base64').replace(/=+$/, '')}`;

/**
 * Rental lifecycle over Incus. What runs is described by Incus (instance config user.crisper.*); the database remembers the last
 * announced state, the address, and rentals that have no machine any more. Every step can be repeated, and reconcileOnce finishes
 * whatever a crash interrupted.
 */
export class Rentals {
  /** Serialises work per rental inside this process. Run ONE copy (see RUNBOOK). */
  private readonly locks = new Map<string, Promise<unknown>>();
  /** Work that goes on after the answer, so tests and shutdown can wait for it. */
  readonly background = new Set<Promise<unknown>>();
  /** Last warning per rental. */
  private readonly warned = new Map<string, string>();
  /** Machines that are being filled from an export, and how often that failed. */
  private readonly restoring = new Map<string, AbortController>();
  private readonly restoreFaults = new Map<string, number>();
  /** Machines that are being copied while they run: not to be put to sleep. */
  private readonly copying = new Set<string>();
  private lastCreate: Promise<unknown> = Promise.resolve();
  hooks: Hooks = {};
  readonly capacity: Capacity;
  private readonly addresses: ReturnType<typeof addressPlan>;

  constructor(private readonly incus: Incus, private readonly store: Store, private readonly cfg: Config, private readonly log: FastifyBaseLogger) {
    this.addresses = addressPlan(cfg.gatewayCidr);
    this.capacity = new Capacity(incus, cfg, log);
  }

  private async locked<T>(rentalId: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.locks.get(rentalId) ?? Promise.resolve();
    const run = prev.catch(() => undefined).then(fn);
    const tail = run.catch(() => undefined);
    this.locks.set(rentalId, tail);
    void tail.then(() => { if (this.locks.get(rentalId) === tail) this.locks.delete(rentalId); });
    return run;
  }

  isBusy(rentalId: string): boolean {
    return this.locks.has(rentalId);
  }

  private track(work: Promise<unknown>): void {
    const settled = work.catch(() => undefined);
    this.background.add(settled);
    void settled.then(() => this.background.delete(settled));
  }

  /**
   * Runs one change under the rental's lock. The core gives up after 10 seconds, so slow work goes on in the background and the
   * answer is the state so far. `fn` may also give its answer early and keep the lock.
   */
  private async change(action: string, rentalId: string, fn: (answer: (v: RentalView) => void) => Promise<RentalView>): Promise<RentalView> {
    let answer!: (v: RentalView) => void;
    const early = new Promise<RentalView>((r) => { answer = r; });
    const work = this.locked(rentalId, () => fn(answer));
    this.track(work);
    let timer: NodeJS.Timeout | undefined;
    const slow = new Promise<undefined>((r) => { timer = setTimeout(() => r(undefined), this.cfg.answerMs); });
    try {
      const done = await Promise.race([work, early, slow]);
      if (done) {
        work.catch((err: unknown) => this.log.error({ err, rental_id: rentalId, action }, 'rental change failed after the answer'));
        return done;
      }
    } finally {
      clearTimeout(timer);
    }
    work.catch((err: unknown) => this.log.error({ err, rental_id: rentalId, action }, 'rental change failed after the answer'));
    return { ...await this.get(rentalId), state: 'pending', endpoints: [] };
  }

  private settings() {
    return { network: this.cfg.network, storagePool: this.cfg.storagePool, snapshotSchedule: this.cfg.snapshotSchedule, snapshotExpiry: this.cfg.snapshotExpiry, diskRead: this.cfg.diskRead, diskWrite: this.cfg.diskWrite };
  }

  // ----------------------------------------------------------------------------------------------------------------- reads

  /** The systems in the setting IMAGES whose image is really here (or on a remote server, in development). */
  private async offered(): Promise<Map<string, ImageSource>> {
    const here = new Set(await this.incus.imageAliases());
    return new Map(Object.entries(this.cfg.images).filter(([, i]) => i.server || here.has(i.alias)));
  }

  /** GET /v1/images: what the portal shows, in this order. */
  async images(): Promise<{ items: { id: string; name: string; note: string }[] }> {
    const offered = await this.offered();
    return { items: Object.entries(SYSTEMS).filter(([id]) => offered.has(id)).map(([id, { name, note }]) => ({ id, name, note })) };
  }

  async get(rentalId: string): Promise<RentalView> {
    checkRentalId(rentalId);
    const row = await this.store.rental(rentalId);
    if (row?.state === 'deleted') return this.fromRow(row);
    const inst = await this.incus.findInstance(instanceName(rentalId));
    if (inst) return this.view(inst, row);
    if (!row) throw new NotFound();
    return this.fromRow(row);
  }

  private fromRow(r: RentalRow): RentalView {
    const deleting = r.deleting_at && r.state !== 'deleted';
    return {
      rental_id: r.rental_id, backend: 'linux-instances', state: deleting ? 'pending' : r.state, endpoints: [], message: deleting ? MSG.deleting : r.reason, reason: null, idle_since: null, sleeps_at: null,
      created_at: r.created_at.toISOString(), updated_at: r.updated_at.toISOString(),
    };
  }

  private view(inst: Instance, row?: RentalRow): RentalView {
    const desired = inst.config[KEY.desired] ?? 'running';
    const reason = desired === 'suspended' ? (inst.config[KEY.reason] || null) as RentalView['reason'] : null;
    let restricted: RentalView['restricted'] = null;
    if (inst.config[KEY.restricted]) {
      try { restricted = JSON.parse(inst.config[KEY.restricted]!) as RentalView['restricted']; } catch { restricted = null; }
    }
    const [state, message]: [RentalState, string] =
      row?.deleting_at ? ['pending', MSG.deleting]
      : inst.config[KEY.message] ? ['failed', inst.config[KEY.message]!]
      : desired === 'running' ? (inst.status !== 'Running' ? ['pending', MSG.creating] : inst.config[KEY.restore] ? ['pending', MSG.restoring] : ['running', MSG.running])
      : inst.status === 'Stopped' ? ['suspended', reason === 'idle' ? MSG.idle : reason === 'time_over' ? MSG.timeOver : reason === 'restricted' ? MSG.restricted : MSG.suspended] : ['pending', MSG.stopping];
    const ip = inst.devices.eth0?.['ipv4.address'];
    return {
      rental_id: inst.config[KEY.rentalId]!,
      backend: 'linux-instances',
      state,
      endpoints: state === 'running' && ip
        ? [{ kind: 'ssh', host: ip, port: 22, user: STUDENT_USER, command: `ssh -J ${this.cfg.bastionUser}@${this.cfg.bastionHost} ${STUDENT_USER}@${ip}` }]
        : [],
      message,
      reason,
      restricted,
      ...(sleepTimes(inst, row?.active_at ?? null, this.cfg.idleMinutes) ?? { idle_since: null, sleeps_at: null }),
      created_at: inst.created_at,
      updated_at: inst.config[KEY.updatedAt] ?? inst.created_at,
    };
  }

  /** The machine as it is now, announced if its state changed. */
  private async settle(inst: Instance): Promise<RentalView> {
    const v = this.view(await this.incus.getInstance(inst.project, inst.name) ?? inst, await this.store.rental(inst.config[KEY.rentalId]!));
    await this.store.announce(v.rental_id, inst.config[KEY.ownerSub]!, v.state, v.reason ?? v.message);
    return v;
  }

  // ----------------------------------------------------------------------------------------------------------------- writes

  /** PUT: create (with restore_from: filled from an export), or update the plan of an existing machine. Idempotent on rental_id. */
  async put(rentalId: string, body: unknown): Promise<RentalView> {
    checkRentalId(rentalId);
    const b = (body ?? {}) as { owner_sub?: unknown; plan?: unknown; spec?: unknown; restore_from?: unknown };
    if (typeof b.owner_sub !== 'string') throw new PolicyError('owner_sub is required');
    const ownerSub = b.owner_sub;
    projectName(ownerSub);
    const plan = checkPlan(b.plan, this.cfg.planCeiling, this.cfg.allowVms);
    const spec = checkSpec(b.spec);
    const from = b.restore_from == null ? undefined : checkId(String(b.restore_from), 'restore_from');
    return this.change('put', rentalId, async (answer) => {
      const row = await this.store.rental(rentalId);
      if (row && row.owner_sub !== ownerSub) throw new Conflict('rental_id belongs to another owner');
      if (row?.deleting_at) throw new Conflict('This rental was deleted. Use a new rental_id.', 'deleted');
      const inst = await this.incus.findInstance(instanceName(rentalId));
      if (inst) return this.update(rentalId, inst, ownerSub, plan, spec);
      const img = (await this.offered()).get(spec.image);
      if (!img) throw new PolicyError(`The system "${spec.image}" is not offered. Choose one from the list.`, 400, 'unknown_image');
      if (plan.extra?.instance_type === 'vm' && !img.server && !img.vmAlias) throw new PolicyError(`${spec.image} is not offered as a virtual machine`);
      if (from) {
        if (!this.hooks.restorable) throw new PolicyError('Exports are not configured on this server', 501, 'exports_off');
        await this.hooks.restorable(ownerSub, from);
      }
      return this.create(rentalId, ownerSub, plan, spec, img, from, answer);
    });
  }

  private async update(rentalId: string, inst: Instance, ownerSub: string, plan: Plan, spec: Spec): Promise<RentalView> {
    if (inst.config[KEY.ownerSub] !== ownerSub) throw new Conflict('rental_id belongs to another owner');
    if (inst.config[KEY.image] !== spec.image) throw new Conflict('The image of an existing machine cannot be changed.');
    const oldPlan = JSON.parse(inst.config[KEY.plan] ?? '{}') as Plan;
    if ((oldPlan.extra?.instance_type ?? 'container') !== plan.extra?.instance_type) throw new Conflict('A container cannot become a vm or the other way round.');
    if (JSON.stringify(oldPlan) !== JSON.stringify(plan)) {
      if (plan.storage_gib < oldPlan.storage_gib) throw new Conflict('Storage cannot be made smaller.');
      const vm = plan.extra?.instance_type === 'vm';
      // Incus cannot do all of this to a running VM, and would apply only a part.
      if (vm && inst.status === 'Running' && plan.memory_mib + plan.storage_gib + plan.cpu_millicores !== oldPlan.memory_mib + oldPlan.storage_gib + oldPlan.cpu_millicores)
        throw new Conflict('Stop the virtual machine first, then change its plan.', 'must_be_stopped');
      try {
        await this.capacity.reserve(rentalId, need(plan, inst.config[KEY.desired] === 'running'), () => this.incus.patchInstance(inst.project, inst.name, {
          config: { ...instanceConfig(plan, this.settings()), [KEY.plan]: JSON.stringify(plan), [KEY.updatedAt]: new Date().toISOString() },
          devices: instanceDevices(plan, this.settings(), inst.devices.eth0!['ipv4.address']!),
        }));
      } catch (e) {
        throw this.refused(e, rentalId, 'The new plan could not be applied.');
      }
      this.log.info({ rental_id: rentalId, sub: ownerSub, action: 'update_plan', plan }, 'rental plan updated');
    }
    await this.changeKey(inst, spec.ssh_public_key);
    return this.settle(inst);
  }

  /** PUT /ssh-key: replaces the key of the rental form. Keys the student added in the home folder are not touched. */
  setKey(rentalId: string, body: unknown): Promise<RentalView> {
    checkRentalId(rentalId);
    const key = checkSshKey((body as { ssh_public_key?: unknown } | null)?.ssh_public_key);
    return this.change('ssh-key', rentalId, async () => {
      const inst = await this.mustFind(rentalId);
      if ((await this.store.rental(rentalId))?.deleting_at) throw new Conflict('This rental is being deleted.', 'deleted');
      if (inst.config[KEY.desired] !== 'running') throw new Conflict('Resume first. The key can only be changed while the machine runs.', 'suspended');
      const installed = await this.changeKey(inst, key);
      const v = await this.settle(inst);
      return installed || v.state !== 'running' ? v : { ...v, message: 'The machine is running. The new key works in a few minutes.' };
    });
  }

  /** false: the machine does not have it yet, the reconcile loop goes on trying. */
  private async changeKey(inst: Instance, key: string): Promise<boolean> {
    if (inst.config[KEY.sshKey] !== key) {
      // From here on the bastion only lets the new key through; the loop repeats the rest until it is done.
      await this.incus.patchInstance(inst.project, inst.name, { config: { [KEY.sshKey]: key, [KEY.updatedAt]: new Date().toISOString() } });
      this.log.info({ rental_id: inst.config[KEY.rentalId], sub: inst.config[KEY.ownerSub], action: 'change_key', key: fingerprint(key) }, 'rental key changed');
    }
    const now = (await this.incus.getInstance(inst.project, inst.name))!;
    return this.installKey(now);
  }

  /** Puts a changed key into the machine. If that is not possible now, the reconcile loop tries again. */
  private async installKey(inst: Instance): Promise<boolean> {
    const key = inst.config[KEY.sshKey];
    if (!key || key === (inst.config[KEY.keyInstalled] ?? key)) return true;
    // A VM takes files only while it runs. During the first boot cloud-init would write the first key over ours.
    if ((inst.type === 'virtual-machine' && inst.status !== 'Running') || Date.now() - Date.parse(inst.created_at) < FIRST_BOOT_MS) return false;
    try {
      await this.incus.putFile(inst.project, inst.name, KEY_FILE, `${key}\n`);
      await this.incus.patchInstance(inst.project, inst.name, { config: { [KEY.keyInstalled]: key } });
      this.log.info({ rental_id: inst.config[KEY.rentalId], sub: inst.config[KEY.ownerSub], action: 'install_key' }, 'new key installed');
      return true;
    } catch (err) {
      this.log.warn({ err, rental_id: inst.config[KEY.rentalId] }, 'new key not installed yet');
      return false;
    }
  }

  /** Incus said no (quota, restriction): tell the caller in plain words, keep the details in the log. */
  private refused(e: unknown, rentalId: string, message: string): unknown {
    if (!(e instanceof IncusError) || e.code >= 500) return e;
    this.log.warn({ err: e, rental_id: rentalId }, 'refused by incus');
    return new Conflict(`${message} It may not fit in the student's limits.`, 'refused');
  }

  /** Creates the student's project, or re-applies its limits and restrictions if they drifted. */
  async ensureProject(ownerSub: string): Promise<string> {
    const project = projectName(ownerSub);
    const want = projectConfig(this.cfg.projectLimits, this.cfg.network);
    let p = await this.incus.getProject(project);
    if (!p) {
      try {
        await this.incus.createProject(project, `Crispr student ${ownerSub}`, want);
        this.log.info({ sub: ownerSub, project, action: 'create_project' }, 'student project created');
        return project;
      } catch (e) {
        // A parallel request for another rental of the same student may have created it.
        p = await this.incus.getProject(project);
        if (!p) throw e;
      }
    }
    if (Object.entries(want).some(([k, v]) => (p.config[k] ?? '') !== v)) {
      await this.incus.putProject({ ...p, config: { ...p.config, ...want } });
      this.log.info({ sub: ownerSub, project, action: 'update_project' }, 'student project limits re-applied');
    }
    return project;
  }

  /** Keeps the rental's lock until the machine runs, so that a delete or suspend sent meanwhile finds a finished machine. */
  private async create(rentalId: string, ownerSub: string, plan: Plan, spec: Spec, img: ImageSource, from: string | undefined, answer: (v: RentalView) => void): Promise<RentalView> {
    await this.store.announce(rentalId, ownerSub, 'pending', MSG.creating);
    let op: string | undefined;
    let project: string;
    const createDone = await this.createTurn();
    try {
      if ((await this.store.rental(rentalId))?.deleting_at) throw new Conflict('This rental was deleted.', 'deleted');
      project = await this.ensureProject(ownerSub);
      const inUse = (await this.incus.listAllInstances()).filter((i) => i.name !== instanceName(rentalId)).map((i) => i.devices.eth0?.['ipv4.address'] ?? '');
      const address = await this.store.address(rentalId, new Set(inUse), this.addresses.next);
      if (!address) throw new Conflict('No free address for another machine. Ask the club admins.', 'full');
      const now = new Date().toISOString();
      const vm = plan.extra?.instance_type === 'vm';
      op = await this.capacity.reserve(rentalId, need(plan, true), () => this.incus.createInstance(project, {
        name: instanceName(rentalId),
        type: vm ? 'virtual-machine' : 'container',
        source: { type: 'image', alias: vm ? img.vmAlias ?? img.alias : img.alias, ...(img.server ? { server: img.server, protocol: img.protocol ?? 'simplestreams' } : {}) },
        profiles: [],
        config: {
          ...instanceConfig(plan, this.settings()),
          'cloud-init.user-data': userData(spec.ssh_public_key, spec.image, this.cfg.idleMinutes),
          'boot.autostart': 'true',
          [KEY.rentalId]: rentalId,
          [KEY.ownerSub]: ownerSub,
          [KEY.plan]: JSON.stringify(plan),
          [KEY.image]: spec.image,
          [KEY.sshKey]: spec.ssh_public_key,
          [KEY.keyInstalled]: spec.ssh_public_key,
          [KEY.desired]: 'running',
          ...(from && { [KEY.restore]: from }),
          [KEY.startedAt]: now,
          [KEY.updatedAt]: now,
        },
        devices: instanceDevices(plan, this.settings(), address),
      }));
    } catch (e) {
      createDone();
      // The core may have its answer already (queued creates): then this message is all the student sees.
      await this.store.announce(rentalId, ownerSub, 'failed', e instanceof PolicyError ? e.message : MSG.createFailed);
      throw this.refused(e, rentalId, 'The machine could not be created.');
    }
    this.log.info({ rental_id: rentalId, sub: ownerSub, action: 'create', image: spec.image, plan, key: fingerprint(spec.ssh_public_key) }, 'rental create started');
    const row = async () => this.fromRow((await this.store.rental(rentalId))!);
    try {
      answer(await row());
      await this.incus.wait(op, 1800);
      await this.checkIdmap(project, instanceName(rentalId));
    } catch (err) {
      this.log.error({ rental_id: rentalId, sub: ownerSub, action: 'create', err }, 'rental create failed');
      await this.store.announce(rentalId, ownerSub, 'failed', MSG.createFailed);
      return row();
    } finally {
      createDone();
    }
    const inst = (await this.store.rental(rentalId))?.deleting_at ? null : await this.incus.getInstance(project, instanceName(rentalId));
    if (!inst) return row();
    const started = await this.start(inst);
    return from && started.state !== 'failed' ? this.restore(inst) : started;
  }

  /** Fills a new machine from its export. Until that is done it is "pending"; the reconcile loop repeats what a restart interrupted. */
  private async restore(inst: Instance): Promise<RentalView> {
    const rentalId = inst.config[KEY.rentalId]!;
    const ids = { rental_id: rentalId, sub: inst.config[KEY.ownerSub], action: 'restore', export_id: inst.config[KEY.restore] };
    const stop = new AbortController();
    this.restoring.set(rentalId, stop);
    try {
      if ((await this.store.rental(rentalId))?.deleting_at) return await this.settle(inst);
      await this.hooks.restore!(inst, inst.config[KEY.restore]!, stop.signal);
      await this.incus.patchInstance(inst.project, inst.name, { config: { [KEY.restore]: '', [KEY.updatedAt]: new Date().toISOString() } });
      this.restoreFaults.delete(rentalId);
      this.log.info(ids, 'files restored');
    } catch (err) {
      // Stopped by a suspend or a delete: they decide what happens next.
      if (!stop.signal.aborted) {
        const faults = (this.restoreFaults.get(rentalId) ?? 0) + 1;
        this.restoreFaults.set(rentalId, faults);
        this.log.error({ ...ids, err, faults }, 'files not restored');
        const message = err instanceof PolicyError ? err.message : faults >= RESTORE_TRIES ? MSG.restoreFailed : undefined;
        if (message) {
          this.restoreFaults.delete(rentalId);
          await this.incus.patchInstance(inst.project, inst.name, { config: { [KEY.message]: message } });
          await this.stop(inst);
        }
      }
    } finally {
      this.restoring.delete(rentalId);
    }
    return this.settle(inst);
  }

  /**
   * One create at a time: Incus (6.0.4) gives containers created at the same moment the same host uid range, and a restricted project
   * does not let us choose it. Resolves when it is our turn; call the result when the create is over.
   */
  private async createTurn(): Promise<() => void> {
    const before = this.lastCreate;
    let done!: () => void;
    this.lastCreate = new Promise<void>((r) => { done = r; });
    await before;
    return done;
  }

  /** Removes a new container that shares its host uid range with another one, before it ever runs. */
  private async checkIdmap(project: string, name: string): Promise<void> {
    const all = await this.incus.listAllInstances();
    const base = all.find((i) => i.name === name)?.config[IDMAP];
    if (!base || !all.some((i) => i.name !== name && i.config[IDMAP] === base)) return;
    await this.incus.deleteInstance(project, name);
    throw new Error(`host uid range ${base} is already in use`);
  }

  /** recordFailure=false (reconciler): a start that races an unfinished create is retried on the next pass, not marked failed. */
  private async start(inst: Instance, recordFailure = true): Promise<RentalView> {
    const ids = { rental_id: inst.config[KEY.rentalId], sub: inst.config[KEY.ownerSub], action: 'start' };
    try {
      await this.incus.setState(inst.project, inst.name, 'start');
      this.log.info(ids, 'rental started');
    } catch (err) {
      this.log.error({ ...ids, err }, 'rental start failed');
      if (recordFailure) await this.incus.patchInstance(inst.project, inst.name, { config: { [KEY.message]: MSG.startFailed } });
    }
    return this.settle(inst);
  }

  /** Works without the database too: stopping an abusive machine must not depend on it. */
  suspend(rentalId: string): Promise<RentalView> {
    checkRentalId(rentalId);
    this.restoring.get(rentalId)?.abort();
    return this.change('suspend', rentalId, async () => this.suspendNow(await this.mustFind(rentalId)));
  }

  /** Stops a machine that nobody uses, unless somebody came back since the caller looked. */
  sleep(rentalId: string): Promise<RentalView | undefined> {
    return this.locked(rentalId, async () => {
      if (this.copying.has(rentalId)) return undefined;
      const inst = await this.incus.findInstance(instanceName(rentalId));
      const times = inst && sleepTimes(inst, (await this.store.rental(rentalId))?.active_at ?? null, this.cfg.idleMinutes);
      if (!times || Date.parse(times.sleeps_at) > Date.now()) return undefined;
      return this.suspendNow(inst, 'idle');
    });
  }

  /** Stop a machine automatically for confirmed abuse (keeps files, sets KEY.restricted). */
  async restrict(rentalId: string, kind: string, facts: Record<string, unknown>, since = new Date().toISOString()): Promise<RentalView | undefined> {
    checkRentalId(rentalId);
    return this.locked(rentalId, async () => {
      const inst = await this.incus.findInstance(instanceName(rentalId));
      if (!inst || inst.config[KEY.desired] === 'suspended') return undefined;
      await this.incus.patchInstance(inst.project, inst.name, { config: { [KEY.restricted]: JSON.stringify({ kind, since, facts }) } });
      return this.suspendNow(inst, 'restricted');
    });
  }

  private async suspendNow(inst: Instance, reason: 'idle' | 'time_over' | 'restricted' | '' = ''): Promise<RentalView> {
    const rentalId = inst.config[KEY.rentalId]!;
    await this.incus.patchInstance(inst.project, inst.name, { config: {
      [KEY.desired]: 'suspended', 'boot.autostart': 'false', [KEY.updatedAt]: new Date().toISOString(), [KEY.reason]: reason, [KEY.sleptAt]: reason === 'idle' ? new Date().toISOString() : '',
    } });
    await this.clearMessage(inst);
    await this.stop(inst);
    this.log.info({ rental_id: rentalId, sub: inst.config[KEY.ownerSub], action: 'suspend', reason }, 'rental suspended');
    try {
      return await this.settle(inst);
    } catch (err) {
      this.log.error({ err, rental_id: rentalId }, 'state not recorded; the reconcile loop repeats it');
      return this.view(await this.incus.getInstance(inst.project, inst.name) ?? inst);
    }
  }

  resume(rentalId: string): Promise<RentalView> {
    checkRentalId(rentalId);
    return this.change('resume', rentalId, async () => {
      const inst = await this.mustFind(rentalId);
      if ((await this.store.rental(rentalId))?.deleting_at) throw new Conflict('This rental is being deleted.', 'deleted');
      const now = new Date().toISOString();
      // A repeated resume must not extend plan.max_runtime_seconds.
      const again = inst.config[KEY.desired] === 'running' && !inst.config[KEY.message];
      // Sleep stops the clock of a session, it does not wind it back.
      const slept = Date.parse(inst.config[KEY.sleptAt] ?? '');
      const started = slept ? new Date(Date.parse(inst.config[KEY.startedAt]!) + Date.now() - slept).toISOString() : now;
      const wasRestricted = !!inst.config[KEY.restricted];
      try {
        await this.capacity.reserve(rentalId, need(JSON.parse(inst.config[KEY.plan]!) as Plan, true), () => this.incus.patchInstance(inst.project, inst.name, {
          config: { [KEY.desired]: 'running', 'boot.autostart': 'true', [KEY.updatedAt]: now, [KEY.reason]: '', [KEY.restricted]: '', ...(wasRestricted ? { [KEY.allowedAt]: now } : {}), [KEY.sleptAt]: '', ...(again ? {} : { [KEY.startedAt]: started }) },
        }));
      } catch (e) {
        if (e instanceof PolicyError && e.code === 'full') throw new Conflict('All places for running machines are taken at the moment. Your files are safe. Try again in a few minutes.', 'full');
        throw e;
      }
      await this.store.touch([rentalId]).catch(() => undefined);
      await this.clearMessage(inst);
      this.log.info({ rental_id: rentalId, sub: inst.config[KEY.ownerSub], action: 'resume' }, 'rental resumed');
      return inst.status === 'Running' ? this.settle(inst) : this.start(inst);
    });
  }

  /** Stops and starts a machine, for a student who locked themselves out or hung it. Does not extend plan.max_runtime_seconds. */
  restart(rentalId: string): Promise<RentalView> {
    checkRentalId(rentalId);
    return this.change('restart', rentalId, async () => {
      const inst = await this.mustFind(rentalId);
      if ((await this.store.rental(rentalId))?.deleting_at) throw new Conflict('This rental is being deleted.', 'deleted');
      if (inst.config[KEY.desired] !== 'running') throw new Conflict('The machine is stopped. Resume it instead.', 'suspended');
      await this.clearMessage(inst);
      // If we die in between, the reconcile loop starts it.
      await this.stop(inst);
      this.log.info({ rental_id: rentalId, sub: inst.config[KEY.ownerSub], action: 'restart' }, 'rental restarted');
      return this.start(inst);
    });
  }

  /** Removes the machine, its disk and its snapshots. Safe to repeat; an unknown rental counts as deleted. */
  async delete(rentalId: string): Promise<RentalView> {
    checkRentalId(rentalId);
    let row = await this.store.rental(rentalId);
    if (!row) {
      const inst = await this.incus.findInstance(instanceName(rentalId));
      if (!inst) {
        return { rental_id: rentalId, backend: 'linux-instances', state: 'deleted', endpoints: [], message: MSG.deleted, reason: null, idle_since: null, sleeps_at: null, created_at: null, updated_at: null };
      }
      await this.settle(inst);
      row = await this.store.rental(rentalId);
    }
    if (row!.state === 'deleted') return this.fromRow(row!);
    // From here on the reconcile loop finishes the job even if this process dies.
    await this.store.markDeleting(rentalId);
    this.restoring.get(rentalId)?.abort();
    // An export of a stopped machine holds the lock.
    await this.hooks.cancelExport?.(rentalId);
    return this.change('delete', rentalId, () => this.deleteNow(rentalId, row!.owner_sub));
  }

  private async deleteNow(rentalId: string, ownerSub: string): Promise<RentalView> {
    await this.hooks.cancelExport?.(rentalId);
    const inst = await this.incus.findInstance(instanceName(rentalId));
    if (inst) {
      await this.stop(inst, true);
      await this.incus.deleteInstance(inst.project, inst.name);
    }
    await this.store.announce(rentalId, ownerSub, 'deleted', MSG.deleted);
    this.log.info({ rental_id: rentalId, sub: ownerSub, action: 'delete' }, 'rental deleted');
    return this.fromRow((await this.store.rental(rentalId))!);
  }

  /** The machine of a rental that must have one. */
  async mustFind(rentalId: string): Promise<Instance> {
    const inst = await this.incus.findInstance(instanceName(rentalId));
    if (inst) return inst;
    const row = await this.store.rental(rentalId);
    if (!row) throw new NotFound();
    if (row.deleting_at) throw new Conflict('This rental was deleted.', 'deleted');
    throw new Conflict('This rental has no machine: send PUT again or delete it.', 'no_machine');
  }

  private async stop(inst: Instance, force = false): Promise<void> {
    let dead = false;
    try {
      if ((await this.incus.getState(inst.project, inst.name))?.status === 'Stopped') return;
    } catch (e) {
      if (!lostInit(e)) throw e;
      dead = true;
    }
    await this.sample(inst);
    if (dead) {
      // Nobody is left inside to shut down in order. If Incus cannot do it either, deploy/walls.sh ends what is left and the loop comes back.
      await this.incus.setState(inst.project, inst.name, 'stop', { force: true, timeout: 10 });
      return;
    }
    try {
      await this.incus.setState(inst.project, inst.name, 'stop', force ? { force, timeout: 10 } : { timeout: 30 });
    } catch (e) {
      if (force) throw e;
      await this.incus.setState(inst.project, inst.name, 'stop', { force: true, timeout: 10 });
    }
    // Closes the running period, so the time until the next start is not counted.
    await this.sample(inst);
  }

  /** Works on a machine that must run for it: one that is stopped is started for that long, and nothing else happens to it meanwhile. */
  async awake<T>(rentalId: string, fn: (inst: Instance) => Promise<T>): Promise<T> {
    const inst = await this.mustFind(rentalId);
    if (inst.status === 'Running' && inst.config[KEY.desired] === 'running') {
      this.copying.add(rentalId);
      try {
        return await fn(inst);
      } finally {
        this.copying.delete(rentalId);
      }
    }
    return this.locked(rentalId, async () => {
      const now = await this.mustFind(rentalId);
      if (now.status === 'Running') return fn(now);
      await this.capacity.reserve(rentalId, need(JSON.parse(now.config[KEY.plan]!) as Plan, true), () => this.incus.setState(now.project, now.name, 'start'));
      try {
        return await fn(now);
      } finally {
        await this.stop(now);
      }
    });
  }

  private async isDead(inst: Instance): Promise<boolean> {
    try {
      await this.incus.getState(inst.project, inst.name);
      return false;
    } catch (e) {
      if (lostInit(e)) return true;
      throw e;
    }
  }

  /** Tells everybody who is logged in that the session ends soon: once 15 and once 5 minutes before. */
  private async warn(inst: Instance, maxSeconds: number): Promise<void> {
    const id = inst.config[KEY.rentalId]!;
    const end = Date.parse(inst.config[KEY.startedAt]!) + maxSeconds * 1000;
    const step = [5, 15].find((m) => end - Date.now() <= m * 60_000 && maxSeconds > m * 60);
    const key = `${end} ${step}`;
    if (!step || this.warned.get(id) === key) return;
    this.warned.set(id, key);
    const text = `This session ends in about ${Math.max(1, Math.round((end - Date.now()) / 60_000))} minutes. Then the machine is stopped. Save your work; files stay.`;
    await this.incus.exec(inst.project, inst.name, ['wall', text], { timeoutSeconds: 10 }).catch((err: unknown) => this.log.warn({ err, rental_id: id }, 'the student could not be warned'));
  }

  private async sample(inst: Instance): Promise<void> {
    try {
      await this.hooks.sample?.(inst.config[KEY.rentalId]!);
    } catch (err) {
      this.log.error({ err, rental_id: inst.config[KEY.rentalId] }, 'usage sample failed');
    }
  }

  private async clearMessage(inst: Instance): Promise<void> {
    if (!inst.config[KEY.message]) return;
    // PATCH merges keys; a key is removed with PUT of the full config
    const fresh = await this.incus.getInstance(inst.project, inst.name);
    if (!fresh) return;
    const { [KEY.message]: _, ...config } = fresh.config;
    await this.incus.putInstance(fresh.project, fresh.name, { config, devices: fresh.devices, profiles: fresh.profiles ?? [], ephemeral: false });
  }

  // ----------------------------------------------------------------------------------------------------------------- reconcile

  /**
   * Bring every rental to its desired state and announce what changed: finish deletes and starts that a restart interrupted, start
   * machines the student switched off from inside, stop what should be suspended or ran past max_runtime_seconds. One broken rental
   * never stops the pass; the first error is thrown at the end.
   */
  async reconcileOnce(): Promise<void> {
    // Rows first: a rental created after this line is in neither list or only in the second, never wrongly missing.
    const rows = await this.store.openRentals();
    const instances = (await this.incus.listAllInstances()).filter((i) => i.config[KEY.rentalId]);
    let failed: unknown;
    const each = async (rentalId: string, fn: () => Promise<unknown>): Promise<void> => {
      if (this.isBusy(rentalId)) return;
      try {
        await this.locked(rentalId, fn);
      } catch (err) {
        failed ??= err;
        this.log.error({ err, rental_id: rentalId }, 'reconcile failed for one rental');
      }
    };
    const present = new Set<string>();
    for (const { project, name, config } of instances) {
      const rentalId = config[KEY.rentalId]!;
      present.add(rentalId);
      // Read again under the lock: the list may be older than the last suspend.
      await each(rentalId, async () => {
        const inst = await this.incus.getInstance(project, name);
        if (inst) await this.reconcile(inst, await this.store.rental(rentalId));
      });
    }
    for (const row of rows) {
      if (present.has(row.rental_id)) continue;
      await each(row.rental_id, async () => {
        if (row.deleting_at) await this.deleteNow(row.rental_id, row.owner_sub);
        else if (row.state !== 'failed' && !await this.incus.findInstance(instanceName(row.rental_id))) await this.store.announce(row.rental_id, row.owner_sub, 'failed', row.state === 'pending' ? MSG.createFailed : MSG.gone);
      });
    }
    if (failed) throw failed;
  }

  private async reconcile(inst: Instance, row: RentalRow | undefined): Promise<void> {
    if (row?.deleting_at) {
      await this.deleteNow(row.rental_id, row.owner_sub);
      return;
    }
    if (!inst.config[KEY.message]) {
      const ids = { rental_id: inst.config[KEY.rentalId], sub: inst.config[KEY.ownerSub] };
      const max = (JSON.parse(inst.config[KEY.plan] ?? '{}') as Partial<Plan>).max_runtime_seconds;
      if (inst.config[KEY.desired] === 'suspended') {
        if (inst.status === 'Running') {
          this.log.warn(ids, 'suspended rental was running; stopping it');
          await this.stop(inst);
        }
      } else if (max && Date.now() - Date.parse(inst.config[KEY.startedAt]!) > max * 1000) {
        this.log.info(ids, 'maximum runtime reached');
        await this.suspendNow(inst, 'time_over');
        return;
      } else if (inst.status === 'Stopped') {
        await this.start(inst, false);
        return;
      } else if (inst.status === 'Error' || (inst.status === 'Running' && await this.isDead(inst))) {
        // Its first process is gone, so nothing works in it any more: once off and on.
        this.log.error(ids, 'the machine has died; starting it again');
        await this.store.announce(ids.rental_id!, ids.sub!, 'pending', MSG.died);
        await this.stop(inst, true);
        await this.start(inst, false);
        return;
      } else if (max) await this.warn(inst, max);
      if (inst.config[KEY.restore] && inst.config[KEY.desired] === 'running' && inst.status === 'Running') {
        // Takes minutes: not in this pass, everybody else would wait for it. The lock keeps the next pass away.
        this.track(this.locked(ids.rental_id!, async () => {
          const now = await this.incus.getInstance(inst.project, inst.name);
          if (now?.config[KEY.restore] && now.status === 'Running' && now.config[KEY.desired] === 'running' && !now.config[KEY.message]) await this.restore(now);
        }));
      }
    }
    await this.installKey(inst);
    await this.settle(inst);
  }
}
