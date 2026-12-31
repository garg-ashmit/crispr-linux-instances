import type { Readable } from 'node:stream';
import { Agent, request } from 'undici';

const ORIGIN = 'http://incus';

/** Error answer from Incus ({type: "error", error_code, error}). */
export class IncusError extends Error {
  constructor(message: string, readonly code: number) {
    super(message);
  }
}

export interface Operation {
  id: string;
  status: string;
  err: string;
  metadata?: unknown;
}

export interface Instance {
  name: string;
  project: string;
  status: string;
  type: string;
  created_at: string;
  config: Record<string, string>;
  devices: Record<string, Record<string, string>>;
  profiles?: string[];
  last_used_at?: string;
  /** Only in listings with state. */
  state?: InstanceState | null;
}

export interface InstanceState {
  status: string;
  /** Host pid of the machine's init: differs after every start. */
  pid?: number;
  cpu?: { usage: number };
  memory?: { usage: number };
  network?: Record<string, { addresses?: { family: string; address: string; scope: string }[] | null; counters?: { bytes_sent: number; packets_sent: number; packets_received: number } }>;
}

export interface Project {
  name: string;
  config: Record<string, string>;
  description?: string;
}

/**
 * Minimal Incus REST client (https://linuxcontainers.org/incus/docs/main/rest-api/) over the local unix socket. The HTTPS API stays
 * off: whoever can create projects is as good as root on the host.
 */
export class Incus {
  private readonly agent: Agent;

  constructor(socketPath: string, private readonly waitSlice = 20) {
    this.agent = new Agent({ connect: { socketPath } });
  }

  async close(): Promise<void> {
    await this.agent.close();
  }

  private send(method: string, path: string, body?: string | Buffer, headers: Record<string, string> = {}, signal?: AbortSignal) {
    return request(ORIGIN + path, { method: method as 'GET', dispatcher: this.agent, headers, body, signal, headersTimeout: 60_000, bodyTimeout: 120_000 });
  }

  /** One API call. Returns metadata for sync answers and the operation id for async ones. */
  async call<T = unknown>(method: string, path: string, body?: unknown, signal?: AbortSignal): Promise<{ metadata: T; operation?: string }> {
    return this.answer<T>(await this.send(method, path, body === undefined ? undefined : JSON.stringify(body), body === undefined ? {} : { 'content-type': 'application/json' }, signal));
  }

  private async answer<T>(res: Awaited<ReturnType<typeof request>>): Promise<{ metadata: T; operation?: string }> {
    const text = await res.body.text();
    let doc: { type?: string; error?: string; error_code?: number; metadata?: T; operation?: string };
    try {
      doc = JSON.parse(text) as typeof doc;
    } catch {
      throw new IncusError(`Incus answered ${res.statusCode} with a non-JSON body`, res.statusCode);
    }
    if (doc.type === 'error' || res.statusCode >= 400) throw new IncusError(doc.error ?? `Incus error ${res.statusCode}`, doc.error_code ?? res.statusCode);
    return { metadata: doc.metadata as T, operation: doc.type === 'async' ? doc.operation : undefined };
  }

  /** Wait for an async operation; throw if it failed. Asks in short slices, so no HTTP timeout cuts a long operation off. */
  async wait(operation: string | undefined, timeoutSeconds = 120, signal?: AbortSignal): Promise<unknown> {
    if (!operation) return undefined;
    const deadline = Date.now() + timeoutSeconds * 1000;
    // The operation URL may carry a query of its own (?project=...).
    const url = new URL(operation, ORIGIN);
    for (;;) {
      const slice = Math.max(1, Math.min(this.waitSlice, Math.ceil((deadline - Date.now()) / 1000)));
      const { metadata: op } = await this.call<Operation>('GET', `${url.pathname}/wait?${new URLSearchParams([...url.searchParams, ['timeout', String(slice)]])}`, undefined, signal)
        .catch((e: unknown) => {
          // Incus 6.0 answers a wait that runs out with this error, although the operation goes on.
          if (e instanceof IncusError && e.message === 'context deadline exceeded') return this.call<Operation>('GET', url.pathname + url.search, undefined, signal);
          throw e;
        });
      if (op.status === 'Success') return op.metadata;
      if (op.status === 'Failure' || op.status === 'Cancelled') throw new IncusError(op.err || 'operation failed', 500);
      if (Date.now() >= deadline) throw new IncusError(`operation still ${op.status} after ${timeoutSeconds}s`, 504);
    }
  }

  /** null when the object does not exist. */
  async getOrNull<T>(path: string): Promise<T | null> {
    try {
      return (await this.call<T>('GET', path)).metadata;
    } catch (e) {
      if (e instanceof IncusError && e.code === 404) return null;
      throw e;
    }
  }

  // --- projects

  getProject(name: string): Promise<Project | null> {
    return this.getOrNull<Project>(`/1.0/projects/${encodeURIComponent(name)}`);
  }

  async createProject(name: string, description: string, config: Record<string, string>): Promise<void> {
    await this.call('POST', '/1.0/projects', { name, description, config });
  }

  async putProject(p: Project): Promise<void> {
    await this.call('PUT', `/1.0/projects/${encodeURIComponent(p.name)}`, { config: p.config, description: p.description ?? '' });
  }

  // --- instances

  private q(project: string): string {
    return `project=${encodeURIComponent(project)}`;
  }

  getInstance(project: string, name: string): Promise<Instance | null> {
    return this.getOrNull<Instance>(`/1.0/instances/${encodeURIComponent(name)}?${this.q(project)}`);
  }

  /** Find one instance by name in any project (rental ids, and so instance names, are unique). */
  async findInstance(name: string): Promise<Instance | null> {
    const filter = encodeURIComponent(`name eq ${name}`);
    const list = (await this.call<Instance[]>('GET', `/1.0/instances?all-projects=true&recursion=1&filter=${filter}`)).metadata;
    return list.find((i) => i.name === name && i.config) ?? null;
  }

  async listAllInstances(withState = false): Promise<Instance[]> {
    // A machine that is deleted while Incus reads the list comes without its config.
    const list = (await this.call<Instance[]>('GET', `/1.0/instances?all-projects=true&recursion=${withState ? 2 : 1}`)).metadata.filter((i) => i.config);
    return withState ? this.withVmUsage(list) : list;
  }

  /** One instance with its state, for a usage reading. */
  async withState(inst: Instance): Promise<Instance> {
    return (await this.withVmUsage([{ ...inst, state: await this.getState(inst.project, inst.name) }]))[0]!;
  }

  /**
   * The state of a VM shows no CPU time and no memory unless the agent inside answers, and the student controls that agent. The metrics
   * have what qemu says.
   */
  private async withVmUsage(list: Instance[]): Promise<Instance[]> {
    const vms = new Map(list.filter((i) => i.type === 'virtual-machine' && i.state?.status === 'Running').map((i) => [`${i.project}/${i.name}`, { inst: i, cpu: 0, total: 0, free: 0 }]));
    if (!vms.size) return list;
    const res = await this.send('GET', '/1.0/metrics');
    const text = await res.body.text();
    if (res.statusCode !== 200) throw new IncusError(`Incus metrics answered ${res.statusCode}`, res.statusCode);
    for (const [, metric, labels, value] of text.matchAll(/^incus_(cpu_seconds_total|memory_MemTotal_bytes|memory_MemFree_bytes)\{(.*)\} (\S+)$/gm)) {
      const l = Object.fromEntries([...labels!.matchAll(/(\w+)="([^"]*)"/g)].map((m) => [m[1], m[2]]));
      const vm = vms.get(`${l.project}/${l.name}`);
      if (!vm) continue;
      if (metric === 'memory_MemTotal_bytes') vm.total = Number(value);
      else if (metric === 'memory_MemFree_bytes') vm.free = Number(value);
      else if (l.mode !== 'idle' && l.mode !== 'iowait') vm.cpu += Number(value);
    }
    for (const { inst, cpu, total, free } of vms.values()) inst.state = { ...inst.state!, cpu: { usage: Math.round(cpu * 1e9) }, memory: { usage: Math.max(0, total - free) } };
    return list;
  }

  async getState(project: string, name: string): Promise<InstanceState | null> {
    return this.getOrNull<InstanceState>(`/1.0/instances/${encodeURIComponent(name)}/state?${this.q(project)}`);
  }

  /**
   * Memory the programs of a container use. The state counts files in the cache too, and those fill any machine that once wrote a large
   * file. undefined: Incus does not say.
   */
  async programMemory(project: string, name: string): Promise<number | undefined> {
    const res = await this.send('GET', `/1.0/metrics?${this.q(project)}`);
    const text = await res.body.text();
    if (res.statusCode !== 200) throw new IncusError(`Incus metrics answered ${res.statusCode}`, res.statusCode);
    const m: Record<string, number> = {};
    for (const [, metric, labels, value] of text.matchAll(/^incus_memory_(MemTotal|MemAvailable|Shmem)_bytes\{(.*)\} (\S+)$/gm)) if (labels!.includes(`name="${name}"`)) m[metric!] = Number(value);
    // Files in /dev/shm and /run count as cache, but nothing can free them.
    return m.MemTotal === undefined || m.MemAvailable === undefined ? undefined : Math.max(0, m.MemTotal - m.MemAvailable + (m.Shmem ?? 0));
  }

  /** Names of the images on this host. */
  async imageAliases(): Promise<string[]> {
    return (await this.call<{ name: string }[]>('GET', '/1.0/images/aliases?recursion=1')).metadata.map((a) => a.name);
  }

  /** Starts the create operation and returns its id (image download and unpacking may take minutes). */
  async createInstance(project: string, body: object): Promise<string | undefined> {
    return (await this.call('POST', `/1.0/instances?${this.q(project)}`, body)).operation;
  }

  async patchInstance(project: string, name: string, body: { config?: Record<string, string>; devices?: object }): Promise<void> {
    const r = await this.call('PATCH', `/1.0/instances/${encodeURIComponent(name)}?${this.q(project)}`, body);
    await this.wait(r.operation);
  }

  /** Full replace of the writable fields (the only way to remove a config key). */
  async putInstance(project: string, name: string, body: { config: Record<string, string>; devices: object; profiles: string[]; ephemeral: boolean }): Promise<void> {
    const r = await this.call('PUT', `/1.0/instances/${encodeURIComponent(name)}?${this.q(project)}`, body);
    await this.wait(r.operation);
  }

  /** Another change to the machine (an admin, deploy/walls.sh) makes it "busy" for a moment: then it is tried again. */
  async setState(project: string, name: string, action: 'start' | 'stop', opts: { timeout?: number; force?: boolean } = {}): Promise<void> {
    for (let i = 0; ; i++) {
      try {
        return await this.setStateOnce(project, name, action, opts);
      } catch (e) {
        if (i >= 5 || !(e instanceof IncusError) || !/busy running/i.test(e.message)) throw e;
        await new Promise((r) => setTimeout(r, 500));
      }
    }
  }

  private async setStateOnce(project: string, name: string, action: 'start' | 'stop', opts: { timeout?: number; force?: boolean }): Promise<void> {
    const r = await this.call('PUT', `/1.0/instances/${encodeURIComponent(name)}/state?${this.q(project)}`, { action, timeout: opts.timeout ?? 30, force: opts.force ?? false });
    await this.wait(r.operation, (opts.timeout ?? 30) + 30);
  }

  async deleteInstance(project: string, name: string): Promise<void> {
    const r = await this.call('DELETE', `/1.0/instances/${encodeURIComponent(name)}?${this.q(project)}`);
    await this.wait(r.operation);
  }

  /** Writes one root-owned file inside a running machine. */
  async putFile(project: string, name: string, path: string, content: string): Promise<void> {
    await this.answer(await this.send('POST', `/1.0/instances/${encodeURIComponent(name)}/files?${this.q(project)}&path=${encodeURIComponent(path)}`, Buffer.from(content), {
      'content-type': 'application/octet-stream', 'x-incus-type': 'file', 'x-incus-write': 'overwrite', 'x-incus-uid': '0', 'x-incus-gid': '0', 'x-incus-mode': '0644',
    }));
  }

  /** Writes a large root-only file inside a running machine. Fewer or more bytes than announced are an error. */
  async putStream(project: string, name: string, path: string, body: Readable, bytes: number, signal: AbortSignal): Promise<void> {
    // The answer comes when everything is written to the machine's slow disk.
    await this.answer(await request(`${ORIGIN}/1.0/instances/${encodeURIComponent(name)}/files?${this.q(project)}&path=${encodeURIComponent(path)}`, {
      method: 'POST', dispatcher: this.agent, body, signal, headersTimeout: 1_800_000, bodyTimeout: 120_000,
      headers: { 'content-type': 'application/octet-stream', 'content-length': String(bytes), 'x-incus-type': 'file', 'x-incus-write': 'overwrite', 'x-incus-uid': '0', 'x-incus-gid': '0', 'x-incus-mode': '0600' },
    }));
  }

  /** Reads a file inside a machine as a stream. The machine decides what comes: the caller must limit it. */
  async readFile(project: string, name: string, path: string, signal: AbortSignal): Promise<Readable> {
    const res = await this.send('GET', `/1.0/instances/${encodeURIComponent(name)}/files?${this.q(project)}&path=${encodeURIComponent(path)}`, undefined, {}, signal);
    if (res.statusCode !== 200 || res.headers['x-incus-type'] !== 'file') {
      await this.answer(res);
      throw new IncusError(`${path} is not a file`, 500);
    }
    return res.body;
  }

  /** Runs a program as root inside a running machine, without a terminal. With `output` Incus keeps what it prints for a moment: only for short answers. */
  async exec(project: string, name: string, command: string[], o: { timeoutSeconds: number; output?: boolean; signal?: AbortSignal }): Promise<{ code: number; out: string }> {
    const r = await this.call('POST', `/1.0/instances/${encodeURIComponent(name)}/exec?${this.q(project)}`,
      { command, 'wait-for-websocket': false, interactive: false, 'record-output': !!o.output, environment: { PATH: '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin' } }, o.signal);
    const meta = await this.wait(r.operation, o.timeoutSeconds, o.signal) as { return?: number; output?: Record<string, string> } | undefined;
    let out = '';
    for (const [fd, path] of Object.entries(meta?.output ?? {})) {
      const url = `${path}?${this.q(project)}`;
      if (fd === '1') out = await (await this.send('GET', url)).body.text();
      await this.call('DELETE', url).catch(() => undefined);
    }
    return { code: meta?.return ?? -1, out };
  }

  // --- capacity

  /** Bytes of memory the host has. */
  async hostMemory(): Promise<number> {
    return (await this.call<{ memory: { total: number } }>('GET', '/1.0/resources')).metadata.memory.total;
  }

  async poolSpace(pool: string): Promise<{ used: number; total: number }> {
    return (await this.call<{ space: { used: number; total: number } }>('GET', `/1.0/storage-pools/${encodeURIComponent(pool)}/resources`)).metadata.space;
  }

  async listSnapshots(): Promise<{ project: string; instance: string; name: string; created_at: string; rental: boolean }[]> {
    const list = (await this.call<(Instance & { snapshots?: { name: string; created_at: string }[] | null })[]>('GET', '/1.0/instances?all-projects=true&recursion=2')).metadata;
    return list.flatMap((i) => (i.snapshots ?? []).map((s) => ({ project: i.project, instance: i.name, name: s.name.split('/').at(-1)!, created_at: s.created_at, rental: !!i.config?.['user.crisper.rental_id'] })));
  }

  async deleteSnapshot(project: string, name: string, snapshot: string): Promise<void> {
    const r = await this.call('DELETE', `/1.0/instances/${encodeURIComponent(name)}/snapshots/${encodeURIComponent(snapshot)}?${this.q(project)}`);
    await this.wait(r.operation);
  }

  // --- network objects (bootstrap only)

  async ensure(path: string, collection: string, body: { name: string; config?: object; [k: string]: unknown }): Promise<'created' | 'updated'> {
    const existing = await this.getOrNull<Record<string, unknown>>(`${collection}/${encodeURIComponent(body.name)}`);
    if (!existing) {
      await this.call('POST', path, body);
      return 'created';
    }
    const { name: _name, ...rest } = body;
    await this.call('PUT', `${collection}/${encodeURIComponent(body.name)}`, rest);
    return 'updated';
  }
}
