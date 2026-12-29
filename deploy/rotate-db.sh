#!/usr/bin/env bash
# New random passwords for all four database roles, in the database and in the settings, then a restart. As root. Shows none of them.
set -euo pipefail
D=/etc/crisper/linux-instances
umask 077
t=$(mktemp -d "$D/rotate.XXXXXX"); trap 'rm -rf "$t"' EXIT
cp "$D/db.env" "$D/app.env" "$D/migrate.env" "$t"
sql=
while read -r role key; do
  pw=$(openssl rand -hex 24)
  sql+="ALTER ROLE $role PASSWORD '$pw';"
  sed -i "s/^$key=.*/$key=$pw/" "$t/db.env"
  sed -i "s#//$role:[^@]*@#//$role:$pw@#" "$t/app.env" "$t/migrate.env"
done <<'L'
postgres POSTGRES_PASSWORD
linux_instances_migrate MIGRATE_PASSWORD
linux_instances_app APP_PASSWORD
linux_instances_ro RO_PASSWORD
L
printf 'BEGIN;%sCOMMIT;' "$sql" | podman exec -i linux-instances-db psql -U postgres -v ON_ERROR_STOP=1 -q   # never on a command line
for f in db.env app.env migrate.env; do mv "$t/$f" "$D/$f"; done
systemctl restart linux-instances
A=$(sed -n 's/^MANAGEMENT_ADDRESS=//p' "$D/host.env")
for _ in $(seq 45); do curl -fsS -m 5 --cacert "$D/tls/tls.crt" "https://$A:8443/readyz" >/dev/null 2>&1 && { echo "new database passwords in use"; exit 0; }; sleep 2; done
echo "not ready: journalctl -u linux-instances" >&2; exit 1
