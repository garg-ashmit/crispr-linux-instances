#!/bin/sh
# Runs once in the database container, on an empty data directory. One role changes tables, one works with the rows, one only reads.
# With the arguments "database NAME" it only makes another empty database (restore.sh); roles and passwords stay.
set -eu
DB="${2:-linux_instances}"
q() { psql -v ON_ERROR_STOP=1 -q --username postgres "$@"; }
if [ "${1:-}" != database ]; then
  q <<SQL
CREATE ROLE linux_instances_migrate LOGIN PASSWORD '${MIGRATE_PASSWORD}';
CREATE ROLE linux_instances_app     LOGIN PASSWORD '${APP_PASSWORD}';
CREATE ROLE linux_instances_ro      LOGIN PASSWORD '${RO_PASSWORD}';
SQL
fi
q <<SQL
CREATE DATABASE $DB OWNER linux_instances_migrate ENCODING 'UTF8' LC_COLLATE 'C.UTF-8' LC_CTYPE 'C.UTF-8' TEMPLATE template0;
REVOKE ALL ON DATABASE $DB FROM PUBLIC;
GRANT CONNECT ON DATABASE $DB TO linux_instances_app, linux_instances_ro;
SQL
q -d "$DB" <<SQL
REVOKE CREATE ON SCHEMA public FROM PUBLIC;
ALTER SCHEMA public OWNER TO linux_instances_migrate;
SQL
# A dump brings the rights of every table with it.
[ "${1:-}" = database ] || q -d "$DB" <<SQL
ALTER DEFAULT PRIVILEGES FOR ROLE linux_instances_migrate GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO linux_instances_app;
ALTER DEFAULT PRIVILEGES FOR ROLE linux_instances_migrate GRANT USAGE, SELECT ON SEQUENCES TO linux_instances_app;
ALTER DEFAULT PRIVILEGES FOR ROLE linux_instances_migrate GRANT SELECT ON TABLES TO linux_instances_ro;
SQL
