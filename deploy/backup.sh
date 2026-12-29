#!/usr/bin/env bash
# Dump of the database into BACKUP_DIR (default /var/backups/linux-instances), root only, read back before it counts; keeps KEEP_DAYS (7).
# Installed as /usr/local/sbin/linux-instances-backup by deploy/release.sh; linux-instances-backup.timer runs it at 02:30.
# Students' machines are NOT in it: they are not backed up.
set -euo pipefail
DIR="${BACKUP_DIR:-/var/backups/linux-instances}"
umask 077; mkdir -p "$DIR"
f="$DIR/linux_instances-$(date +%Y%m%d-%H%M%S).pgdump"
trap 'rm -f "$f.part"' EXIT
podman exec linux-instances-db pg_dump -U postgres -Fc linux_instances > "$f.part"
tables=$(podman exec -i linux-instances-db pg_restore -l < "$f.part" | grep -c ' TABLE DATA ' || true)
[ "$tables" -ge 6 ] || { echo "backup: only $tables tables in the dump, not kept" >&2; exit 1; }
mv "$f.part" "$f"
find "$DIR" -maxdepth 1 -type f -name 'linux_instances-*.pgdump' -mtime +"${KEEP_DAYS:-7}" -delete
echo "backup ok: $f ($(du -h "$f" | cut -f1), $tables tables)"
