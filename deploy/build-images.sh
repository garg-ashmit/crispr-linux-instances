#!/usr/bin/env bash
# Builds our own images on the Incus host, as root: the public cloud image, fully updated, with SSH and unattended upgrades already in it.
# New machines then start in seconds and need no download. Run it monthly (existing machines update themselves). Then set in app.env:
#   IMAGES={"ubuntu-24.04":{"alias":"crisper/ubuntu-24.04"},"debian-12":{"alias":"crisper/debian-12"}}
# VMS=1 also builds the virtual machine images; then add "vmAlias":"crisper/ubuntu-24.04-vm" (and -12-vm) to the entries and set ALLOW_VMS=1.
#   deploy/build-images.sh [pool] [network]
set -euo pipefail
POOL="${1:-students}"
NET="${2:-crisper-stu0}"
B=crisper-image-build
export DEBIAN_FRONTEND=noninteractive
trap 'incus delete --force "$B" >/dev/null 2>&1 || true' EXIT

build() {
  local alias="crisper/$1" remote="$2" type="${3:-}"
  echo "$alias: building"
  incus delete --force "$B" >/dev/null 2>&1 || true
  # 5 GiB is the smallest VM plan: a VM cannot get a disk smaller than its image.
  incus launch "images:$remote" "$B" ${type:+"$type"} --no-profiles --storage "$POOL" --device root,size=5GiB --network "$NET" \
    --device eth0,security.mac_filtering=true --device eth0,security.ipv4_filtering=true --device eth0,security.port_isolation=true --device eth0,limits.egress=1Gbit \
    --config cloud-init.user-data=$'#cloud-config\nusers: []\n' </dev/null >/dev/null
  # A VM answers when its agent is up.
  for _ in $(seq 1 90); do incus exec "$B" -- true 2>/dev/null </dev/null && break; sleep 2; done
  incus exec "$B" -- cloud-init status --wait >/dev/null || true
  incus exec "$B" --env DEBIAN_FRONTEND=noninteractive -- sh -euc '
    apt-get -q update
    apt-get -qy dist-upgrade
    apt-get -qy install openssh-server unattended-upgrades ca-certificates curl
    apt-get -qy autoremove --purge
    apt-get clean
    # Nothing that must be unique may be shared: SSH host keys, machine id, cloud-init state.
    rm -f /etc/ssh/ssh_host_*
    cloud-init clean --logs --seed
    : > /etc/machine-id
    rm -rf /var/lib/apt/lists/* /tmp/* /root/.bash_history' >/dev/null
  # A default user with sudo and uid 1000 must not be left in the image.
  if incus exec "$B" -- getent passwd 1000; then echo "$alias: unexpected user in the image" >&2; exit 1; fi
  incus stop "$B"
  incus publish "$B" --alias "$alias" --reuse --compression zstd description="$alias $(date -u +%F)" >/dev/null
  incus delete "$B"
  echo "$alias: ready"
}

build ubuntu-24.04 ubuntu/24.04/cloud
build debian-12 debian/12/cloud
if [ "${VMS:-0}" = 1 ]; then
  build ubuntu-24.04-vm ubuntu/24.04/cloud --vm
  build debian-12-vm debian/12/cloud --vm
fi
incus image list crisper/ -c lfsu
