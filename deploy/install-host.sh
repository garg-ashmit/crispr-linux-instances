#!/usr/bin/env bash
# First step on an empty Debian 13 machine, as root: packages, Incus with the storage pool "students", kernel limits, firewall. Safe to repeat.
#   deploy/install-host.sh <empty disk, e.g. /dev/sdb>      the pool gets the whole disk: ONLY students' machines live on it
#   deploy/install-host.sh <size, e.g. 40GiB>               no second disk: the pool is one file on the system disk (slower)
set -euo pipefail
POOL="${1:?usage: install-host.sh <empty disk | size like 40GiB>}"
[ "$(id -u)" = 0 ] || { echo "run as root" >&2; exit 1; }
. /etc/os-release
[ "$ID$VERSION_ID" = debian13 ] || { echo "made and tested for Debian 13, this is $PRETTY_NAME" >&2; exit 1; }
cd "$(dirname "$0")"
have_pool() { command -v incus >/dev/null && incus storage show students </dev/null >/dev/null 2>&1; }
if ! have_pool; then
  if [ -b "$POOL" ]; then
    # Never take a disk that holds anything.
    [ -z "$(wipefs --noheadings "$POOL")" ] && [ "$(lsblk -n "$POOL" | wc -l)" = 1 ] || { echo "$POOL is not empty: nothing was changed" >&2; exit 1; }
    SOURCE="source: $POOL"
  elif [[ "$POOL" =~ ^[0-9]+GiB$ ]]; then SOURCE="size: $POOL"
  else echo "$POOL is neither a disk nor a size" >&2; exit 1; fi
fi
command -v docker >/dev/null && { echo "Docker is installed here: its firewall rules cut off Incus. Remove it first" >&2; exit 1; }

export DEBIAN_FRONTEND=noninteractive
apt-get -q update >/dev/null
# nftables first: Incus picks its firewall when it starts. incus-base = containers only, without the parts for virtual machines.
apt-get -qy install nftables conntrack >/dev/null
apt-get -qy install incus-base incus-client lvm2 thin-provisioning-tools podman openssl curl jq >/dev/null
if [ -n "$(swapon --noheadings)" ]; then echo "this machine has swap; the memory limit of a student machine does not cover it. Turn it off (swapoff -a, /etc/fstab) and start again" >&2; exit 1; fi
# Debian's AppArmor name for crun only serves containers of ordinary users. With no-new-privileges it mixes into the profile of our containers,
# and then the processes of PostgreSQL may not signal each other: it never gets ready.
mkdir -p /etc/apparmor.d/disable
if [ -f /etc/apparmor.d/crun ] && [ ! -e /etc/apparmor.d/disable/crun ]; then ln -s ../crun /etc/apparmor.d/disable/crun; apparmor_parser -R /etc/apparmor.d/crun; fi
# No HTTPS API: core.https_address stays unset. volume.size: new volumes are made with it and then get the size of the plan.
have_pool || printf 'storage_pools:\n- name: students\n  driver: lvm\n  config:\n    %s\n    volume.size: 5GiB\n' "$SOURCE" | incus admin init --preseed
./host-setup.sh
echo "host ready: incus $(incus --version </dev/null), podman $(podman --version | cut -d' ' -f3), pool students"
