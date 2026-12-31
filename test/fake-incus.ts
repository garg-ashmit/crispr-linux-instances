import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomBytes, randomUUID } from 'node:crypto';

interface FakeInstance {
  name: string;
  project: string;
  type: string;
  status: 'Running' | 'Stopped';
  created_at: string;
  config: Record<string, string>;
  devices: Record<string, Record<string, string>>;
  profiles: string[];
  source: { alias: string };
  last_used_at: string;
  pid: number;
  usage: { cpu: number; memory: number; cache: number; tx: number; txp: number; rxp: number };
  snapshots: { name: string; created_at: string }[];
}

/**
 * In-memory stand-in for the parts of the Incus REST API the backend uses, served on a unix socket like the real daemon.
 * Knobs: failCreate (alias -> error), failStart (instance names).
 */
export class FakeIncus {
  readonly projects = new Map<string, { name: string; description: string; config: Record<string, string> }>();
  readonly instances = new Map<string, FakeInstance>(); // key project/name
  readonly ops = new Map<string, { status: string; err: string; metadata: unknown; done: Promise<void> }>();
  readonly files = new Map<string, string>(); // key instance:path
  readonly calls: string[] = [];
  /** Aliases of the images on the host. */
  images: string[] = [];
  failCreate = new Map<string, string>();
  failStart = new Set<string>();
  /** The next so many state changes answer that the machine is busy. */
  busy = 0;
  failFiles = false;
  /** Exit code of the copy script, of the one that unpacks a copy, and what the first leaves behind. */
  copyCode = 0;
  restoreCode = 0;
  holdRestores = false;
  copy = randomBytes(3_000_000);
  /** Programs that were run, as "instance: command", and what the jump host's list of connections says. */
  readonly execs: string[] = [];
  connections = '';
  /** Machines whose first process is dead: their state cannot be read; a forced stop frees them, after `stuck` attempts. */
  dead = new Set<string>();
  stuck = 0;
  hostMemory = 64 * 1024 ** 3;
  pool = { used: 0, total: 1000 * 1024 ** 3 };
  /** The archive breaks off half way. */
  cutCopy = false;
  /** Milliseconds a create takes. Containers created meanwhile get the same uid range, as in Incus 6.0. */
  createDelay = 0;
  sameIdmap = false;
  /** Milliseconds a stop takes. */
  stopDelay = 0;
  /** When true, create operations stay unfinished until release() is called. */
  holdCreates = false;
  holdCopies = false;
  private held: (() => void)[] = [];
  private server!: Server;
  private dir!: string;
  socket!: string;
  private pidSeq = 1000;

  async start(): Promise<void> {
    this.projects.set('default', { name: 'default', description: '', config: {} });
    this.dir = mkdtempSync(join(tmpdir(), 'fake-incus-'));
    this.socket = join(this.dir, 'unix.socket');
    this.server = createServer((req, res) => void this.handle(req, res));
    await new Promise<void>((r) => this.server.listen(this.socket, r));
  }

  async stop(): Promise<void> {
    await new Promise((r) => this.server.close(r));
    rmSync(this.dir, { recursive: true, force: true });
  }

  release(): void {
    for (const f of this.held.splice(0)) f();
  }

  instance(name: string): FakeInstance | undefined {
    return [...this.instances.values()].find((i) => i.name === name);
  }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    let body = '';
    try {
      for await (const c of req) body += c;
    } catch {
      return; // the caller broke off
    }
    if (req.url!.includes('/files?')) {
      const u = new URL(req.url!, 'http://incus');
      if (this.failFiles) return void res.writeHead(500, { 'content-type': 'application/json' }).end(JSON.stringify({ type: 'error', error: 'agent is not running', error_code: 500 }));
      if (req.method === 'GET') {
        res.writeHead(200, { 'content-type': 'application/octet-stream', 'x-incus-type': 'file', 'content-length': this.copy.length });
        if (this.cutCopy) return void res.write(this.copy.subarray(0, 1000), () => res.destroy());
        return void res.end(this.copy);
      }
      this.files.set(`${u.pathname.split('/')[3]}:${u.searchParams.get('path')}`, body);
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ type: 'sync', status_code: 200, metadata: {} }));
      return;
    }
    const url = new URL(req.url!, 'http://incus');
    const project = url.searchParams.get('project') ?? 'default';
    const json = body ? (JSON.parse(body) as Record<string, unknown>) : {};
    this.calls.push(`${req.method} ${url.pathname}`);
    const sync = (metadata: unknown = {}) => send(200, { type: 'sync', status: 'Success', status_code: 200, metadata });
    const error = (code: number, msg: string) => send(code, { type: 'error', error: msg, error_code: code });
    const send = (code: number, doc: unknown) => {
      res.writeHead(code, { 'content-type': 'application/json' });
      res.end(JSON.stringify(doc));
    };
    const async = (run: () => string | void, hold = false, delay = 0, metadata?: unknown) => {
      const id = randomUUID();
      let resolve!: () => void;
      const op = { status: 'Running', err: '', metadata: undefined as unknown, done: new Promise<void>((r) => { resolve = r; }) };
      const finish = () => {
        const err = run();
        op.status = err ? 'Failure' : 'Success';
        op.err = err ?? '';
        op.metadata = metadata;
        resolve();
      };
      this.ops.set(id, op);
      if (hold) this.held.push(finish);
      else if (delay) setTimeout(finish, delay);
      else finish();
      send(202, { type: 'async', status: 'Operation created', status_code: 100, operation: `/1.0/operations/${id}?project=${project}`, metadata: { id } });
    };
    const p = url.pathname.split('/').filter(Boolean).map(decodeURIComponent); // ['1.0', ...]
    const key = (n: string) => `${project}/${n}`;

    if (p.length === 1) return sync({ api_version: '1.0' });
    if (p[1] === 'metrics') {
      const lines = [...this.instances.values()].filter((i) => i.status === 'Running').flatMap((i) => {
        const l = `name="${i.name}",project="${i.project}",type="${i.type}"`;
        return [`incus_cpu_seconds_total{cpu="0",mode="idle",${l}} 99`, `incus_cpu_seconds_total{cpu="0",mode="system",${l}} ${i.usage.cpu / 4e9}`, `incus_cpu_seconds_total{cpu="0",mode="user",${l}} ${i.usage.cpu * 3 / 4e9}`,
          `incus_memory_MemAvailable_bytes{${l}} ${1073741824 - i.usage.memory + i.usage.cache}`, `incus_memory_Shmem_bytes{${l}} 1048576`,
          `incus_memory_MemTotal_bytes{${l}} 1.073741824e+09`, `incus_memory_MemFree_bytes{${l}} ${1073741824 - i.usage.memory}`];
      });
      return void res.writeHead(200, { 'content-type': 'text/plain' }).end(`${lines.join('\n')}\n`);
    }
    if (p[1] === 'images' && p[2] === 'aliases') return sync(this.images.map((name) => ({ name, type: 'container' })));
    if (p[1] === 'resources') return sync({ memory: { total: this.hostMemory } });
    if (p[1] === 'storage-pools' && p[3] === 'resources') return sync({ space: this.pool });
    if (p[1] === 'operations') {
      const op = this.ops.get(p[2]!);
      if (!op) return error(404, 'Operation not found');
      if (p[3] === 'wait') {
        const late = new Promise<true>((r) => { setTimeout(() => r(true), 1000 * Number(url.searchParams.get('timeout'))).unref(); });
        if (await Promise.race([op.done, late])) return error(500, 'context deadline exceeded'); // as Incus 6.0 does
      }
      return sync({ id: p[2], status: op.status, err: op.err, metadata: op.metadata });
    }

    if (p[1] === 'projects') {
      if (p.length === 2 && req.method === 'GET') return sync([...this.projects.values()]);
      if (p.length === 2 && req.method === 'POST') {
        const name = json.name as string;
        if (this.projects.has(name)) return error(409, 'Project already exists');
        this.projects.set(name, { name, description: json.description as string, config: { ...(json.config as Record<string, string>) } });
        return sync();
      }
      const pr = this.projects.get(p[2]!);
      if (!pr) return error(404, 'Project not found');
      if (req.method === 'GET') return sync(pr);
      if (req.method === 'PUT') {
        pr.config = { ...(json.config as Record<string, string>) };
        pr.description = (json.description as string) ?? '';
        return sync();
      }
    }

    if (p[1] === 'instances') {
      if (p.length === 2 && req.method === 'GET') {
        let list = [...this.instances.values()];
        if (url.searchParams.get('all-projects') !== 'true') list = list.filter((i) => i.project === project);
        const f = url.searchParams.get('filter');
        if (f) list = list.filter((i) => i.name === /^name eq (.+)$/.exec(f)![1]);
        return sync(list.map((i) => ({ ...view(i), ...(url.searchParams.get('recursion') === '2' ? { state: state(i) } : {}) })));
      }
      if (p.length === 2 && req.method === 'POST') {
        if (!this.projects.has(project)) return error(404, 'Project not found');
        const name = json.name as string;
        if (this.instance(name) && this.instances.has(key(name))) return error(409, 'Instance already exists');
        const source = json.source as { alias: string };
        const inst: FakeInstance = {
          name, project, type: json.type as string, status: 'Stopped', created_at: new Date().toISOString(),
          config: { ...(json.config as Record<string, string>) }, devices: json.devices as FakeInstance['devices'],
          profiles: json.profiles as string[], source, last_used_at: '1970-01-01T00:00:00Z', pid: 0,
          usage: { cpu: 0, memory: 0, cache: 0, tx: 0, txp: 0, rxp: 0 }, snapshots: [],
        };
        this.instances.set(key(name), inst);
        const used = [...this.instances.values()].map((i) => Number(i.config['volatile.idmap.base'] ?? 1_000_000));
        const base = String(Math.max(...used) + (this.sameIdmap ? 0 : 65_536));
        return async(() => {
          const err = this.failCreate.get(source.alias);
          if (err) {
            this.instances.delete(key(name));
            return err;
          }
          inst.config['volatile.idmap.base'] = base;
        }, this.holdCreates, this.createDelay);
      }
      if (p[3] === 'logs') return req.method === 'GET' ? void res.writeHead(200).end(this.connections) : sync();
      if (p[3] === 'exec') {
        const command = json.command as string[];
        const what = command[0] !== 'bash' ? command.join(' ') : command[2]!.includes('last-machine') ? 'restore' : command[2]!.includes('cloud-init status') ? 'ready' : 'copy';
        this.execs.push(`${p[2]}: ${what}`);
        return async(() => undefined, (what === 'copy' && this.holdCopies) || (what === 'restore' && this.holdRestores), 0, { return: what === 'copy' ? this.copyCode : what === 'restore' ? this.restoreCode : 0, ...(json['record-output'] ? { output: { 1: `/1.0/instances/${p[2]}/logs/exec-output/x.stdout` } } : {}) });
      }
      const inst = this.instances.get(key(p[2]!));
      if (!inst) return error(404, 'Instance not found');
      if (p.length === 3) {
        if (req.method === 'GET') return sync(view(inst));
        if (req.method === 'PATCH') {
          Object.assign(inst.config, json.config ?? {});
          Object.assign(inst.devices, json.devices ?? {});
          return sync();
        }
        if (req.method === 'PUT') {
          inst.config = { ...(json.config as Record<string, string>) };
          inst.devices = json.devices as FakeInstance['devices'];
          return async(() => undefined);
        }
        if (req.method === 'DELETE') {
          if (inst.status !== 'Stopped') return error(400, 'Instance is running');
          return async(() => { this.instances.delete(key(inst.name)); });
        }
      }
      if (p[3] === 'snapshots' && req.method === 'DELETE') return async(() => { inst.snapshots = inst.snapshots.filter((s) => s.name !== p[4]); });
      if (p[3] === 'state') {
        if (req.method === 'GET') {
          if (this.dead.has(inst.name)) return error(500, "Invalid PID '\ufffd'");
          return sync(state(inst));
        }
        if (req.method === 'PUT') {
          return async(() => {
            if (this.dead.has(inst.name)) {
              if (this.stuck-- > 0) return 'operation timed out';
              this.dead.delete(inst.name);
            }
            if (this.busy-- > 0) return 'Instance is busy running a "update" operation';
            if (json.action === 'start') {
              if (this.failStart.has(inst.name)) return 'Failed to start: no space left';
              inst.status = 'Running';
              inst.pid = this.pidSeq++;
              inst.last_used_at = new Date().toISOString();
              inst.usage = { cpu: 0, memory: 0, cache: 0, tx: 0, txp: 0, rxp: 0 };
            } else inst.status = 'Stopped';
          }, false, json.action === 'stop' ? this.stopDelay : 0);
        }
      }
    }
    return error(404, `fake: no route ${req.method} ${url.pathname}`);
  }
}

function view(i: FakeInstance) {
  const { usage: _u, source: _s, pid: _p, ...rest } = i;
  return rest;
}

function state(i: FakeInstance) {
  if (i.status !== 'Running') return { status: i.status, pid: 0, network: null };
  return {
    status: i.status, pid: i.pid, cpu: { usage: i.type === 'virtual-machine' ? 0 : i.usage.cpu }, memory: { usage: i.type === 'virtual-machine' ? 0 : i.usage.memory },
    network: { eth0: { addresses: [], counters: { bytes_sent: i.usage.tx, packets_sent: i.usage.txp, packets_received: i.usage.rxp } } },
  };
}
