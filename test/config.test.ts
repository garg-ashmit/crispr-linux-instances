import { describe, expect, it } from 'vitest';
import { loadConfig } from '../src/config.js';

const good = {
  ENV_NAME: 'production', OIDC_ISSUER: 'https://one.example', DATABASE_URL: 'postgres://app:x@10.0.0.2/db', TLS_CERT_FILE: '/c', TLS_KEY_FILE: '/k',
  BASTION_INSTANCE: 'bastion', IMAGES: '{"debian-12":{"alias":"crisper/debian-12"}}',
};

describe('settings', () => {
  it('disk speed has a limit unless it is switched off on purpose', () => {
    expect(loadConfig(good)).toMatchObject({ diskRead: '40MB', diskWrite: '20MB', abuse: { packetsPerSecond: 40 } });
    expect(loadConfig({ ...good, DISK_READ_LIMIT: '300iops', DISK_WRITE_LIMIT: 'none' })).toMatchObject({ diskRead: '300iops', diskWrite: undefined });
    for (const v of ['50', '0MB', '50MB,300iops', 'fast']) expect(() => loadConfig({ ...good, DISK_WRITE_LIMIT: v })).toThrow('DISK_WRITE_LIMIT');
  });

  it('sleep after 30 minutes unless set, and a bucket of our own', () => {
    expect(loadConfig(good).idleMinutes).toBe(30);
    expect(loadConfig({ ...good, IDLE_MINUTES: '0' }).idleMinutes).toBe(0);
    const s3 = { ...good, S3_ENDPOINT: 'https://files.example', S3_ACCESS_KEY: 'a', S3_SECRET_KEY: 'b' };
    expect(loadConfig(s3).exports?.bucket).toBe('exports-linux');
    expect(loadConfig({ ...s3, S3_BUCKET: 'other' }).exports?.bucket).toBe('other');
  });

  it('offers only systems we know how to prepare', () => {
    expect(() => loadConfig({ ...good, IMAGES: '{"windows":{"alias":"x"}}' })).toThrow('unknown system windows');
  });

  it('a complete production file is accepted; exports and events may be off', () => {
    expect(loadConfig(good)).toMatchObject({ envName: 'production', exports: undefined, amqpUrl: undefined, amqpDeclare: false, allowVms: false, capacity: { maxMachines: 15 } });
  });

  it.each([
    [{ OIDC_ISSUER: 'http://mock:8180/crisper' }, 'OIDC_ISSUER'], [{ OIDC_JWKS: '{"keys":[]}' }, 'OIDC_JWKS'], [{ TLS_CERT_FILE: '' }, 'TLS_CERT_FILE'],
    [{ BASTION_INSTANCE: '' }, 'BASTION_INSTANCE'], [{ DATABASE_URL: 'postgres://app:dev@db/x' }, 'development password'],
    [{ AMQP_URL: 'amqp://guest:guest@mq/' }, 'development password'], [{ IMAGES: '' }, 'IMAGES'], [{ AMQP_DECLARE: 'true' }, 'AMQP_DECLARE'],
  ])('outside development %o is refused', (over, what) => {
    expect(() => loadConfig({ ...good, ...over })).toThrow(what);
    expect(() => loadConfig({ ...good, ...over, ENV_NAME: '' })).toThrow(what); // a forgotten setting is not "dev"
    expect(() => loadConfig({ ...good, ...over, ENV_NAME: 'dev' })).not.toThrow();
  });
});
