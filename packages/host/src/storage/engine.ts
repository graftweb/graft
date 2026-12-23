import {
  DEFAULT_LIMITS,
  GraftError,
  pipePortTo,
  pumpReadable,
  isWithin,
  normalizePath,
  parseDomainId,
  storageError,
  toStorageError,
  toWireError,
  type Access,
  type ChangeRecord,
  type DomainId,
  type FsRequest,
  type FsResponse,
  type FsServerMessage,
  type LeaseGrant,
  type SessionLimits,
  type Source,
  type StorageEstimate,
} from "@graftweb/protocol";
import type { BackendFile, BaseChange, DomainStore, Mutation, StorageBackend, Upload } from "./backend.js";
import { acquire, type HeldLock, type LockManagerLike } from "./locks.js";

/** The end of a MessageChannel the engine serves (a MessagePort, or a stand-in in tests). */
export interface PortLike {
  postMessage(message: unknown, transfer?: Transferable[]): void;
  onmessage: ((ev: MessageEvent) => void) | null;
  close?(): void;
  start?(): void;
}

/** BroadcastChannel, or a stand-in: carries commits to the other tabs (docs/design/03 §3.8). */
export interface BroadcastLike {
  postMessage(message: unknown): void;
  onmessage: ((ev: MessageEvent) => void) | null;
  close(): void;
}

export interface SessionSpec {
  /** Unique per session: the instance id for apps. */
  id: string;
  source: Source;
  /** Domains and access, or every domain (the host's own session). */
  grants: Record<string, Access> | "all";
  /** Paths lent to this session's app by others (graft.fs.share). */
  leases?: LeaseGrant[];
  limits?: Partial<SessionLimits>;
}

export interface EngineOptions {
  backend: StorageBackend;
  locks: LockManagerLike;
  /** Cross-tab change channel; null for none. */
  broadcast?: BroadcastLike | null;
  /** Window in which changes are merged before they are reported (docs/design/03 §3.10). */
  coalesceMs?: number;
}

interface Session {
  spec: SessionSpec;
  port: PortLike;
  limits: SessionLimits;
  handles: Map<number, { file: BackendFile; domain: DomainId; path: string; lock?: HeldLock; lease?: string | null }>;
  uploads: Map<number, Upload & { domain?: DomainId; piped?: Promise<void>; port?: MessagePort; lease?: string | null }>;
  readers: Set<() => void>;
  leases: Map<string, LeaseGrant>;
  leaseReaders: Map<() => void, string>;
  locks: Map<number, HeldLock>;
  inflight: Map<number, AbortController>;
  nextId: number;
  closed: boolean;
  abort: AbortController;
  outbox: Array<FsResponse | FsServerMessage>;
  outboxXs: Transferable[];
  flushQueued: boolean;
}

type Listener = (records: ChangeRecord[]) => void;

const MAX_BATCH = 4096;
/** Most bytes one request reads or carries (larger files go as streams: docs/design/03 §3.6). */
const MAX_REQUEST_BYTES = 16 * 1024 * 1024;
const MAX_WRITE_BYTES = 64 * 1024 * 1024;
const MAX_LOCKS = 256;

function checkBytes(data: unknown, max: number): void {
  const n = data instanceof Uint8Array ? data.byteLength : typeof Blob !== "undefined" && data instanceof Blob ? 0 : -1;
  if (n < 0) throw storageError("E_STORAGE_INVALID", "data must be a Uint8Array or a Blob");
  if (n > max) throw storageError("E_STORAGE_INVALID", `one request carries at most ${max} bytes: stream larger data`);
}

function checkRange(offset: unknown, length: unknown): void {
  if (offset !== undefined && (typeof offset !== "number" || !Number.isSafeInteger(offset) || offset < 0)) throw storageError("E_STORAGE_INVALID", "offset must be a non-negative integer");
  if (length !== undefined && (typeof length !== "number" || !Number.isSafeInteger(length) || length < 0)) throw storageError("E_STORAGE_INVALID", "length must be a non-negative integer");
}

function ownBuffer(data: Uint8Array): Uint8Array {
  return data.byteOffset === 0 && data.byteLength === data.buffer.byteLength && data.buffer instanceof ArrayBuffer ? data : data.slice();
}

/**
 * The storage engine (FsEngine, docs/design/03 §3.2): serves data-plane ports, checks every
 * request against the grants bound to its port, and reports committed changes.
 */
export class FsEngine {
  readonly backend: StorageBackend;
  readonly locks: LockManagerLike;
  readonly #sessions = new Map<string, Session>();
  readonly #domains = new Map<string, Promise<DomainStore>>();
  readonly #listeners = new Set<Listener>();
  readonly #broadcast: BroadcastLike | null;
  readonly #coalesceMs: number;
  #pending: ChangeRecord[] = [];
  #timer: ReturnType<typeof setTimeout> | null = null;
  #contig = -1;
  readonly #seen = new Set<number>();
  #gapTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(o: EngineOptions) {
    this.backend = o.backend;
    this.locks = o.locks;
    this.#broadcast = o.broadcast ?? null;
    this.#coalesceMs = o.coalesceMs ?? 30;
    if (this.#broadcast) this.#broadcast.onmessage = (ev) => this.#remote(ev.data);
  }

  domain(id: DomainId, create = false): Promise<DomainStore> {
    let d = this.#domains.get(id);
    if (!d) {
      d = this.backend.openDomain(id, { create });
      this.#domains.set(id, d);
      d.catch(() => this.#domains.delete(id));
    }
    return d;
  }

  forget(id: DomainId): void {
    this.#domains.delete(id);
  }

  /** Serves a data-plane port for a session; the grants bound here are the only ones it has. */
  attach(port: PortLike, spec: SessionSpec): void {
    if (this.#sessions.has(spec.id)) void this.detach(spec.id, "replaced");
    const s: Session = {
      spec: { ...spec, grants: spec.grants === "all" ? "all" : { ...spec.grants } },
      port,
      limits: { ...DEFAULT_LIMITS, ...spec.limits },
      handles: new Map(),
      uploads: new Map(),
      readers: new Set(),
      leases: new Map((spec.leases ?? []).map((l) => [l.id, { ...l, path: normalizePath(l.path) }])),
      leaseReaders: new Map(),
      locks: new Map(),
      inflight: new Map(),
      nextId: 1,
      closed: false,
      abort: new AbortController(),
      outbox: [],
      outboxXs: [],
      flushQueued: false,
    };
    this.#sessions.set(spec.id, s);
    port.onmessage = (ev) => {
      const msg = ev.data as FsRequest | FsRequest[];
      for (const r of Array.isArray(msg) ? msg : [msg]) void this.#handle(s, r);
    };
    port.start?.();
  }

  /** Changes the grants of a session; domains taken away are reported to it as revoked. */
  update(sessionId: string, grants: Record<string, Access> | "all"): void {
    const s = this.#sessions.get(sessionId);
    if (!s) return;
    const before = s.spec.grants;
    s.spec.grants = grants === "all" ? "all" : { ...grants };
    if (before !== "all" && grants !== "all") {
      for (const d of Object.keys(before)) {
        if (!Object.hasOwn(grants, d)) this.#post(s, { notice: "revoked", domain: d as DomainId });
      }
    }
  }

  /** Lends a path to a session (graft.fs.share). */
  addLease(sessionId: string, lease: LeaseGrant): void {
    const s = this.#sessions.get(sessionId);
    if (!s) return;
    const l = { ...lease, path: normalizePath(lease.path) };
    s.leases.set(l.id, l);
    this.#post(s, { notice: "lease", lease: l });
  }

  /** Ends a lease: what was opened through it is closed. */
  async removeLease(sessionId: string, leaseId: string): Promise<void> {
    const s = this.#sessions.get(sessionId);
    if (!s || !s.leases.delete(leaseId)) return;
    for (const [h, entry] of s.handles) {
      if (entry.lease !== leaseId) continue;
      s.handles.delete(h);
      try {
        this.#report(entry.domain, await entry.file.close(), s.spec.source);
      } catch {
        // closing what the lease opened; nothing to answer
      } finally {
        entry.lock?.release();
      }
    }
    for (const [ws, up] of s.uploads) {
      if (up.lease !== leaseId) continue;
      s.uploads.delete(ws);
      up.port?.close();
      await up.abort().catch(() => undefined);
    }
    for (const [stop, id] of s.leaseReaders) if (id === leaseId) stop();
    this.#post(s, { notice: "lease-revoked", lease: leaseId });
  }

  grantsOf(sessionId: string): Record<string, Access> | "all" | undefined {
    return this.#sessions.get(sessionId)?.spec.grants;
  }

  /** Ends a session: closes its handles (committing rw ones), aborts uploads, releases locks. */
  async detach(sessionId: string, reason = "closed"): Promise<void> {
    const s = this.#sessions.get(sessionId);
    if (!s) return;
    this.#sessions.delete(sessionId);
    s.closed = true;
    s.abort.abort(new GraftError("E_STORAGE_CLOSED", `storage session closed (${reason})`));
    for (const c of s.inflight.values()) c.abort();
    for (const l of s.locks.values()) l.release();
    s.locks.clear();
    for (const u of s.uploads.values()) {
      u.port?.close();
      await u.abort().catch(() => undefined);
    }
    s.uploads.clear();
    for (const stop of s.readers) stop();
    s.readers.clear();
    for (const h of s.handles.values()) {
      try {
        const m = await h.file.close();
        this.#report(h.domain, m, s.spec.source);
      } catch {
        // the session is gone; nothing to answer
      } finally {
        h.lock?.release();
      }
    }
    s.handles.clear();
    try {
      s.port.postMessage({ notice: "closed", reason } satisfies FsServerMessage);
    } catch {
      // port already gone
    }
    s.port.onmessage = null;
    s.port.close?.();
  }

  onChanges(fn: Listener): () => void {
    this.#listeners.add(fn);
    return () => this.#listeners.delete(fn);
  }

  async close(): Promise<void> {
    for (const id of [...this.#sessions.keys()]) await this.detach(id, "engine closed");
    if (this.#timer) clearTimeout(this.#timer);
    if (this.#gapTimer) clearTimeout(this.#gapTimer);
    this.#flushChanges();
    this.#broadcast?.close();
    await this.backend.close?.();
  }

  /** Reports a commit made by the host itself through the backend (not through a port). */
  report(domain: DomainId, m: Mutation<unknown>, by: Source): void {
    this.#report(domain, m, by);
  }

  // --- requests -------------------------------------------------------------------------

  /**
   * Checks a request against the session's grants: the whole domain, or, with a path, a
   * lease covering it. Returns the lease used (null: a domain grant).
   */
  #access(s: Session, domain: DomainId, need: Access, path?: string): string | null {
    parseDomainId(domain);
    const g = s.spec.grants === "all" ? "rw" : Object.hasOwn(s.spec.grants, domain) ? s.spec.grants[domain] : undefined;
    if (g && (need === "r" || g === "rw")) return null;
    if (path !== undefined) {
      const p = normalizePath(path);
      for (const l of s.leases.values()) {
        if (l.domain === domain && isWithin(p, l.path) && (need === "r" || l.access === "rw")) return l.id;
      }
    }
    throw storageError("E_STORAGE_DENIED", g ? `"${domain}" is read-only for this app` : `no access to "${path === undefined ? domain : domain + "/" + path}"`, { domain, ...(path === undefined ? {} : { path }) });
  }

  async #store(s: Session, domain: DomainId, need: Access, path?: string): Promise<DomainStore> {
    this.#access(s, domain, need, path);
    return this.domain(domain);
  }

  async #handle(s: Session, r: FsRequest): Promise<void> {
    if (!r || typeof r !== "object" || typeof r.id !== "number" || typeof r.op !== "string") return;
    if (r.op === "cancel") {
      s.inflight.get(r.target)?.abort(new GraftError("E_ABORTED", "cancelled"));
      return;
    }
    if (s.inflight.size >= s.limits.maxInFlight * 4) {
      this.#reply(s, { id: r.id, ok: false, error: toWireError(storageError("E_STORAGE_BUSY", "too many requests in flight")) });
      return;
    }
    const ctl = new AbortController();
    s.inflight.set(r.id, ctl);
    try {
      const { value, transfer } = await this.#run(s, r, ctl.signal);
      if (!s.closed) this.#reply(s, value === undefined ? { id: r.id, ok: true } : { id: r.id, ok: true, value }, transfer);
    } catch (e) {
      if (s.closed) return;
      const err =
        e instanceof GraftError
          ? e
          : (e as { name?: string })?.name === "AbortError"
            ? new GraftError("E_ABORTED", "cancelled")
            : toStorageError(e);
      this.#reply(s, { id: r.id, ok: false, error: toWireError(err) });
    } finally {
      s.inflight.delete(r.id);
    }
  }

  async #run(s: Session, r: FsRequest, signal: AbortSignal): Promise<{ value?: unknown; transfer?: Transferable[] }> {
    const by = s.spec.source;
    switch (r.op) {
      case "stat":
        return { value: await (await this.#store(s, r.domain, "r", r.path)).stat(r.path) };
      case "list":
        return { value: await (await this.#store(s, r.domain, "r", r.path)).list(r.path, pick(r, ["cursor", "limit"])) };
      case "mkdir":
        return { value: this.#commit(r.domain, await (await this.#store(s, r.domain, "rw", r.path)).mkdir(r.path, pick(r, ["recursive"])), by) };
      case "remove":
        this.#commit(r.domain, await (await this.#store(s, r.domain, "rw", r.path)).remove(r.path, pick(r, ["recursive"])), by);
        return {};
      case "setMeta":
        return { value: this.#commit(r.domain, await (await this.#store(s, r.domain, "rw", r.path)).setMeta(r.path, r.meta, r.type), by) };
      case "move":
      case "copy":
        return { value: await this.#moveOrCopy(s, r.op, r.domain, r.path, r.to.domain, r.to.path, r.overwrite ?? false) };
      case "read": {
        checkRange(r.offset, r.length);
        const { data, info } = await (await this.#store(s, r.domain, "r", r.path)).read(r.path, r.offset, Math.min(r.length ?? MAX_REQUEST_BYTES, MAX_REQUEST_BYTES));
        const own = ownBuffer(data);
        return { value: { data: own, info }, transfer: [own.buffer as ArrayBuffer] };
      }
      case "blob":
        return { value: await (await this.#store(s, r.domain, "r", r.path)).blob(r.path) };
      case "write": {
        checkBytes(r.data, MAX_WRITE_BYTES);
        const d = await this.#store(s, r.domain, "rw", r.path);
        return { value: this.#commit(r.domain, await d.write(r.path, r.data, r.options), by) };
      }
      case "batch": {
        if (!Array.isArray(r.ops)) throw storageError("E_STORAGE_INVALID", "ops must be an array");
        for (const op of r.ops) {
          this.#access(s, r.domain, "rw", op.path);
          if (op.op === "move") this.#access(s, r.domain, "rw", op.to);
        }
        const d = await this.domain(r.domain);
        return { value: this.#commit(r.domain, await d.batch(r.ops), by) };
      }
      case "estimate":
        return { value: await this.#estimate(s, r.domain) };
      case "open":
        return { value: await this.#open(s, r.domain, r.path, r.mode, r.create ?? false, r.ifAvailable ?? false, signal) };
      case "h.read": {
        checkRange(r.offset, r.length);
        const data = ownBuffer(await this.#handleOf(s, r.h).file.read(r.offset, Math.min(r.length, MAX_REQUEST_BYTES)));
        return { value: data, transfer: [data.buffer as ArrayBuffer] };
      }
      case "h.write":
        checkRange(r.offset, 0);
        checkBytes(r.data, MAX_WRITE_BYTES);
        if (!(r.data instanceof Uint8Array)) throw storageError("E_STORAGE_INVALID", "data must be a Uint8Array");
        return { value: await this.#handleOf(s, r.h).file.write(r.offset, r.data) };
      case "h.truncate":
        checkRange(r.size, 0);
        await this.#handleOf(s, r.h).file.truncate(r.size);
        return {};
      case "h.flush": {
        const h = this.#handleOf(s, r.h);
        const m = await h.file.flush();
        if (m) this.#report(h.domain, m, by);
        return {};
      }
      case "h.stat":
        return { value: { size: await this.#handleOf(s, r.h).file.size() } };
      case "h.close": {
        const h = this.#handleOf(s, r.h);
        s.handles.delete(r.h);
        try {
          return { value: this.#commit(h.domain, await h.file.close(), by) };
        } finally {
          h.lock?.release();
        }
      }
      case "ws.open": {
        if (s.uploads.size >= s.limits.maxStreams) {
          r.port?.close();
          throw storageError("E_STORAGE_BUSY", `at most ${s.limits.maxStreams} writes may stream at once`);
        }
        let up: Upload & { domain?: DomainId; piped?: Promise<void>; port?: MessagePort; lease?: string | null };
        try {
          up = await (await this.#store(s, r.domain, "rw", r.path)).upload(r.path, r.options);
          up.lease = this.#access(s, r.domain, "rw", r.path);
        } catch (e) {
          r.port?.close();
          throw e;
        }
        const id = s.nextId++;
        up.domain = r.domain;
        if (r.port) {
          // The bytes come as a PortStream; ws.close commits once it has ended.
          up.port = r.port;
          // The sink queues a window of chunks, so the next ones arrive while one is written.
          const sink = new WritableStream<Uint8Array>({ write: (chunk) => up.write(chunk) }, new CountQueuingStrategy({ highWaterMark: s.limits.window }));
          up.piped = pipePortTo(r.port, sink, { chunkSize: s.limits.chunkBytes, window: s.limits.window });
          up.piped.catch(() => undefined);
        }
        s.uploads.set(id, up);
        return { value: { ws: id } };
      }
      case "rs.open":
        checkRange(r.offset, r.length);
        if (s.readers.size >= s.limits.maxStreams) {
          r.port?.close();
          throw storageError("E_STORAGE_BUSY", `at most ${s.limits.maxStreams} reads may stream at once`);
        }
        return { value: await this.#readStream(s, r.domain, r.path, r.offset ?? 0, r.length, r.port) };
      case "ws.write":
        checkBytes(r.data, MAX_WRITE_BYTES);
        if (!(r.data instanceof Uint8Array)) throw storageError("E_STORAGE_INVALID", "data must be a Uint8Array");
        await this.#upload(s, r.ws).write(r.data);
        return {};
      case "ws.close": {
        const up = this.#upload(s, r.ws) as Upload & { domain: DomainId; piped?: Promise<void> };
        s.uploads.delete(r.ws);
        if (up.piped) {
          try {
            await up.piped;
          } catch (e) {
            await up.abort().catch(() => undefined);
            throw e instanceof GraftError ? e : toStorageError(e);
          }
        }
        return { value: this.#commit(up.domain, await up.commit(), by) };
      }
      case "ws.abort": {
        const up = s.uploads.get(r.ws);
        s.uploads.delete(r.ws);
        up?.port?.close();
        await up?.abort();
        return {};
      }
      case "lock":
        return { value: await this.#lock(s, r.domain, r.name, r.mode, r.ifAvailable ?? false, signal) };
      case "unlock":
        s.locks.get(r.lock)?.release();
        s.locks.delete(r.lock);
        return {};
      default:
        throw storageError("E_STORAGE_INVALID", `unknown storage operation "${(r as { op: string }).op}"`);
    }
  }

  #handleOf(s: Session, h: number) {
    const x = s.handles.get(h);
    if (!x) throw storageError("E_STORAGE_CLOSED", "the file handle is closed");
    return x;
  }

  #upload(s: Session, ws: number): Upload {
    const x = s.uploads.get(ws);
    if (!x) throw storageError("E_STORAGE_CLOSED", "the write stream is closed");
    return x;
  }

  /** Streams a file's bytes into a port (PortStream) from an r handle, closed at the end. */
  async #readStream(s: Session, domain: DomainId, path: string, offset: number, length: number | undefined, port: MessagePort) {
    let file: BackendFile;
    try {
      file = await (await this.#store(s, domain, "r", path)).open(path, "r");
    } catch (e) {
      port.postMessage({ t: "error", e: toWireError(e instanceof GraftError ? e : toStorageError(e)) });
      port.close();
      throw e;
    }
    const size = await file.size();
    const end = length === undefined ? size : Math.min(size, offset + length);
    const chunk = s.limits.chunkBytes;
    let at = offset;
    let closed = false;
    const close = () => {
      if (closed) return;
      closed = true;
      s.readers.delete(close);
      s.leaseReaders.delete(close);
      void file.close().catch(() => undefined);
    };
    s.readers.add(close);
    const lease = this.#access(s, domain, "r", path);
    if (lease) s.leaseReaders.set(close, lease);
    // Reads run ahead of the consumer, a window of chunks at a time.
    const ahead: Array<Promise<Uint8Array>> = [];
    const fill = () => {
      while (ahead.length < s.limits.window && at < end) {
        const len = Math.min(chunk, end - at);
        ahead.push(file.read(at, len).then(ownBuffer));
        at += len;
      }
    };
    const source = new ReadableStream<Uint8Array>({
      start: () => fill(),
      pull: async (c) => {
        const next = ahead.shift();
        if (!next) {
          close();
          c.close();
          return;
        }
        const data = await next;
        fill();
        if (data.length === 0) {
          close();
          c.close();
          return;
        }
        c.enqueue(data);
      },
      cancel: () => close(),
    });
    void pumpReadable(source, port, { chunkSize: chunk }).finally(close);
    return { size: Math.max(0, end - offset) };
  }

  async #open(s: Session, domain: DomainId, path: string, mode: Access, create: boolean, ifAvailable: boolean, signal: AbortSignal) {
    if (mode !== "r" && mode !== "rw") throw storageError("E_STORAGE_INVALID", `mode must be "r" or "rw"`);
    if (s.handles.size >= s.limits.maxHandles) throw storageError("E_STORAGE_BUSY", `at most ${s.limits.maxHandles} files may be open`);
    const d = await this.#store(s, domain, mode, path);
    const viaLease = this.#access(s, domain, mode, path);
    let held: HeldLock | undefined;
    const lock =
      mode === "rw"
        ? async (key: string) => {
            // Web Locks refuse ifAvailable together with a signal (NotSupportedError).
            const l = await acquire(
              this.locks,
              `graft:file:${key}`,
              ifAvailable ? { mode: "exclusive", ifAvailable } : { mode: "exclusive", signal: AbortSignal.any([signal, s.abort.signal]) },
            );
            if (!l) throw storageError("E_STORAGE_BUSY", `"${path}" is open for writing elsewhere`, { path, domain });
            held = l;
          }
        : undefined;
    let file: BackendFile;
    try {
      file = await d.open(path, mode, lock ? { create, lock } : { create });
    } catch (e) {
      held?.release();
      throw e;
    }
    if (s.closed) {
      await file.close().catch(() => undefined);
      held?.release();
      throw storageError("E_STORAGE_CLOSED", "storage session closed");
    }
    const h = s.nextId++;
    const entry: { file: BackendFile; domain: DomainId; path: string; lock?: HeldLock; lease?: string | null } = { file, domain, path: normalizePath(path), lease: viaLease };
    if (held) entry.lock = held;
    s.handles.set(h, entry);
    return { h, size: await file.size(), info: await d.stat(path) };
  }

  async #lock(s: Session, domain: DomainId, name: string, mode: "exclusive" | "shared", ifAvailable: boolean, signal: AbortSignal) {
    this.#access(s, domain, mode === "exclusive" ? "rw" : "r");
    if (typeof name !== "string" || name.length === 0 || name.length > 200) throw storageError("E_STORAGE_INVALID", "a lock name is 1 to 200 characters");
    if (s.locks.size >= MAX_LOCKS) throw storageError("E_STORAGE_BUSY", `at most ${MAX_LOCKS} locks may be held at once`);
    const lockMode = mode === "shared" ? "shared" : "exclusive";
    const l = await acquire(
      this.locks,
      `graft:applock:${domain}:${name}`,
      ifAvailable ? { mode: lockMode, ifAvailable } : { mode: lockMode, signal: AbortSignal.any([signal, s.abort.signal]) },
    );
    if (!l) return null;
    if (s.closed) {
      l.release();
      throw storageError("E_STORAGE_CLOSED", "storage session closed");
    }
    const id = s.nextId++;
    s.locks.set(id, l);
    return { lock: id };
  }

  async #estimate(s: Session, domain: DomainId): Promise<StorageEstimate> {
    this.#access(s, domain, "r");
    const [info, origin] = await Promise.all([(await this.domain(domain)).info(), this.backend.estimate()]);
    return { domainUsage: info.usage, domainQuota: info.quota, originUsage: origin.usage, originQuota: origin.quota, persisted: origin.persisted };
  }

  async #moveOrCopy(s: Session, op: "move" | "copy", from: DomainId, path: string, to: DomainId, toPath: string, overwrite: boolean) {
    const by = s.spec.source;
    const src = await this.#store(s, from, op === "move" ? "rw" : "r", path);
    const dst = await this.#store(s, to, "rw", toPath);
    if (from === to) {
      const m = op === "move" ? await src.move(path, toPath, { overwrite }) : await src.copy(path, toPath, { overwrite });
      return this.#commit(from, m, by);
    }
    // Across domains: copy then delete, not atomic (docs/design/03 §3.7.1).
    const info = await src.stat(path);
    if (info.kind === "directory") throw storageError("E_STORAGE_UNSUPPORTED", "directories cannot be moved or copied across domains yet", { path, domain: from });
    if (!overwrite) {
      const exists = await dst.stat(toPath).then(
        () => true,
        () => false,
      );
      if (exists) throw storageError("E_STORAGE_EXISTS", `"${toPath}" exists`, { path: toPath, domain: to });
    }
    const opts = info.type === undefined ? {} : { type: info.type };
    const written = this.#commit(to, await dst.write(toPath, await src.blob(path), info.meta ? { ...opts, meta: info.meta } : opts), by);
    if (op === "move") this.#commit(from, await src.remove(path), by);
    return written;
  }

  // --- changes --------------------------------------------------------------------------

  #commit<T>(domain: DomainId, m: Mutation<T>, by: Source): T {
    this.#report(domain, m, by);
    return m.value;
  }

  #report(domain: DomainId, m: Mutation<unknown>, by: Source): void {
    if (m.changes.length === 0) return;
    const seq = m.seq ?? 0;
    const records = m.changes.map((c) => ({ ...c, seq, domain, by }) as ChangeRecord);
    if (seq > 0) this.#see(seq);
    this.#broadcast?.postMessage({ seq, domain, records });
    this.#queue(records);
  }

  /** Highest sequence number up to which every commit has been seen (-1 before the first). */
  #see(seq: number): void {
    this.#seen.add(seq);
    if (this.#contig < 0 || seq < this.#contig) this.#contig = Math.max(this.#contig, seq);
    while (this.#seen.has(this.#contig + 1)) this.#contig++;
    if (this.#seen.size > 20_000) {
      for (const k of this.#seen) if (k < this.#contig - 10_000) this.#seen.delete(k);
    }
  }

  #remote(msg: unknown): void {
    const m = msg as { seq?: number; domain?: DomainId; records?: ChangeRecord[] } | null;
    if (!m || !Array.isArray(m.records)) return;
    const seq = m.seq ?? 0;
    if (seq > 0) {
      if (this.#seen.has(seq)) return;
      this.#see(seq);
    }
    this.#queue(m.records);
    if (seq > this.#contig) this.#fillGap();
  }

  /** A broadcast went missing (a frozen page, a lost message): read the journal for it. */
  #fillGap(): void {
    if (this.#gapTimer || !this.backend.journalSince) return;
    this.#gapTimer = setTimeout(async () => {
      this.#gapTimer = null;
      const rows = await this.backend.journalSince!(this.#contig).catch(() => null);
      if (!rows) {
        this.#queue([{ seq: this.#contig, domain: "app:*" as DomainId, type: "overflow", path: "" }]);
        return;
      }
      for (const row of rows) {
        if (this.#seen.has(row.seq)) continue;
        this.#see(row.seq);
        this.#queue(row.changes.map((c: BaseChange) => ({ ...c, seq: row.seq, domain: row.domain }) as ChangeRecord));
      }
    }, 100);
  }

  #queue(records: ChangeRecord[]): void {
    if (this.#listeners.size === 0) return;
    for (const r of records) {
      const last = this.#pending[this.#pending.length - 1];
      if (last && r.type === "modify" && last.type === "modify" && last.domain === r.domain && last.path === r.path) {
        this.#pending[this.#pending.length - 1] = r;
      } else {
        this.#pending.push(r);
      }
    }
    if (this.#pending.length >= MAX_BATCH) this.#flushChanges();
    else if (!this.#timer) this.#timer = setTimeout(() => this.#flushChanges(), this.#coalesceMs);
  }

  #flushChanges(): void {
    if (this.#timer) clearTimeout(this.#timer);
    this.#timer = null;
    if (this.#pending.length === 0) return;
    const batch = this.#pending;
    this.#pending = [];
    for (const fn of this.#listeners) {
      try {
        fn(batch);
      } catch {
        // a listener's failure is its own
      }
    }
  }

  // --- replies --------------------------------------------------------------------------

  #reply(s: Session, msg: FsResponse, transfer?: Transferable[]): void {
    this.#post(s, msg, transfer);
  }

  #post(s: Session, msg: FsResponse | FsServerMessage, transfer?: Transferable[]): void {
    if (s.closed) return;
    s.outbox.push(msg);
    if (transfer) s.outboxXs.push(...transfer);
    if (s.flushQueued) return;
    s.flushQueued = true;
    queueMicrotask(() => {
      s.flushQueued = false;
      const out = s.outbox;
      const xs = s.outboxXs;
      s.outbox = [];
      s.outboxXs = [];
      if (s.closed || out.length === 0) return;
      try {
        s.port.postMessage(out.length === 1 ? out[0] : out, xs);
      } catch (e) {
        // Unclonable value (a backend's Blob in a context that cannot send it): answer each with an error.
        for (const m of out) {
          if ("id" in m && (m as FsResponse).ok) {
            s.port.postMessage({ id: (m as FsResponse).id, ok: false, error: toWireError(toStorageError(e)) } satisfies FsResponse);
          }
        }
      }
    });
  }
}

function pick<T extends object, K extends keyof T>(o: T, keys: K[]): Pick<T, K> {
  const out = {} as Pick<T, K>;
  for (const k of keys) if (o[k] !== undefined) out[k] = o[k];
  return out;
}
