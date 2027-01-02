import { Gauge } from 'prom-client';
import { buildApp } from './app.js';
import { Bastion } from './bastion.js';
import { loadConfig } from './config.js';
import { Exports, S3Store } from './exports.js';
import { Incus, type Instance } from './incus/client.js';
import { KEY, instanceName, type Plan } from './incus/policy.js';
import { Loops } from './loops.js';
import { AmqpPublisher, relayOnce } from './outbox.js';
import { Rentals } from './rentals.js';
import { Sleep } from './sleep.js';
import { Leader, Store } from './store.js';
import { AbuseTracker, LiveUsage, reading, suspicions } from './usage.js';

const cfg = loadConfig();
const logError = (what: string) => (err: Error): void =>
  console.error(JSON.stringify({ ts: new Date().toISOString(), level: 'error', service: 'linux-instances', msg: `${what}: ${err.message}` }));

const incus = new Incus(cfg.incusSocket);
const store = new Store(cfg.databaseUrl, logError('database pool'));

const { app, rentals, exports, metrics } = buildApp({
  logLevel: cfg.logLevel,
  tls: cfg.tls,
  services: (log) => {
    const rentals = new Rentals(incus, store, cfg, log);
    return { rentals, live: new LiveUsage(incus, store, rentals), exports: cfg.exports && new Exports(incus, store, rentals, new S3Store(cfg.exports), cfg.envName, log) };
  },
  store,
  exportsBucket: cfg.exports?.bucket,
  checks: { incus: () => incus.call('GET', '/1.0'), database: () => store.ping() },
  issuer: cfg.issuer,
  jwksUrl: cfg.jwksUrl,
  jwks: cfg.jwks,
  allowedClients: cfg.allowedClients,
});
rentals.hooks = {
  sample: async (rentalId) => {
    const inst = await incus.findInstance(instanceName(rentalId));
    if (inst) await store.addUsage([reading(await incus.withState(inst))]);
  },
  cancelExport: async (rentalId) => exports?.cancel(rentalId),
  ...(exports && { restorable: (owner: string, id: string) => exports.restorable(owner, id), restore: (inst: Instance, id: string, signal: AbortSignal) => exports.restore(inst, id, signal) }),
};

const suspects = new Gauge({ name: 'rental_abuse_suspects', help: 'Rentals with a pattern like mining or scanning', labelNames: ['kind'], registers: [metrics] });
const share = new Gauge({ name: 'host_share', help: 'Share in use: memory and storage promised to plans (of what may be promised), pool really filled', labelNames: ['kind'], registers: [metrics] });
let known = new Set<string>();
const abuseTracker = new AbuseTracker();

async function capacity(): Promise<void> {
  const s = await rentals.capacity.shares(await incus.listAllInstances());
  for (const kind of ['memory', 'storage', 'pool'] as const) share.set({ kind }, s[kind]);
  await rentals.capacity.relieve(s.pool);
}

async function meter(): Promise<void> {
  const machines = (await incus.listAllInstances(true)).filter((i) => i.config[KEY.rentalId]);
  await store.addUsage(machines.map(reading));
  const byId = new Map(machines.map((i) => [i.config[KEY.rentalId]!, i]));
  const sinceByRental = new Map<string, Date>();
  for (const [id, inst] of byId) {
    const started = Date.parse(inst.config[KEY.startedAt] ?? '') || 0;
    const allowed = Date.parse(inst.config[KEY.allowedAt] ?? '') || 0;
    const later = Math.max(started, allowed);
    if (later > 0) sinceByRental.set(id, new Date(later));
  }
  const found = suspicions(await store.activity(cfg.abuse.hours, sinceByRental), new Map([...byId].map(([id, i]) => [id, JSON.parse(i.config[KEY.plan]!) as Plan])), cfg.abuse);
  for (const s of found) {
    if (!known.has(`${s.kind} ${s.rental_id}`)) app.log.warn({ ...s, sub: byId.get(s.rental_id)?.config[KEY.ownerSub] }, 'suspicious use of a machine');
  }
  const confirmed = abuseTracker.check(found, Date.now());
  for (const c of confirmed) {
    app.log.warn({ ...c, action: cfg.abuse.action, sub: byId.get(c.rental_id)?.config[KEY.ownerSub] }, 'confirmed abuse on machine');
    if (cfg.abuse.action === 'stop') {
      await rentals.restrict(c.rental_id, c.kind, c.facts, c.since).catch((e: unknown) => app.log.error({ rental_id: c.rental_id, err: (e as Error).message }, 'auto-restrict failed'));
    }
  }
  known = new Set(found.map((s) => `${s.kind} ${s.rental_id}`));
  for (const kind of ['mining', 'scanning'] as const) suspects.set({ kind }, found.filter((s) => s.kind === kind).length);
}

if (!cfg.tls) app.log.warn('TLS_CERT_FILE is not set: plain HTTP, for local development only');
for (const [name, on] of Object.entries({ exports, events: cfg.amqpUrl, bastion: cfg.bastionInstance })) if (!on) app.log.warn(`${name}: not configured, switched off`);

await app.listen({ port: cfg.port, host: cfg.listenHost });

const loops = new Loops(new Leader(cfg.databaseDirectUrl, logError('leader connection')), app.log, metrics);
const publisher = cfg.amqpUrl ? new AmqpPublisher(cfg.amqpUrl, cfg.amqpDeclare) : undefined;
loops.start('reconcile', cfg.reconcileSeconds, () => rentals.reconcileOnce());
loops.start('metering', cfg.usage.intervalSeconds, meter);
loops.start('capacity', 300, capacity);
const sleep = new Sleep(incus, store, rentals, cfg, app.log);
if (cfg.idleMinutes) loops.start('sleep', 60, () => sleep.pass());
loops.start('housekeeping', 3600, async () => {
  await store.purge({ outboxDays: cfg.outboxRetentionDays, usageDays: cfg.usage.retentionDays });
  await exports?.expire();
});
if (exports) loops.start('exports', 5, () => exports.step());
if (publisher) loops.start('outbox', 1, async () => await publisher.ready() && relayOnce(store.pool, publisher.publish));
if (cfg.bastionInstance) {
  const bastion = new Bastion(incus, cfg.bastionInstance);
  loops.start('bastion', 10, () => bastion.sync());
}

let stopping = false;
async function stop(signal: string): Promise<void> {
  if (stopping) return;
  stopping = true;
  app.log.info({ signal }, 'shutting down');
  // Work inside Incus goes on without us; the loops pick it up after the restart.
  await Promise.allSettled([app.close(), loops.stop()]);
  await Promise.allSettled([publisher?.close(), store.close()]);
  process.exit(0);
}
process.on('SIGTERM', () => void stop('SIGTERM'));
process.on('SIGINT', () => void stop('SIGINT'));
