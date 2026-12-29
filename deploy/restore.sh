#!/usr/bin/env bash
# REPLACES the database with a dump of backup.sh, then migrates it to the running version. Works on an empty machine after release.sh.
#   deploy/restore.sh <dump> --yes
# The dump goes into a new database first; the old one stays as "linux_instances_before_restore" until the next restore.
set -euo pipefail
dump="${1:?usage: restore.sh <dump> --yes}"
[ -s "$dump" ] || { echo "restore: no such dump" >&2; exit 2; }
[ "${2:-}" = --yes ] || { echo "restore: this replaces the database of linux-instances. Repeat with --yes" >&2; exit 2; }
D=/etc/crisper/linux-instances; DB=linux_instances
val() { sed -n "s/^$2=//p" "$D/$1" | head -1; }
sql() { podman exec linux-instances-db psql -U postgres -v ON_ERROR_STOP=1 -qtAc "$1"; }
sql "DROP DATABASE IF EXISTS ${DB}_new WITH (FORCE)"
podman exec linux-instances-db sh /docker-entrypoint-initdb.d/10-init.sh database ${DB}_new
podman exec -i linux-instances-db pg_restore -U postgres --exit-on-error --single-transaction --no-owner --role=linux_instances_migrate -d ${DB}_new < "$dump" \
  || { sql "DROP DATABASE IF EXISTS ${DB}_new WITH (FORCE)"; echo "restore: this dump cannot be read to its end. Nothing was changed" >&2; exit 1; }
systemctl stop linux-instances
sql "DROP DATABASE IF EXISTS ${DB}_before_restore WITH (FORCE)"
sql "SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = '$DB'" >/dev/null
sql "ALTER DATABASE $DB RENAME TO ${DB}_before_restore"
sql "ALTER DATABASE ${DB}_new RENAME TO $DB"
podman run --rm --network linux-instances --env-file "$D/migrate.env" "$(val image.env IMAGE_REPO):$(val image.env IMAGE_TAG)" node dist/migrate.js
systemctl start linux-instances
for _ in $(seq 45); do curl -fsS -m 5 --cacert "$D/tls/tls.crt" "https://$(val host.env MANAGEMENT_ADDRESS):8443/readyz" >/dev/null 2>&1 && { echo "restored and ready"; exit 0; }; sleep 2; done
echo "restore: the data is back, but the service is not ready: journalctl -u linux-instances" >&2; exit 1
