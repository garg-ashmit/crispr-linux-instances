import type { Incus, Instance } from './incus/client.js';
import { KEY } from './incus/policy.js';

export const JUMP_KEYS = '/etc/ssh/jump_keys';

/**
 * authorized_keys of the jump user: each student key may open connections to port 22 of that student's own running machines and
 * nothing else. One line per key, because sshd only looks at the first line that matches.
 */
export function jumpKeys(instances: Instance[]): string {
  const byKey = new Map<string, string[]>();
  for (const i of instances) {
    const key = i.config[KEY.sshKey];
    const ip = i.devices.eth0?.['ipv4.address'];
    if (!i.config[KEY.rentalId] || !key || !ip || i.status !== 'Running' || i.config[KEY.desired] !== 'running') continue;
    byKey.set(key, [...(byKey.get(key) ?? []), ip]);
  }
  return [...byKey].sort(([a], [b]) => (a < b ? -1 : 1))
    .map(([key, ips]) => `restrict,port-forwarding,${ips.sort().map((ip) => `permitopen="${ip}:22"`).join(',')} ${key}\n`).join('');
}

/** Pushes the list into the bastion when it changed, and once an hour in case the bastion was rebuilt. */
export class Bastion {
  private last = '';
  private pushedAt = 0;
  constructor(private readonly incus: Incus, private readonly name: string) {}

  async sync(): Promise<void> {
    const keys = jumpKeys(await this.incus.listAllInstances());
    if (keys === this.last && Date.now() - this.pushedAt < 3_600_000) return;
    await this.incus.putFile('default', this.name, JUMP_KEYS, keys);
    this.last = keys;
    this.pushedAt = Date.now();
  }
}

/** First boot of the bastion: a jump user that can forward and nothing else. sshd logs who came from where, never what they typed. */
export function bastionUserData(user: string): string {
  const doc = {
    users: [{ name: user, shell: '/usr/sbin/nologin', lock_passwd: true }],
    disable_root: true,
    ssh_pwauth: false,
    package_update: true,
    packages: ['openssh-server', 'unattended-upgrades'],
    write_files: [
      {
        path: '/etc/ssh/sshd_config.d/10-crisper.conf',
        permissions: '0644',
        content: [
          'PasswordAuthentication no', 'KbdInteractiveAuthentication no', 'PermitRootLogin no', 'AuthenticationMethods publickey',
          `AllowUsers ${user}`, `AuthorizedKeysFile ${JUMP_KEYS}`, 'AllowTcpForwarding local', 'AllowStreamLocalForwarding no', 'AllowAgentForwarding no',
          'X11Forwarding no', 'PermitTunnel no', 'PermitTTY no', 'MaxSessions 0', 'LogLevel VERBOSE',
          // Connections that never log in must not keep everybody else out. 50 per address: a whole class can sit behind one.
          'LoginGraceTime 20', 'MaxStartups 200:30:400', 'PerSourceMaxStartups 50', '',
        ].join('\n'),
      },
      { path: '/etc/apt/apt.conf.d/20auto-upgrades', permissions: '0644', content: 'APT::Periodic::Update-Package-Lists "1";\nAPT::Periodic::Unattended-Upgrade "1";\n' },
      // Who logged in from where: long enough for an abuse case, not for ever.
      { path: '/etc/systemd/journald.conf.d/crisper.conf', permissions: '0644', content: '[Journal]\nStorage=persistent\nMaxRetentionSec=30day\nMaxFileSec=1day\nSystemMaxUse=500M\n' },
    ],
    runcmd: [['systemctl', 'restart', 'systemd-journald'], ['systemctl', 'enable', '--now', 'ssh'], ['systemctl', 'restart', 'ssh']],
  };
  return `#cloud-config\n${JSON.stringify(doc, null, 2)}\n`;
}
