import { generateKeyPairSync, randomUUID } from 'node:crypto';
import pg from 'pg';
import { migrate } from '../src/migrate.js';
import { Store } from '../src/store.js';
import { SignJWT, exportJWK, generateKeyPair } from 'jose';

/** A real ed25519 public key in OpenSSH format. */
export function sshKey(comment = 'student@laptop'): string {
  const { publicKey } = generateKeyPairSync('ed25519');
  return wireKey('ssh-ed25519', publicKey.export({ format: 'der', type: 'spki' }).subarray(-32), comment);
}

export function rsaKey(bits: number): string {
  const n = Buffer.from(generateKeyPairSync('rsa', { modulusLength: bits }).publicKey.export({ format: 'jwk' }).n as string, 'base64url');
  return wireKey('ssh-rsa', [Buffer.from([1, 0, 1]), Buffer.concat([Buffer.from([0]), n])]);
}

function wireKey(type: string, fields: Buffer | Buffer[], comment = 'k'): string {
  const parts = [Buffer.from(type), ...[fields].flat()].flatMap((b) => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(b.length);
    return [len, b];
  });
  return `${type} ${Buffer.concat(parts).toString('base64')} ${comment}`;
}

export const PG_URL = process.env.TEST_PG_URL ?? 'postgres://postgres:test@127.0.0.1:54341/postgres';

/** A fresh, migrated database, so test files never share state. Start PostgreSQL with dev/test-pg.sh. */
export async function freshStore(): Promise<{ store: Store; url: string; drop: () => Promise<void> }> {
  const name = `t_${randomUUID().replaceAll('-', '')}`;
  const admin = async (sql: string) => {
    const c = new pg.Client({ connectionString: PG_URL });
    await c.connect();
    await c.query(sql);
    await c.end();
  };
  await admin(`CREATE DATABASE ${name}`);
  const url = PG_URL.replace(/\/[^/]+$/, `/${name}`);
  await migrate(url, true);
  const store = new Store(url);
  return { store, url, drop: async () => { await store.close(); await admin(`DROP DATABASE ${name} WITH (FORCE)`); } };
}

export const ISSUER = 'http://localhost:8180/crisper';

export async function issuerKeys() {
  const { privateKey, publicKey } = await generateKeyPair('ES256');
  const jwk = { ...(await exportJWK(publicKey)), kid: 'k1', alg: 'ES256', use: 'sig' };
  const token = (claims: Record<string, unknown> = {}, aud = 'urn:crisper:rental') =>
    new SignJWT({ scope: 'rental:backend', client_id: 'rental-service', ...claims })
      .setProtectedHeader({ alg: 'ES256', kid: 'k1' })
      .setIssuer(ISSUER)
      .setAudience(aud)
      .setSubject('rental-service')
      .setIssuedAt()
      .setExpirationTime('5m')
      .sign(privateKey);
  return { jwks: { keys: [jwk] }, token };
}

export const plan = (over: Record<string, unknown> = {}) => ({
  cpu_millicores: 500, memory_mib: 1024, storage_gib: 10, max_processes: 512, egress_mbps: 10, ...over,
});

export const newOwner = (): string => randomUUID();
export const newRental = (): string => randomUUID();
