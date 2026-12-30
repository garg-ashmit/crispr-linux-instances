/**
 * The life of one rented machine, call by call, as the portal would send them. npm run demo
 * Real: the service and its database. Stand-ins: Incus (test/fake-incus.ts, so no machine is made) and the sign-in (a key made here).
 */
import { spawn } from 'node:child_process';
import { FakeIncus } from '../test/fake-incus.js';
import { ISSUER, freshStore, issuerKeys, newOwner, newRental, plan, sshKey } from '../test/helpers.js';

const PORT = 18900;
const fake = new FakeIncus();
await fake.start();
const db = await freshStore();
const keys = await issuerKeys();
const token = await keys.token();
const server = spawn(process.execPath, ['--import', 'tsx', 'src/server.ts'], {
  stdio: ['ignore', 'ignore', 'inherit'],
  env: {
    ...process.env, ENV_NAME: 'dev', PORT: String(PORT), LISTEN_HOST: '127.0.0.1', LOG_LEVEL: 'warn', DATABASE_URL: db.url, INCUS_SOCKET: fake.socket,
    OIDC_ISSUER: ISSUER, OIDC_JWKS: JSON.stringify(keys.jwks), BASTION_HOST: 'jump.example.org:2222', AMQP_URL: '', S3_ENDPOINT: '', RECONCILE_SECONDS: '1',
  },
});
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
const url = `http://127.0.0.1:${PORT}`;
let bad = false;

async function call(what: string, expected: number, method: string, path: string, body?: unknown, auth = `Bearer ${token}`): Promise<any> {
  const r = await fetch(url + path, { method, headers: { ...(auth && { authorization: auth }), ...(body ? { 'content-type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined });
  const text = await r.text();
  if (r.status !== expected) bad = true;
  console.log(`\n${what}\n  ${method} ${path}\n  ${r.status}${r.status === expected ? '' : ` (expected ${expected})`}  ${text}`);
  return text ? JSON.parse(text) : undefined;
}
async function until(state: string, path: string): Promise<void> {
  for (let i = 0; i < 60; i++, await wait(250)) {
    const r = await fetch(url + path, { headers: { authorization: `Bearer ${token}` } });
    if (((await r.json()) as { state: string }).state === state) return;
  }
  throw new Error(`never became ${state}`);
}

try {
  for (let i = 0; !(await fetch(`${url}/readyz`).then((r) => r.ok, () => false)); i++) { if (i > 60) throw new Error('the service does not start'); await wait(250); }
  const path = `/v1/rentals/${newRental()}`;
  const order = { owner_sub: newOwner(), plan: plan(), spec: { image: 'ubuntu-24.04', ssh_public_key: sshKey() } };
  await call('Without a token nobody gets in', 401, 'GET', path, undefined, '');
  await call('What can be chosen (here from a public server; an installation shows its own images)', 200, 'GET', '/v1/images');
  await call('A student rents a machine', 202, 'PUT', path, order);
  await until('running', path);
  await call('It runs. This command is all the student needs', 200, 'GET', path);
  const m = [...fake.instances.values()][0]!;
  console.log('\nWhat Incus was told (part of it)');
  for (const k of ['limits.cpu.allowance', 'limits.memory', 'limits.processes', 'security.privileged', 'security.nesting', 'security.idmap.isolated']) console.log(`  ${k} = ${m.config[k]}`);
  await call('Somebody else asks for the same machine', 409, 'PUT', path, { ...order, owner_sub: newOwner() });
  await call('A plan larger than any plan may be', 422, 'PUT', `/v1/rentals/${newRental()}`, { ...order, plan: plan({ memory_mib: 999_999 }) });
  await call('Tokens are used up: stop it and keep the disk', 200, 'POST', `${path}/suspend`);
  await call('Start it again', 200, 'POST', `${path}/resume`);
  await call('What was used', 200, 'GET', '/v1/usage?since=2026-01-01T00:00:00Z');
  await call('Give it back', 200, 'DELETE', path);
  await until('deleted', path);
  await call('A deleted machine never comes back', 409, 'PUT', path, order);
  console.log(`\nMachines left in the pretended Incus: ${fake.instances.size}`);
} finally {
  const gone = new Promise((r) => server.once('exit', r));
  server.kill('SIGTERM');
  await gone;
  await db.drop();
  await fake.stop();
}
console.log(bad ? '\nSomething answered differently than expected.' : '\nDone. Stop the database: dev/test-pg.sh stop');
process.exit(bad ? 1 : 0);
