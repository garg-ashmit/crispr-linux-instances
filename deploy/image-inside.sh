#!/bin/sh
# Runs INSIDE a public cloud image and makes our image of it: fully updated, SSH, sudo and bash in it, automatic security updates where the
# system has a safe way for them, and nothing in it that must be different on every machine. deploy/build-images.sh starts it.
# Rolling systems (Arch, Tumbleweed, Kali) get no automatic updates: a big change could break a machine while nobody looks. They say so at login.
set -eu
. /etc/os-release
# In an image without an SSH server, cloud-init has written an sshd_config of one line by now. The package would keep it and not bring its own.
[ -x /usr/sbin/sshd ] || [ -x /usr/bin/sshd ] || rm -f /etc/ssh/sshd_config
ssh=sshd
case "$ID" in
  debian | ubuntu | kali)
    export DEBIAN_FRONTEND=noninteractive
    ssh=ssh
    auto=unattended-upgrades; [ "$ID" != kali ] || auto=
    apt-get -q update
    apt-get -qy dist-upgrade
    # shellcheck disable=SC2086
    apt-get -qy install openssh-server sudo ca-certificates curl $auto
    apt-get -qy autoremove --purge
    apt-get clean
    rm -rf /var/lib/apt/lists/* ;;
  fedora | almalinux)
    # The same program under two names.
    auto=dnf-automatic; [ "$ID" != fedora ] || auto=dnf5-plugin-automatic
    dnf -qy upgrade --refresh
    dnf -qy install openssh-server sudo bash ca-certificates curl "$auto"
    printf '[commands]\nupgrade_type = security\ndownload_updates = yes\napply_updates = yes\n[emitters]\nemit_via = stdio\n' > /etc/dnf/automatic.conf
    timer=dnf-automatic.timer; [ "$ID" != fedora ] || timer=dnf5-automatic.timer
    systemctl enable "$timer"
    dnf -q clean all ;;
  opensuse-tumbleweed)
    zypper -nq --gpg-auto-import-keys refresh
    zypper -nq dup --no-recommends
    zypper -nq install --no-recommends openssh sudo bash ca-certificates curl
    zypper -nq clean --all ;;
  arch)
    pacman-key --init
    pacman-key --populate
    pacman -Syu --noconfirm --needed openssh sudo bash ca-certificates curl
    rm -rf /var/cache/pacman/pkg/* /var/lib/pacman/sync/*
    # Made again at the first boot: it holds a secret key.
    gpgconf --homedir /etc/pacman.d/gnupg --kill all || true
    rm -rf /etc/pacman.d/gnupg ;;
  alpine)
    apk -q upgrade -U
    apk -q add openssh sudo bash ca-certificates curl
    # A numbered release only gets repairs, so all updates are safe to take.
    printf '#!/bin/sh\napk -q upgrade -U\n' > /etc/periodic/daily/updates
    chmod 755 /etc/periodic/daily/updates
    rc-update -q add crond default
    rm -rf /var/cache/apk/* ;;
  *) echo "no recipe for $ID" >&2; exit 1 ;;
esac
if [ "$ID" = alpine ]; then rc-update -q add sshd default; else systemctl enable "$ssh"; fi
# Our rules for SSH come as a file in this directory. A system that does not read it would let more in than we think.
mkdir -p /etc/ssh/sshd_config.d
for f in /etc/ssh/sshd_config /usr/etc/ssh/sshd_config; do [ ! -f "$f" ] || { conf=$f; break; }; done
grep -qiE '^[[:space:]]*Include[[:space:]].*/etc/ssh/sshd_config\.d/\*\.conf' "$conf" || { echo "$conf does not read /etc/ssh/sshd_config.d; it says:" >&2; head -40 "$conf" >&2; exit 1; }

# Nothing that must be unique may be shared: SSH host keys, machine id, cloud-init state.
rm -f /etc/ssh/ssh_host_*
# Some public images carry this switch. Without cloud-init a machine gets no user and no SSH rules.
rm -f /etc/cloud/cloud-init.disabled
cloud-init clean --logs --seed
rm -rf /tmp/* /root/.bash_history /root/.cache
if [ -f /etc/machine-id ]; then : > /etc/machine-id; fi
if [ ! -L /var/lib/dbus/machine-id ]; then rm -f /var/lib/dbus/machine-id; fi

# The proof. A default user with sudo and uid 1000 must not be left either.
bad() { echo "NOT USABLE: $1" >&2; exit 1; }
if getent passwd 1000; then bad 'a user with uid 1000 is in the image'; fi
for f in /etc/ssh/ssh_host_*; do [ ! -e "$f" ] || bad "SSH host key $f"; done
[ ! -s /etc/machine-id ] || bad 'it has a machine id'
open=$(awk -F: '$2 !~ /^[!*]/ {print $1}' /etc/shadow)
[ -z "$open" ] || bad "accounts with an open password field: $open"
for c in sshd sudo bash curl cloud-init; do PATH="$PATH:/usr/sbin:/sbin" command -v "$c" >/dev/null || bad "$c is missing"; done
