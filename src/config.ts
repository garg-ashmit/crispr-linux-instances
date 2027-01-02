import { SYSTEMS } from './systems.js';
import type { PlanCeiling, ProjectLimits } from './incus/policy.js';

export interface Config {
  /** Internal listener only: the core calls this API, nothing routes it publicly. */
  port: number;
  listenHost: string;
  /** Certificate and key files. Unset: plain HTTP, for tests and local development only. */
  tls: { certFile: string; keyFile: string } | undefined;
  databaseUrl: string;
  /** Session connection for the lock that picks the active copy; differs from databaseUrl only behind a pooler. */
  databaseDirectUrl: string;
  /** Unset: events wait in the outbox. */
  amqpUrl: string | undefined;
  /** Make the exchange ourselves. Development only: on the shared broker apps create nothing. */
  amqpDeclare: boolean;
  outboxRetentionDays: number;
  /** "dev" allows plain HTTP and a stand-in sign-in; anything else, also a forgotten setting, does not. */
  envName: string;
  /** Unset: exports are switched off. */
  exports: ExportSettings | undefined;
  usage: { intervalSeconds: number; retentionDays: number };
  abuse: AbuseSettings;
  /** Answer slow changes with "pending" after this long; the core gives up after 10 seconds. */
  answerMs: number;
  logLevel: string;
  incusSocket: string;
  /** Bearer tokens from Crispr One (client credentials). */
  issuer: string;
  /** Keys come from the issuer's JWKS URL, or a fixed JWKS (tests, offline dev). */
  jwksUrl: string | undefined;
  jwks: { keys: object[] } | undefined;
  /** Service clients allowed to call (the token's client_id or sub). */
  allowedClients: string[];
  /** Shared student network, made by `npm run bootstrap`. */
  network: string;
  storagePool: string;
  /** Address and size of the student bridge, e.g. 10.210.0.1/22. */
  gatewayCidr: string;
  /** The systems students may choose: id from systems.ts (spec.image) -> Incus image source. */
  images: Record<string, ImageSource>;
  projectLimits: ProjectLimits;
  planCeiling: PlanCeiling;
  /** Which instance types the core may ask for in plan.extra.instance_type. Keep VMs off: see RUNBOOK, VIRTUAL MACHINES. */
  allowVms: boolean;
  /** Shares of the host's memory and of the pool that plans may promise in total, the pool use that costs old snapshots, and the number of machines: awake, and rented in total.
   * For GET /v1/capacity: less room than `smallest` is full; load per processor from busyLoad on, or a smaller share of free memory than busyMemory, is busy. */
  capacity: { memoryShare: number; storageShare: number; poolAlarm: number; maxMachines: number; maxRented: number; smallest: { memoryMib: number; storageGib: number }; busyLoad: number; busyMemory: number };
  /** A machine nobody used for this long is stopped. 0: never. */
  idleMinutes: number;
  snapshotSchedule: string;
  snapshotExpiry: string;
  /** Speed of each machine's disk. Undefined: no limit. */
  diskRead: string | undefined;
  diskWrite: string | undefined;
  /** Jump host shown in the ssh command. Instances have no public ports. */
  bastionHost: string;
  bastionUser: string;
  /** Incus instance (default project) that is the jump host. Unset: no keys are pushed. */
  bastionInstance: string | undefined;
  reconcileSeconds: number;
}

export interface ExportSettings {
  endpoint: string;
  region: string;
  accessKey: string;
  secretKey: string;
  bucket: string;
  forcePathStyle: boolean;
}

export interface AbuseSettings {
  hours: number;
  /** Share of the plan's CPU used over the whole window. */
  cpuShare: number;
  /** Packets per second sent on average, with few answers. Low on purpose: with half a slow CPU a scanner sends only about 80. */
  packetsPerSecond: number;
  /** log: report only. stop: auto-stop machine after two checks >= 10 min apart (never blocks a person). */
  action: 'log' | 'stop';
}

export interface ImageSource {
  /** Local alias (prepared image in the default project) or a remote simplestreams alias. */
  alias: string;
  /** Local alias of the VM image. Remote aliases cover both types. */
  vmAlias?: string;
  server?: string;
  protocol?: 'simplestreams' | 'incus';
}

const DEFAULT_IMAGES: Record<string, ImageSource> = {
  // Dev default: the public cloud images (cloud-init included). Production uses our own prepared images.
  'ubuntu-24.04': { alias: 'ubuntu/24.04/cloud', server: 'https://images.linuxcontainers.org', protocol: 'simplestreams' },
  'debian-12': { alias: 'debian/12/cloud', server: 'https://images.linuxcontainers.org', protocol: 'simplestreams' },
};

function need(env: NodeJS.ProcessEnv, name: string): string {
  const v = env[name];
  if (!v) throw new Error(`${name} is required`);
  return v;
}

function num(env: NodeJS.ProcessEnv, name: string, fallback: number): number {
  const n = Number(env[name] || fallback);
  if (!Number.isFinite(n) || n <= 0) throw new Error(`${name} must be a positive number`);
  return n;
}

/** "50MB" per second or "300iops"; "none" switches the limit off, a forgotten setting does not. */
function speed(env: NodeJS.ProcessEnv, name: string, fallback: string): string | undefined {
  const v = env[name] || fallback;
  if (v === 'none') return undefined;
  if (!/^[1-9]\d{0,5}(MB|iops)$/.test(v)) throw new Error(`${name} must be a speed such as 50MB (per second) or 300iops, or none`);
  return v;
}

function json<T>(env: NodeJS.ProcessEnv, name: string, fallback: T): T {
  const raw = env[name];
  if (!raw) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    throw new Error(`${name} is not valid JSON`);
  }
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const issuer = need(env, 'OIDC_ISSUER').replace(/\/$/, '');
  const jwks = json<{ keys: object[] } | undefined>(env, 'OIDC_JWKS', undefined);
  const images = json(env, 'IMAGES', DEFAULT_IMAGES);
  for (const name of Object.keys(images)) if (!Object.hasOwn(SYSTEMS, name)) throw new Error(`IMAGES: unknown system ${name}; known: ${Object.keys(SYSTEMS).join(', ')}`);
  const envName = env.ENV_NAME || 'production';
  if (envName !== 'dev') {
    // Nothing made for development may run where students are.
    const wrong = [
      !issuer.startsWith('https://') && 'OIDC_ISSUER must be https',
      env.AMQP_DECLARE === 'true' && 'AMQP_DECLARE is for development (the shared broker has the exchange already)',
      jwks && 'OIDC_JWKS (fixed keys) is for tests',
      !env.TLS_CERT_FILE && 'TLS_CERT_FILE is required',
      !env.BASTION_INSTANCE && 'BASTION_INSTANCE is required',
      /:dev@|:test@|:guest@/.test(`${env.DATABASE_URL} ${env.AMQP_URL}`) && 'a development password is in use',
      Object.values(images).some((i) => i.server) && 'IMAGES must name our own images (deploy/build-images.sh)',
    ].filter(Boolean);
    if (wrong.length) throw new Error(`ENV_NAME=${envName}: ${wrong.join('; ')}`);
  }
  return {
    port: num(env, 'PORT', 8081),
    listenHost: env.LISTEN_HOST ?? '0.0.0.0',
    tls: env.TLS_CERT_FILE ? { certFile: env.TLS_CERT_FILE, keyFile: need(env, 'TLS_KEY_FILE') } : undefined,
    databaseUrl: need(env, 'DATABASE_URL'),
    databaseDirectUrl: env.DATABASE_DIRECT_URL || need(env, 'DATABASE_URL'),
    amqpUrl: env.AMQP_URL || undefined,
    amqpDeclare: env.AMQP_DECLARE === 'true',
    outboxRetentionDays: num(env, 'OUTBOX_RETENTION_DAYS', 14),
    envName,
    exports: env.S3_ENDPOINT
      ? {
          endpoint: env.S3_ENDPOINT, region: env.S3_REGION ?? 'garage', accessKey: need(env, 'S3_ACCESS_KEY'), secretKey: need(env, 'S3_SECRET_KEY'),
          bucket: env.S3_BUCKET || 'exports-linux', forcePathStyle: env.S3_FORCE_PATH_STYLE !== 'false',
        }
      : undefined,
    usage: { intervalSeconds: num(env, 'USAGE_INTERVAL_SECONDS', 300), retentionDays: Math.max(90, num(env, 'USAGE_RETENTION_DAYS', 90)) },
    abuse: { hours: num(env, 'ABUSE_HOURS', 6), cpuShare: num(env, 'ABUSE_CPU_SHARE', 0.9), packetsPerSecond: num(env, 'ABUSE_PACKETS_PER_SECOND', 40), action: env.ABUSE_ACTION === 'stop' ? 'stop' : 'log' },
    answerMs: num(env, 'ANSWER_MS', 7000),
    logLevel: env.LOG_LEVEL ?? 'info',
    incusSocket: env.INCUS_SOCKET ?? '/var/lib/incus/unix.socket',
    issuer,
    jwksUrl: jwks ? undefined : env.OIDC_JWKS_URL,
    jwks,
    allowedClients: (env.ALLOWED_CLIENTS ?? 'rental-service').split(',').map((x) => x.trim()).filter(Boolean),
    network: env.INCUS_NETWORK ?? 'crisper-stu0',
    storagePool: env.INCUS_STORAGE_POOL ?? 'students',
    gatewayCidr: env.STUDENT_GATEWAY ?? '10.210.0.1/22',
    images,
    projectLimits: json(env, 'PROJECT_LIMITS', { instances: 3, cpu: 4, memoryMib: 8192, diskGib: 60, processes: 3000 }),
    planCeiling: json(env, 'PLAN_CEILING', { cpuMillicores: 4000, memoryMib: 8192, storageGib: 50, maxProcesses: 2000, egressMbps: 100 }),
    allowVms: env.ALLOW_VMS === '1',
    capacity: { memoryShare: num(env, 'HOST_MEMORY_SHARE', 0.8), storageShare: num(env, 'HOST_STORAGE_SHARE', 0.8), poolAlarm: num(env, 'POOL_ALARM', 0.85), maxMachines: num(env, 'MAX_MACHINES', 15), maxRented: num(env, 'MAX_RENTED', 2 * num(env, 'MAX_MACHINES', 15)),
      smallest: json(env, 'SMALLEST_PLAN', { memoryMib: 512, storageGib: 5 }), busyLoad: num(env, 'BUSY_LOAD', 1), busyMemory: num(env, 'BUSY_MEMORY', 0.1) },
    idleMinutes: env.IDLE_MINUTES === '0' ? 0 : num(env, 'IDLE_MINUTES', 30),
    snapshotSchedule: env.SNAPSHOT_SCHEDULE ?? '@daily',
    snapshotExpiry: env.SNAPSHOT_EXPIRY ?? '5d',
    diskRead: speed(env, 'DISK_READ_LIMIT', '40MB'),
    diskWrite: speed(env, 'DISK_WRITE_LIMIT', '20MB'),
    bastionHost: env.BASTION_HOST ?? 'bastion.invalid',
    bastionUser: env.BASTION_USER ?? 'jump',
    bastionInstance: env.BASTION_INSTANCE || undefined,
    reconcileSeconds: num(env, 'RECONCILE_SECONDS', 30),
  };
}
