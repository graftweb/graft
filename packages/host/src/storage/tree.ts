import {
  baseName,
  checkName,
  isWithin,
  normalizePath,
  parentPath,
  storageError,
  toStorageError,
  type Access,
  type BackendCaps,
  type BatchOp,
  type DomainId,
  type ListResult,
  type NodeInfo,
  type WriteOptions,
} from "@graftweb/protocol";
import type {
  BackendFile,
  BaseChange,
  DomainAcl,
  DomainInfo,
  DomainStore,
  Mutation,
  NodeLockHook,
  StorageBackend,
  Upload,
} from "./backend.js";
import { concatBytes, newObjectId, type ContentBackend, type ContentWriter, type RandomFile } from "./content.js";
import { acquire, type HeldLock, type LockManagerLike } from "./locks.js";
import { ROOT_N, type ContentRef, type DomainRow, type MetaDb, type MetaTxn, type NodeRow } from "./meta.js";

/** Files up to this size keep their bytes in the metadata database (docs/design/03 §3.9). */
export const INLINE_MAX = 64 * 1024;
/** Usage charged per node on top of its bytes. */
export const NODE_OVERHEAD = 256;
const LIST_MAX = 1000;
const JOURNAL_KEEP = 10_000;
const WRITING_STALE_MS = 60 * 60 * 1000;
const COPY_CHUNK = 1024 * 1024;
/** Parent of the subtrees waiting for background deletion (no path reaches them). */
const TRASH_N = -1;
/** Removals of more nodes than this go to the trash and are deleted in the background (docs/design/03 §3.7.1). */
export const INLINE_DELETE_MAX = 1000;
const DRAIN_STEP = 500;
/** Most mutations applied in one grouped transaction. */
const GROUP_MAX = 64;

type Applied<T> = { value: T; changes: BaseChange[]; seq?: number; doomed: string[]; trashed?: boolean };
type Group = {
  jobs: Array<{ fn: (ctx: Ctx) => Promise<unknown>; resolve: (m: Mutation<unknown>) => void; reject: (e: unknown) => void }>;
  running: boolean;
};

export interface TreeBackendOptions {
  kind: string;
  meta: MetaDb;
  content: ContentBackend;
  locks: LockManagerLike;
  persistent: boolean;
  crossContext: boolean;
  /** How long a replaced or deleted object stays readable (Blobs handed out may still read it). */
  graceMs?: number;
  inlineMax?: number;
  /** Removals of more nodes than this are finished in the background. */
  trashOver?: number;
  estimate?: () => Promise<{ usage: number; quota: number; persisted: boolean }>;
}

const etagOf = (r: NodeRow) => `${r.d}.${r.n}-${r.gen}`;
const keyOf = (r: NodeRow) => `${r.d}.${r.n}`;
const notFound = (path: string, domain: string) =>
  storageError("E_STORAGE_NOT_FOUND", `"${path}" does not exist`, { path, domain });

function info(r: NodeRow, path: string): NodeInfo {
  const i: NodeInfo = {
    name: r.n === ROOT_N ? "" : r.name,
    path,
    kind: r.kind,
    size: r.kind === "file" ? r.size : 0,
    mtime: r.mtime,
    ctime: r.ctime,
    etag: etagOf(r),
  };
  if (r.type !== undefined) i.type = r.type;
  if (r.meta !== undefined) i.meta = { ...r.meta };
  return i;
}

function checkMeta(meta: Record<string, string> | undefined | null): void {
  if (!meta) return;
  let size = 0;
  for (const [k, v] of Object.entries(meta)) {
    if (typeof v !== "string") throw storageError("E_STORAGE_INVALID", `meta value of "${k}" must be a string`);
    size += k.length + v.length;
  }
  if (size > 4096) throw storageError("E_STORAGE_INVALID", "node metadata is limited to 4 KiB");
}

class Ctx {
  readonly changes: BaseChange[] = [];
  trashed = false;
  trashOver = INLINE_DELETE_MAX;
  readonly doomed: string[] = [];
  readonly live: string[] = [];
  usageDelta = 0;
  readonly now = Date.now();
  constructor(
    readonly tx: MetaTxn,
    readonly dom: DomainRow,
  ) {}

  get d() {
    return this.dom.no;
  }

  async resolve(path: string): Promise<NodeRow | undefined> {
    let row = await this.tx.getNode(this.d, ROOT_N);
    if (path === "") return row;
    for (const seg of path.split("/")) {
      if (!row) return undefined;
      if (row.kind !== "directory") {
        throw storageError("E_STORAGE_NOT_DIR", `a parent of "${path}" is a file`, { path, domain: this.dom.id });
      }
      row = await this.tx.getChild(this.d, row.n, seg);
    }
    return row;
  }

  async mustResolve(path: string): Promise<NodeRow> {
    const row = await this.resolve(path);
    if (!row) throw notFound(path, this.dom.id);
    return row;
  }

  async dirFor(path: string, createParents: boolean): Promise<NodeRow> {
    const p = parentPath(path);
    const dir = createParents ? await mkdir(this, p, true) : await this.resolve(p);
    if (!dir) throw storageError("E_STORAGE_NOT_FOUND", `directory "${p}" does not exist`, { path: p, domain: this.dom.id });
    if (dir.kind !== "directory") throw storageError("E_STORAGE_NOT_DIR", `"${p}" is not a directory`, { path: p, domain: this.dom.id });
    return dir;
  }

  newNode(parent: NodeRow, name: string, kind: NodeRow["kind"]): NodeRow {
    const n = this.dom.nextN++;
    this.usageDelta += NODE_OVERHEAD;
    return { d: this.d, n, parent: parent.n, name, kind, size: 0, mtime: this.now, ctime: this.now, gen: 1, content: null };
  }

  release(ref: ContentRef): void {
    if (!ref) return;
    if ("inline" in ref) this.tx.deleteInline(ref.inline);
    else this.doomed.push(ref.object);
  }

  async isEmpty(dir: NodeRow): Promise<boolean> {
    return (await this.tx.listChildren(this.d, dir.n, undefined, 1)).length === 0;
  }

  /** Counts the nodes of a subtree, stopping once there are more than `limit`. */
  async countUpTo(row: NodeRow, limit: number): Promise<number> {
    let n = 1;
    if (row.kind !== "directory") return n;
    let after: string | undefined;
    for (;;) {
      const kids = await this.tx.listChildren(this.d, row.n, after, 256);
      for (const k of kids) {
        n += await this.countUpTo(k, limit - n);
        if (n > limit) return n;
      }
      if (kids.length < 256) return n;
      after = kids[kids.length - 1]!.name;
    }
  }

  /** Removes a subtree now, or, when it is large, unlinks it into the trash for the background. */
  async removeOrTrash(row: NodeRow): Promise<void> {
    if (row.kind !== "directory" || (await this.countUpTo(row, this.trashOver)) <= this.trashOver) {
      await this.removeTree(row);
      return;
    }
    this.tx.putNode({ ...row, parent: TRASH_N, name: `${this.now}-${row.n}` });
    this.trashed = true;
  }

  /** Removes at most `budget` nodes of a subtree, leaves first; returns how many it removed. */
  async removeSome(row: NodeRow, budget: number): Promise<number> {
    let removed = 0;
    if (row.kind === "directory") {
      for (;;) {
        if (removed >= budget) return removed;
        const kids = await this.tx.listChildren(this.d, row.n, undefined, 64);
        if (kids.length === 0) break;
        for (const k of kids) {
          removed += await this.removeSome(k, budget - removed);
          if (removed >= budget) return removed;
        }
      }
    }
    this.release(row.content);
    this.usageDelta -= NODE_OVERHEAD + (row.kind === "file" ? row.size : 0);
    this.tx.deleteNode(this.d, row.n);
    return removed + 1;
  }

  async removeTree(row: NodeRow): Promise<void> {
    if (row.kind === "directory") {
      for (;;) {
        const kids = await this.tx.listChildren(this.d, row.n, undefined, 256);
        if (kids.length === 0) break;
        for (const k of kids) await this.removeTree(k);
      }
    }
    this.release(row.content);
    this.usageDelta -= NODE_OVERHEAD + (row.kind === "file" ? row.size : 0);
    this.tx.deleteNode(this.d, row.n);
  }
}

async function mkdir(ctx: Ctx, path: string, recursive: boolean): Promise<NodeRow> {
  let row = (await ctx.tx.getNode(ctx.d, ROOT_N))!;
  if (path === "") {
    if (!recursive) throw storageError("E_STORAGE_EXISTS", "the root exists", { path, domain: ctx.dom.id });
    return row;
  }
  const segs = path.split("/");
  for (let i = 0; i < segs.length; i++) {
    const seg = segs[i]!;
    const last = i === segs.length - 1;
    const sub = segs.slice(0, i + 1).join("/");
    const child = await ctx.tx.getChild(ctx.d, row.n, seg);
    if (child) {
      if (child.kind !== "directory") {
        throw storageError(last ? "E_STORAGE_EXISTS" : "E_STORAGE_NOT_DIR", `"${sub}" is a file`, { path: sub, domain: ctx.dom.id });
      }
      if (last && !recursive) throw storageError("E_STORAGE_EXISTS", `"${sub}" exists`, { path: sub, domain: ctx.dom.id });
      row = child;
      continue;
    }
    if (!last && !recursive) throw notFound(sub, ctx.dom.id);
    const made = ctx.newNode(row, seg, "directory");
    ctx.tx.putNode(made);
    ctx.changes.push({ type: "create", path: sub, kind: "directory", etag: etagOf(made) });
    row = made;
  }
  return row;
}

interface NewContent {
  ref: ContentRef;
  size: number;
}

async function writeNode(ctx: Ctx, path: string, content: NewContent, o: WriteOptions = {}): Promise<NodeRow> {
  if (path === "") throw storageError("E_STORAGE_IS_DIR", "the root is a directory", { path, domain: ctx.dom.id });
  checkMeta(o.meta);
  const dir = await ctx.dirFor(path, o.createParents ?? false);
  const name = baseName(path);
  const old = await ctx.tx.getChild(ctx.d, dir.n, name);
  if (old?.kind === "directory") throw storageError("E_STORAGE_IS_DIR", `"${path}" is a directory`, { path, domain: ctx.dom.id });
  if (old && o.ifNoneMatch === "*") throw storageError("E_STORAGE_EXISTS", `"${path}" exists`, { path, domain: ctx.dom.id });
  if (o.ifMatch !== undefined && (!old || etagOf(old) !== o.ifMatch)) {
    throw storageError("E_STORAGE_CONFLICT", `"${path}" changed (etag ${old ? etagOf(old) : "none"}, expected ${o.ifMatch})`, {
      path,
      domain: ctx.dom.id,
    });
  }
  let row: NodeRow;
  if (old) {
    ctx.release(old.content);
    ctx.usageDelta += content.size - old.size;
    row = { ...old, content: content.ref, size: content.size, mtime: ctx.now, gen: old.gen + 1 };
  } else {
    row = ctx.newNode(dir, name, "file");
    row.content = content.ref;
    row.size = content.size;
    ctx.usageDelta += content.size;
  }
  if (o.type !== undefined) row.type = o.type;
  if (o.meta !== undefined) row.meta = { ...o.meta };
  ctx.tx.putNode(row);
  if (content.ref && "object" in content.ref) ctx.live.push(content.ref.object);
  ctx.changes.push({ type: old ? "modify" : "create", path, kind: "file", etag: etagOf(row), size: row.size });
  return row;
}

async function removeNode(ctx: Ctx, path: string, recursive: boolean): Promise<void> {
  if (path === "") throw storageError("E_STORAGE_INVALID", "the root of a domain cannot be removed", { path, domain: ctx.dom.id });
  const row = await ctx.mustResolve(path);
  if (row.kind === "directory" && !recursive && !(await ctx.isEmpty(row))) {
    throw storageError("E_STORAGE_NOT_EMPTY", `"${path}" is not empty`, { path, domain: ctx.dom.id });
  }
  await ctx.removeOrTrash(row);
  ctx.changes.push({ type: "delete", path, kind: row.kind });
}

async function moveNode(ctx: Ctx, from: string, to: string, overwrite: boolean): Promise<NodeRow> {
  if (from === "" || to === "") throw storageError("E_STORAGE_INVALID", "the root of a domain cannot be moved", { path: from, domain: ctx.dom.id });
  const src = await ctx.mustResolve(from);
  if (from === to) return src;
  if (src.kind === "directory" && isWithin(to, from)) {
    throw storageError("E_STORAGE_INVALID", `cannot move "${from}" into itself`, { path: to, domain: ctx.dom.id });
  }
  const dir = await ctx.dirFor(to, false);
  const name = baseName(to);
  const dst = await ctx.tx.getChild(ctx.d, dir.n, name);
  if (dst) {
    if (!overwrite) throw storageError("E_STORAGE_EXISTS", `"${to}" exists`, { path: to, domain: ctx.dom.id });
    if (dst.kind === "directory" && src.kind !== "directory") throw storageError("E_STORAGE_IS_DIR", `"${to}" is a directory`, { path: to, domain: ctx.dom.id });
    if (dst.kind !== "directory" && src.kind === "directory") throw storageError("E_STORAGE_NOT_DIR", `"${to}" is a file`, { path: to, domain: ctx.dom.id });
    if (dst.kind === "directory" && !(await ctx.isEmpty(dst))) throw storageError("E_STORAGE_NOT_EMPTY", `"${to}" is not empty`, { path: to, domain: ctx.dom.id });
    await ctx.removeTree(dst);
  }
  const moved: NodeRow = { ...src, parent: dir.n, name, gen: src.gen + 1, ctime: ctx.now };
  ctx.tx.putNode(moved);
  ctx.changes.push({ type: "move", path: to, oldPath: from, kind: src.kind, etag: etagOf(moved) });
  return moved;
}

async function setMetaNode(ctx: Ctx, path: string, meta: Record<string, string> | null, type: string | null | undefined): Promise<NodeRow> {
  checkMeta(meta);
  const row = await ctx.mustResolve(path);
  const next: NodeRow = { ...row, gen: row.gen + 1, ctime: ctx.now };
  if (meta === null) delete next.meta;
  else next.meta = { ...meta };
  if (type === null) delete next.type;
  else if (type !== undefined) next.type = type;
  ctx.tx.putNode(next);
  ctx.changes.push({ type: "modify", path, kind: row.kind, etag: etagOf(next), size: row.size });
  return next;
}

/** A StorageBackend made of a metadata database and a content store (docs/design/03 §3.4.3). */
export class TreeBackend implements StorageBackend {
  readonly kind: string;
  readonly caps: BackendCaps;
  readonly meta: MetaDb;
  readonly content: ContentBackend;
  readonly locks: LockManagerLike;
  readonly graceMs: number;
  readonly inlineMax: number;
  readonly #estimate: TreeBackendOptions["estimate"];
  readonly #timers = new Set<ReturnType<typeof setTimeout>>();
  readonly #draining = new Set<string>();
  readonly #groups = new Map<string, Group>();
  readonly #reserved = new Map<string, number>();

  /** Bytes open rw handles of a domain have grown by and not committed yet. */
  reserved(id: DomainId): number {
    return this.#reserved.get(id) ?? 0;
  }

  readonly #usage = new Map<string, number>();

  /** The domain's usage as of its last commit seen here. */
  usageOf(id: DomainId): number {
    return this.#usage.get(id) ?? 0;
  }

  noteUsage(id: DomainId, usage: number): void {
    this.#usage.set(id, usage);
  }

  reserve(id: DomainId, delta: number): void {
    const v = (this.#reserved.get(id) ?? 0) + delta;
    if (v <= 0) this.#reserved.delete(id);
    else this.#reserved.set(id, v);
  }
  readonly trashOver: number;
  #closed = false;

  constructor(o: TreeBackendOptions) {
    this.kind = o.kind;
    this.meta = o.meta;
    this.content = o.content;
    this.locks = o.locks;
    this.graceMs = o.graceMs ?? 30_000;
    this.inlineMax = o.inlineMax ?? INLINE_MAX;
    this.trashOver = o.trashOver ?? INLINE_DELETE_MAX;
    this.#estimate = o.estimate;
    this.caps = {
      randomAccess: true,
      atomicReplace: true,
      atomicBatch: true,
      blobRead: o.content.nativeBlob ? "native" : "copy",
      crossContext: o.crossContext,
      externalChanges: false,
      persistent: o.persistent,
    };
  }

  async openDomain(id: DomainId, options: { create?: boolean } = {}): Promise<DomainStore> {
    let row = await this.meta.read((tx) => tx.getDomain(id));
    if (!row) {
      if (!options.create) throw storageError("E_STORAGE_NOT_FOUND", `storage domain "${id}" does not exist`, { domain: id });
      row = await this.meta.write(async (tx) => {
        const again = await tx.getDomain(id);
        if (again) return again;
        const now = Date.now();
        const made: DomainRow = { id, no: await tx.nextDomainNo(), nextN: ROOT_N + 1, usage: NODE_OVERHEAD, quota: null, acl: null, created: now };
        tx.putDomain(made);
        tx.putNode({ d: made.no, n: ROOT_N, parent: 0, name: "", kind: "directory", size: 0, mtime: now, ctime: now, gen: 1, content: null });
        return made;
      });
    }
    return new TreeDomain(this, id);
  }

  async domainInfo(id: DomainId): Promise<DomainInfo | null> {
    const row = await this.meta.read((tx) => tx.getDomain(id));
    return row ? toDomainInfo(row) : null;
  }

  async listDomains(): Promise<DomainInfo[]> {
    return (await this.meta.read((tx) => tx.listDomains())).map(toDomainInfo);
  }

  async deleteDomain(id: DomainId): Promise<void> {
    const doomed = await this.meta.write(async (tx) => {
      const dom = await tx.getDomain(id);
      if (!dom) return [];
      const ctx = new Ctx(tx, dom);
      const root = await tx.getNode(dom.no, ROOT_N);
      if (root) await ctx.removeTree(root);
      for (const t of await tx.listChildren(dom.no, TRASH_N)) await ctx.removeTree(t);
      for (const o of ctx.doomed) tx.putObject({ id: o, state: "doomed", since: ctx.now });
      tx.deleteDomain(id);
      return ctx.doomed;
    });
    this.scheduleCollect(doomed);
  }

  async estimate() {
    if (this.#estimate) return this.#estimate();
    const usage = (await this.listDomains()).reduce((s, d) => s + d.usage, 0);
    return { usage, quota: Number.MAX_SAFE_INTEGER, persisted: false };
  }

  async journalSince(seq: number) {
    const rows = await this.meta.read((tx) => tx.journalSince(seq));
    return rows.map((r) => ({ seq: r.seq, domain: r.domain, changes: r.changes }));
  }

  /** @internal Runs fn in one write transaction of a domain, with its quota check, journal and object states. */
  async mutate<T>(id: DomainId, fn: (ctx: Ctx) => Promise<T>, onAbort?: () => Promise<void>): Promise<Mutation<T>> {
    let outs: Array<Applied<unknown>>;
    try {
      outs = await this.meta.write((tx) => this.#apply(tx, id, [fn]));
    } catch (e) {
      if (onAbort) await onAbort().catch(() => undefined);
      throw toStorageError(e, { domain: id });
    }
    return this.#done(id, outs[0]!) as Mutation<T>;
  }

  /**
   * @internal
   * Group commit (docs/design/03 §3.11): independent small mutations of a domain that arrive
   * while a transaction is running are applied together in the next one, up to 64 at a time.
   * The first one never waits. If the group fails (a conflict, a full domain), each is
   * applied again on its own, so one failure never takes the others with it.
   */
  mutateGrouped<T>(id: DomainId, fn: (ctx: Ctx) => Promise<T>): Promise<Mutation<T>> {
    return new Promise<Mutation<T>>((resolve, reject) => {
      let g = this.#groups.get(id);
      if (!g) {
        g = { jobs: [], running: false };
        this.#groups.set(id, g);
      }
      g.jobs.push({ fn: fn as (ctx: Ctx) => Promise<unknown>, resolve: resolve as (m: Mutation<unknown>) => void, reject });
      if (!g.running) void this.#runGroups(id, g);
    });
  }

  async #runGroups(id: DomainId, g: Group): Promise<void> {
    g.running = true;
    try {
      while (g.jobs.length > 0) {
        const jobs = g.jobs.splice(0, GROUP_MAX);
        if (jobs.length === 1) {
          const job = jobs[0]!;
          await this.mutate(id, job.fn).then(job.resolve, job.reject);
          continue;
        }
        let outs: Array<Applied<unknown>> | null = null;
        try {
          outs = await this.meta.write((tx) => this.#apply(tx, id, jobs.map((j) => j.fn)));
        } catch {
          outs = null;
        }
        if (outs) {
          jobs.forEach((j, i) => j.resolve(this.#done(id, outs![i]!)));
        } else {
          for (const job of jobs) await this.mutate(id, job.fn).then(job.resolve, job.reject);
        }
      }
    } finally {
      g.running = false;
      if (g.jobs.length === 0) this.#groups.delete(id);
    }
  }

  /** Applies mutations in one transaction, each with its quota check and journal row. */
  async #apply(tx: MetaTxn, id: DomainId, fns: Array<(ctx: Ctx) => Promise<unknown>>): Promise<Array<Applied<unknown>>> {
    const dom = await tx.getDomain(id);
    if (!dom) throw storageError("E_STORAGE_NOT_FOUND", `storage domain "${id}" does not exist`, { domain: id });
    const outs: Array<Applied<unknown>> = [];
    for (const fn of fns) {
      const ctx = new Ctx(tx, dom);
      ctx.trashOver = this.trashOver;
      const value = await fn(ctx);
      if (ctx.usageDelta > 0 && dom.quota !== null && dom.usage + ctx.usageDelta > dom.quota) {
        throw storageError("E_STORAGE_QUOTA", `storage domain "${id}" is full (${dom.quota} bytes)`, { domain: id, reason: "domain-quota" });
      }
      dom.usage += ctx.usageDelta;
      for (const o of ctx.live) tx.putObject({ id: o, state: "live", since: ctx.now });
      for (const o of ctx.doomed) tx.putObject({ id: o, state: "doomed", since: ctx.now });
      const r: Applied<unknown> = { value, changes: ctx.changes, doomed: ctx.doomed };
      if (ctx.changes.length > 0) {
        const seq = await tx.appendJournal(id, ctx.changes);
        if (seq % 1000 === 0) tx.trimJournal(seq - JOURNAL_KEEP);
        r.seq = seq;
      }
      if (ctx.trashed) r.trashed = true;
      outs.push(r);
    }
    tx.putDomain(dom);
    this.#usage.set(id, dom.usage);
    return outs;
  }

  #done<T>(id: DomainId, out: Applied<T>): Mutation<T> {
    this.scheduleCollect(out.doomed);
    if (out.trashed) this.#later(() => this.drain(id));
    const m: Mutation<T> = { value: out.value, changes: out.changes };
    if (out.seq !== undefined) m.seq = out.seq;
    return m;
  }

  /** Starts writing a new object; the returned writer holds the object's lock until it is released. */
  async newObject(): Promise<{ writer: ContentWriter; lock: HeldLock; discard: () => Promise<void> }> {
    const id = newObjectId();
    const lock = (await acquire(this.locks, `graft:obj:${id}`, { mode: "exclusive" }))!;
    await this.meta.write(async (tx) => tx.putObject({ id, state: "writing", since: Date.now() }));
    let writer: ContentWriter;
    try {
      writer = await this.content.create(id);
    } catch (e) {
      lock.release();
      await this.meta.write(async (tx) => tx.deleteObject(id)).catch(() => undefined);
      throw toStorageError(e);
    }
    const discard = async () => {
      await writer.abort().catch(() => undefined);
      await this.content.remove(id).catch(() => undefined);
      await this.meta.write(async (tx) => tx.deleteObject(id)).catch(() => undefined);
      lock.release();
    };
    return { writer, lock, discard };
  }

  /** Holds an object against collection while it is read. */
  pin(id: string): Promise<HeldLock> {
    return acquire(this.locks, `graft:obj:${id}`, { mode: "shared" }) as Promise<HeldLock>;
  }

  scheduleCollect(ids: string[]): void {
    if (ids.length === 0 || this.#closed) return;
    const t = setTimeout(() => {
      this.#timers.delete(t);
      void this.collect(ids);
    }, this.graceMs);
    this.#timers.add(t);
  }

  /** Removes doomed objects nobody reads; those still read are left for the next sweep. */
  async collect(ids: string[]): Promise<void> {
    for (const id of ids) {
      const lock = await acquire(this.locks, `graft:obj:${id}`, { mode: "exclusive", ifAvailable: true });
      if (!lock) continue;
      try {
        const row = await this.meta.read((tx) => tx.getObject(id));
        if (!row || row.state === "live") continue;
        await this.content.remove(id).catch(() => undefined);
        await this.meta.write(async (tx) => tx.deleteObject(id));
      } finally {
        lock.release();
      }
    }
  }

  #later(fn: () => Promise<void>): void {
    if (this.#closed) return;
    const t = setTimeout(() => {
      this.#timers.delete(t);
      void fn().catch(() => undefined);
    }, 0);
    this.#timers.add(t);
  }

  /** Deletes what removals left in a domain's trash, a few hundred nodes per transaction. */
  async drain(id: DomainId): Promise<void> {
    if (this.#draining.has(id)) return;
    this.#draining.add(id);
    try {
      for (;;) {
        if (this.#closed) return;
        const { value: more } = await this.mutate(id, async (ctx) => {
          const roots = await ctx.tx.listChildren(ctx.d, TRASH_N, undefined, 1);
          if (roots.length === 0) return false;
          await ctx.removeSome(roots[0]!, DRAIN_STEP);
          return true;
        });
        if (!more) return;
      }
    } finally {
      this.#draining.delete(id);
    }
  }

  async sweep(): Promise<void> {
    for (const d of await this.listDomains()) await this.drain(d.id).catch(() => undefined);
    const now = Date.now();
    const [doomed, writing] = await this.meta.read(async (tx) => [await tx.objectsIn("doomed"), await tx.objectsIn("writing")] as const);
    await this.collect([
      ...doomed.filter((o) => now - o.since >= this.graceMs).map((o) => o.id),
      ...writing.filter((o) => now - o.since >= WRITING_STALE_MS).map((o) => o.id),
    ]);
  }

  async close(): Promise<void> {
    this.#closed = true;
    for (const t of this.#timers) clearTimeout(t);
    this.#timers.clear();
    this.meta.close?.();
  }
}

function toDomainInfo(r: DomainRow): DomainInfo {
  return { id: r.id, created: r.created, usage: r.usage, quota: r.quota, acl: r.acl ? structuredClone(r.acl) : null };
}

async function* chunksOf(data: Uint8Array | Blob): AsyncIterable<Uint8Array> {
  if (data instanceof Uint8Array) {
    for (let at = 0; at < data.length; at += COPY_CHUNK) yield data.subarray(at, at + COPY_CHUNK);
    return;
  }
  const reader = data.stream().getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return;
    yield value;
  }
}

class TreeDomain implements DomainStore {
  constructor(
    readonly backend: TreeBackend,
    readonly id: DomainId,
  ) {}

  #read<T>(fn: (ctx: Ctx) => Promise<T>): Promise<T> {
    return this.backend.meta
      .read(async (tx) => {
        const dom = await tx.getDomain(this.id);
        if (!dom) throw storageError("E_STORAGE_NOT_FOUND", `storage domain "${this.id}" does not exist`, { domain: this.id });
        return fn(new Ctx(tx, dom));
      })
      .catch((e) => {
        throw toStorageError(e, { domain: this.id });
      });
  }

  async info(): Promise<DomainInfo> {
    const r = await this.backend.domainInfo(this.id);
    if (!r) throw storageError("E_STORAGE_NOT_FOUND", `storage domain "${this.id}" does not exist`, { domain: this.id });
    return r;
  }

  async setAcl(acl: DomainAcl | null): Promise<void> {
    await this.backend.mutate(this.id, async (ctx) => {
      ctx.dom.acl = acl ? structuredClone(acl) : null;
    });
  }

  async setQuota(bytes: number | null): Promise<void> {
    await this.backend.mutate(this.id, async (ctx) => {
      ctx.dom.quota = bytes;
    });
  }

  stat(path: string): Promise<NodeInfo> {
    const p = normalizePath(path);
    return this.#read(async (ctx) => info(await ctx.mustResolve(p), p));
  }

  list(path: string, options: { cursor?: string; limit?: number } = {}): Promise<ListResult> {
    const p = normalizePath(path);
    const limit = Math.max(1, Math.min(options.limit ?? LIST_MAX, LIST_MAX));
    return this.#read(async (ctx) => {
      const dir = await ctx.mustResolve(p);
      if (dir.kind !== "directory") throw storageError("E_STORAGE_NOT_DIR", `"${p}" is not a directory`, { path: p, domain: this.id });
      const rows = await ctx.tx.listChildren(ctx.d, dir.n, options.cursor, limit + 1);
      const page = rows.slice(0, limit);
      const out: ListResult = { entries: page.map((r) => info(r, p === "" ? r.name : `${p}/${r.name}`)) };
      if (rows.length > limit) out.cursor = page[page.length - 1]!.name;
      return out;
    });
  }

  async mkdir(path: string, options: { recursive?: boolean } = {}): Promise<Mutation> {
    const p = normalizePath(path);
    return this.backend.mutate(this.id, async (ctx) => info(await mkdir(ctx, p, options.recursive ?? false), p));
  }

  async remove(path: string, options: { recursive?: boolean } = {}): Promise<Mutation<void>> {
    const p = normalizePath(path);
    return this.backend.mutate(this.id, (ctx) => removeNode(ctx, p, options.recursive ?? false));
  }

  async move(from: string, to: string, options: { overwrite?: boolean } = {}): Promise<Mutation> {
    const f = normalizePath(from);
    const t = normalizePath(to);
    return this.backend.mutate(this.id, async (ctx) => info(await moveNode(ctx, f, t, options.overwrite ?? false), t));
  }

  async copy(from: string, to: string, options: { overwrite?: boolean } = {}): Promise<Mutation> {
    const f = normalizePath(from);
    const t = normalizePath(to);
    if (f === "" || t === "") throw storageError("E_STORAGE_INVALID", "the root of a domain cannot be copied", { domain: this.id });
    type Item = { row: NodeRow; rel: string; bytes?: Uint8Array };
    const items = await this.#read(async (ctx) => {
      const src = await ctx.mustResolve(f);
      if (src.kind === "directory" && isWithin(t, f)) throw storageError("E_STORAGE_INVALID", `cannot copy "${f}" into itself`, { path: t, domain: this.id });
      const out: Item[] = [];
      const walk = async (row: NodeRow, rel: string): Promise<void> => {
        const item: Item = { row, rel };
        if (row.content && "inline" in row.content) item.bytes = (await ctx.tx.getInline(row.content.inline)) ?? new Uint8Array(0);
        out.push(item);
        if (row.kind === "directory") {
          let after: string | undefined;
          for (;;) {
            const kids = await ctx.tx.listChildren(ctx.d, row.n, after, 256);
            for (const k of kids) await walk(k, rel === "" ? k.name : `${rel}/${k.name}`);
            if (kids.length < 256) break;
            after = kids[kids.length - 1]!.name;
          }
        }
      };
      await walk(src, "");
      return out;
    });
    const objects = new Map<Item, { id: string; discard: () => Promise<void>; lock: HeldLock }>();
    const discardAll = async () => {
      for (const o of objects.values()) await o.discard();
    };
    try {
      for (const item of items) {
        const ref = item.row.content;
        if (!ref || !("object" in ref)) continue;
        const pin = await this.backend.pin(ref.object);
        try {
          const { writer, discard, lock } = await this.backend.newObject();
          objects.set(item, { id: writer.id, discard, lock });
          const size = await this.backend.content.size(ref.object);
          for (let at = 0; at < size; at += COPY_CHUNK) await writer.write(await this.backend.content.read(ref.object, at, COPY_CHUNK));
          await writer.close();
        } finally {
          pin.release();
        }
      }
    } catch (e) {
      await discardAll();
      throw toStorageError(e, { domain: this.id });
    }
    try {
      return await this.backend.mutate(
        this.id,
        async (ctx) => {
          const dir = await ctx.dirFor(t, false);
          const name = baseName(t);
          const dst = await ctx.tx.getChild(ctx.d, dir.n, name);
          const top = items[0]!.row;
          if (dst) {
            if (!(options.overwrite ?? false)) throw storageError("E_STORAGE_EXISTS", `"${t}" exists`, { path: t, domain: this.id });
            if (dst.kind !== top.kind) throw storageError(dst.kind === "directory" ? "E_STORAGE_IS_DIR" : "E_STORAGE_NOT_DIR", `"${t}" is a ${dst.kind}`, { path: t, domain: this.id });
            if (dst.kind === "directory" && !(await ctx.isEmpty(dst))) throw storageError("E_STORAGE_NOT_EMPTY", `"${t}" is not empty`, { path: t, domain: this.id });
            await ctx.removeTree(dst);
          }
          const made = new Map<string, NodeRow>();
          for (const item of items) {
            const parent = item.rel === "" ? dir : made.get(parentPath(item.rel))!;
            const row = ctx.newNode(parent, item.rel === "" ? name : baseName(item.rel), item.row.kind);
            if (item.row.type !== undefined) row.type = item.row.type;
            if (item.row.meta !== undefined) row.meta = { ...item.row.meta };
            if (item.row.kind === "file") {
              row.size = item.row.size;
              ctx.usageDelta += row.size;
              if (item.bytes) {
                const id = newObjectId();
                ctx.tx.putInline(id, item.bytes);
                row.content = { inline: id };
              } else if (objects.has(item)) {
                row.content = { object: objects.get(item)!.id };
                ctx.live.push(objects.get(item)!.id);
              }
            }
            ctx.tx.putNode(row);
            made.set(item.rel, row);
          }
          const root = made.get("")!;
          ctx.changes.push({ type: "create", path: t, kind: root.kind, etag: etagOf(root), size: root.size });
          return info(root, t);
        },
        discardAll,
      );
    } finally {
      for (const o of objects.values()) o.lock.release();
    }
  }

  async read(path: string, offset = 0, length = Number.MAX_SAFE_INTEGER): Promise<{ data: Uint8Array; info: NodeInfo }> {
    const p = normalizePath(path);
    for (let attempt = 0; ; attempt++) {
      const { row, bytes } = await this.#read(async (ctx) => {
        const row = await ctx.mustResolve(p);
        if (row.kind !== "file") throw storageError("E_STORAGE_IS_DIR", `"${p}" is a directory`, { path: p, domain: this.id });
        const bytes = row.content && "inline" in row.content ? await ctx.tx.getInline(row.content.inline) : undefined;
        return { row, bytes };
      });
      const i = info(row, p);
      if (!row.content) return { data: new Uint8Array(0), info: i };
      if ("inline" in row.content) {
        const all = bytes ?? new Uint8Array(0);
        const end = Math.min(all.length, offset + length);
        return { data: all.slice(Math.min(offset, end), end), info: i };
      }
      const pin = await this.backend.pin(row.content.object);
      try {
        const len = Math.min(length, Math.max(0, row.size - offset));
        return { data: await this.backend.content.read(row.content.object, offset, len), info: i };
      } catch (e) {
        if (attempt === 0 && (e as { name?: string }).name === "NotFoundError") continue;
        throw toStorageError(e, { path: p, domain: this.id });
      } finally {
        pin.release();
      }
    }
  }

  async blob(path: string): Promise<Blob> {
    const p = normalizePath(path);
    const { row, bytes } = await this.#read(async (ctx) => {
      const row = await ctx.mustResolve(p);
      if (row.kind !== "file") throw storageError("E_STORAGE_IS_DIR", `"${p}" is a directory`, { path: p, domain: this.id });
      const bytes = row.content && "inline" in row.content ? await ctx.tx.getInline(row.content.inline) : undefined;
      return { row, bytes };
    });
    const opts = row.type ? { type: row.type } : {};
    if (!row.content) return new Blob([], opts);
    if ("inline" in row.content) return new Blob([(bytes ?? new Uint8Array(0)) as Uint8Array<ArrayBuffer>], opts);
    try {
      const b = await this.backend.content.blob(row.content.object, row.type);
      return b.size === row.size ? b : b.slice(0, row.size, row.type);
    } catch (e) {
      throw toStorageError(e, { path: p, domain: this.id });
    }
  }

  async write(path: string, data: Uint8Array | Blob, options: WriteOptions = {}): Promise<Mutation> {
    const p = normalizePath(path);
    const size = data instanceof Uint8Array ? data.length : data.size;
    if (size <= this.backend.inlineMax) {
      const bytes = data instanceof Uint8Array ? data : new Uint8Array(await data.arrayBuffer());
      return this.backend.mutateGrouped(this.id, async (ctx) => {
        let ref: ContentRef = null;
        if (bytes.length > 0) {
          const id = newObjectId();
          ctx.tx.putInline(id, bytes);
          ref = { inline: id };
        }
        return info(await writeNode(ctx, p, { ref, size: bytes.length }, options), p);
      });
    }
    const up = await this.upload(p, { ...options, sizeHint: size });
    try {
      for await (const chunk of chunksOf(data)) await up.write(chunk);
    } catch (e) {
      await up.abort();
      throw toStorageError(e, { path: p, domain: this.id });
    }
    return up.commit();
  }

  async upload(path: string, options: WriteOptions = {}): Promise<Upload> {
    const p = normalizePath(path);
    if (p === "") throw storageError("E_STORAGE_IS_DIR", "the root is a directory", { path: p, domain: this.id });
    const quota = await this.#read(async (ctx) => {
      if (!options.createParents) await ctx.dirFor(p, false);
      const old = await ctx.resolve(p);
      if (old?.kind === "directory") throw storageError("E_STORAGE_IS_DIR", `"${p}" is a directory`, { path: p, domain: this.id });
      if (old && options.ifNoneMatch === "*") throw storageError("E_STORAGE_EXISTS", `"${p}" exists`, { path: p, domain: this.id });
      if (options.ifMatch !== undefined && (!old || etagOf(old) !== options.ifMatch)) {
        throw storageError("E_STORAGE_CONFLICT", `"${p}" changed`, { path: p, domain: this.id });
      }
      return ctx.dom.quota === null ? null : ctx.dom.quota - ctx.dom.usage + (old?.size ?? 0);
    });
    const full = () => storageError("E_STORAGE_QUOTA", `storage domain "${this.id}" is full`, { domain: this.id, path: p, reason: "domain-quota" });
    if (quota !== null && (options.sizeHint ?? 0) > quota) throw full();
    const { writer, lock, discard } = await this.backend.newObject();
    let written = 0;
    let state: "open" | "done" = "open";
    const backend = this.backend;
    const id = this.id;
    return {
      get written() {
        return written;
      },
      async write(chunk: Uint8Array) {
        if (state !== "open") throw storageError("E_STORAGE_CLOSED", "the upload is finished", { path: p, domain: id });
        if (quota !== null && written + chunk.length > quota) {
          state = "done";
          await discard();
          throw full();
        }
        try {
          await writer.write(chunk);
        } catch (e) {
          state = "done";
          await discard();
          throw toStorageError(e, { path: p, domain: id });
        }
        written += chunk.length;
      },
      async commit() {
        if (state !== "open") throw storageError("E_STORAGE_CLOSED", "the upload is finished", { path: p, domain: id });
        state = "done";
        try {
          const size = await writer.close();
          return await backend.mutate(id, async (ctx) => info(await writeNode(ctx, p, { ref: { object: writer.id }, size }, options), p), discard);
        } catch (e) {
          await discard();
          throw toStorageError(e, { path: p, domain: id });
        } finally {
          lock.release();
        }
      },
      async abort() {
        if (state !== "open") return;
        state = "done";
        await discard();
      },
    };
  }

  async open(path: string, mode: Access, options: { create?: boolean; lock?: NodeLockHook } = {}): Promise<BackendFile> {
    const p = normalizePath(path);
    const look = () =>
      this.#read(async (ctx) => {
        const row = await ctx.resolve(p);
        const bytes = row?.content && "inline" in row.content ? await ctx.tx.getInline(row.content.inline) : undefined;
        this.backend.noteUsage(this.id, ctx.dom.usage);
        return { row, bytes, quota: ctx.dom.quota };
      });
    let found = await look();
    if (!found.row) {
      if (!(options.create && mode === "rw")) throw notFound(p, this.id);
      await this.write(p, new Uint8Array(0), { ifNoneMatch: "*" }).catch((e) => {
        if ((e as { code?: string }).code !== "E_STORAGE_EXISTS") throw e;
      });
      found = await look();
      if (!found.row) throw notFound(p, this.id);
    }
    let row = found.row;
    if (row.kind !== "file") throw storageError("E_STORAGE_IS_DIR", `"${p}" is a directory`, { path: p, domain: this.id });
    const key = keyOf(row);
    if (options.lock) await options.lock(key);

    if (mode === "r") {
      if (!row.content || "inline" in row.content) return snapshotFile(key, found.bytes ?? new Uint8Array(0), () => info(row, p));
      const object = row.content.object;
      const pin = await this.backend.pin(object);
      let file: RandomFile;
      try {
        file = await this.backend.content.open(object, "r");
      } catch (e) {
        pin.release();
        throw toStorageError(e, { path: p, domain: this.id });
      }
      return wrapFile("r", key, file, async () => {
        await file.close().catch(() => undefined);
        pin.release();
        return { value: await this.stat(p).catch(() => info(row, p)), changes: [] };
      });
    }

    // rw: work in place on an object; inline or empty content becomes one first.
    if (!row.content || "inline" in row.content) {
      const { writer, lock, discard } = await this.backend.newObject();
      try {
        if (found.bytes && found.bytes.length > 0) await writer.write(found.bytes);
        await writer.close();
        const gen = row.gen;
        const m = await this.backend.mutate(
          this.id,
          async (ctx) => {
            const cur = await ctx.tx.getNode(ctx.d, row.n);
            if (!cur || cur.gen !== gen) throw storageError("E_STORAGE_BUSY", `"${p}" changed while it was opened`, { path: p, domain: this.id });
            ctx.release(cur.content);
            const next: NodeRow = { ...cur, content: { object: writer.id } };
            ctx.tx.putNode(next);
            ctx.live.push(writer.id);
            return next;
          },
          discard,
        );
        row = m.value;
      } finally {
        lock.release();
      }
    }
    const object = (row.content as { object: string }).object;
    const pin = await this.backend.pin(object);
    let file: RandomFile;
    try {
      file = await this.backend.content.open(object, "rw");
    } catch (e) {
      pin.release();
      throw toStorageError(e, { path: p, domain: this.id });
    }
    const startSize = row.size;
    // Growth of open rw handles counts against the domain's quota together, as it is not in
    // its usage until a flush or close commits it: one handle per file cannot each take the room.
    const quota = found.quota;
    let size = startSize;
    let committed = 0; // growth since open that a flush put in the domain's usage
    let reserved = 0; // growth since open not committed yet
    const domainId = this.id;
    const reserve = (newSize: number) => {
      const need = Math.max(0, newSize - startSize) - committed - reserved;
      if (need <= 0) return;
      if (quota !== null && this.backend.usageOf(domainId) + this.backend.reserved(domainId) + need > quota) throw full();
      this.backend.reserve(domainId, need);
      reserved += need;
    };
    const settled = () => {
      committed += reserved;
      this.backend.reserve(domainId, -reserved);
      reserved = 0;
    };
    const unreserve = () => {
      this.backend.reserve(domainId, -reserved);
      reserved = 0;
    };
    const n = row.n;
    const full = () => storageError("E_STORAGE_QUOTA", `storage domain "${this.id}" is full`, { domain: this.id, path: p, reason: "domain-quota" });
    let written = false;
    const commit = (finalSize: number) =>
      this.backend.mutate(this.id, async (ctx) => {
        const cur = await ctx.tx.getNode(ctx.d, n);
        // Replaced meanwhile by a whole-file write: that version stands.
        if (!cur || !cur.content || !("object" in cur.content) || cur.content.object !== object) {
          return cur ? info(cur, p) : info(row, p);
        }
        if (!written && cur.size === finalSize) return info(cur, p);
        written = false;
        const next: NodeRow = { ...cur, size: finalSize, mtime: ctx.now, gen: cur.gen + 1 };
        ctx.usageDelta += finalSize - cur.size;
        ctx.tx.putNode(next);
        ctx.changes.push({ type: "modify", path: p, kind: "file", etag: etagOf(next), size: finalSize });
        return info(next, p);
      });
    return {
      mode: "rw",
      key,
      size: () => file.size(),
      read: (offset, length) => file.read(offset, length),
      write: async (offset, data) => {
        const end = offset + data.length;
        if (end > size) reserve(end);
        const w = await file.write(offset, data);
        size = Math.max(size, end);
        written = true;
        return w;
      },
      truncate: async (to) => {
        if (to > size) reserve(to);
        await file.truncate(to);
        size = to;
        written = true;
      },
      // A flush makes the bytes durable and their size the node's, as fsync does.
      flush: async () => {
        await file.flush();
        const m = await commit(await file.size());
        settled();
        return m;
      },
      close: async () => {
        try {
          await file.flush();
          const finalSize = await file.size();
          await file.close();
          return await commit(finalSize);
        } finally {
          unreserve();
          pin.release();
        }
      },
    };
  }

  async setMeta(path: string, meta: Record<string, string> | null, type?: string | null): Promise<Mutation> {
    const p = normalizePath(path);
    return this.backend.mutate(this.id, async (ctx) => info(await setMetaNode(ctx, p, meta, type), p));
  }

  async batch(ops: BatchOp[]): Promise<Mutation<Array<NodeInfo | null>>> {
    if (ops.length > 1000) throw storageError("E_STORAGE_INVALID", "a batch has at most 1000 operations", { domain: this.id });
    type Prepared = { ref: ContentRef; size: number; bytes?: Uint8Array; object?: { discard: () => Promise<void>; lock: HeldLock } };
    const prepared: Array<Prepared | null> = [];
    const discardAll = async () => {
      for (const pr of prepared) if (pr?.object) await pr.object.discard();
    };
    try {
      for (const op of ops) {
        if (op.op !== "write") {
          prepared.push(null);
          continue;
        }
        const size = op.data instanceof Uint8Array ? op.data.length : op.data.size;
        if (size <= this.backend.inlineMax) {
          const bytes = op.data instanceof Uint8Array ? op.data : new Uint8Array(await op.data.arrayBuffer());
          prepared.push({ ref: null, size, bytes });
          continue;
        }
        const { writer, lock, discard } = await this.backend.newObject();
        prepared.push({ ref: { object: writer.id }, size, object: { discard, lock } });
        for await (const chunk of chunksOf(op.data)) await writer.write(chunk);
        await writer.close();
      }
    } catch (e) {
      await discardAll();
      for (const pr of prepared) pr?.object?.lock.release();
      throw toStorageError(e, { domain: this.id });
    }
    try {
      return await this.backend.mutate(
        this.id,
        async (ctx) => {
          const out: Array<NodeInfo | null> = [];
          for (let i = 0; i < ops.length; i++) {
            const op = ops[i]!;
            const p = normalizePath(op.path);
            switch (op.op) {
              case "write": {
                const pr = prepared[i]!;
                let ref = pr.ref;
                if (pr.bytes) {
                  if (pr.bytes.length > 0) {
                    const id = newObjectId();
                    ctx.tx.putInline(id, pr.bytes);
                    ref = { inline: id };
                  }
                }
                out.push(info(await writeNode(ctx, p, { ref, size: pr.size }, op.options), p));
                break;
              }
              case "delete":
                await removeNode(ctx, p, op.recursive ?? false);
                out.push(null);
                break;
              case "mkdir":
                out.push(info(await mkdir(ctx, p, op.recursive ?? false), p));
                break;
              case "move": {
                const t = normalizePath(op.to);
                out.push(info(await moveNode(ctx, p, t, op.overwrite ?? false), t));
                break;
              }
              default:
                throw storageError("E_STORAGE_INVALID", `unknown batch operation "${(op as { op: string }).op}"`);
            }
          }
          return out;
        },
        discardAll,
      );
    } finally {
      for (const pr of prepared) pr?.object?.lock.release();
    }
  }
}

function snapshotFile(key: string, bytes: Uint8Array, stat: () => NodeInfo): BackendFile {
  const ro = () => storageError("E_STORAGE_DENIED", "the handle is read-only");
  return {
    mode: "r",
    key,
    size: async () => bytes.length,
    read: async (offset, length) => bytes.slice(Math.min(offset, bytes.length), Math.min(bytes.length, offset + length)),
    write: async () => {
      throw ro();
    },
    truncate: async () => {
      throw ro();
    },
    flush: async () => {},
    close: async () => ({ value: stat(), changes: [] }),
  };
}

function wrapFile(mode: Access, key: string, file: RandomFile, close: () => Promise<Mutation>): BackendFile {
  const ro = () => storageError("E_STORAGE_DENIED", "the handle is read-only");
  return {
    mode,
    key,
    size: () => file.size(),
    read: (o, l) => file.read(o, l),
    write: async (o, d) => {
      if (mode === "r") throw ro();
      return file.write(o, d);
    },
    truncate: async (s) => {
      if (mode === "r") throw ro();
      return file.truncate(s);
    },
    flush: () => file.flush(),
    close,
  };
}

export { checkName, concatBytes };
