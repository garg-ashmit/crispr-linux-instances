/**
 * Pure translation from the rental contract (plan, spec) to Incus objects. Everything that decides what a student may do lives here,
 * so it can be read and unit-tested in one place. No I/O.
 */

/** Plan object as the core sends it. */
export interface Plan {
  cpu_millicores: number;
  memory_mib: number;
  storage_gib: number;
  max_processes: number;
  egress_mbps: number;
  max_runtime_seconds?: number;
  extra?: { instance_type?: 'container' | 'vm' };
}

export interface Spec {
  image: string;
  ssh_public_key: string;
}

/** Highest values a single plan may ask for; protects the host from a bad or compromised core. */
export interface PlanCeiling {
  cpuMillicores: number;
  memoryMib: number;
  storageGib: number;
  maxProcesses: number;
  egressMbps: number;
}

/** Per-student totals over all their instances (Incus project limits). */
export interface ProjectLimits {
  instances: number;
  cpu: number;
  memoryMib: number;
  diskGib: number;
  processes: number;
}

export const KEY = {
  rentalId: 'user.crisper.rental_id',
  ownerSub: 'user.crisper.owner_sub',
  plan: 'user.crisper.plan',
  image: 'user.crisper.image',
  sshKey: 'user.crisper.ssh_key',
  /** The key that is really in the machine; differs from sshKey until a change has been carried out. */
  keyInstalled: 'user.crisper.ssh_key_installed',
  desired: 'user.crisper.desired',
  message: 'user.crisper.message',
  /** Why we stopped it ourselves: "idle", "time_over" or "restricted". Empty: the core asked for it. */
  reason: 'user.crisper.reason',
  /** JSON {kind, since, facts} when auto-restricted for abuse. Cleared when an admin unlocks and it resumes. */
  restricted: 'user.crisper.restricted',
  /** When an admin allowed a restricted machine again; abuse detection ignores usage before this time. */
  allowedAt: 'user.crisper.allowed_at',
  /** When it went to sleep: that time does not count against plan.max_runtime_seconds. */
  sleptAt: 'user.crisper.slept_at',
  /** Export whose files still have to go into this new machine. Empty: nothing to do. */
  restore: 'user.crisper.restore',
  /** Last create or resume: plan.max_runtime_seconds counts from here. */
  startedAt: 'user.crisper.started_at',
  updatedAt: 'user.crisper.updated_at',
} as const;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export class PolicyError extends Error {
  constructor(message: string, readonly status = 422, readonly code?: string) {
    super(message);
  }
}

export function checkId(id: string, what: string): string {
  if (!UUID.test(id)) throw new PolicyError(`${what} must be a lowercase UUID`, 400);
  return id;
}

export const checkRentalId = (id: string): string => checkId(id, 'rental_id');

/**
 * Names are hostnames: start with a letter, at most 63 characters. Without hyphens, because on LVM project, instance and snapshot become
 * one volume name, each hyphen counts four times in it, and the kernel allows 127 characters.
 */
const short = (prefix: string, uuid: string): string => prefix + uuid.replaceAll('-', '');

/** Globally unique because rental ids are. */
export const instanceName = (rentalId: string): string => short('r', rentalId);

export function projectName(ownerSub: string): string {
  if (!UUID.test(ownerSub)) throw new PolicyError('owner_sub must be a Crispr One user id (lowercase UUID)');
  return short('s', ownerSub);
}

function int(v: unknown, name: string, min: number, max: number): number {
  if (typeof v !== 'number' || !Number.isInteger(v) || v < min || v > max) throw new PolicyError(`plan.${name} must be an integer from ${min} to ${max}`);
  return v;
}

export function checkPlan(raw: unknown, ceiling: PlanCeiling, allowVms: boolean): Plan {
  if (!raw || typeof raw !== 'object') throw new PolicyError('plan is required');
  const p = raw as Record<string, unknown>;
  const type = (p.extra as { instance_type?: unknown } | undefined)?.instance_type ?? 'container';
  if (type !== 'container' && type !== 'vm') throw new PolicyError('plan.extra.instance_type must be container or vm');
  if (type === 'vm' && !allowVms) throw new PolicyError('virtual machines are not offered yet');
  const plan: Plan = {
    cpu_millicores: int(p.cpu_millicores, 'cpu_millicores', 100, ceiling.cpuMillicores),
    memory_mib: int(p.memory_mib, 'memory_mib', type === 'vm' ? 512 : 128, ceiling.memoryMib),
    storage_gib: int(p.storage_gib, 'storage_gib', type === 'vm' ? 5 : 1, ceiling.storageGib),
    max_processes: int(p.max_processes, 'max_processes', 32, ceiling.maxProcesses),
    egress_mbps: int(p.egress_mbps, 'egress_mbps', 1, ceiling.egressMbps),
    extra: { instance_type: type },
  };
  if (p.max_runtime_seconds !== undefined) plan.max_runtime_seconds = int(p.max_runtime_seconds, 'max_runtime_seconds', 60, 31_536_000);
  // VMs get whole vCPUs: a fraction would silently round up and break the project's CPU total.
  if (type === 'vm' && plan.cpu_millicores % 1000 !== 0) throw new PolicyError('plan.cpu_millicores must be a multiple of 1000 for a vm');
  return plan;
}

/** Accepted key types and what follows the type inside the key data. */
const KEY_FIELDS: Record<string, (fields: Buffer[]) => boolean> = {
  'ssh-ed25519': (f) => f.length === 1 && f[0]!.length === 32,
  'sk-ssh-ed25519@openssh.com': (f) => f.length === 2 && f[0]!.length === 32,
  'ecdsa-sha2-nistp256': (f) => f.length === 2 && f[0]!.toString('latin1') === 'nistp256' && f[1]!.length === 65,
  'ssh-rsa': (f) => f.length === 2 && f[0]!.length > 0 && rsaBits(f[1]!) >= 3072,
};

function rsaBits(n: Buffer): number {
  const first = n.findIndex((b) => b !== 0);
  return first < 0 ? 0 : (n.length - first) * 8 - (Math.clz32(n[first]!) - 24);
}

/** Splits SSH wire format into its length-prefixed fields. undefined: damaged. */
function wireFields(blob: Buffer): Buffer[] | undefined {
  const out: Buffer[] = [];
  for (let at = 0; at < blob.length;) {
    if (at + 4 > blob.length) return undefined;
    const end = at + 4 + blob.readUInt32BE(at);
    if (end > blob.length) return undefined;
    out.push(blob.subarray(at + 4, end));
    at = end;
  }
  return out;
}

/**
 * Accept one OpenSSH public key line and return it normalised as "type base64". The comment is dropped: it is free text and would end
 * up in authorized_keys files. Options before the key type are refused.
 */
export function checkSshKey(raw: unknown): string {
  if (typeof raw !== 'string' || raw.length > 4096) throw new PolicyError('spec.ssh_public_key must be one OpenSSH public key line');
  const m = /^([a-z0-9@.-]+) ([A-Za-z0-9+/]+={0,2})(?: [^\r\n]*)?$/.exec(raw.trim());
  if (!m || !Object.hasOwn(KEY_FIELDS, m[1]!)) throw new PolicyError(`spec.ssh_public_key must be one line starting with ${Object.keys(KEY_FIELDS).join(', ')}`);
  const [, type, b64] = m as unknown as [string, string, string];
  const [name, ...fields] = wireFields(Buffer.from(b64, 'base64')) ?? [];
  if (name?.toString('latin1') !== type) throw new PolicyError('spec.ssh_public_key is damaged');
  if (!KEY_FIELDS[type]!(fields)) throw new PolicyError(type === 'ssh-rsa' ? 'RSA keys must be at least 3072 bits; ed25519 is recommended' : 'spec.ssh_public_key is damaged');
  return `${type} ${b64}`;
}

/** Whether the image is offered is asked only when a machine is made: one that exists keeps its image when that leaves the list. */
export function checkSpec(raw: unknown): Spec {
  if (!raw || typeof raw !== 'object') throw new PolicyError('spec is required');
  const s = raw as Record<string, unknown>;
  if (typeof s.image !== 'string' || !/^[a-z0-9][a-z0-9.-]{1,39}$/.test(s.image)) throw new PolicyError('spec.image must be an id from GET /v1/images', 400, 'unknown_image');
  if (s.exposure === 'public') throw new PolicyError('Public pages are not open yet. The machine can be made with exposure "campus".', 409, 'exposure_locked');
  if (s.exposure !== undefined && s.exposure !== 'campus') throw new PolicyError('spec.exposure must be campus or public');
  return { image: s.image, ssh_public_key: checkSshKey(s.ssh_public_key) };
}

export interface InstanceSettings {
  network: string;
  storagePool: string;
  snapshotSchedule: string;
  snapshotExpiry: string;
  /** Speed of the root disk, such as "50MB" (per second) or "300iops". Incus 6.0 takes one of the two; deploy/walls.sh adds operations to a limit in MB. Undefined: no limit. */
  diskRead: string | undefined;
  diskWrite: string | undefined;
}

/** Instance config keys that carry limits and hardening. Re-applied as a whole on every plan change. */
export function instanceConfig(plan: Plan, s: InstanceSettings): Record<string, string> {
  const vm = plan.extra?.instance_type === 'vm';
  const c: Record<string, string> = {
    // Visible CPUs (also what the project CPU total counts), then the real cap as CFS time.
    'limits.cpu': String(Math.ceil(plan.cpu_millicores / 1000)),
    'limits.memory': `${plan.memory_mib}MiB`,
    // No Incus socket inside the machine.
    'security.guestapi': 'false',
    'snapshots.schedule': s.snapshotSchedule,
    'snapshots.expiry': s.snapshotExpiry,
    'snapshots.pattern': 'daily-{{ creation_date|date:"2006-01-02" }}',
  };
  if (!vm) {
    Object.assign(c, {
      'limits.cpu.allowance': `${plan.cpu_millicores / 10}ms/100ms`,
      'limits.memory.enforce': 'hard',
      // limits.memory.swap is refused in a restricted project: the host must have no swap (RUNBOOK).
      'limits.processes': String(plan.max_processes),
      'security.privileged': 'false',
      'security.nesting': 'false',
      // A uid/gid range of its own: root in one student's container is a different host uid from root in any other.
      'security.idmap.isolated': 'true',
    });
  } else {
    Object.assign(c, {
      'security.secureboot': 'true',
      // Usage is read from qemu, not from the agent inside, which the student could stop or replace.
      'security.agent.metrics': 'false',
    });
  }
  return c;
}

export function instanceDevices(plan: Plan, s: InstanceSettings, address: string): Record<string, Record<string, string>> {
  const mbit = `${plan.egress_mbps}Mbit`;
  return {
    root: {
      type: 'disk', path: '/', pool: s.storagePool, size: `${plan.storage_gib}GiB`,
      // All machines share one pool: without this, one that writes all the time slows down everybody.
      ...(s.diskRead && { 'limits.read': s.diskRead }),
      ...(s.diskWrite && { 'limits.write': s.diskWrite }),
    },
    eth0: {
      type: 'nic',
      name: 'eth0',
      network: s.network,
      // Fixed, so ipv4_filtering pins the machine to it whatever the student configures inside.
      'ipv4.address': address,
      // deploy/walls.sh needs limits.egress on every machine to restore its filter.
      'limits.egress': mbit,
      'limits.ingress': mbit,
      // No layer-2 traffic between student NICs, and no spoofing of another address.
      'security.port_isolation': 'true',
      'security.mac_filtering': 'true',
      'security.ipv4_filtering': 'true',
    },
  };
}

/**
 * Config of a student's project. Students never get Incus API access; "restricted" is defence in depth against our own bugs and
 * makes Incus refuse anything outside the safe set (privileged, nesting, host paths, passthrough, raw config) whatever we send.
 */
export function projectConfig(l: ProjectLimits, network: string): Record<string, string> {
  return {
    'features.images': 'false', // shared images from the default project
    'features.profiles': 'true',
    'features.storage.volumes': 'true',
    'features.networks': 'false',
    'limits.instances': String(l.instances),
    'limits.cpu': String(l.cpu),
    'limits.memory': `${l.memoryMib}MiB`,
    'limits.disk': `${l.diskGib}GiB`,
    'limits.processes': String(l.processes),
    restricted: 'true',
    'restricted.containers.privilege': 'isolated',
    'restricted.containers.nesting': 'block',
    'restricted.containers.lowlevel': 'block',
    'restricted.containers.interception': 'block',
    'restricted.virtual-machines.lowlevel': 'block',
    'restricted.devices.disk': 'managed',
    'restricted.devices.disk.paths': '',
    'restricted.devices.nic': 'managed',
    'restricted.devices.gpu': 'block',
    'restricted.devices.usb': 'block',
    'restricted.devices.pci': 'block',
    'restricted.devices.proxy': 'block',
    'restricted.devices.infiniband': 'block',
    'restricted.devices.unix-char': 'block',
    'restricted.devices.unix-block': 'block',
    'restricted.devices.unix-hotplug': 'block',
    'restricted.networks.access': network,
    'restricted.cluster.target': 'block',
    'restricted.backups': 'block',
    'restricted.snapshots': 'allow',
  };
}

// ---------------------------------------------------------------------------------------------------------------------------
// Network: one shared bridge for all students, default deny both ways, egress allow-listed to the public internet only.

/** Never reachable from a student machine: private, shared, loopback, link-local (metadata 169.254.169.254), multicast, reserved. */
export const NON_PUBLIC_V4 = [
  '0.0.0.0/8', '10.0.0.0/8', '100.64.0.0/10', '127.0.0.0/8', '169.254.0.0/16', '172.16.0.0/12', '192.0.0.0/24', '192.0.2.0/24',
  '192.88.99.0/24', '192.168.0.0/16', '198.18.0.0/15', '198.51.100.0/24', '203.0.113.0/24', '224.0.0.0/4', '240.0.0.0/4',
];

function parseCidr(c: string): [number, number] {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})\/(\d{1,2})$/.exec(c);
  if (!m) throw new Error(`bad IPv4 CIDR ${c}`);
  const o = m.slice(1, 5).map(Number);
  const bits = Number(m[5]);
  if (o.some((x) => x > 255) || bits > 32) throw new Error(`bad IPv4 CIDR ${c}`);
  const ip = ((o[0]! << 24) | (o[1]! << 16) | (o[2]! << 8) | o[3]!) >>> 0;
  const size = 2 ** (32 - bits);
  return [ip - (ip % size), size];
}

const fmt = (ip: number, size: number): string =>
  `${ip >>> 24}.${(ip >>> 16) & 255}.${(ip >>> 8) & 255}.${ip & 255}/${32 - Math.log2(size)}`;

/** 0.0.0.0/0 minus the given ranges, as the smallest list of CIDRs. */
export function complementV4(deny: string[]): string[] {
  const ranges = deny.map(parseCidr).map(([s, n]) => [s, s + n] as [number, number]).sort((a, b) => a[0] - b[0]);
  const out: string[] = [];
  let cur = 0;
  const emit = (from: number, to: number): void => {
    while (from < to) {
      // largest aligned block starting at `from` that fits
      let size = 1;
      while (size * 2 <= to - from && from % (size * 2) === 0) size *= 2;
      out.push(fmt(from, size));
      from += size;
    }
  };
  for (const [s, e] of ranges) {
    if (s > cur) emit(cur, s);
    cur = Math.max(cur, e);
  }
  emit(cur, 2 ** 32);
  return out;
}

const toIp = (n: number): string => fmt(n, 1).slice(0, -3);

/** The student bridge's addresses: gateway, bastion (gateway + 1), 14 spare ones, then the student machines. */
export function addressPlan(gatewayCidr: string): { gateway: string; bastion: string; next: (taken: Set<string>) => string | undefined } {
  const [base, size] = parseCidr(gatewayCidr);
  const gateway = gatewayCidr.split('/')[0]!;
  if (gateway !== toIp(base + 1) || size < 32) throw new Error('STUDENT_GATEWAY must be the first address of a network of /27 or larger');
  return {
    gateway,
    bastion: toIp(base + 2),
    next: (taken) => {
      for (let n = base + 16; n < base + size - 1; n++) if (!taken.has(toIp(n))) return toIp(n);
      return undefined;
    },
  };
}

export interface NetworkSettings {
  network: string;
  acl: string;
  /** Gateway address with prefix, e.g. 10.210.0.1/22. Must be inside a private range. */
  gatewayCidr: string;
  /** The jump host's fixed address on the bridge: the only machine reachable from outside. */
  bastionAddress: string;
  /** Public ranges that are nevertheless off limits (campus intranet on public addresses, our own servers). */
  extraDeny: string[];
  /** TCP ports no student machine may open anywhere, such as "25,465,587". Empty: none. */
  denyPorts: string;
}

/** Mail servers take mail from anybody on these ports. One spamming machine puts the address of everybody on the block lists. */
const MAIL_PORTS = '25,465,587';

/** DENY_PORTS: ports and ranges with commas; not set: the mail ports; "none": no port is shut. */
export function checkDenyPorts(raw: string | undefined): string {
  const v = (raw || MAIL_PORTS).replaceAll(' ', '');
  if (v === 'none') return '';
  const ok = v.split(',').every((p) => {
    const m = /^(\d{1,5})(?:-(\d{1,5}))?$/.exec(p);
    return m && Number(m[1]) >= 1 && Number(m[2] ?? m[1]) <= 65535 && Number(m[1]) <= Number(m[2] ?? m[1]);
  });
  if (!ok) throw new Error('DENY_PORTS must be ports with commas, such as 25,465,587, or none');
  return v;
}

export function aclRules(n: NetworkSettings): { egress: object[]; ingress: object[] } {
  const gw = `${n.gatewayCidr.split('/')[0]}/32`;
  const publicV4 = complementV4([...NON_PUBLIC_V4, ...n.extraDeny]).join(',');
  return {
    egress: [
      // DNS and DHCP to the bridge itself, nothing else on the host
      { action: 'allow', state: 'enabled', destination: gw, protocol: 'udp', destination_port: '53,67', description: 'dns and dhcp' },
      { action: 'allow', state: 'enabled', destination: gw, protocol: 'tcp', destination_port: '53', description: 'dns over tcp' },
      { action: 'allow', state: 'enabled', destination: publicV4, description: 'public internet only' },
      // Incus puts reject before allow, whatever the order here. Reject, not drop: the student sees at once that it is shut.
      ...(n.denyPorts ? [{ action: 'reject', state: 'enabled', protocol: 'tcp', destination_port: n.denyPorts, description: 'no outgoing mail' }] : []),
    ],
    ingress: [
      // Student machines take no connections from outside at all. The bastion reaches them inside the bridge, where ACLs do not apply.
      { action: 'allow', state: 'enabled', destination: `${n.bastionAddress}/32`, protocol: 'tcp', destination_port: '22', description: 'ssh to the bastion' },
    ],
  };
}

export function networkConfig(n: NetworkSettings): Record<string, string> {
  return {
    'ipv4.address': n.gatewayCidr,
    'ipv4.nat': 'true',
    'ipv4.dhcp': 'true',
    'ipv6.address': 'none', // v1: IPv4 only, so there is one address family to police
    // One forwarder serves everybody; its default is 150 open queries. deploy/host-setup.sh limits what one machine can send.
    'raw.dnsmasq': 'dns-forward-max=2000\ncache-size=5000',
    'security.acls': n.acl,
    'security.acls.default.egress.action': 'drop',
    'security.acls.default.ingress.action': 'drop',
    'security.acls.default.egress.logged': 'true',
    'security.acls.default.ingress.logged': 'true',
  };
}
