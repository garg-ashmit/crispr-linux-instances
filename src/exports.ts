import { DeleteObjectCommand, S3Client } from '@aws-sdk/client-s3';
import { Upload } from '@aws-sdk/lib-storage';
import { randomUUID } from 'node:crypto';
import { type Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { FastifyBaseLogger } from 'fastify';
import type { ExportSettings } from './config.js';
import type { Incus } from './incus/client.js';
import { KEY, instanceName } from './incus/policy.js';
import { Conflict, NotFound, type Rentals } from './rentals.js';
import type { Export, Store } from './store.js';

/** Archives are kept this long. */
export const EXPORT_DAYS = 7;

export interface ObjectStore {
  put(key: string, body: Readable): Promise<void>;
  delete(key: string): Promise<void>;
}

export class S3Store implements ObjectStore {
  private readonly s3: S3Client;
  constructor(private readonly e: ExportSettings) {
    this.s3 = new S3Client({
      endpoint: e.endpoint, region: e.region, forcePathStyle: e.forcePathStyle, credentials: { accessKeyId: e.accessKey, secretAccessKey: e.secretKey },
      // Garage does not implement the SDK's newer default checksums.
      requestChecksumCalculation: 'WHEN_REQUIRED', responseChecksumValidation: 'WHEN_REQUIRED',
    });
  }
  async put(key: string, body: Readable): Promise<void> {
    // 32 MiB parts: 10,000 parts cover the largest plan. A failed upload is aborted by the library.
    await new Upload({ client: this.s3, params: { Bucket: this.e.bucket, Key: key, Body: body, ContentType: 'application/gzip' }, partSize: 32 * 1024 * 1024, queueSize: 2 }).done();
  }
  async delete(key: string): Promise<void> {
    await this.s3.send(new DeleteObjectCommand({ Bucket: this.e.bucket, Key: key }));
  }
}

/**
 * Data exports: an Incus backup of the machine (without snapshots), streamed to the exports bucket. One at a time, because Incus first
 * writes the archive to the host's disk. A running export that a restart interrupted starts again from the beginning.
 */
export class Exports {
  private active: { rentalId: string; stop: AbortController; done: Promise<void> } | undefined;

  constructor(
    private readonly incus: Incus, private readonly store: Store, private readonly rentals: Rentals, private readonly objects: ObjectStore,
    private readonly envName: string, private readonly log: FastifyBaseLogger,
  ) {}

  async start(rentalId: string): Promise<Export> {
    const inst = await this.rentals.mustFind(rentalId);
    if ((await this.store.rental(rentalId))?.deleting_at) throw new Conflict('This rental is being deleted.', 'deleted');
    const ownerSub = inst.config[KEY.ownerSub]!;
    await this.rentals.ensureProject(ownerSub);
    const x = await this.store.startExport(rentalId, ownerSub, `${this.envName}/linux-instances/${rentalId}/${randomUUID()}.tar.gz`);
    this.log.info({ rental_id: rentalId, sub: ownerSub, action: 'export', export_id: x.id }, 'export requested');
    return x;
  }

  /** Also answers after the rental was deleted, as long as the archive exists. */
  async get(rentalId: string, id: string): Promise<Export> {
    const x = await this.store.export(rentalId, id);
    if (!x) throw new NotFound('export');
    return x;
  }

  async cancel(rentalId: string): Promise<void> {
    await this.store.cancelExports(rentalId, 'The machine was deleted before the export was ready.');
    if (this.active?.rentalId !== rentalId) return;
    this.active.stop.abort();
    await this.active.done;
  }

  /** Works off the queue. */
  async step(): Promise<void> {
    for (let x = await this.store.nextExport(); x; x = await this.store.nextExport()) {
      const stop = new AbortController();
      const work = this.run(x, stop.signal);
      this.active = { rentalId: x.rental_id, stop, done: work.catch(() => undefined) };
      try {
        await work;
      } catch (err) {
        // false: cancelled on purpose, or the process is shutting down.
        if (await this.store.finishExport(x.id, 'failed', 'The export failed. Try again.')) throw err;
      } finally {
        this.active = undefined;
      }
    }
  }

  private async run(x: Export, signal: AbortSignal): Promise<void> {
    const inst = await this.incus.findInstance(instanceName(x.rental_id));
    if (!inst) throw new Error('the machine is gone');
    const backup = `export-${x.id}`;
    await this.incus.deleteBackup(inst.project, inst.name, backup);
    try {
      // Incus removes the archive itself if this process never gets to it.
      await this.incus.createBackup(inst.project, inst.name, backup, new Date(Date.now() + 24 * 3_600_000), signal);
      let bytes = 0;
      const counted = new Transform({ transform(chunk: Buffer, _enc, cb) { bytes += chunk.length; cb(null, chunk); } });
      // A source that breaks off half way destroys `counted`, so the upload fails instead of storing a truncated archive.
      const feed = pipeline(await this.incus.readBackup(inst.project, inst.name, backup, signal), counted);
      await Promise.all([feed, this.objects.put(x.object_key, counted).catch((e: unknown) => { counted.destroy(); throw e; })]);
      if (!await this.store.finishExport(x.id, 'ready', 'The export is ready.', bytes)) await this.objects.delete(x.object_key);
      this.log.info({ rental_id: x.rental_id, sub: x.owner_sub, export_id: x.id, bytes }, 'export finished');
    } finally {
      await this.incus.deleteBackup(inst.project, inst.name, backup).catch((err: unknown) => this.log.warn({ err, export_id: x.id }, 'export backup not removed; incus expires it'));
    }
  }

  /** Deletes archives after their time. The row goes last, so a failed delete is tried again. */
  async expire(): Promise<void> {
    for (const x of await this.store.oldExports(EXPORT_DAYS)) {
      await this.objects.delete(x.object_key);
      await this.store.removeExport(x.id);
    }
  }
}
