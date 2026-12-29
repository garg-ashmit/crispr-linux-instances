#!/usr/bin/env bash
# Student network, our own machine images and the jump host, as root, once after the first release.sh. Safe to repeat; also after changing
# EXTRA_DENY_CIDRS, DENY_PORTS or STUDENT_GATEWAY. Takes 5 to 15 minutes, most of it downloads.
#   deploy/setup-students.sh [port of the jump host on this machine, default 2222]
set -euo pipefail
PORT="${1:-2222}"
[ "$(id -u)" = 0 ] || { echo "run as root" >&2; exit 1; }
D=/etc/crisper/linux-instances
val() { sed -n "s/^$2=//p" "$D/$1" | head -1; }
bootstrap() {
  podman run --rm --network linux-instances --env-file "$D/app.env" --env "BASTION_LISTEN=$(val host.env MANAGEMENT_ADDRESS):$PORT" \
    --volume /var/lib/incus/unix.socket:/var/lib/incus/unix.socket --volume "$D/tls:$D/tls:ro" --group-add "$(val host.env INCUS_GID)" --read-only --cap-drop all \
    "$(val image.env IMAGE_REPO):$(val image.env IMAGE_TAG)" node dist/bootstrap.js "$@"
}
bootstrap network
have() { [ -n "$(incus image alias list "crisper/$1" -f csv </dev/null)" ]; }
if ! have ubuntu-24.04 || ! have debian-12; then "$(dirname "$0")/build-images.sh"; fi
bootstrap
systemctl restart crisper-walls
echo "students' network, images and jump host ready"
