import amqp, { type ChannelModel, type ConfirmChannel } from 'amqplib';
import type { Pool } from 'pg';

/** Publishes one message and resolves only after the broker confirmed it. */
export type Publish = (routingKey: string, body: Buffer, messageId: string) => Promise<void>;

/**
 * One relay pass: lock a batch of unsent rows (SKIP LOCKED, so several relays can run side by side), publish them in order, and mark
 * a row sent only after its confirm. A failure stops the pass; the rest is retried next time (at-least-once).
 */
export async function relayOnce(pool: Pool, publish: Publish, batch = 100): Promise<number> {
  const c = await pool.connect();
  try {
    await c.query('BEGIN');
    const { rows } = await c.query<{ n: string; id: string; type: string; payload: unknown }>(
      'SELECT n, id, type, payload FROM outbox WHERE sent_at IS NULL ORDER BY n LIMIT $1 FOR UPDATE SKIP LOCKED', [batch]);
    const done: string[] = [];
    try {
      for (const row of rows) {
        await publish(row.type, Buffer.from(JSON.stringify(row.payload)), row.id);
        done.push(row.n);
      }
    } finally {
      if (done.length) await c.query('UPDATE outbox SET sent_at = now() WHERE n = ANY($1::bigint[])', [done]);
      await c.query('COMMIT');
    }
    return done.length;
  } catch (e) {
    await c.query('ROLLBACK').catch(() => undefined);
    throw e;
  } finally {
    c.release();
  }
}

export async function outboxStats(pool: Pool): Promise<{ pending: number; oldestAgeSeconds: number }> {
  const { rows } = await pool.query<{ pending: string; age: string | null }>(
    'SELECT count(*) AS pending, EXTRACT(EPOCH FROM now() - min(created_at)) AS age FROM outbox WHERE sent_at IS NULL');
  return { pending: Number(rows[0]!.pending), oldestAgeSeconds: Number(rows[0]!.age ?? 0) };
}

const EXCHANGE = process.env.AMQP_EXCHANGE ?? 'crisper.events';

/**
 * Publisher with confirms and persistent messages. It creates nothing on the shared broker, it only looks whether the exchange is there
 * (an app that may create exchanges or queues there could forge events of others). After a failure it waits 5 s, then twice as long each time, up to a minute.
 */
export class AmqpPublisher {
  private conn: ChannelModel | undefined;
  private ch: ConfirmChannel | undefined;
  private pauseMs = 0;
  private notBefore = 0;
  /** declare: make the exchange ourselves, on a development broker only. */
  constructor(private readonly url: string, private readonly declare = false, private readonly firstPauseMs = 5000, private readonly maxPauseMs = 60_000) {}

  /** False during the pause after a failure. Connects, so that a missing exchange shows at the start and not with the first event. */
  async ready(): Promise<boolean> {
    if (Date.now() < this.notBefore) return false;
    try {
      await this.channel();
      return true;
    } catch (e) {
      await this.failed();
      throw e;
    }
  }

  publish: Publish = async (routingKey, body, messageId) => {
    try {
      const ch = await this.channel();
      await new Promise<void>((resolve, reject) => {
        ch.publish(EXCHANGE, routingKey, body, { persistent: true, contentType: 'application/json', messageId }, (err) => (err ? reject(err) : resolve()));
      });
      this.pauseMs = 0;
    } catch (e) {
      await this.failed();
      throw e;
    }
  };

  private async failed(): Promise<void> {
    this.pauseMs = Math.min(this.pauseMs * 2 || this.firstPauseMs, this.maxPauseMs);
    this.notBefore = Date.now() + this.pauseMs;
    await this.close();
  }

  private async channel(): Promise<ConfirmChannel> {
    if (this.ch) return this.ch;
    const conn = await amqp.connect(this.url, { timeout: 10_000 });
    this.conn = conn;
    // Closed by the broker: the next pass connects again.
    const gone = (): void => { if (this.conn === conn) void this.close(); };
    conn.on('error', gone).on('close', gone);
    const ch = await conn.createConfirmChannel();
    ch.on('error', () => undefined).on('close', gone);
    if (this.declare) await ch.assertExchange(EXCHANGE, 'topic', { durable: true });
    else await ch.checkExchange(EXCHANGE);
    this.ch = ch;
    return ch;
  }

  async close(): Promise<void> {
    const conn = this.conn;
    this.conn = undefined;
    this.ch = undefined;
    await conn?.close().catch(() => undefined);
  }
}
