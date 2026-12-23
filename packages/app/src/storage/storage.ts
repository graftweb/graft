import {
  GraftError,
  isWithin,
  storageError,
  type Access,
  type BackendCaps,
  type BatchOp,
  type ChangeRecord,
  type DomainId,
  type Lease,
  type NodeInfo,
  type StorageEstimate,
  type SubscribeOptions,
  type Subscription,
  type WatchFilter,
  type WriteOptions,
} from "@graftweb/protocol";
import { StorageClient, type CallOpts, type SessionInit } from "./client.js";
import { Directory, File, type StorageContext } from "./objects.js";

export type WatchSource = (filter: WatchFilter, onChanges: (records: ChangeRecord[]) => void) => Subscription;

export interface StorageSessionOptions {
  /** Opens a data-plane session (graft.fs.connect for apps). Called again after the session closes. */
  connect: () => Promise<SessionInit>;
  /** Asks for a shared domain; resolves to its id and the access granted (graft.fs.requestShared). */
  requestShared?: (name: string, access?: Access) => Promise<{ domain: DomainId; access: Access }>;
  /** Delivers changes of a domain (the graft.fs.change event, or the host's change hub). */
  watch?: WatchSource;
  /** graft.fs.share / graft.fs.borrow / graft.fs.revokeShare (docs/design/03 §3.13 D4). */
  share?: (target: { domain: DomainId; path: string }, to: string, options: { access: Access; ttlMs: number | null; persistAcrossNavigation: boolean }) => Promise<Lease>;
  borrow?: (leaseId: string) => Promise<Lease>;
  revokeShare?: (leaseId: string) => Promise<void>;
}

/** A lease as the lender holds it: the lease, and how to end it. */
export type LeaseHandle = Lease & { revoke(): Promise<void> };

export interface LockOptions extends CallOpts {
  mode?: "exclusive" | "shared";
  /** Do not wait: the callback gets null when the lock is held elsewhere. */
  ifAvailable?: boolean;
  /** The domain whose lock this is; the app's own by default. */
  in?: Directory;
}

export interface BatchBuilder {
  write(file: File, data: string | Uint8Array | ArrayBuffer | Blob, options?: WriteOptions): void;
  delete(node: File | Directory, options?: { recursive?: boolean }): void;
  mkdir(dir: Directory, options?: { recursive?: boolean }): void;
  move(from: File | Directory, to: File | Directory, options?: { overwrite?: boolean }): void;
}

function subscription(unsubscribe: () => void, subscribed: Promise<void>, onRevoked: (fn: (e: GraftError) => void) => void): Subscription {
  subscribed.catch(() => undefined);
  return Object.assign(() => unsubscribe(), { subscribed, onRevoked });
}

/** Records of `filter`: the node itself, its children, or everything below it. */
export function matchesFilter(filter: WatchFilter, r: ChangeRecord): boolean {
  if (r.type === "overflow") return true;
  if (r.domain !== filter.domain) return false;
  const hit = (p: string | undefined) => {
    if (p === undefined) return false;
    if (p === filter.path) return true;
    if (filter.recursive) return isWithin(p, filter.path);
    const parent = p.lastIndexOf("/") < 0 ? "" : p.slice(0, p.lastIndexOf("/"));
    return parent === filter.path;
  };
  return hit(r.path) || hit(r.oldPath);
}

/**
 * A storage session: the objects' context, reconnecting after its port closes
 * (docs/design/03 §3.5). The app's `app.storage` and the host's own access are both one.
 */
export class StorageSession implements StorageContext {
  readonly #o: StorageSessionOptions;
  #client: Promise<StorageClient> | null = null;
  #current: StorageClient | null = null;
  readonly #revoked = new Set<(domain: DomainId) => void>();
  readonly #leaseRevoked = new Set<(leaseId: string) => void>();

  constructor(options: StorageSessionOptions) {
    this.#o = options;
  }

  client(): Promise<StorageClient> {
    if (this.#current?.closed) {
      this.#client = null;
      this.#current = null;
    }
    if (!this.#client) {
      this.#client = this.#o.connect().then((init) => {
        const c = new StorageClient(init);
        c.onNotice = (n) => {
          if (n.notice === "revoked") for (const fn of this.#revoked) fn(n.domain);
          if (n.notice === "lease-revoked") for (const fn of this.#leaseRevoked) fn(n.lease);
        };
        this.#current = c;
        return c;
      });
      this.#client.catch(() => {
        this.#client = null;
      });
    }
    return this.#client;
  }

  /** The app's own domain (`app:<appId>`). */
  async app(): Promise<Directory> {
    const c = await this.client();
    if (!c.app) throw storageError("E_STORAGE_DENIED", "this session has no app domain");
    return new Directory(this, c.app, "");
  }

  /** A named shared domain (`shared:<name>`); the host decides whether and how it is granted. */
  async shared(name: string, options: { access?: Access } = {}): Promise<Directory> {
    const c = await this.client();
    const id = `shared:${name}` as DomainId;
    if (c.access(id)) return new Directory(this, id, "");
    if (!this.#o.requestShared) throw storageError("E_STORAGE_DENIED", `no access to "${id}"`, { domain: id });
    const granted = await this.#o.requestShared(name, options.access);
    if (c.grants !== "all") c.grants[granted.domain] = granted.access;
    return new Directory(this, granted.domain, "");
  }

  /** Any domain this session may use (the host's session may use all). */
  async domain(id: DomainId): Promise<Directory> {
    const c = await this.client();
    if (!c.access(id)) throw storageError("E_STORAGE_DENIED", `no access to "${id}"`, { domain: id });
    return new Directory(this, id, "");
  }

  async info(): Promise<{ persistent: boolean; caps: BackendCaps | undefined; grants: Record<string, Access> | "all" }> {
    const c = await this.client();
    return { persistent: c.persistent, caps: c.caps, grants: c.grants === "all" ? "all" : { ...c.grants } };
  }

  /** Whether the storage keeps data (false on the memory fallback); known once connected. */
  get persistent(): boolean {
    return this.#current?.persistent ?? false;
  }

  async estimate(dir?: Directory, options: CallOpts = {}): Promise<StorageEstimate> {
    const c = await this.client();
    const domain = dir?.domain ?? c.app;
    if (!domain) throw storageError("E_STORAGE_INVALID", "estimate needs a domain");
    return (await c.call("estimate", { domain }, options)) as StorageEstimate;
  }

  /** Applies every operation or none (docs/design/03 §3.7.3). All of them in one domain. */
  async batch(fn: (b: BatchBuilder) => void, options: CallOpts = {}): Promise<Array<NodeInfo | null>> {
    const ops: BatchOp[] = [];
    let domain: DomainId | undefined;
    const use = (n: File | Directory) => {
      if (domain === undefined) domain = n.domain;
      else if (n.domain !== domain) throw storageError("E_STORAGE_INVALID", "a batch works in one domain", { domain: n.domain });
    };
    const enc = new TextEncoder();
    fn({
      write(file, data, opts) {
        use(file);
        const bytes = typeof data === "string" ? enc.encode(data) : data instanceof ArrayBuffer ? new Uint8Array(data) : data;
        const op: BatchOp = { op: "write", path: file.path, data: bytes instanceof Uint8Array ? bytes.slice() : bytes };
        if (opts) op.options = opts;
        ops.push(op);
      },
      delete(node, opts) {
        use(node);
        ops.push({ op: "delete", path: node.path, recursive: opts?.recursive ?? false });
      },
      mkdir(dir, opts) {
        use(dir);
        ops.push({ op: "mkdir", path: dir.path, recursive: opts?.recursive ?? false });
      },
      move(from, to, opts) {
        use(from);
        use(to);
        ops.push({ op: "move", path: from.path, to: to.path, overwrite: opts?.overwrite ?? false });
      },
    });
    if (!domain || ops.length === 0) return [];
    const c = await this.client();
    // Large buffers go as Blobs: one message stays small, and the worker streams them.
    for (const op of ops) {
      if (op.op === "write" && op.data instanceof Uint8Array && op.data.length > c.limits.maxMessageBytes) {
        op.data = new Blob([op.data as Uint8Array<ArrayBuffer>]);
      }
    }
    return (await c.call("batch", { domain, ops }, options)) as Array<NodeInfo | null>;
  }

  /**
   * Runs fn holding a lock shared by every instance and tab of the app, and, in a shared
   * domain, by every app using it (docs/design/03 §3.7.4).
   */
  async lock<T>(name: string, fn: (lock: { name: string } | null) => Promise<T> | T, options: LockOptions = {}): Promise<T> {
    const held = await this.acquire(name, options);
    if (!held) return fn(null);
    try {
      return await fn({ name });
    } finally {
      await held.release();
    }
  }

  async acquire(name: string, options: LockOptions = {}): Promise<{ release(): Promise<void> } | null> {
    const c = await this.client();
    const domain = options.in?.domain ?? c.app;
    if (!domain) throw storageError("E_STORAGE_INVALID", "a lock needs a domain");
    const body: { domain: DomainId; name: string; mode: "exclusive" | "shared"; ifAvailable?: boolean } = { domain, name, mode: options.mode ?? "exclusive" };
    if (options.ifAvailable) body.ifAvailable = true;
    const r = (await c.call("lock", body, options)) as { lock: number } | null;
    if (!r) return null;
    let released = false;
    return {
      release: async () => {
        if (released) return;
        released = true;
        await c.call("unlock", { lock: r.lock }).catch(() => undefined);
      },
    };
  }

  /**
   * Lends a file or directory to another app until revoked, expired (`ttlMs`) or this
   * document goes away (docs/design/03 §3.13 D4); with `persistAcrossNavigation`, until this
   * instance has been gone for 10 s instead. Hand the lease to the other app; it opens
   * it with borrow(lease).
   */
  async share(node: File | Directory, options: { to: string; access?: Access; ttlMs?: number; persistAcrossNavigation?: boolean }): Promise<LeaseHandle> {
    if (!this.#o.share) throw storageError("E_STORAGE_UNSUPPORTED", "this session cannot lend storage");
    await this.client();
    const lease = await this.#o.share({ domain: node.domain, path: node.path }, options.to, {
      access: options.access ?? "r",
      ttlMs: options.ttlMs ?? null,
      persistAcrossNavigation: options.persistAcrossNavigation ?? false,
    });
    const revoke = this.#o.revokeShare;
    return Object.assign(lease, { revoke: () => (revoke ? revoke(lease.id) : Promise.resolve()) });
  }

  async revokeShare(lease: string | Lease): Promise<void> {
    if (!this.#o.revokeShare) throw storageError("E_STORAGE_UNSUPPORTED", "this session cannot lend storage");
    await this.#o.revokeShare(typeof lease === "string" ? lease : lease.id);
  }

  /** Opens what another app lent this one: a File or a Directory bound to this session. */
  async borrow(lease: Lease | string): Promise<File | Directory> {
    if (!this.#o.borrow) throw storageError("E_STORAGE_UNSUPPORTED", "this session cannot borrow storage");
    const c = await this.client();
    const l = await this.#o.borrow(typeof lease === "string" ? lease : lease.id);
    if (!c.leases.has(l.id)) c.leases.set(l.id, { id: l.id, domain: l.domain, path: l.path, access: l.access });
    return l.kind === "directory" ? new Directory(this, l.domain, l.path) : new File(this, l.domain, l.path);
  }

  /** Called with a lease id when a loan to this app ends. */
  onLeaseRevoked(fn: (leaseId: string) => void): () => void {
    this.#leaseRevoked.add(fn);
    return () => this.#leaseRevoked.delete(fn);
  }

  /** Called with a domain when the host takes this session's access to it away. */
  onRevoked(fn: (domain: DomainId) => void): () => void {
    this.#revoked.add(fn);
    return () => this.#revoked.delete(fn);
  }

  watch(filter: WatchFilter, cb: (records: ChangeRecord[]) => void): Subscription {
    let inner: Subscription | null = null;
    let stopped = false;
    const revokedFns: Array<(e: GraftError) => void> = [];
    const denied = (e: unknown): GraftError =>
      e instanceof GraftError && e.code === "E_ACCESS_DENIED"
        ? storageError("E_STORAGE_DENIED", `no access to "${filter.domain}"`, { domain: filter.domain })
        : (e as GraftError);
    const subscribed = (async () => {
      const c = await this.client();
      if (!c.accessTo(filter.domain, filter.path)) throw storageError("E_STORAGE_DENIED", `no access to "${filter.domain}"`, { domain: filter.domain });
      if (!this.#o.watch) throw storageError("E_STORAGE_UNSUPPORTED", "changes cannot be watched here");
      if (stopped) return;
      inner = this.#o.watch(filter, (records) => {
        const mine = records.filter((r) => matchesFilter(filter, r));
        if (mine.length > 0 && !stopped) cb(mine);
      });
      inner.onRevoked((e) => {
        for (const fn of revokedFns) fn(denied(e));
      });
      await inner.subscribed.catch((e) => {
        throw denied(e);
      });
    })();
    return subscription(
      () => {
        stopped = true;
        inner?.();
      },
      subscribed,
      (fn) => revokedFns.push(fn),
    );
  }
}

/** What the app storage needs of the app's endpoint (docs/design/04 §SDK.4.2). */
export interface StorageEndpoint {
  call(target: "host", method: string, ...args: unknown[]): Promise<unknown>;
  on(name: string, handler: (payload: unknown, ev: unknown) => unknown, options?: SubscribeOptions): Subscription;
}

export type AppStorage = StorageSession;

/** `app.storage`: the app's storage through the host (docs/design/03 §3.5, §3.6.1). */
export function createAppStorage(endpoint: StorageEndpoint): AppStorage {
  return new StorageSession({
    connect: async () => (await endpoint.call("host", "graft.fs.connect")) as SessionInit,
    requestShared: async (name, access) => (await endpoint.call("host", "graft.fs.requestShared", name, access ?? null)) as { domain: DomainId; access: Access },
    share: async (target, to, options) => (await endpoint.call("host", "graft.fs.share", target, to, options)) as Lease,
    borrow: async (leaseId) => (await endpoint.call("host", "graft.fs.borrow", leaseId)) as Lease,
    revokeShare: async (leaseId) => void (await endpoint.call("host", "graft.fs.revokeShare", leaseId)),
    watch: (filter, onChanges) =>
      endpoint.on(
        "graft.fs.change",
        (payload) => {
          onChanges(payload as ChangeRecord[]);
          return undefined;
        },
        { from: "host", filter },
      ),
  });
}
