#!/usr/bin/env bash
# Brings one version up, by hand or called by a deploy agent:  deploy/release.sh <new_tag> <previous_tag|none>
#   - running it again for the tag that is already live and ready does nothing and exits 0
#   - pulls the image (or builds it from this folder, IMAGE_REPO=localhost/...), migrates, restarts the service, and exits 0 ONLY when /readyz answers
#   - the way back is the same call with the previous tag, so migrations must be backward compatible (add first, remove later)
# Runs as root on the Incus host, after deploy/make-env.sh.
set -euo pipefail
NEW="${1:?usage: release.sh <new_tag> <previous_tag|none>}"
[[ "$NEW" =~ ^[A-Za-z0-9._-]{1,64}$ ]] || { echo "release: invalid tag" >&2; exit 2; }
# It runs as root: nobody else may be able to change it or what it is checked out from.
HERE="$(cd "$(dirname "$0")/.." && pwd)"
if [ -n "$(find "$HERE" "$HERE/deploy" "$HERE/deploy/release.sh" -maxdepth 0 \( ! -user root -o -perm /022 \) -print -quit)" ]; then
  echo "release: $HERE must belong to root and be writable by root only" >&2; exit 2
fi
DIR="${CONFIG_DIR:-/etc/crisper/linux-instances}"
[ -f "$DIR/image.env" ] && [ -f "$DIR/host.env" ] || { echo "release: run deploy/make-env.sh first" >&2; exit 2; }
value() { sed -n "s/^$2=//p" "$DIR/$1" | head -1; }
IMAGE="$(value image.env IMAGE_REPO):$NEW"
READY_URL="https://$(value host.env MANAGEMENT_ADDRESS):8443/readyz"
log() { echo "release[$NEW]: $*"; }
ready() { curl -fsS -m 5 --cacert "$DIR/tls/tls.crt" "$READY_URL" >/dev/null 2>&1; }

if [ "$(podman inspect --format '{{.ImageName}}' linux-instances 2>/dev/null)" = "$IMAGE" ] && ready; then log "already running and ready"; exit 0; fi

if [[ "$IMAGE" == localhost/* ]]; then
  # Built here, from exactly the commit this folder was unpacked from (git archive writes it into deploy/COMMIT).
  if ! podman image exists "$IMAGE"; then
    [ "$(cat "$HERE/deploy/COMMIT")" = "$NEW" ] || { echo "release: this folder is not commit $NEW" >&2; exit 2; }
    log "building"
    podman build --format docker -q -t "$IMAGE" "$HERE" >/dev/null
  fi
else
  log "pulling"
  podman pull -q "$IMAGE" >/dev/null
fi
log "checking the settings"   # before anything that runs is touched
podman run --rm --env-file "$DIR/app.env" "$IMAGE" node -e "import('/app/dist/config.js').then((m) => { m.loadConfig(); }).catch((e) => { console.error(e.message); process.exit(1); })"

install -m 755 "$HERE/deploy/db-init.sh" "$DIR/db-init.sh"
install -m 755 "$HERE/deploy/backup.sh" /usr/local/sbin/linux-instances-backup
for u in linux-instances.service linux-instances-db.service linux-instances-backup.service linux-instances-backup.timer; do install -m 644 "$HERE/deploy/$u" "/etc/systemd/system/$u"; done
systemctl daemon-reload
systemctl enable -q linux-instances linux-instances-db
systemctl enable -q --now linux-instances-backup.timer
systemctl start linux-instances-db
# Over the network: while the first start makes the roles, the database answers only on its own socket.
db_ready() { podman exec linux-instances-db pg_isready -q -h 10.90.9.2 -U postgres 2>/dev/null; }
for _ in $(seq 90); do db_ready && break; sleep 2; done
db_ready || { echo "release: the database does not get ready: journalctl -u linux-instances-db" >&2; exit 1; }
log "migrating"
podman run --rm --network linux-instances --env-file "$DIR/migrate.env" "$IMAGE" node dist/migrate.js
sed -i "s|^IMAGE_TAG=.*|IMAGE_TAG=$NEW|" "$DIR/image.env"
log "restarting"
systemctl restart linux-instances
for _ in $(seq 1 45); do
  if ready; then log "ready"; exit 0; fi
  sleep 2
done
echo "release[$NEW]: not ready after 90 seconds" >&2
exit 1
