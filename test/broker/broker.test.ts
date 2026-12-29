/**
 * The real broker, in the version and with the rights of the shared one: we may create nothing and send one event. npm run test:broker
 */
import { execFileSync, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import amqp, { type Channel, type ChannelModel } from 'amqplib';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { AmqpPublisher } from '../../src/outbox.js';

const engine = process.env.CONTAINER_ENGINE ?? (spawnSync('podman', ['--version']).status === 0 ? 'podman' : 'docker');
const IMAGE = 'docker.io/library/rabbitmq:4.4.2-alpine@sha256:8080b109cf21c965a4bc0015e93b1b64c07f435b1586a959990f7de742934b43';
const NAME = 'linux-instances-test-mq';
const PORT = 25679;
const password = randomUUID();
const url = (user: string) => `amqp://${user}:${password}@127.0.0.1:${PORT}/`;
const ctl = (...a: string[]) => execFileSync(engine, ['exec', '-u', 'rabbitmq', NAME, 'rabbitmqctl', '-q', ...a], { encoding: 'utf8' });
const up = () => vi.waitFor(() => { execFileSync(engine, ['exec', '-u', 'rabbitmq', NAME, 'rabbitmq-diagnostics', '-q', 'check_port_connectivity'], { stdio: 'ignore' }); }, { timeout: 90_000, interval: 1000 });

describe('the shared broker', { timeout: 120_000 }, () => {
  let conn: ChannelModel;
  let ch: Channel;
  const got: string[] = [];
  const exchange = async () => {
    await ch.assertExchange('crisper.events', 'topic', { durable: true });
    await ch.assertQueue('core.test', { durable: true });
    await ch.bindQueue('core.test', 'crisper.events', '#');
    // RabbitMQ forgets these with the exchange.
    ctl('set_topic_permissions', 'linux-instances', 'crisper.events', '^rental\\.state_changed$', '^$');
  };
  const operator = async () => {
    conn = await amqp.connect(url('operator'));
    conn.on('error', () => undefined);
    ch = await conn.createChannel();
  };
  const listen = () => ch.consume('core.test', (m) => { got.push(m!.properties.messageId as string); ch.ack(m!); });
  const pub = new AmqpPublisher(url('linux-instances'), false, 50, 400);
  /** What the outbox loop does: ready, then publish; again until it works. */
  const send = (id: string) => expect.poll(async () => await pub.ready().catch(() => false) && pub.publish('rental.state_changed', Buffer.from('{}'), id).then(() => true, () => false), { timeout: 60_000, interval: 50 }).toBe(true);

  beforeAll(async () => {
    spawnSync(engine, ['rm', '-f', NAME]);
    execFileSync(engine, ['run', '-d', '--name', NAME, '--memory', '512m', '--ulimit', 'nofile=4096:4096', '-p', `127.0.0.1:${PORT}:5672`, IMAGE]);
    await up();
    ctl('add_user', 'operator', password);
    ctl('set_permissions', 'operator', '.*', '.*', '.*');
    ctl('add_user', 'linux-instances', password);
    ctl('set_permissions', 'linux-instances', '^$', '^crisper\\.events$', '^$');
    await operator();
  }, 120_000);

  afterAll(async () => {
    await pub.close();
    await conn?.close().catch(() => undefined);
    spawnSync(engine, ['rm', '-f', '-t', '1', NAME]);
  }, 60_000);

  it('exchange missing: says so, waits longer each time, and goes on by itself when it is there', async () => {
    await expect(pub.ready()).rejects.toThrow(/NOT_FOUND/);
    expect(await pub.ready()).toBe(false);
    const pauses: number[] = [];
    for (let i = 0; i < 4; i++) {
      const t = Date.now();
      await expect.poll(() => pub.ready().catch((e: Error) => e.message), { timeout: 5000, interval: 5 }).toMatch(/NOT_FOUND/);
      pauses.push(Date.now() - t);
    }
    expect(pauses[3]).toBeGreaterThan(pauses[0]!);
    expect(pauses[3]).toBeGreaterThan(350);
    await exchange();
    await listen();
    await send('first');
    await expect.poll(() => got).toEqual(['first']);
  });

  it('may create nothing and send nothing else', async () => {
    await expect(new AmqpPublisher(url('linux-instances'), true).ready()).rejects.toThrow(/ACCESS_REFUSED|configure access/);
    const other = new AmqpPublisher(url('linux-instances'));
    await expect(other.publish('token.earned', Buffer.from('{}'), 'forged')).rejects.toThrow();
    await other.close();
    await send('second');
    await expect.poll(() => got).toEqual(['first', 'second']);
  });

  it('exchange made again, connection cut, broker restarted: goes on by itself', async () => {
    await ch.deleteExchange('crisper.events');
    await expect(pub.publish('rental.state_changed', Buffer.from('{}'), 'lost')).rejects.toThrow();
    await exchange();
    await send('third');
    ctl('close_all_user_connections', 'linux-instances', 'test');
    await send('fourth');
    execFileSync(engine, ['restart', '-t', '10', NAME], { stdio: 'ignore' });
    await up();
    await operator();
    await listen();
    await send('fifth');
    await expect.poll(() => got.slice(2)).toEqual(['third', 'fourth', 'fifth']);
    expect(ctl('list_connections', 'user').split('\n').filter((l) => l.trim() === 'linux-instances')).toHaveLength(1);
  });

  it('on a development broker it makes the exchange itself', async () => {
    await ch.deleteExchange('crisper.events');
    const dev = new AmqpPublisher(url('operator'), true);
    expect(await dev.ready()).toBe(true);
    await dev.close();
    await ch.checkExchange('crisper.events');
  });
});
