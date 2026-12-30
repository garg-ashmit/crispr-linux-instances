import { describe, expect, it } from 'vitest';
import {
  NON_PUBLIC_V4, PolicyError, aclRules, addressPlan, checkDenyPorts, checkPlan, checkSpec, checkSshKey, complementV4, instanceConfig, instanceDevices, instanceName, projectConfig, projectName,
} from '../src/incus/policy.js';
import { userData } from '../src/cloudinit.js';
import { SYSTEMS } from '../src/systems.js';
import { plan, rsaKey, sshKey } from './helpers.js';

const ceiling = { cpuMillicores: 4000, memoryMib: 8192, storageGib: 50, maxProcesses: 2000, egressMbps: 100 };
const settings = { network: 'crisper-stu0', storagePool: 'students', snapshotSchedule: '@daily', snapshotExpiry: '5d', diskRead: '50MB', diskWrite: '30MB' };

const ip = (s: string) => s.split('.').reduce((a, o) => a * 256 + Number(o), 0);
const inCidr = (addr: string, cidr: string) => {
  const [base, bits] = cidr.split('/') as [string, string];
  const size = 2 ** (32 - Number(bits));
  return ip(addr) >= ip(base) && ip(addr) < ip(base) + size;
};

describe('public address allow-list', () => {
  const allowed = complementV4(NON_PUBLIC_V4);

  it('covers exactly the address space minus the denied ranges', () => {
    const size = (c: string) => 2 ** (32 - Number(c.split('/')[1]));
    const denied = NON_PUBLIC_V4.reduce((a, c) => a + size(c), 0);
    expect(allowed.reduce((a, c) => a + size(c), 0)).toBe(2 ** 32 - denied);
    for (const a of allowed) for (const d of NON_PUBLIC_V4) {
      const [ab] = a.split('/') as [string];
      const [db] = d.split('/') as [string];
      expect(inCidr(ab, d) || inCidr(db, a)).toBe(false);
    }
  });

  it.each(['10.210.0.1', '192.168.1.10', '172.20.1.1', '169.254.169.254', '127.0.0.1', '100.100.1.1', '224.0.0.1'])('blocks %s', (a) => {
    expect(allowed.some((c) => inCidr(a, c))).toBe(false);
  });

  it.each(['1.1.1.1', '8.8.8.8', '140.82.112.3', '9.255.255.255', '11.0.0.0'])('allows %s', (a) => {
    expect(allowed.some((c) => inCidr(a, c))).toBe(true);
  });

  it('extra denied ranges (campus on public addresses) are removed too', () => {
    const { egress, ingress } = aclRules({ network: 'n', acl: 'a', gatewayCidr: '10.210.0.1/22', bastionAddress: '10.210.0.2', extraDeny: ['11.22.0.0/16'], denyPorts: '25' });
    const pub = (egress[2] as { destination: string }).destination.split(',');
    expect(pub.some((c) => inCidr('11.22.5.5', c))).toBe(false);
    expect(pub.some((c) => inCidr('14.140.5.5', c))).toBe(true);
    expect(ingress).toMatchObject([{ destination: '10.210.0.2/32', destination_port: '22' }]);
    // only DNS/DHCP may reach the bridge address
    expect(egress.filter((r) => (r as { destination: string }).destination === '10.210.0.1/32')).toHaveLength(2);
  });
});

describe('ports that are shut', () => {
  const rejected = (raw: string | undefined) => aclRules({ network: 'n', acl: 'a', gatewayCidr: '10.210.0.1/22', bastionAddress: '10.210.0.2', extraDeny: [], denyPorts: checkDenyPorts(raw) })
    .egress.filter((r) => (r as { action: string }).action === 'reject');

  it('the mail ports, also when the setting is missing or empty', () => {
    for (const raw of [undefined, '']) expect(rejected(raw)).toEqual([{ action: 'reject', state: 'enabled', protocol: 'tcp', destination_port: '25,465,587', description: 'no outgoing mail' }]);
  });

  it('can be others, or none', () => {
    expect(rejected('25, 6660-6669')).toMatchObject([{ destination_port: '25,6660-6669' }]);
    expect(rejected('none')).toEqual([]);
  });

  it.each(['smtp', '25;', '0', '70000', '30-20', '25,,26'])('refuses %s', (raw) => { expect(() => checkDenyPorts(raw)).toThrow('DENY_PORTS'); });
});

describe('address plan', () => {
  it('starts after the reserved addresses, skips taken ones and ends before the broadcast address', () => {
    const p = addressPlan('10.210.0.1/27');
    expect(p.bastion).toBe('10.210.0.2');
    const taken = new Set<string>();
    for (let a = p.next(taken); a; a = p.next(taken)) taken.add(a);
    expect([...taken][0]).toBe('10.210.0.16');
    expect([...taken].at(-1)).toBe('10.210.0.30');
    expect(taken.size).toBe(15);
  });
});

describe('ssh key', () => {
  it('accepts an ed25519 key and drops the comment', () => {
    const k = sshKey('evil comment');
    expect(checkSshKey(k)).toBe(k.split(' ').slice(0, 2).join(' '));
  });

  it.each([
    ['injection through a newline', (k: string) => `${k}\nruncmd: [rm -rf /]`],
    ['two keys', (k: string) => `${k}\n${k}`],
    ['wrong declared type', (k: string) => k.replace('ssh-ed25519', 'ssh-rsa')],
    ['garbage', () => 'hello world'],
    ['options before the key', (k: string) => `command="sh" ${k}`],
    ['a truncated key', (k: string) => k.replace(/^(\S+ \S{40})\S+/, '$1')],
    ['a type nobody offers', (k: string) => k.replace('ssh-ed25519', 'toString')],
    ['RSA with 2048 bits', () => rsaKey(2048)],
    ['dsa', () => 'ssh-dss AAAAB3NzaC1kc3MAAACBAP'],
  ])('rejects %s', (_n, mk) => {
    expect(() => checkSshKey(mk(sshKey()))).toThrow(PolicyError);
  });

  it('accepts RSA from 3072 bits', () => {
    expect(checkSshKey(rsaKey(3072))).toMatch(/^ssh-rsa \S+$/);
  });

  it('cloud-init is JSON after the header and carries only the key', () => {
    const k = checkSshKey(sshKey());
    const ud = userData(k, 'ubuntu-24.04');
    expect(ud.startsWith('#cloud-config\n')).toBe(true);
    const doc = JSON.parse(ud.slice('#cloud-config\n'.length));
    expect(doc.write_files.filter((f: { content: string }) => f.content.includes(k.split(' ')[1]!))).toMatchObject([{ path: '/etc/ssh/crisper_keys', content: `${k}\n` }]);
    expect(doc.write_files.find((f: { path: string }) => f.path === '/etc/motd').content).toContain('This machine is not backed up. Keep a copy in git or on your own computer.');
    expect(doc.ssh_pwauth).toBe(false);
    expect(doc.users[0].lock_passwd).toBe(true);
  });
});

describe('operating systems', () => {
  const doc = (id: string) => JSON.parse(userData(checkSshKey(sshKey()), id).slice('#cloud-config\n'.length));

  it.each(Object.entries(SYSTEMS))('%s: fits the contract, and nobody gets in without a key', (id, s) => {
    expect(id).toMatch(/^[a-z0-9][a-z0-9.-]{1,39}$/);
    expect(s.name.length).toBeLessThanOrEqual(60);
    expect(s.note.length).toBeLessThanOrEqual(200);
    const d = doc(id);
    expect(d.write_files[0]).toMatchObject({ path: '/etc/ssh/sshd_config.d/10-crisper.conf', content: doc('ubuntu-24.04').write_files[0].content });
    expect(d.write_files.map((f: { path: string }) => f.path)).toContain('/etc/ssh/crisper_keys');
    expect(d).toMatchObject({ disable_root: true, ssh_pwauth: false });
    expect(d.users).toHaveLength(1);
    // "*" is what no password can ever match.
    expect(d.users[0].lock_passwd === true || d.users[0].passwd === '*').toBe(true);
    expect(d.write_files.find((f: { path: string }) => f.path === '/etc/motd').content).toContain('This machine is not backed up.');
  });

  it('says what is different: groups, services, updates, and the rules for Kali', () => {
    expect(doc('fedora-44')).toMatchObject({ users: [{ groups: ['wheel'] }], runcmd: [['systemctl', 'enable', '--now', 'sshd'], ['systemctl', 'restart', 'sshd']] });
    expect(doc('fedora-44').packages).toBeUndefined();
    expect(doc('alpine-3.23').runcmd).toEqual([['rc-update', 'add', 'sshd', 'default'], ['rc-service', 'sshd', 'restart']]);
    expect(doc('archlinux').runcmd).toContainEqual(['pacman-key', '--init']);
    expect(JSON.stringify(doc('debian-13'))).toContain('Unattended-Upgrade');
    expect(JSON.stringify(doc('kali'))).not.toContain('Unattended-Upgrade');
    expect(SYSTEMS.kali!.note).toContain('Scanning or attacking others is forbidden and is reported.');
    expect(doc('kali').write_files.find((f: { path: string }) => f.path === '/etc/motd').content).toContain('Scanning or attacking others is forbidden');
  });
});

describe('plan', () => {
  it('turns millicores into visible cpus plus a CFS cap', () => {
    const c = instanceConfig(checkPlan(plan({ cpu_millicores: 1500 }), ceiling, false), settings);
    expect(c['limits.cpu']).toBe('2');
    expect(c['limits.cpu.allowance']).toBe('150ms/100ms');
    expect(c['limits.memory']).toBe('1024MiB');
    expect(c['limits.processes']).toBe('512');
    expect(c['security.nesting']).toBe('false');
    expect(c['security.privileged']).toBe('false');
    expect(c['security.idmap.isolated']).toBe('true');
  });

  it('sets disk size, rate limits and port isolation', () => {
    const d = instanceDevices(checkPlan(plan(), ceiling, false), settings, '10.210.0.16');
    expect(d.root).toEqual({ type: 'disk', size: '10GiB', pool: 'students', path: '/', 'limits.read': '50MB', 'limits.write': '30MB' });
    expect(instanceDevices(checkPlan(plan(), ceiling, false), { ...settings, diskRead: undefined, diskWrite: undefined }, '10.210.0.16').root).toEqual({ type: 'disk', size: '10GiB', pool: 'students', path: '/' });
    expect(d.eth0).toMatchObject({ 'limits.egress': '10Mbit', 'security.port_isolation': 'true', 'security.ipv4_filtering': 'true', 'ipv4.address': '10.210.0.16' });
  });

  it.each([
    ['above the ceiling', plan({ memory_mib: 65536 })],
    ['fractional', plan({ cpu_millicores: 100.5 })],
    ['string', plan({ storage_gib: '10' })],
    ['missing', { cpu_millicores: 500 }],
    ['vm when not offered', plan({ extra: { instance_type: 'vm' } })],
  ])('rejects %s', (_n, p) => {
    expect(() => checkPlan(p, ceiling, false)).toThrow(PolicyError);
  });

  it('vm needs whole cpus', () => {
    expect(() => checkPlan(plan({ extra: { instance_type: 'vm' } }), ceiling, true)).toThrow(/multiple of 1000/);
    expect(checkPlan(plan({ cpu_millicores: 1000, extra: { instance_type: 'vm' } }), ceiling, true).extra?.instance_type).toBe('vm');
  });

  it('spec only accepts image ids', () => {
    expect(checkSpec({ image: 'kali', ssh_public_key: sshKey() }).image).toBe('kali');
    for (const image of ['Kali', 'a', '../kali', 'x'.repeat(41), undefined]) expect(() => checkSpec({ image, ssh_public_key: sshKey() })).toThrow(/spec.image/);
  });
});

describe('names', () => {
  it('fit into an LVM volume name, also for a VM and its snapshot', () => {
    const id = '0f0f0f0f-0f0f-4f0f-8f0f-0f0f0f0f0f0f';
    const incus = (x: string) => x.replaceAll('-', '--');
    const lv = `virtual-machines_${incus(projectName(id))}_${incus(instanceName(id))}-${incus('daily-2026-01-02')}.block`;
    // The kernel's name: volume group and volume, each hyphen doubled once more.
    expect(`students-${lv.replaceAll('-', '--')}`.length).toBeLessThanOrEqual(127);
  });
});

describe('project', () => {
  it('is restricted: no privileged, nesting, host paths or passthrough', () => {
    const c = projectConfig({ instances: 3, cpu: 4, memoryMib: 8192, diskGib: 60, processes: 3000 }, 'crisper-stu0');
    expect(c).toMatchObject({
      restricted: 'true',
      'restricted.containers.privilege': 'isolated',
      'restricted.containers.nesting': 'block',
      'restricted.devices.disk': 'managed',
      'restricted.devices.disk.paths': '',
      'restricted.devices.gpu': 'block',
      'restricted.devices.proxy': 'block',
      'restricted.networks.access': 'crisper-stu0',
      'limits.instances': '3',
      'limits.disk': '60GiB',
    });
  });
});
