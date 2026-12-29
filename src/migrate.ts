import { runner } from 'node-pg-migrate';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const dir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'migrations');

export async function migrate(databaseUrl: string, quiet = false): Promise<void> {
  await runner({
    databaseUrl,
    dir,
    direction: 'up',
    migrationsTable: 'pgmigrations',
    log: (m) => { if (!quiet) console.log(JSON.stringify({ ts: new Date().toISOString(), level: 'info', service: 'linux-instances', msg: m })); },
  });
}

// Run as a job with DATABASE_MIGRATE_URL (the migrate role), never with the app role.
if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  const url = process.env.DATABASE_MIGRATE_URL;
  if (!url) throw new Error('DATABASE_MIGRATE_URL is required');
  await migrate(url);
}
