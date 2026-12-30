/**
 * The operating systems we know how to prepare. This table is about what differs between them; the walls, the limits and "no key: no login"
 * are the same for all. deploy/image-inside.sh does the same split when the images are built. Which of them are offered: the setting IMAGES.
 */
interface Family {
  /** Members may use sudo. */
  adminGroup: string;
  sshService: string;
  /** For images that are not ours (development): what cloud-init must add. Our own images have everything already. */
  packages?: string[];
  /** More commands of the first boot, after SSH works. */
  firstBoot?: string[][];
}

const DEB: Family = { adminGroup: 'sudo', sshService: 'ssh', packages: ['openssh-server', 'unattended-upgrades'] };
const RPM: Family = { adminGroup: 'wheel', sshService: 'sshd' };

export interface System {
  /** Shown in the portal: name up to 60 characters, note up to 200, plain text. */
  name: string;
  note: string;
  family: Family;
  /** One more line in the login message. */
  login?: string;
}

const ETHICS = 'Only for your own machines and practice targets. Scanning or attacking others is forbidden and is reported.';

/** In the order in which they are shown. */
export const SYSTEMS: Record<string, System> = {
  'ubuntu-24.04': { name: 'Ubuntu 24.04 LTS', note: 'A good first choice: most guides are written for it. Installs security updates by itself. Packages: apt.', family: DEB },
  'debian-13': { name: 'Debian 13', note: 'Calm and dependable, common on servers. Installs security updates by itself. Packages: apt.', family: DEB },
  'debian-12': { name: 'Debian 12', note: 'The older Debian, for software that is not ready for 13. Installs security updates by itself. Packages: apt.', family: DEB },
  'fedora-44': { name: 'Fedora 44', note: 'New software soon after it comes out. Installs security updates by itself. Packages: dnf.', family: RPM },
  'almalinux-9': { name: 'AlmaLinux 9', note: 'Works like Red Hat Enterprise Linux 9, as many companies use it. Installs security updates by itself. Packages: dnf.', family: RPM },
  'opensuse-tumbleweed': {
    name: 'openSUSE Tumbleweed', note: 'Always the newest versions. No automatic updates: run "sudo zypper dup" yourself, about once a week. Packages: zypper.', family: RPM,
    login: 'No automatic updates here. About once a week: sudo zypper dup',
  },
  archlinux: {
    name: 'Arch Linux', note: 'Small and always the newest versions, for people who like to look after a system. No automatic updates: run "sudo pacman -Syu" yourself. Packages: pacman.',
    // The key pacman trusts most has a secret half: every machine makes its own.
    family: { ...RPM, firstBoot: [['pacman-key', '--init'], ['pacman-key', '--populate']] },
    login: 'No automatic updates here. About once a week, and before you install something: sudo pacman -Syu',
  },
  kali: {
    name: 'Kali Linux (small)', note: `${ETHICS} No tools inside yet: apt. No automatic updates: "sudo apt full-upgrade".`, family: { ...DEB, packages: ['openssh-server'] },
    login: `${ETHICS}\nNo automatic updates here. About once a week: sudo apt update && sudo apt full-upgrade`,
  },
};
