/**
 * First-boot configuration (cloud-init) for a student machine: one user with the key from their Crispr One profile, no passwords
 * anywhere, sshd locked to keys, unattended security updates on.
 *
 * Written as JSON, which is valid YAML: nothing the student sent can break out of a string and add its own cloud-init directives.
 * The key itself was already reduced to "type base64" by checkSshKey.
 */
export const STUDENT_USER = 'student';

/** The rental's key, in a file of its own: changing it never touches keys the student added to their own authorized_keys. */
export const KEY_FILE = '/etc/ssh/crisper_keys';

/** Shown at every login: exports may be off, so it promises nothing the service does not do. */
export const NO_BACKUP = 'This machine is not backed up. Keep a copy in git or on your own computer.';

export function userData(sshKey: string): string {
  const doc = {
    users: [
      {
        name: STUDENT_USER,
        gecos: 'Crispr student',
        shell: '/bin/bash',
        groups: ['sudo'],
        // root inside the machine is fine: it is an unprivileged container or a VM, mapped to nobody on the host
        sudo: 'ALL=(ALL) NOPASSWD:ALL',
        lock_passwd: true,
      },
    ],
    disable_root: true,
    ssh_pwauth: false,
    package_update: true,
    packages: ['openssh-server', 'unattended-upgrades'],
    write_files: [
      {
        path: '/etc/ssh/sshd_config.d/10-crisper.conf',
        permissions: '0644',
        content: [
          'PasswordAuthentication no',
          'KbdInteractiveAuthentication no',
          'PermitRootLogin no',
          'AuthenticationMethods publickey',
          `AllowUsers ${STUDENT_USER}`,
          `AuthorizedKeysFile ${KEY_FILE} .ssh/authorized_keys`,
          '',
        ].join('\n'),
      },
      { path: '/etc/motd', permissions: '0644', content: `\n${NO_BACKUP}\n\n` },
      { path: KEY_FILE, permissions: '0644', content: `${sshKey}\n` },
      {
        path: '/etc/apt/apt.conf.d/20auto-upgrades',
        permissions: '0644',
        content: 'APT::Periodic::Update-Package-Lists "1";\nAPT::Periodic::Unattended-Upgrade "1";\n',
      },
    ],
    runcmd: [['systemctl', 'enable', '--now', 'ssh'], ['systemctl', 'restart', 'ssh']],
  };
  return `#cloud-config\n${JSON.stringify(doc, null, 2)}\n`;
}
