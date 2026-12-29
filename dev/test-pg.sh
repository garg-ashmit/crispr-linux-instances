#!/usr/bin/env bash
# Throwaway PostgreSQL for the unit tests: in memory, removed when stopped, no volume left behind.
#   dev/test-pg.sh        start        dev/test-pg.sh stop
set -euo pipefail
E=${CONTAINER_ENGINE:-$(command -v podman >/dev/null && echo podman || echo docker)}
if [ "${1:-start}" = stop ]; then "$E" stop -t 1 linux-instances-test-pg >/dev/null; exit; fi
"$E" container inspect linux-instances-test-pg >/dev/null 2>&1 || "$E" run -d --rm --name linux-instances-test-pg --tmpfs /var/lib/postgresql/data --memory 512m \
  -e POSTGRES_PASSWORD=test -p 127.0.0.1:54341:5432 docker.io/library/postgres:17.12-alpine -c fsync=off >/dev/null
until "$E" exec linux-instances-test-pg pg_isready -q -h 127.0.0.1 -U postgres; do sleep 0.3; done
echo "ready: TEST_PG_URL=postgres://postgres:test@127.0.0.1:54341/postgres (the default)"
