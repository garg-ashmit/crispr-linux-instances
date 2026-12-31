import Fastify, { LogController, type FastifyInstance, type FastifyReply, type FastifyRequest } from 'fastify';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createLocalJWKSet, createRemoteJWKSet, errors, jwtVerify, type JWTVerifyGetKey } from 'jose';
import { Counter, Gauge, Histogram, Registry, collectDefaultMetrics } from 'prom-client';
import { IncusError } from './incus/client.js';
import { PolicyError, checkId, checkRentalId } from './incus/policy.js';
import type { Exports } from './exports.js';
import { outboxStats } from './outbox.js';
import type { Rentals } from './rentals.js';
import type { Export, Store } from './store.js';
import type { LiveUsage } from './usage.js';

const SERVICE = 'linux-instances';
export const AUDIENCE = 'urn:crisper:rental';
export const SCOPE = 'rental:backend';

export interface Deps {
  logLevel: string;
  tls?: { certFile: string; keyFile: string };
  /** Built with the app's logger. */
  services: (log: FastifyInstance['log']) => { rentals: Rentals; exports: Exports | undefined; live: LiveUsage };
  store: Store;
  exportsBucket?: string;
  /** Checked by /readyz. */
  checks: Record<string, () => Promise<unknown>>;
  issuer: string;
  jwksUrl?: string;
  jwks?: { keys: object[] };
  allowedClients: string[];
}

/** JWKS from OIDC_JWKS_URL, or found through <issuer>/.well-known/openid-configuration on first use (retried until it works). */
function discoveredKeys(issuer: string, jwksUrl: string | undefined): JWTVerifyGetKey {
  let remote: Promise<JWTVerifyGetKey> | undefined;
  const resolve = async (): Promise<JWTVerifyGetKey> => {
    if (jwksUrl) return createRemoteJWKSet(new URL(jwksUrl));
    const res = await fetch(`${issuer}/.well-known/openid-configuration`, { signal: AbortSignal.timeout(5000) });
    if (!res.ok) throw new Error(`OIDC discovery answered ${res.status}`);
    const doc = (await res.json()) as { jwks_uri?: string };
    if (!doc.jwks_uri) throw new Error('OIDC discovery has no jwks_uri');
    return createRemoteJWKSet(new URL(doc.jwks_uri));
  };
  return async (header, token) => {
    remote ??= resolve().catch((e: unknown) => { remote = undefined; throw e; });
    return (await remote)(header, token);
  };
}

function problem(reply: FastifyReply, req: FastifyRequest, status: number, title: string, detail?: string, code?: string) {
  return reply.status(status).type('application/problem+json').send({ type: 'about:blank', title, status, ...(detail ? { detail } : {}), ...(code ? { code } : {}), instance: req.id });
}

/**
 * The backend's only listener. It is internal: the core (rental-service) calls it with a client-credentials token, nothing else may.
 * Standard endpoints (/healthz, /readyz, /metrics) stay open for the probes and the monitoring scraper on the internal network.
 */
export function buildApp(deps: Deps): { app: FastifyInstance; rentals: Rentals; exports: Exports | undefined; metrics: Registry } {
  const app = Fastify({
    ...(deps.tls ? { https: { cert: readFileSync(deps.tls.certFile), key: readFileSync(deps.tls.keyFile) } } : {}),
    logger: {
      level: deps.logLevel,
      base: { service: SERVICE },
      timestamp: () => `,"ts":"${new Date().toISOString()}"`,
      formatters: { level: (label) => ({ level: label }) },
      messageKey: 'msg',
      redact: ['req.headers.authorization'],
    },
    genReqId: (req) => (typeof req.headers['x-request-id'] === 'string' && req.headers['x-request-id'].length <= 100 ? req.headers['x-request-id'] : randomUUID()),
    logController: new LogController({ requestIdLogLabel: 'request_id' }),
    bodyLimit: 64 * 1024,
  }) as FastifyInstance;
  const { rentals, exports, live } = deps.services(app.log);

  const registry = new Registry();
  registry.setDefaultLabels({ service: SERVICE });
  collectDefaultMetrics({ register: registry });
  const requests = new Counter({ name: 'http_requests_total', help: 'HTTP requests', labelNames: ['method', 'route', 'status'], registers: [registry] });
  const latency = new Histogram({ name: 'http_request_duration_seconds', help: 'HTTP latency', labelNames: ['method', 'route'], registers: [registry] });

  // Metrics must stay readable when the database is down.
  const stats = () => outboxStats(deps.store.pool).catch(() => ({ pending: NaN, oldestAgeSeconds: NaN }));
  new Gauge({ name: 'outbox_pending', help: 'Outbox rows not yet published', registers: [registry], async collect() { this.set((await stats()).pending); } });
  new Gauge({ name: 'outbox_oldest_age_seconds', help: 'Age of the oldest unpublished outbox row', registers: [registry], async collect() { this.set((await stats()).oldestAgeSeconds); } });

  app.addHook('onRequest', async (req, reply) => {
    reply.header('X-Request-Id', req.id);
    (req as unknown as { _t: bigint })._t = process.hrtime.bigint();
  });
  app.addHook('onResponse', async (req, reply) => {
    const route = req.routeOptions.url ?? 'unmatched';
    requests.inc({ method: req.method, route, status: reply.statusCode });
    latency.observe({ method: req.method, route }, Number(process.hrtime.bigint() - (req as unknown as { _t: bigint })._t) / 1e9);
  });

  app.setErrorHandler((err: Error & { statusCode?: number }, req, reply) => {
    if (err instanceof PolicyError) return problem(reply, req, err.status, err.message, undefined, err.code);
    if (err instanceof IncusError) {
      req.log.error({ err }, 'incus call failed');
      return problem(reply, req, 502, 'Platform error', 'The Linux machine platform did not answer as expected. Try again later.');
    }
    const status = err.statusCode && err.statusCode >= 400 ? err.statusCode : 500;
    if (status >= 500) req.log.error({ err }, 'unhandled error');
    return problem(reply, req, status, status >= 500 ? 'Internal Server Error' : err.message);
  });
  app.setNotFoundHandler((req, reply) => problem(reply, req, 404, 'Not Found'));

  app.get('/healthz', async () => ({ status: 'ok' }));
  app.get('/readyz', async (req, reply) => {
    const failed: string[] = [];
    await Promise.all(Object.entries(deps.checks).map(async ([name, check]) => {
      try {
        await check();
      } catch (err) {
        req.log.warn({ err, dependency: name }, 'readiness check failed');
        failed.push(name);
      }
    }));
    return failed.length ? problem(reply, req, 503, 'Not ready', `unavailable: ${failed.join(', ')}`) : { status: 'ready' };
  });
  app.get('/metrics', async (_req, reply) => reply.type(registry.contentType).send(await registry.metrics()));

  const keys: JWTVerifyGetKey = deps.jwks ? createLocalJWKSet(deps.jwks as never) : discoveredKeys(deps.issuer, deps.jwksUrl);
  const actions = new Counter({ name: 'rental_actions_total', help: 'Rental actions by result', labelNames: ['action', 'status'], registers: [registry] });

  app.register(async (api) => {
    api.addHook('onRequest', async (req, reply) => {
      const h = req.headers.authorization;
      if (!h?.startsWith('Bearer ')) return problem(reply, req, 401, 'Unauthorized', 'A bearer token is required');
      try {
        const { payload } = await jwtVerify(h.slice(7), keys, { issuer: deps.issuer, audience: AUDIENCE });
        const scopes = String(payload.scope ?? '').split(' ');
        const client = String(payload.client_id ?? payload.azp ?? payload.sub ?? '');
        if (!scopes.includes(SCOPE)) return problem(reply, req, 403, 'Forbidden', `The token lacks the ${SCOPE} scope`);
        if (!deps.allowedClients.includes(client)) return problem(reply, req, 403, 'Forbidden', 'This client may not call the backend');
        req.log = req.log.child({ client });
      } catch (err) {
        // A bad token is the caller's fault. Keys we cannot get are not: the caller should try again, and an admin should see why.
        if (err instanceof errors.JOSEError && !(err instanceof errors.JWKSTimeout) && err.code !== 'ERR_JOSE_GENERIC') return problem(reply, req, 401, 'Unauthorized', 'The token is not valid');
        req.log.error({ err }, 'the sign-in keys cannot be read');
        return problem(reply, req, 503, 'Not ready', 'The sign-in service does not answer. Try again later.', 'signin_unavailable');
      }
    });
    api.addHook('onResponse', async (req, reply) => {
      if (req.method !== 'GET') actions.inc({ action: `${req.method} ${req.routeOptions.url ?? ''}`, status: reply.statusCode });
    });

    api.get('/v1/images', async () => rentals.images());
    // Locked until the college agrees; then a setting, not before.
    api.get('/v1/capabilities', async () => ({ public_exposure: false, reason: 'Public pages of student machines are not approved yet.' }));

    // Is there room, and is the server slow? What a paid order is worth at the moment is for the core to decide.
    api.get('/v1/capacity', async () => rentals.capacity.room());

    type P = { Params: { id: string } };
    api.put<P>('/v1/rentals/:id', async (req, reply) => reply.status(202).send(await rentals.put(req.params.id, req.body)));
    api.get<P>('/v1/rentals/:id', async (req) => rentals.get(req.params.id));
    api.post<P>('/v1/rentals/:id/suspend', async (req) => rentals.suspend(req.params.id));
    api.post<P>('/v1/rentals/:id/resume', async (req) => rentals.resume(req.params.id));
    // Wakes a sleeping machine. The same as resume.
    api.post<P>('/v1/rentals/:id/start', async (req) => rentals.resume(req.params.id));
    api.post<P>('/v1/rentals/:id/restart', async (req) => rentals.restart(req.params.id));
    api.put<P>('/v1/rentals/:id/ssh-key', async (req) => rentals.setKey(req.params.id, req.body));
    // ?permanent=true: the student wants no copy, so older copies go too.
    api.delete<P & { Querystring: { permanent?: string } }>('/v1/rentals/:id', async (req) => {
      if (req.query.permanent === 'true') await exports?.forget(checkRentalId(req.params.id));
      return rentals.delete(req.params.id);
    });

    const exportView = (x: Export) => ({
      export_id: x.id, state: x.state, message: x.message, created_at: x.created_at,
      ...(x.state === 'ready' ? { bucket: deps.exportsBucket, key: x.object_key, bytes: Number(x.bytes) } : {}),
    });
    const needExports = (): Exports => {
      if (!exports) throw new PolicyError('Exports are not configured on this server', 501, 'exports_off');
      return exports;
    };
    api.post<P>('/v1/rentals/:id/export', async (req, reply) => reply.status(202).send(exportView(await needExports().start(checkRentalId(req.params.id)))));
    api.get<{ Params: { id: string; export: string } }>('/v1/rentals/:id/exports/:export', async (req) =>
      exportView(await needExports().get(checkRentalId(req.params.id), checkId(req.params.export, 'export id'))));

    api.get<P>('/v1/rentals/:id/usage', async (req) => live.get(req.params.id));
    // Running seconds since Monday 00:00, up to this moment; deleted rentals too.
    api.get('/v1/usage/week', async () => live.week());
    // One row per rental with everything after `since`. `until` is the next `since`: nothing is then missed or counted twice.
    api.get<{ Querystring: { since?: string } }>('/v1/usage', async (req) => {
      const since = new Date(req.query.since ?? '');
      if (Number.isNaN(since.getTime())) throw new PolicyError('since must be an ISO time', 400);
      return deps.store.usageSince(since);
    });
  });

  return { app, rentals, exports, metrics: registry };
}
