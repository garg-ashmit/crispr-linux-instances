#!/usr/bin/env bash
# Builds our own images on the Incus host, as root: the public cloud image, updated and prepared by image-inside.sh. New machines then start in
# seconds and need no download. Run it monthly. One system after the other; one that fails does not stop the others and keeps its old image.
#   deploy/build-images.sh [system ...]      default: all of the table below
# Which of them students may choose: the setting IMAGES, such as {"debian-13":{"alias":"crisper/debian-13"}}.
# POOL and NET: storage pool and network, default students and crisper-stu0.
# VMS=1 also builds the virtual machine images of Ubuntu and Debian 12; then add "vmAlias":"crisper/ubuntu-24.04-vm" (and -12-vm) and set ALLOW_VMS=1.
set -euo pipefail
cd "$(dirname "$0")"
POOL="${POOL:-students}"
NET="${NET:-crisper-stu0}"
B=crisper-image-build
declare -A FROM=(
  [ubuntu-24.04]=ubuntu/24.04/cloud [debian-13]=debian/13/cloud [debian-12]=debian/12/cloud [fedora-44]=fedora/44/cloud [almalinux-9]=almalinux/9/cloud
  [opensuse-tumbleweed]=opensuse/tumbleweed/cloud [archlinux]=archlinux/cloud [alpine-3.23]=alpine/3.23/cloud [kali]=kali/cloud
  [ubuntu-24.04-vm]=ubuntu/24.04/cloud [debian-12-vm]=debian/12/cloud
)
ORDER=(ubuntu-24.04 debian-13 debian-12 fedora-44 almalinux-9 opensuse-tumbleweed archlinux alpine-3.23 kali)

build() {
  local alias="crisper/$1" remote="${FROM[$1]}" type=""
  case "$1" in *-vm) type=--vm ;; esac
  echo "$alias: building"
  log=$(mktemp)
  trap 'incus delete --force "$B" >/dev/null 2>&1 || true; rm -f "$log"' EXIT
  incus delete --force "$B" >/dev/null 2>&1 || true
  # 5 GiB is the smallest VM plan: a VM cannot get a disk smaller than its image.
  incus launch "images:$remote" "$B" ${type:+"$type"} --no-profiles --storage "$POOL" --device root,size=5GiB --network "$NET" \
    --device eth0,security.mac_filtering=true --device eth0,security.ipv4_filtering=true --device eth0,security.port_isolation=true --device eth0,limits.egress=1Gbit \
    --config cloud-init.user-data=$'#cloud-config\nusers: []\n' </dev/null >/dev/null
  # A VM answers when its agent is up.
  for _ in $(seq 1 90); do incus exec "$B" -- true 2>/dev/null </dev/null && break; sleep 2; done
  timeout 300 incus exec "$B" -- cloud-init status --wait </dev/null >/dev/null || true
  incus exec "$B" -- sh -s < image-inside.sh > "$log" 2>&1 || { tail -40 "$log" >&2; echo "$alias: FAILED" >&2; exit 1; }
  incus stop "$B" --timeout 60 || incus stop "$B" --force
  incus publish "$B" --alias "$alias" --reuse --compression zstd description="$alias $(date -u +%F)" >/dev/null
  incus delete "$B"
  echo "$alias: ready"
}

for s in "$@"; do [ -n "${FROM[$s]:-}" ] || { echo "unknown system $s; known: ${ORDER[*]}" >&2; exit 2; }; done
[ $# -gt 0 ] || { set -- "${ORDER[@]}"; [ "${VMS:-0}" != 1 ] || set -- "$@" ubuntu-24.04-vm debian-12-vm; }
if [ $# = 1 ]; then build "$1"; exit; fi
failed=()
# Each in a process of its own, so that "set -e" counts inside.
for s in "$@"; do POOL="$POOL" NET="$NET" ./build-images.sh "$s" || failed+=("$s"); done
incus image list crisper/ -c lfsu </dev/null
[ ${#failed[@]} = 0 ] || { echo "NOT BUILT: ${failed[*]}" >&2; exit 1; }
