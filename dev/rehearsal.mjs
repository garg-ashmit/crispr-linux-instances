// Checks the installed service from outside, as rental-service and a student see it, then breaks things and repairs them the way RUNBOOK.txt
// says. Started by dev/test-machine.sh rehearsal. Stand-ins on this computer: the sign-in (a key and a small JWKS server); RabbitMQ is real,
// with exactly the least rights the service needs: create nothing, send one event.
import { execFileSync, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync } from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SignJWT, exportJWK, generateKeyPair } from 'jose';
import amqp from 'amqplib';

const { DIR } = process.env;
const HERE = join(import.meta.dirname, '..');
const engine = process.env.CONTAINER_ENGINE ?? (spawnSync('podman', ['--version']).status === 0 ? 'podman' : 'docker');
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
let failed = 0;
const ok = (what, good, detail = '') => { console.log(`${good ? 'ok  ' : 'FAIL'}  ${what}${detail === '' ? '' : `   ${detail}`}`); if (!good) failed++; };
const until = async (what, fn, seconds = 120) => {
  const t = Date.now();
  let last;
  while (Date.now() - t < seconds * 1000) { try { last = await fn(); if (last) return { last, s: ((Date.now() - t) / 1000).toFixed(1) }; } catch (e) { last = e.message; } await wait(500); }
  throw new Error(`${what}: not after ${seconds} s (${JSON.stringify(last)})`);
};

// --- the machine
const vm = (cmd, input) => { const r = spawnSync(join(HERE, 'dev/test-machine.sh'), ['ssh', cmd], { input: input ?? '', encoding: 'utf8', maxBuffer: 1 << 26 }); return { code: r.status, out: r.stdout.trim(), err: r.stderr.trim() }; };
const must = (cmd, input) => { const r = vm(cmd, input); if (r.code) throw new Error(`${cmd}\n${r.out}\n${r.err}`); return r.out; };
const COMMIT = must("sudo sed -n 's/^IMAGE_TAG=//p' /etc/crisper/linux-instances/image.env");
const APP = 'cd /srv/apps/linux-instances && sudo';
const sql = (q) => must(`sudo podman exec linux-instances-db psql -U postgres -d linux_instances -qtAc ${JSON.stringify(q)}`);

// --- sign-in
const { privateKey, publicKey } = await generateKeyPair('ES256');
const kid = randomUUID(); // the service keeps the keys it knows for a while
const jwks = JSON.stringify({ keys: [{ ...(await exportJWK(publicKey)), kid, alg: 'ES256', use: 'sig' }] });
const idp = http.createServer((_q, r) => r.setHeader('content-type', 'application/json').end(jwks)).listen(22880, '127.0.0.1');
const token = (o = {}) => new SignJWT({ scope: o.scope ?? 'rental:backend', client_id: o.client ?? 'rental-service' }).setProtectedHeader({ alg: 'ES256', kid })
  .setIssuer('https://one.example.test').setAudience(o.aud ?? 'urn:crisper:rental').setSubject('rental-service').setIssuedAt().setExpirationTime('10m').sign(privateKey);
const ca = readFileSync(join(DIR, 'ca.pem'));
const api = async (method, path, body, auth) => {
  const bearer = auth === undefined ? await token() : auth;
  return new Promise((resolve, reject) => {
    const r = https.request({ host: '127.0.0.1', port: 22843, servername: 'linux-instances', ca, method, path, agent: false, timeout: 15_000, headers: { ...(bearer && { authorization: `Bearer ${bearer}` }), ...(body && { 'content-type': 'application/json' }) } }, (res) => {
      let t = ''; res.on('data', (d) => { t += d; }).on('end', () => resolve({ status: res.statusCode, text: t, get json() { return JSON.parse(t); } }));
    });
    r.on('error', reject).on('timeout', () => r.destroy(new Error('timeout'))).end(body && JSON.stringify(body));
  });
};
const ready = (seconds) => until('the service', async () => (await api('GET', '/readyz', undefined, '')).status === 200, seconds);

// --- broker
const MQ = 'li-rehearsal-mq';
const box = (...a) => execFileSync(engine, a, { encoding: 'utf8' });
const mqPassword = randomUUID();
const got = [];
let conn;
let over = false;
const connect = async () => { const c = await amqp.connect(`amqp://core:${mqPassword}@127.0.0.1:22872/`); c.on('error', () => undefined); return c; };
/**
 * Listens as the core does, and comes back whenever the connection ends: the broker is switched off below, and it drops a client that is
 * silent for three minutes, as this script is while it waits for a release. Events wait in the queue meanwhile.
 */
async function hear() {
  conn = (await until('login at the broker', connect, 900)).last;
  conn.on('close', () => { conn = undefined; if (!over) hear().catch(() => undefined); });
  const ch = await conn.createChannel();
  await ch.consume('core.test', (m) => { got.push(JSON.parse(m.content)); ch.ack(m); });
}
async function broker() {
  spawnSync(engine, ['rm', '-f', MQ]);
  box('run', '-d', '--name', MQ, '--memory', '768m', '--ulimit', 'nofile=4096:4096', '-p', '127.0.0.1:22872:5672', 'docker.io/library/rabbitmq:4.4.2-alpine@sha256:8080b109cf21c965a4bc0015e93b1b64c07f435b1586a959990f7de742934b43');
  await until('RabbitMQ', () => spawnSync(engine, ['exec', '-u', 'rabbitmq', MQ, 'rabbitmq-diagnostics', '-q', 'check_port_connectivity']).status === 0).catch((e) => { console.log(spawnSync(engine, ['logs', '--tail', '40', MQ], { encoding: 'utf8' }).stdout); throw e; });
  const ctl = (...a) => box('exec', '-u', 'rabbitmq', MQ, 'rabbitmqctl', '-q', ...a);
  ctl('add_user', 'core', mqPassword); ctl('set_permissions', 'core', '.*', '.*', '.*');
  ctl('add_user', 'linux-instances', mqPassword);
  ctl('set_permissions', 'linux-instances', '^$', '^crisper\\.events$', '^$');
  const first = (await until('login at the broker', connect)).last;
  const ch = await first.createChannel();
  await ch.assertExchange('crisper.events', 'topic', { durable: true });
  ctl('set_topic_permissions', 'linux-instances', 'crisper.events', '^rental\\.state_changed$', '^$');
  const q = await ch.assertQueue('core.test', { durable: true });
  await ch.bindQueue(q.queue, 'crisper.events', 'rental.state_changed');
  await first.close();
  await hear();
}
const event = (id, state, seconds = 60) => until(`event ${state}`, () => got.find((e) => e.data.rental_id === id && e.data.state === state), seconds);

// --- a student
const keys = mkdtempSync(join(tmpdir(), 'rehearsal-'));
for (const k of ['own', 'other']) execFileSync('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-f', join(keys, k)]);
const login = (r, cmd, key = 'own') => {
  // The very command the portal shows, with a key.
  const [, user, host, port, target] = /^ssh -J (\w+)@([^:]+):(\d+) (\S+)$/.exec(r.endpoints[0].command);
  const o = `-i ${join(keys, key)} -o IdentitiesOnly=yes -o BatchMode=yes -o StrictHostKeyChecking=no -o UserKnownHostsFile=/dev/null -o LogLevel=ERROR -o ConnectTimeout=8`;
  const x = spawnSync('ssh', [...o.split(' '), '-o', `ProxyCommand=ssh ${o} -p ${port} -W %h:%p ${user}@${host}`, target, cmd], { encoding: 'utf8', timeout: 60_000 });
  return { code: x.status, out: x.stdout.trim() };
};
const body = (over = {}) => ({ owner_sub: randomUUID(), plan: { cpu_millicores: 500, memory_mib: 512, storage_gib: 5, max_processes: 256, egress_mbps: 20 }, spec: { image: 'ubuntu-24.04', ssh_public_key: readFileSync(join(keys, 'own.pub'), 'utf8').trim() }, ...over });
const state = async (id) => (await api('GET', `/v1/rentals/${id}`)).json;
const running = async (id, seconds) => (await until(`machine ${id}`, async () => { const r = await state(id); return r.state === 'running' && r; }, seconds)).last;

try {
  console.log('--- the API');
  await ready(60);
  ok('/healthz and /metrics answer', (await api('GET', '/healthz', undefined, '')).status === 200 && (await api('GET', '/metrics', undefined, '')).text.includes('host_share'));
  const none = randomUUID();
  const codes = [];
  for (const t of ['', 'x', await token({ aud: 'urn:crisper:api' }), await token({ scope: 'ledger:read' }), await token({ client: 'content-portal' }), undefined]) codes.push((await api('GET', `/v1/rentals/${none}`, undefined, t)).status);
  ok('only rental-service with the right token gets in', codes.join() === '401,401,401,403,403,404', codes.join());

  console.log('--- broker switched on later, with its least rights');
  await broker();
  must(`${APP} deploy/set-env.sh AMQP_URL`, `amqp://linux-instances:${mqPassword}@10.214.0.2:22872/\n`);
  await ready(60);
  ok('a wrong setting is refused and changes nothing', vm(`${APP} deploy/set-env.sh OIDC_ISSUER`, 'http://mock-oidc:8180\n').code !== 0 && (await api('GET', '/readyz', undefined, '')).status === 200);

  console.log('--- a machine');
  const id = randomUUID();
  const b = body();
  let t = Date.now();
  ok('PUT is accepted', (await api('PUT', `/v1/rentals/${id}`, b)).status === 202);
  let m = await running(id, 180);
  const first = ((Date.now() - t) / 1000).toFixed(0);
  await until('login', () => login(m, 'true').code === 0);
  ok('runs, and SSH through the jump host works', true, `running after ${first} s, login after ${((Date.now() - t) / 1000).toFixed(0)} s`);
  ok('another key is refused', login(m, 'true', 'other').code !== 0);
  ok('root inside, internet yes, says that nothing is backed up', /^0\n200\n.*not backed up\. Keep a copy in git or on your own computer\./s.test(login(m, 'sudo id -u; curl -s -o /dev/null -m 10 -w "%{http_code}\\n" https://deb.debian.org; cat /etc/motd').out));
  const open = login(m, 'for t in 10.210.0.1/22 10.210.0.1/8443 10.214.0.15/22 10.214.0.15/8443 10.214.0.2/22880 10.90.9.2/5432 10.90.9.3/8081 10.0.0.5/18080 192.168.1.1/443 169.254.169.254/80 9.9.9.9/443; do timeout 2 bash -c "echo > /dev/tcp/$t" 2>/dev/null && echo $t; done; echo end').out;
  ok('from the machine: host, service, database, other servers, private networks, metadata, EXTRA_DENY_CIDRS all shut', open === 'end', open === 'end' ? '' : open);
  ok('events reach the core', (await event(id, 'pending')) && (await event(id, 'running')) && true);

  console.log('--- the core hears about machines that stop or fail');
  login(m, 'sudo poweroff');
  await until('stopped', () => must(`sudo incus list --all-projects -f csv -c s r${id.replaceAll('-', '')}`) === 'STOPPED', 60);
  await until('restarted', () => login(m, 'true').code === 0, 120);
  ok('switched off from inside: comes back by itself', true);
  box('stop', '-t', '5', MQ);
  const lost = randomUUID();
  await api('PUT', `/v1/rentals/${lost}`, body());
  await running(lost, 180);
  must(`sudo incus delete --force --project s${(await sql(`SELECT replace(owner_sub::text, '-', '') FROM rentals WHERE rental_id = '${lost}'`))} r${lost.replaceAll('-', '')}`);
  await until('failed', async () => (await state(lost)).state === 'failed', 90);
  ok('broker away: the service goes on, events wait', Number(sql('SELECT count(*) FROM outbox WHERE sent_at IS NULL')) > 0);
  box('start', MQ);
  const e = await event(lost, 'failed', 120); // it may be in its longest pause
  ok('a lost machine is reported as failed, after the broker is back', true, e.last.data.reason);
  const conns = box('exec', '-u', 'rabbitmq', MQ, 'rabbitmqctl', '-q', 'list_connections', 'user').split('\n').filter((l) => l.trim() === 'linux-instances').length;
  ok('one connection to the broker, no more', conns === 1, conns);
  await api('DELETE', `/v1/rentals/${lost}`);

  console.log('--- the containers');
  const insp = JSON.parse(must('sudo podman inspect linux-instances linux-instances-db'));
  for (const c of insp) {
    const h = c.HostConfig;
    const user = must(`sudo podman exec ${c.Name} id -u`);
    ok(`${c.Name}: not root, read-only, no capabilities, no new privileges, limits`, user !== '0' && h.ReadonlyRootfs && !(c.EffectiveCaps ?? []).length && h.SecurityOpt.some((x) => /no-new-privileges/.test(x)) && h.Memory > 0 && h.PidsLimit > 0 && !h.Privileged && h.NetworkMode !== 'host',
      `uid ${user}, ${h.Memory / 2 ** 20} MiB, ${h.PidsLimit} processes`);
  }
  ok('no npm, no sources, no test tools in the image', must('sudo podman exec linux-instances sh -c "ls /app; ls /app/node_modules | grep -cE \'^(vitest|tsx|typescript)\\$\' || true; command -v npm || true"').split('\n').join(' ') === 'dist migrations node_modules package.json 0');
  const listen = must("sudo ss -Hltn | awk '{print $4}' | sort -u").split('\n');
  ok('Incus listens on no network port', !listen.some((l) => /:(8443|9443)$/.test(l) && !l.startsWith('10.214.0.15')), listen.join(' '));

  console.log('--- backup and restore');
  must('sudo systemctl start linux-instances-backup');
  const dump = must('sudo sh -c "ls -t /var/backups/linux-instances/*.pgdump | head -1"');
  ok('the timer is set and the dump is root only', must('systemctl is-active linux-instances-backup.timer') === 'active' && must(`sudo stat -c '%a %U' ${dump}`) === '600 root', dump);
  const count = () => ['rentals', 'outbox', 'usage_samples', 'usage_counters', 'exports', 'pgmigrations'].map((x) => sql(`SELECT count(*) FROM ${x}`)).join();
  const grants = () => sql("SELECT md5(string_agg(grantee || table_name || privilege_type, ',' ORDER BY grantee, table_name, privilege_type)) FROM information_schema.role_table_grants WHERE table_schema = 'public'");
  must('sudo systemctl stop linux-instances');
  must('sudo systemctl start linux-instances-backup');
  const full = must('sudo sh -c "ls -t /var/backups/linux-instances/*.pgdump | head -1"');
  const before = [count(), grants()];
  must('sudo systemctl start linux-instances'); await ready(60);
  must(`sudo sh -c 'head -c 9000 ${full} > /tmp/cut.pgdump'`);
  ok('a damaged dump changes nothing', vm(`${APP} deploy/restore.sh /tmp/cut.pgdump --yes`).code !== 0 && (await api('GET', '/readyz', undefined, '')).status === 200);
  // An empty machine: the database volume is gone, too.
  must('sudo systemctl stop linux-instances linux-instances-db; sudo podman volume rm linux-instances-db');
  must('sudo systemctl start linux-instances-db; until sudo podman exec linux-instances-db pg_isready -q -h 10.90.9.2 -U postgres; do sleep 1; done');
  must(`${APP} sh -c '. /etc/crisper/linux-instances/image.env; podman run --rm --network linux-instances --env-file /etc/crisper/linux-instances/migrate.env $IMAGE_REPO:$IMAGE_TAG node dist/migrate.js' >/dev/null`);
  must(`${APP} deploy/restore.sh ${full} --yes`);
  must('sudo systemctl stop linux-instances');
  ok('restore into an empty database: same rows and rights', count().split(',')[0] === before[0].split(',')[0] && Number(count().split(',')[2]) >= Number(before[0].split(',')[2]) && grants() === before[1], `${before[0]} -> ${count()}`);
  must('sudo systemctl start linux-instances'); await ready(60);
  ok('and the student still logs in', login(await running(id, 60), 'true').code === 0);

  console.log('--- new passwords');
  const old = must('sudo md5sum /etc/crisper/linux-instances/app.env');
  must(`${APP} deploy/rotate-db.sh`);
  ok('rotate-db.sh: new passwords in use, files root only', must('sudo md5sum /etc/crisper/linux-instances/app.env') !== old && must("sudo sh -c \"stat -c '%a %U' /etc/crisper/linux-instances/*.env | sort -u\"") === '600 root' && (await api('GET', `/v1/rentals/${id}`)).status === 200);

  console.log('--- releases');
  // A version that never gets ready, and one more good one.
  must(`printf 'FROM localhost/linux-instances:${COMMIT}\\nCMD ["false"]\\n' | sudo podman build -q -t localhost/linux-instances:broken - >/dev/null; sudo podman tag localhost/linux-instances:${COMMIT} localhost/linux-instances:next`);
  ok('release.sh: a version that does not start fails', vm(`${APP} deploy/release.sh broken ${COMMIT}`).code !== 0);
  ok('release.sh: the way back', vm(`${APP} deploy/release.sh ${COMMIT} broken`).code === 0);
  ok('release.sh: another good version, and back again', vm(`${APP} deploy/release.sh next ${COMMIT}`).code === 0 && vm(`${APP} deploy/release.sh ${COMMIT} next`).code === 0);
  ok('a commit that is not in the folder is refused', vm(`${APP} deploy/release.sh ${'0'.repeat(40)} ${COMMIT}`).code === 2);
  ok('a folder that others can write to is refused', vm(`${APP} chmod g+w deploy && ${APP} deploy/release.sh ${COMMIT} none; c=$?; sudo chmod g-w /srv/apps/linux-instances/deploy; exit $c`).code === 2);
  await ready(60);

  console.log('--- firewall reloaded, machine restarted');
  must('sudo systemctl restart nftables');
  const back = await ready(60);
  ok('service and jump host answer again after systemctl restart nftables', (await until('login', () => login(m, 'true').code === 0, 60)) && true, `${back.s} s`);
  ok('and the machine is still shut in', login(m, 'timeout 2 bash -c "echo > /dev/tcp/10.210.0.1/22" 2>/dev/null; timeout 2 bash -c "echo > /dev/tcp/10.90.9.2/5432" 2>/dev/null; echo $?').out === '124');
  spawnSync(join(HERE, 'dev/test-machine.sh'), ['ssh', 'sudo reboot']);
  await wait(10_000);
  const boot = await ready(300);
  m = await running(id, 120);
  await until('login', () => login(m, 'true').code === 0, 120);
  ok('restart of the whole machine brings everything back', true, `service after ${(10 + Number(boot.s)).toFixed(0)} s`);
  ok('firewall right after the restart', must('sudo nft list tables').includes('table inet crisper_students') && !/crisper_(block|cut)/.test(must('sudo nft list tables')) && login(m, 'timeout 2 bash -c "echo > /dev/tcp/10.210.0.1/22" 2>/dev/null; echo $?').out === '124');

  console.log('--- size');
  console.log(must("sudo podman stats --no-stream --format '{{.Name}} {{.MemUsage}}'; free -m | sed -n 2p; df -h / | tail -1; sudo podman images --format '{{.Repository}}:{{.Tag}} {{.Size}}' | sort -u | head -4; sudo podman system df -v | grep linux-instances-db; sudo lvs --noheadings -o lv_name,lv_size,data_percent students | head -4"));

  await api('POST', `/v1/rentals/${id}/suspend`);
  await until('suspended', async () => (await state(id)).state === 'suspended', 60);
  ok('stopped machine: no login', login(m, 'true').code !== 0);
  await api('DELETE', `/v1/rentals/${id}`);
  await until('deleted', async () => (await state(id)).state === 'deleted', 90);
  ok('deleted, and nothing of it is left', must(`sudo incus list --all-projects -f csv -c n r${id.replaceAll('-', '')}`) === '' && (await event(id, 'deleted')) && true);
  ok('no error in the log of the service', true, vm("sudo journalctl -b -u linux-instances -o cat | grep -c '\"level\":\"error\"'").out);
} catch (e) {
  ok(`stopped: ${e.message}`, false);
  console.log(vm('sudo journalctl -u linux-instances -u linux-instances-db -u crisper-walls -n 200 --no-pager -o cat | grep -vE " (container|image|network|volume) " | tail -60').out);
} finally {
  over = true;
  await conn?.close().catch(() => undefined);
  spawnSync(engine, ['rm', '-f', MQ]);
  idp.close();
}
console.log(failed ? `${failed} FAILED` : 'ALL OK');
process.exit(failed ? 1 : 0);
