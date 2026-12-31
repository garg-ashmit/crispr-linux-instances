import { DeleteObjectCommand, GetObjectCommand, S3Client } from '@aws-sdk/client-s3';
import { Upload } from '@aws-sdk/lib-storage';
import { randomUUID } from 'node:crypto';
import { type Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { FastifyBaseLogger } from 'fastify';
import type { ExportSettings } from './config.js';
import { COPY_ERRORS, COPY_LIMIT, COPY_PATH, COPY_SCRIPT, COPY_WARN, READY_SCRIPT, RESTORE_ERRORS, RESTORE_PATH, RESTORE_SCRIPT } from './copy.js';
import type { Incus, Instance } from './incus/client.js';
import { KEY, PolicyError, instanceName } from './incus/policy.js';
import { Conflict, NotFound, type Rentals } from './rentals.js';
import type { Export, Store } from './store.js';

/** Archives are kept this long. */
export const EXPORT_DAYS = 7;

export interface ObjectStore {
  put(key: string, body: Readable): Promise<void>;
  get(key: string): Promise<Readable>;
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
    // 32 MiB parts: only two of them are in memory at a time. A failed upload is aborted by the library.
    await new Upload({ client: this.s3, params: { Bucket: this.e.bucket, Key: key, Body: body, ContentType: 'application/zstd' }, partSize: 32 * 1024 * 1024, queueSize: 2 }).done();
  }
  async get(key: string): Promise<Readable> {
    return (await this.s3.send(new GetObjectCommand({ Bucket: this.e.bucket, Key: key }))).Body as Readable;
  }
  async delete(key: string): Promise<void> {
    await this.s3.send(new DeleteObjectCommand({ Bucket: this.e.bucket, Key: key }));
  }
}

/** Not our fault: the message is for the student. */
class CopyError extends Error {}

/**
 * The last copy: home folder, list of packages and changed settings (copy.ts), streamed from the machine to the exports bucket. One at a
 * time. A running export that a restart interrupted starts again from the beginning.
 */
export class Exports {
  /** Exports that were started a second time. */
  private readonly again = new Set<string>();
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
    const x = await this.store.startExport(rentalId, ownerSub, `${this.envName}/linux-instances/${rentalId}/${randomUUID()}.tar.zst`);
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
    // Not for ever: it may wait for the very lock that our caller holds.
    await Promise.race([this.active.done, new Promise((r) => { setTimeout(r, 30_000).unref(); })]);
  }

  /** "Delete permanently": no copy may be left, whatever its age. What cannot be removed now goes with the hourly pass. */
  async forget(rentalId: string): Promise<void> {
    await this.cancel(rentalId);
    await this.store.dropExports(rentalId);
    await this.expire().catch((err: unknown) => this.log.warn({ err, rental_id: rentalId }, 'copies not removed yet'));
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
        // Paused while it was copied: the copy starts again from the stopped machine, which nobody can pause any more.
        if (!stop.signal.aborted && (await this.incus.findInstance(instanceName(x.rental_id)))?.config[KEY.desired] === 'suspended' && !this.again.has(x.id)) {
          this.again.add(x.id);
          this.log.info({ rental_id: x.rental_id, export_id: x.id, err }, 'the machine was stopped during its export; starting the export again');
          continue;
        }
        // false: cancelled on purpose, or the process is shutting down.
        const known = err instanceof CopyError;
        if (await this.store.finishExport(x.id, 'failed', known ? err.message : 'The export failed. Try again.') && !known) throw err;
      } finally {
        this.active = undefined;
      }
    }
  }

  private run(x: Export, signal: AbortSignal): Promise<void> {
    return this.rentals.awake(x.rental_id, async (inst) => {
      try {
        const { code } = await this.incus.exec(inst.project, inst.name, ['bash', '-c', COPY_SCRIPT], { timeoutSeconds: 2 * 3600, signal });
        if (code !== 0) throw COPY_ERRORS[code] ? new CopyError(COPY_ERRORS[code]) : new Error(`the copy script ended with ${code}`);
        let bytes = 0;
        const counted = new Transform({
          transform(chunk: Buffer, _enc, cb) { bytes += chunk.length; cb(bytes > COPY_LIMIT ? new CopyError(COPY_ERRORS[3]) : null, chunk); },
        });
        // A source that breaks off half way destroys `counted`, so the upload fails instead of storing a truncated archive.
        const feed = pipeline(await this.incus.readFile(inst.project, inst.name, COPY_PATH, signal), counted);
        await Promise.all([feed, this.objects.put(x.object_key, counted).catch((e: unknown) => { counted.destroy(); throw e; })]);
        const text = bytes > COPY_WARN ? 'The copy is ready. It is close to the limit of 2 GB: delete what you do not need, or the next one may fail.' : 'The copy is ready.';
        if (!await this.store.finishExport(x.id, 'ready', text, bytes)) await this.objects.delete(x.object_key);
        this.log.info({ rental_id: x.rental_id, sub: x.owner_sub, export_id: x.id, bytes }, 'export finished');
      } finally {
        await this.incus.exec(inst.project, inst.name, ['rm', '-rf', COPY_PATH], { timeoutSeconds: 30 }).catch(() => undefined);
      }
    });
  }

  // ----------------------------------------------------------------------------------------------------------------- back into a new machine

  /** Throws when this student cannot fill a machine from this export. */
  async restorable(ownerSub: string, id: string): Promise<void> {
    const x = await this.store.exportById(id);
    if (x?.owner_sub === ownerSub && x.state === 'running') throw new Conflict('The backup is not ready yet. Try again in a few minutes.', 'export_not_ready');
    if (x?.owner_sub !== ownerSub || x.state !== 'ready') throw new NotFound('export');
  }

  /** Puts the files of an export into a new, running machine. A PolicyError is for the student; after any other error it can be tried again. */
  async restore(inst: Instance, id: string, signal: AbortSignal): Promise<void> {
    const x = await this.store.exportById(id);
    if (x?.state !== 'ready' || x.owner_sub !== inst.config[KEY.ownerSub]) throw new PolicyError('The backup no longer exists.', 409, 'unknown_export');
    const run = (script: string, timeoutSeconds: number) => this.incus.exec(inst.project, inst.name, ['bash', '-c', script], { timeoutSeconds, signal });
    if ((await run(READY_SCRIPT, 900)).code !== 0) throw new Error('the new machine is not set up yet');
    const body = await this.objects.get(x.object_key);
    try {
      await this.incus.putStream(inst.project, inst.name, RESTORE_PATH, body, Number(x.bytes), signal);
    } finally {
      body.destroy();
    }
    const { code } = await run(RESTORE_SCRIPT, 3600);
    if (code !== 0) throw RESTORE_ERRORS[code] ? new PolicyError(RESTORE_ERRORS[code], 409, 'restore_failed') : new Error(`the restore script ended with ${code}`);
  }

  /** Deletes archives after their time. The row goes last, so a failed delete is tried again. */
  async expire(): Promise<void> {
    const old = await this.store.oldExports(EXPORT_DAYS);
    if (!old.length) return;
    // On the last day somebody may just be filling a new machine from it. A copy that must go at once is "failed" and goes.
    const wanted = new Set((await this.incus.listAllInstances()).filter((i) => !i.config[KEY.message]).map((i) => i.config[KEY.restore]));
    for (const x of old) {
      if (x.state === 'ready' && wanted.has(x.id)) continue;
      await this.objects.delete(x.object_key);
      await this.store.removeExport(x.id);
    }
  }
}
