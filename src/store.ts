import { randomUUID } from 'node:crypto';
import pg from 'pg';
import type { RentalState } from './rentals.js';

export interface RentalRow {
  rental_id: string;
  owner_sub: string;
  state: RentalState;
  reason: string;
  address: string | null;
  deleting_at: Date | null;
  /** Last sign of use. null: none seen yet. */
  active_at: Date | null;
  created_at: Date;
  updated_at: Date;
}

export interface Export {
  id: string;
  rental_id: string;
  owner_sub: string;
  state: 'running' | 'ready' | 'failed';
  message: string;
  object_key: string;
  bytes: string | null;
  created_at: Date;
}

/** What one machine shows at sampling time. Counters are cumulative since its last start. */
export interface Reading {
  rentalId: string;
  ownerSub: string;
  storageBytes: number;
  /** undefined: not running. */
  running: { boot: string; startedAt: Date; cpuNs: number; memoryBytes: number; txBytes: number; txPackets: number; rxPackets: number } | undefined;
}

export interface UsageRow {
  rental_id: string;
  owner_sub: string;
  seconds_running: number;
  cpu_seconds: number;
  memory_byte_seconds: number;
  storage_bytes: number;
  egress_bytes: number;
}

export interface Week {
  week_start: Date;
  until: Date;
  items: { rental_id: string; owner_sub: string; seconds_running: number }[];
}

export interface Activity {
  rental_id: string;
  seconds: number;
  cpu: number;
  egressBytes: number;
  txPackets: number;
  rxPackets: number;
}

const RENTAL_COLUMNS = 'rental_id, owner_sub, state, reason, host(address) AS address, deleting_at, active_at, created_at, updated_at';
const EXPORT_COLUMNS = 'id, rental_id, owner_sub, state, message, object_key, bytes, created_at';
/** Advisory lock keys. Usage writes and reads share one, so a sample never appears behind a cursor the core already passed. */
const USAGE_LOCK = 7101;
const LEADER_LOCK = 7102;
const ADDRESS_LOCK = 7103;
/** A restart shorter than this counts as running time: otherwise rebooting just before each sample would be free. */
const REBOOT_MS = 600_000;
/** Free and paid hours are given per calendar week of the college. */
const WEEK_ZONE = 'Asia/Kolkata';

/** Since when a running machine has not been counted. `counted`: it ran at the last sample. */
const uncountedSince = (last: number, started: number, counted: boolean): number => (counted && started - last < REBOOT_MS ? last : Math.max(last, started));

/** The "linux_instances" database: rental states and addresses, events, usage and exports. */
export class Store {
  readonly pool: pg.Pool;

  constructor(databaseUrl: string, onError: (e: Error) => void = () => undefined) {
    this.pool = new pg.Pool({ connectionString: databaseUrl, max: 10, connectionTimeoutMillis: 5000 });
    this.pool.on('error', onError);
  }

  async close(): Promise<void> {
    await this.pool.end();
  }

  async ping(): Promise<void> {
    await this.pool.query('SELECT 1');
  }

  private async tx<T>(fn: (c: pg.PoolClient) => Promise<T>): Promise<T> {
    const c = await this.pool.connect();
    try {
      await c.query('BEGIN');
      const out = await fn(c);
      await c.query('COMMIT');
      return out;
    } catch (e) {
      await c.query('ROLLBACK').catch(() => undefined);
      throw e;
    } finally {
      c.release();
    }
  }

  // --- rentals and events

  async rental(id: string): Promise<RentalRow | undefined> {
    return (await this.pool.query<RentalRow>(`SELECT ${RENTAL_COLUMNS} FROM rentals WHERE rental_id = $1`, [id])).rows[0];
  }

  async openRentals(): Promise<RentalRow[]> {
    return (await this.pool.query<RentalRow>(`SELECT ${RENTAL_COLUMNS} FROM rentals WHERE state <> 'deleted'`)).rows;
  }

  /**
   * Stores the state and, when it changed, queues rental.state_changed in the same transaction. 'deleted' is final. true: changed.
   */
  announce(rentalId: string, ownerSub: string, state: RentalState, reason: string): Promise<boolean> {
    return this.tx(async (c) => {
      const { rowCount } = await c.query(
        `INSERT INTO rentals AS r (rental_id, owner_sub, state, reason) VALUES ($1, $2, $3, $4)
         ON CONFLICT (rental_id) DO UPDATE SET state = $3, reason = $4, updated_at = now(), address = CASE WHEN $3 = 'deleted' THEN NULL ELSE r.address END
         WHERE r.state <> 'deleted' AND r.state <> $3`,
        [rentalId, ownerSub, state, reason]);
      if (!rowCount) return false;
      const id = randomUUID();
      const event = {
        id, type: 'rental.state_changed', version: 1, occurred_at: new Date().toISOString(), producer: 'linux-instances',
        data: { rental_id: rentalId, backend: 'linux-instances', state, reason, owner_sub: ownerSub },
      };
      await c.query('INSERT INTO outbox (id, type, payload) VALUES ($1, $2, $3)', [id, event.type, JSON.stringify(event)]);
      return true;
    });
  }

  /**
   * The rental's address, given out on first use. `inUse`: what other machines really have, which a restored older database does not know.
   * `free` lists candidates in order. undefined: all taken.
   */
  address(rentalId: string, inUse: Set<string>, free: (taken: Set<string>) => string | undefined): Promise<string | undefined> {
    return this.tx(async (c) => {
      await c.query('SELECT pg_advisory_xact_lock($1)', [ADDRESS_LOCK]);
      const own = (await c.query<{ address: string | null }>('SELECT host(address) AS address FROM rentals WHERE rental_id = $1', [rentalId])).rows[0];
      if (own?.address && !inUse.has(own.address)) return own.address;
      const { rows } = await c.query<{ address: string }>('SELECT host(address) AS address FROM rentals WHERE address IS NOT NULL');
      const next = free(new Set([...rows.map((r) => r.address), ...inUse]));
      if (next) await c.query('UPDATE rentals SET address = $2, updated_at = now() WHERE rental_id = $1', [rentalId, next]);
      return next;
    });
  }

  async markDeleting(rentalId: string): Promise<void> {
    await this.pool.query(`UPDATE rentals SET deleting_at = coalesce(deleting_at, now()), updated_at = now() WHERE rental_id = $1 AND state <> 'deleted'`, [rentalId]);
  }

  /** Used just now. */
  async touch(rentalIds: string[]): Promise<void> {
    if (rentalIds.length) await this.pool.query('UPDATE rentals SET active_at = now() WHERE rental_id = ANY($1)', [rentalIds]);
  }

  // --- exports

  /** The running export of a rental if there is one (repeating the call is safe), else a new one. */
  async startExport(rentalId: string, ownerSub: string, objectKey: string): Promise<Export> {
    const { rows } = await this.pool.query<Export>(
      `INSERT INTO exports (id, rental_id, owner_sub, state, message, object_key) VALUES ($1, $2, $3, 'running', 'The export is being prepared.', $4)
       ON CONFLICT (rental_id) WHERE state = 'running' DO UPDATE SET updated_at = now() RETURNING ${EXPORT_COLUMNS}`,
      [randomUUID(), rentalId, ownerSub, objectKey]);
    return rows[0]!;
  }

  async export(rentalId: string, id: string): Promise<Export | undefined> {
    return (await this.pool.query<Export>(`SELECT ${EXPORT_COLUMNS} FROM exports WHERE rental_id = $1 AND id = $2`, [rentalId, id])).rows[0];
  }

  /** For a restore: the rental it came from may be gone. */
  async exportById(id: string): Promise<Export | undefined> {
    return (await this.pool.query<Export>(`SELECT ${EXPORT_COLUMNS} FROM exports WHERE id = $1`, [id])).rows[0];
  }

  async nextExport(): Promise<Export | undefined> {
    return (await this.pool.query<Export>(`SELECT ${EXPORT_COLUMNS} FROM exports WHERE state = 'running' ORDER BY created_at LIMIT 1`)).rows[0];
  }

  /** false: it was cancelled meanwhile. */
  async finishExport(id: string, state: 'ready' | 'failed', message: string, bytes?: number): Promise<boolean> {
    return !!(await this.pool.query(`UPDATE exports SET state = $2, message = $3, bytes = $4, updated_at = now() WHERE id = $1 AND state = 'running'`, [id, state, message, bytes ?? null])).rowCount;
  }

  async cancelExports(rentalId: string, message: string): Promise<void> {
    await this.pool.query(`UPDATE exports SET state = 'failed', message = $2, updated_at = now() WHERE rental_id = $1 AND state = 'running'`, [rentalId, message]);
  }

  async oldExports(days: number): Promise<Export[]> {
    return (await this.pool.query<Export>(`SELECT ${EXPORT_COLUMNS} FROM exports WHERE state <> 'running' AND updated_at < now() - make_interval(days => $1)`, [days])).rows;
  }

  /** The next expiry pass removes every copy of this rental, whatever its age. */
  async dropExports(rentalId: string): Promise<void> {
    await this.pool.query(`UPDATE exports SET state = 'failed', message = 'The copy was deleted.', updated_at = '-infinity' WHERE rental_id = $1`, [rentalId]);
  }

  async removeExport(id: string): Promise<void> {
    await this.pool.query('DELETE FROM exports WHERE id = $1', [id]);
  }

  // --- usage

  addUsage(readings: Reading[]): Promise<void> {
    if (!readings.length) return Promise.resolve();
    return this.tx(async (c) => {
      await c.query('SELECT pg_advisory_xact_lock($1)', [USAGE_LOCK]);
      // Whole milliseconds, rounded up: `until` below is rounded down, so a sample is never on both sides of a cursor.
      const end = (await c.query<{ t: Date }>(`SELECT date_trunc('milliseconds', clock_timestamp()) + interval '1 millisecond' AS t`)).rows[0]!.t;
      for (const r of readings) {
        let seconds = 0;
        let cpu = 0;
        let tx = 0;
        let txp = 0;
        let rxp = 0;
        const now = r.running;
        if (now) {
          const last = (await c.query<{ t: Date }>('SELECT period_end AS t FROM usage_samples WHERE rental_id = $1 ORDER BY period_end DESC LIMIT 1', [r.rentalId])).rows[0]?.t.getTime() ?? 0;
          const prev = (await c.query<{ boot: string; cpu_ns: string; tx_bytes: string; tx_packets: string; rx_packets: string }>(
            'SELECT boot, cpu_ns, tx_bytes, tx_packets, rx_packets FROM usage_counters WHERE rental_id = $1', [r.rentalId])).rows[0];
          const started = now.startedAt.getTime();
          seconds = Math.max(0, end.getTime() - (prev?.boot === now.boot ? last : uncountedSince(last, started, !!prev))) / 1000;
          // Another boot, or a counter that went down: everything it shows is new.
          const delta = (value: number, before: string | undefined): number => {
            const b = prev?.boot === now.boot ? Number(before ?? 0) : 0;
            return value >= b ? value - b : value;
          };
          cpu = delta(now.cpuNs, prev?.cpu_ns) / 1e9;
          tx = delta(now.txBytes, prev?.tx_bytes);
          txp = delta(now.txPackets, prev?.tx_packets);
          rxp = delta(now.rxPackets, prev?.rx_packets);
          await c.query(
            `INSERT INTO usage_counters (rental_id, boot, cpu_ns, tx_bytes, tx_packets, rx_packets) VALUES ($1, $2, $3, $4, $5, $6)
             ON CONFLICT (rental_id) DO UPDATE SET boot = $2, cpu_ns = $3, tx_bytes = $4, tx_packets = $5, rx_packets = $6, updated_at = now()`,
            [r.rentalId, now.boot, now.cpuNs, now.txBytes, now.txPackets, now.rxPackets]);
        } else {
          await c.query('DELETE FROM usage_counters WHERE rental_id = $1', [r.rentalId]);
        }
        await c.query(
          `INSERT INTO usage_samples (rental_id, owner_sub, period_end, seconds_running, cpu_seconds, memory_byte_seconds, storage_bytes, egress_bytes, tx_packets, rx_packets)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
          [r.rentalId, r.ownerSub, end, seconds, cpu, (now?.memoryBytes ?? 0) * seconds, r.storageBytes, tx, txp, rxp]);
      }
    });
  }

  /** Totals per rental strictly after `since`. `until` is the cursor for the next call. */
  usageSince(since: Date): Promise<{ until: Date; items: UsageRow[] }> {
    return this.tx(async (c) => {
      await c.query('SELECT pg_advisory_xact_lock($1)', [USAGE_LOCK]);
      const until = (await c.query<{ t: Date }>(`SELECT date_trunc('milliseconds', clock_timestamp()) AS t`)).rows[0]!.t;
      const { rows } = await c.query<Record<keyof UsageRow, string>>(
        `SELECT rental_id, owner_sub, sum(seconds_running) AS seconds_running, sum(cpu_seconds) AS cpu_seconds, sum(memory_byte_seconds) AS memory_byte_seconds,
                (array_agg(storage_bytes ORDER BY period_end DESC))[1] AS storage_bytes, sum(egress_bytes) AS egress_bytes
         FROM usage_samples WHERE period_end > $1 AND period_end <= $2 GROUP BY rental_id, owner_sub ORDER BY rental_id`,
        [since, until]);
      const items = rows.map((r) => ({
        rental_id: r.rental_id, owner_sub: r.owner_sub, seconds_running: Math.round(Number(r.seconds_running)), cpu_seconds: Number(r.cpu_seconds),
        memory_byte_seconds: Math.round(Number(r.memory_byte_seconds)), storage_bytes: Number(r.storage_bytes), egress_bytes: Number(r.egress_bytes),
      }));
      return { until, items };
    });
  }

  /**
   * Running seconds of the calendar week (from Monday 00:00), deleted rentals too. `running`: what runs now, so the time since the last
   * sample counts as well. A sample across midnight is split: its running time ends where the sample ends.
   */
  async week(running: { rentalId: string; ownerSub: string; startedAt: Date }[], rentalId?: string): Promise<Week> {
    const { start, now } = (await this.pool.query<{ start: Date; now: Date }>(`SELECT date_trunc('week', now() AT TIME ZONE $1) AT TIME ZONE $1 AS start, now() AS now`, [WEEK_ZONE])).rows[0]!;
    const [samples, last] = await Promise.all([
      this.pool.query<{ rental_id: string; owner_sub: string; seconds: string }>(
        `SELECT rental_id, owner_sub, sum(least(seconds_running, extract(epoch FROM period_end - $1::timestamptz))) AS seconds
         FROM usage_samples WHERE period_end > $1 AND period_end <= $2 AND ($3::uuid IS NULL OR rental_id = $3) GROUP BY rental_id, owner_sub`, [start, now, rentalId ?? null]),
      this.pool.query<{ rental_id: string; t: Date; counted: boolean }>(
        `SELECT s.rental_id, max(s.period_end) AS t, EXISTS (SELECT FROM usage_counters c WHERE c.rental_id = s.rental_id) AS counted
         FROM usage_samples s WHERE s.rental_id = ANY($1) AND s.period_end <= $2 GROUP BY s.rental_id`, [running.map((r) => r.rentalId), now]),
    ]);
    const items = new Map(samples.rows.map((r) => [r.rental_id, { rental_id: r.rental_id, owner_sub: r.owner_sub, seconds_running: Number(r.seconds) }]));
    for (const r of running) {
      const l = last.rows.find((x) => x.rental_id === r.rentalId);
      const item = items.get(r.rentalId) ?? { rental_id: r.rentalId, owner_sub: r.ownerSub, seconds_running: 0 };
      item.seconds_running += Math.max(0, now.getTime() - Math.max(start.getTime(), uncountedSince(l?.t.getTime() ?? 0, r.startedAt.getTime(), !!l?.counted))) / 1000;
      items.set(r.rentalId, item);
    }
    return { week_start: start, until: now, items: [...items.values()].map((i) => ({ ...i, seconds_running: Math.round(i.seconds_running) })).sort((a, b) => a.rental_id.localeCompare(b.rental_id)) };
  }

  /** What each rental did in the last hours (ignoring samples before each rental's last start or allow time, if given), for abuse detection. */
  async activity(hours: number, sinceByRental?: Map<string, Date>, nowMs = Date.now()): Promise<Activity[]> {
    const windowStart = new Date(nowMs - hours * 3600_000);
    const ids: string[] = [];
    const cutoffs: Date[] = [];
    if (sinceByRental) {
      for (const [id, dt] of sinceByRental) {
        if (!Number.isNaN(dt.getTime()) && dt.getTime() > windowStart.getTime()) {
          ids.push(id);
          cutoffs.push(dt);
        }
      }
    }
    const { rows } = await this.pool.query<Record<string, string>>(
      `SELECT u.rental_id, sum(u.seconds_running) AS seconds, sum(u.cpu_seconds) AS cpu, sum(u.egress_bytes) AS egress, sum(u.tx_packets) AS txp, sum(u.rx_packets) AS rxp
       FROM usage_samples u
       LEFT JOIN unnest($2::uuid[], $3::timestamptz[]) AS c(rental_id, cutoff) ON c.rental_id = u.rental_id
       WHERE u.period_end > GREATEST($1::timestamptz, COALESCE(c.cutoff, $1::timestamptz))
       GROUP BY u.rental_id`,
      [windowStart, ids, cutoffs],
    );
    return rows.map((r) => ({ rental_id: r.rental_id!, seconds: Number(r.seconds), cpu: Number(r.cpu), egressBytes: Number(r.egress), txPackets: Number(r.txp), rxPackets: Number(r.rxp) }));
  }

  // --- housekeeping. Rentals are kept: a deleted rental_id must never come back.

  async purge(o: { outboxDays: number; usageDays: number }): Promise<void> {
    await this.pool.query('DELETE FROM outbox WHERE sent_at < now() - make_interval(days => $1)', [o.outboxDays]);
    await this.pool.query('DELETE FROM usage_samples WHERE period_end < now() - make_interval(days => $1)', [o.usageDays]);
  }
}

/**
 * Decides which copy of the service runs the background loops: the one holding a session advisory lock on a connection of its own.
 * Needs a direct connection; a pooler in transaction mode would lose the lock.
 */
export class Leader {
  private client: pg.Client | undefined;
  private checking: Promise<boolean> | undefined;

  constructor(private readonly url: string, private readonly onError: (e: Error) => void = () => undefined) {}

  /** true while this copy holds the lock. Tries to take it otherwise. */
  hold(): Promise<boolean> {
    this.checking ??= this.check().finally(() => { this.checking = undefined; });
    return this.checking;
  }

  private async check(): Promise<boolean> {
    if (this.client) {
      try {
        await this.client.query('SELECT 1');
        return true;
      } catch {
        await this.release();
      }
    }
    const c = new pg.Client({ connectionString: this.url, keepAlive: true, connectionTimeoutMillis: 5000, query_timeout: 10_000 });
    c.on('error', this.onError);
    try {
      await c.connect();
      const { rows } = await c.query<{ ok: boolean }>('SELECT pg_try_advisory_lock($1) AS ok', [LEADER_LOCK]);
      if (rows[0]!.ok) {
        this.client = c;
        return true;
      }
    } catch (e) {
      await c.end().catch(() => undefined);
      throw e;
    }
    await c.end();
    return false;
  }

  async release(): Promise<void> {
    const c = this.client;
    this.client = undefined;
    await c?.end().catch(() => undefined);
  }
}
