#!/usr/bin/env bash
# Student network, our own machine images and the jump host, as root, once after the first release.sh. Safe to repeat; also after changing
# EXTRA_DENY_CIDRS, DENY_PORTS, STUDENT_GATEWAY or IMAGES (new systems are built then). 2 to 5 minutes for each new system, most of it downloads.
#   deploy/setup-students.sh [port of the jump host on this machine, default 2222]
# Ends with 3 when all is ready but some image.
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
missing=()
# The jump host is Debian 12, offered or not.
for i in $({ echo debian-12; val app.env IMAGES | jq -r 'keys[]'; } | sort -u); do have "$i" || missing+=("$i"); done
failed=0
[ ${#missing[@]} = 0 ] || "$(dirname "$0")/build-images.sh" "${missing[@]}" || failed=1
have debian-12 || { echo "without the image debian-12 there is no jump host" >&2; exit 1; }
bootstrap
systemctl restart crisper-walls
[ "$failed" = 0 ] || { echo "network and jump host are ready, but not every image; those are not offered. Try again: deploy/build-images.sh <system>" >&2; exit 3; }
echo "students' network, images and jump host ready"
