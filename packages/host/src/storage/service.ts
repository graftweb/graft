import type { Directory, StorageSession } from "@graftweb/app/storage";
import type { GraftError } from "@graftweb/protocol";
import {
  DEFAULT_LIMITS,
  HOST_SOURCE,
  isValidSharedName,
  isWithin,
  normalizePath,
  matchAccess,
  storageError,
  transfer,
  type Access,
  type CallContext,
  type ChangeRecord,
  type ConnectResult,
  type DomainId,
  type Lease,
  type LeaseGrant,
  type Source,
  type Subscription,
  type WatchFilter,
} from "@graftweb/protocol";
import type { ImportResult } from "./archive.js";
import type { BackendInfo, DomainAcl, DomainInfo, StorageBackend } from "./backend.js";
import type { BackendSpec } from "./backends.js";
import { casOnDirectory, contentStore, type ContentStore } from "./cas.js";
import type { BroadcastLike } from "./engine.js";
import type { EngineHandle } from "./handle.js";
import type { LockManagerLike } from "./locks.js";
import { workerEngine } from "./worker.js";

const MiB = 1024 * 1024;

/** The `storage` section of an app's manifest (docs/design/03 §3.3.2). */
export interface ManifestStorage {
  quota?: string | number;
  shared?: Array<{ name: string; access: Access; reason?: string }>;
  serve?: boolean;
}

export interface SharedStorageRequest {
  appId: string;
  name: string;
  access: Access;
  declared: boolean;
  /** null: the domain does not exist yet, and this request would create it. */
  acl: DomainAcl | null;
}

export type SharedStoragePolicy =
  | "declared"
  | "acl"
  | ((req: SharedStorageRequest) => boolean | Access | Promise<boolean | Access>);

export interface StorageQuotaPolicy {
  /** Default quota of an app's own domain. */
  app?: number;
  /** Default quota of a shared domain. */
  shared?: number;
  /** The most a manifest's storage.quota is granted; default: the app quota, so an app gets more only with the host's consent. */
  maxRequest?: number;
}

export interface ShareRequest {
  from: Source & { kind: "app" };
  to: string;
  domain: DomainId;
  path: string;
  kind: "file" | "directory";
  access: Access;
  ttlMs: number | null;
}

export interface StoragePolicy {
  sharedStorage?: SharedStoragePolicy;
  storageQuota?: StorageQuotaPolicy;
  /** May an app lend a path of its storage to another app (graft.fs.share)? Allowed by default. */
  shareStorage?: (req: ShareRequest) => boolean | Promise<boolean>;
}

/** The part of the host's router the storage service uses (docs/design/02 §5.1, §6.5). */
export interface StorageRouter {
  expose(name: string, fn: (...args: any[]) => unknown, options?: { allow?: "*" | "host" | readonly string[] }): unknown;
  defineEvent(name: string, options: { match?: (filter: unknown, payload: unknown, sub: { source: Source }) => boolean }): unknown;
  emit(name: string, payload: unknown, options?: { to?: string | string[] }): unknown;
  /** Channel events; a "disconnected" one ends the instance's storage session. */
  onChannel?(instanceId: string | "*", fn: (e: { type: string; instanceId: string; role?: string }) => void): () => void;
}

export interface StorageServiceOptions {
  /** A backend, or what to probe for ("auto" by default). */
  backend?: StorageBackend | BackendSpec;
  /**
   * Run the engine in this storage worker (docs/design/03 §3.2): OPFS random access needs it.
   * The worker runs "@graftweb/host/storage-worker"; `backend` must then be a BackendSpec.
   */
  worker?: Worker;
  router?: StorageRouter;
  policy?: StoragePolicy;
  /** The manifest's storage section of an installed app. */
  resolveApp?: (appId: string) => { storage?: ManifestStorage } | undefined | Promise<{ storage?: ManifestStorage } | undefined>;
  locks?: LockManagerLike;
  /** Cross-tab change channel; a BroadcastChannel("graft:fs") by default where it exists, null for none. */
  broadcast?: BroadcastLike | null;
  coalesceMs?: number;
}

export interface HostDomain {
  readonly id: DomainId;
  root(): Promise<Directory>;
  info(): Promise<DomainInfo>;
  usage(): Promise<number>;
  getAcl(): Promise<DomainAcl | null>;
  setAcl(acl: DomainAcl | null): Promise<void>;
  setQuota(bytes: number | null): Promise<void>;
  delete(): Promise<void>;
}

/** The host's own view of storage (docs/design/03 §3.3.3). */
export interface HostStorage {
  domain(id: DomainId): HostDomain;
  system(name: string): Promise<ContentStore>;
  domains(): Promise<DomainInfo[]>;
  usage(): Promise<Record<string, number>>;
  estimate(): Promise<{ usage: number; quota: number; persisted: boolean }>;
  requestPersistence(): Promise<boolean>;
  info(): BackendInfo;
  /** The domain as a ZIP archive, for backups (docs/design/03 §3.12); import() reads it back. */
  export(id: DomainId): ReadableStream<Uint8Array>;
  /** Writes an archive from export() into a domain; replace also removes what the archive does not have. */
  import(id: DomainId, archive: Blob, options?: { replace?: boolean }): Promise<ImportResult>;
  watch(id: DomainId, path: string, cb: (changes: ChangeRecord[]) => void, options?: { recursive?: boolean }): Subscription;
  on(type: "degraded" | "lost", fn: (detail: unknown) => void): Subscription;
  /** Loans in force between apps (graft.fs.share), for diagnostics. */
  leases(): Promise<Lease[]>;
  /** App instances with a storage session, and what they may use (diagnostics). */
  sessions(): Promise<Array<{ instanceId: string; appId: string; grants: Record<string, Access>; leases: string[] }>>;
}

export function parseQuota(q: string | number | undefined): number | undefined {
  if (q === undefined) return undefined;
  if (typeof q === "number") return Number.isFinite(q) && q >= 0 ? Math.floor(q) : undefined;
  const m = /^\s*(\d+(?:\.\d+)?)\s*(b|kb|kib|mb|mib|gb|gib)?\s*$/i.exec(q);
  if (!m) return undefined;
  const unit = (m[2] ?? "b").toLowerCase();
  const mult = unit === "b" ? 1 : unit.startsWith("k") ? 1024 : unit.startsWith("m") ? MiB : 1024 * MiB;
  return Math.floor(Number(m[1]) * mult);
}

/** Whether appId may create the shared domain `name`: its namespace must be the app id or a prefix of it. */
export function ownsNamespace(appId: string, name: string): boolean {
  const slash = name.indexOf("/");
  if (slash < 0) return false;
  const ns = name.slice(0, slash);
  return appId === ns || appId.startsWith(ns + ".");
}

function aclAccess(acl: DomainAcl, appId: string, instanceId = ""): Access | undefined {
  const src: Source = { kind: "app", appId, instanceId };
  if (acl.owner === appId || matchAccess(acl.writers, src)) return "rw";
  if (matchAccess(acl.readers, src)) return "r";
  return undefined;
}

const stronger = (a: Access | undefined, b: Access | undefined): Access | undefined => (a === "rw" || b === "rw" ? "rw" : (a ?? b));

interface AppSession {
  source: Source & { kind: "app" };
  grants: Record<string, Access>;
  leases: Map<string, LeaseGrant>;
}

interface LeaseEntry {
  lease: Lease;
  /** The lending instance: the lease ends with its session. */
  grantor: string;
  /** Survives the lending instance's navigations: ends only if it does not reconnect in time. */
  persistAcrossNavigation: boolean;
  timer?: ReturnType<typeof setTimeout>;
  orphanTimer?: ReturnType<typeof setTimeout>;
}

/** How long a lease kept across a navigation waits for its lender to come back. */
const RECONNECT_MS = 10_000;

const MAX_LEASE_MS = 7 * 24 * 3600 * 1000;

function wrapSubscription(unsubscribe: () => void): Subscription {
  return Object.assign(() => unsubscribe(), { subscribed: Promise.resolve(), onRevoked: () => undefined });
}

/**
 * The control plane of storage (docs/design/03 §3.2): answers graft.fs.connect and
 * graft.fs.requestShared, decides grants, hands out data-plane ports bound to them, and
 * turns committed changes into graft.fs.change events.
 */
export class StorageService {
  readonly engine: EngineHandle;
  readonly storage: HostStorage;
  readonly #info: BackendInfo;
  readonly #o: StorageServiceOptions;
  readonly #sessions = new Map<string, AppSession>();
  readonly #leases = new Map<string, LeaseEntry>();
  readonly #watchers = new Set<{ filter: WatchFilter; cb: (r: ChangeRecord[]) => void }>();
  /** The host's own session, with the Directory and File views: loaded on the host's first storage use. */
  #host: Promise<StorageSession> | null = null;
  readonly #systems = new Map<string, Promise<ContentStore>>();
  readonly #degraded = new Set<(d: unknown) => void>();
  readonly #lostFns = new Set<(d: unknown) => void>();
  #lost: { since: number; seen: number } | null = null;
  #unlisten: (() => void) | null = null;

  private constructor(engine: EngineHandle, o: StorageServiceOptions) {
    this.engine = engine;
    const info = engine.info;
    this.#info = info;
    this.#o = o;
    engine.onChanges((records) => this.#dispatch(records));
    this.storage = this.#hostStorage();
    if (o.router) this.#register(o.router);
    this.#listenPageCache();
  }

  /**
   * A page put in the back/forward cache keeps its workers frozen with their OPFS handles
   * and Web Locks, which would block the host's other tabs (docs/design/03 §3.8): every
   * session ends as the page goes in; apps reconnect on their next call.
   */
  #listenPageCache(): void {
    const w = globalThis as { addEventListener?: Window["addEventListener"]; removeEventListener?: Window["removeEventListener"]; document?: unknown };
    if (typeof w.addEventListener !== "function" || !w.document) return;
    const onHide = (ev: Event) => {
      if (!(ev as PageTransitionEvent).persisted) return;
      for (const id of [...this.#sessions.keys()]) void this.disconnect(id, "page hidden");
    };
    w.addEventListener("pagehide", onHide);
    this.#unlisten = () => w.removeEventListener?.("pagehide", onHide);
  }

  /**
   * The browser may clear the host's storage on its own (docs/design/03 §3.9): a note in
   * localStorage says the storage held data; finding it empty with the note there is a loss.
   */
  async #checkLost(): Promise<void> {
    const ls = (globalThis as { localStorage?: Storage }).localStorage;
    if (!ls || !this.#info.caps.persistent) return;
    const KEY = "graft-storage:seen";
    try {
      const raw = ls.getItem(KEY);
      const note = raw ? (JSON.parse(raw) as { since: number; seen: number }) : null;
      const domains = await this.engine.listDomains();
      const now = Date.now();
      if (domains.length === 0) {
        if (note) {
          this.#lost = note;
          ls.removeItem(KEY);
          for (const fn of this.#lostFns) fn(note);
        }
        return;
      }
      ls.setItem(KEY, JSON.stringify({ since: note?.since ?? now, seen: now }));
    } catch {
      // localStorage refused: nothing noted, nothing reported
    }
  }

  static async create(o: StorageServiceOptions = {}): Promise<StorageService> {
    if (o.worker) {
      if (o.backend && typeof o.backend === "object") throw new TypeError("a storage worker opens its own backend: pass a BackendSpec");
      const wo: Parameters<typeof workerEngine>[1] = {};
      if (typeof o.backend === "string") wo.backend = o.backend;
      if (o.coalesceMs !== undefined) wo.coalesceMs = o.coalesceMs;
      const service = new StorageService(await workerEngine(o.worker, wo), o);
      await service.#checkLost();
      return service;
    }
    // The engine and the backends load here, not with the host: with a storage worker the page never needs them.
    const handle = await (await import("./local.js")).openLocalEngine(o);
    void handle.sweep().catch(() => undefined);
    const service = new StorageService(handle, o);
    await service.#checkLost();
    return service;
  }

  get info(): BackendInfo {
    return this.#info;
  }

  // --- control plane ------------------------------------------------------------------

  /** graft.fs.connect: the app's own domain, the shared domains its ACLs already allow, and a port. */
  async connect(caller: Source): Promise<ConnectResult> {
    if (caller.kind !== "app") throw storageError("E_STORAGE_INVALID", "the host uses host.storage, not graft.fs.connect");
    const app = (await this.#o.resolveApp?.(caller.appId)) ?? {};
    const own = `app:${caller.appId}` as DomainId;
    const isNew = (await this.engine.domainInfo(own)) === null;
    await this.engine.ensureDomain(own);
    if (isNew) {
      const requested = parseQuota(app.storage?.quota);
      const q = this.#o.policy?.storageQuota ?? {};
      const base = q.app ?? 100 * MiB;
      await this.engine.setQuota(own, requested === undefined ? base : Math.min(requested, q.maxRequest ?? base));
    }
    const grants: Record<string, Access> = { [own]: "rw" };
    for (const decl of app.storage?.shared ?? []) {
      const id = `shared:${decl.name}` as DomainId;
      const d = await this.engine.domainInfo(id);
      if (!d?.acl) continue;
      const a = aclAccess(d.acl, caller.appId, caller.instanceId);
      const allowed = a === "rw" && decl.access === "r" ? "r" : a;
      if (allowed) grants[id] = allowed;
    }
    const ch = new MessageChannel();
    const leases = new Map<string, LeaseGrant>();
    for (const e of this.#leases.values()) if (e.lease.to === caller.appId) leases.set(e.lease.id, grantOf(e.lease));
    this.#sessions.set(caller.instanceId, { source: caller, grants, leases });
    // The lender is back (a new document of the same instance): its kept leases stay.
    for (const e of this.#leases.values()) {
      if (e.grantor === caller.instanceId && e.orphanTimer) {
        clearTimeout(e.orphanTimer);
        delete e.orphanTimer;
      }
    }
    this.engine.attach(ch.port1, { id: caller.instanceId, source: caller, grants, leases: [...leases.values()] });
    const result: ConnectResult = {
      port: ch.port2,
      app: own,
      grants,
      caps: this.#info.caps,
      limits: DEFAULT_LIMITS,
      persistent: this.#info.caps.persistent,
    };
    if (leases.size > 0) result.leases = [...leases.values()];
    return result;
  }

  /** graft.fs.requestShared: decides by manifest, policy and ACL (docs/design/03 §3.3.2). */
  async requestShared(caller: Source, name: string, access?: Access | null): Promise<{ domain: DomainId; access: Access }> {
    if (caller.kind !== "app") throw storageError("E_STORAGE_INVALID", "the host uses host.storage");
    if (typeof name !== "string" || !isValidSharedName(name)) throw storageError("E_STORAGE_INVALID", `invalid shared domain name "${name}"`);
    const id = `shared:${name}` as DomainId;
    const app = (await this.#o.resolveApp?.(caller.appId)) ?? {};
    const decl = app.storage?.shared?.find((s) => s.name === name);
    const deny = (why: string, hint?: string) => storageError("E_STORAGE_DENIED", `no access to "${id}": ${why}`, { domain: id }, hint);
    if (!decl) throw deny("it is not declared in the app's manifest", `add { "name": "${name}", "access": "rw" } to storage.shared in graft.json`);
    const want: Access = access === "rw" || access === "r" ? (decl.access === "r" ? "r" : access) : decl.access;
    const existing = await this.engine.domainInfo(id);
    const acl = existing?.acl ?? null;
    let granted = acl ? aclAccess(acl, caller.appId, caller.instanceId) : undefined;
    if (granted === "rw" && want === "r") granted = "r";
    const policy = this.#o.policy?.sharedStorage ?? "acl";
    let decided: Access | undefined = granted;
    if (!decided || (decided === "r" && want === "rw")) {
      if (policy === "declared") decided = want;
      else if (policy === "acl") {
        if (!acl && ownsNamespace(caller.appId, name)) decided = want;
        else if (!decided) throw deny(acl ? "the domain's access list does not include this app" : "only an app of its namespace may create it");
      } else {
        const r = await policy({ appId: caller.appId, name, access: want, declared: true, acl: acl ? structuredClone(acl) : null });
        const a: Access | undefined = r === true ? want : r === false ? undefined : r;
        decided = stronger(decided, a === "rw" && want === "r" ? "r" : a);
        if (!decided) throw deny("the host refused it");
      }
      await this.#remember(id, acl, caller.appId, decided);
    }
    const session = this.#sessions.get(caller.instanceId);
    if (session) {
      session.grants[id] = decided;
      this.engine.update(caller.instanceId, session.grants);
    }
    return { domain: id, access: decided };
  }

  async #remember(id: DomainId, acl: DomainAcl | null, appId: string, access: Access): Promise<void> {
    await this.engine.ensureDomain(id);
    const next: DomainAcl = acl ? structuredClone(acl) : { owner: appId, readers: [], writers: [] };
    if (acl === null) await this.engine.setQuota(id, this.#o.policy?.storageQuota?.shared ?? 500 * MiB);
    if (next.owner !== appId) {
      const list = access === "rw" ? next.writers : next.readers;
      if (!list.includes(appId)) list.push(appId);
    }
    await this.engine.setAcl(id, next);
  }

  /** Ends an instance's session (its document went away: docs/design/02 §3.3). */
  async disconnect(instanceId: string, reason = "disconnected"): Promise<void> {
    this.#sessions.delete(instanceId);
    for (const [id, e] of [...this.#leases]) {
      if (e.grantor !== instanceId) continue;
      if (e.persistAcrossNavigation) {
        e.orphanTimer ??= setTimeout(() => void this.revokeLease(id), RECONNECT_MS);
      } else {
        await this.revokeLease(id);
      }
    }
    await this.engine.detach(instanceId, reason);
  }

  /**
   * graft.fs.share (docs/design/03 §3.13 D4): an app lends a file or directory of a domain it
   * holds to another app, read-only or read-write, until it revokes it, the lease expires or
   * the lending document goes away.
   */
  async share(
    caller: Source,
    target: { domain: DomainId; path: string },
    to: string,
    access: Access,
    ttlMs?: number | null,
    persistAcrossNavigation = false,
  ): Promise<Lease> {
    if (caller.kind !== "app") throw storageError("E_STORAGE_INVALID", "the host has every domain already: it lends nothing");
    const session = this.#sessions.get(caller.instanceId);
    const domain = target?.domain;
    const path = normalizePath(target?.path ?? "");
    if (!session || typeof domain !== "string") throw storageError("E_STORAGE_DENIED", "connect to storage first");
    if (access !== "r" && access !== "rw") throw storageError("E_STORAGE_INVALID", 'access is "r" or "rw"');
    const held = Object.hasOwn(session.grants, domain) ? session.grants[domain] : undefined;
    if (!held || (access === "rw" && held !== "rw")) {
      throw storageError("E_STORAGE_DENIED", `this app cannot lend "${domain}/${path}" ${access === "rw" ? "for writing" : ""}`.trim(), { domain, path });
    }
    if (typeof to !== "string" || to === caller.appId) throw storageError("E_STORAGE_INVALID", "lend to another app");
    if (!(await this.#o.resolveApp?.(to))) throw storageError("E_STORAGE_INVALID", `"${to}" is not installed`);
    const info = await (await (await this.#hostSession()).domain(domain)).dir(path === "" ? "" : path).stat();
    const ttl = ttlMs === undefined || ttlMs === null ? null : Math.max(1, Math.min(MAX_LEASE_MS, Math.floor(ttlMs)));
    const req: ShareRequest = { from: caller, to, domain, path, kind: info.kind, access, ttlMs: ttl };
    if (this.#o.policy?.shareStorage && !(await this.#o.policy.shareStorage(req))) {
      throw storageError("E_STORAGE_DENIED", "the host refused the loan", { domain, path });
    }
    const id = "lease-" + Array.from(crypto.getRandomValues(new Uint8Array(12)), (b) => b.toString(16).padStart(2, "0")).join("");
    const lease: Lease = { id, domain, path, kind: info.kind, access, from: caller.appId, to, expiresAt: ttl === null ? null : Date.now() + ttl };
    const entry: LeaseEntry = { lease, grantor: caller.instanceId, persistAcrossNavigation: persistAcrossNavigation === true };
    if (ttl !== null) entry.timer = setTimeout(() => void this.revokeLease(id), ttl);
    this.#leases.set(id, entry);
    const grant = grantOf(lease);
    for (const [sid, s] of this.#sessions) {
      if (s.source.appId !== to) continue;
      s.leases.set(id, grant);
      this.engine.addLease(sid, grant);
    }
    return structuredClone(lease);
  }

  /** graft.fs.borrow: the borrowing app checks a lease it was given and gets what it covers. */
  async borrow(caller: Source, leaseId: string): Promise<Lease> {
    const e = typeof leaseId === "string" ? this.#leases.get(leaseId) : undefined;
    if (caller.kind !== "app" || !e || e.lease.to !== caller.appId) throw storageError("E_STORAGE_DENIED", "no such lease for this app");
    const s = this.#sessions.get(caller.instanceId);
    if (s && !s.leases.has(leaseId)) {
      const grant = grantOf(e.lease);
      s.leases.set(leaseId, grant);
      this.engine.addLease(caller.instanceId, grant);
    }
    return structuredClone(e.lease);
  }

  /** Ends a lease (the lender's revokeShare, its expiry, its session's end, or the host). */
  async revokeLease(leaseId: string, by?: Source): Promise<void> {
    const e = this.#leases.get(leaseId);
    if (!e) return;
    if (by && by.kind === "app" && by.appId !== e.lease.from) throw storageError("E_STORAGE_DENIED", "only the lending app revokes a lease");
    this.#leases.delete(leaseId);
    if (e.timer) clearTimeout(e.timer);
    if (e.orphanTimer) clearTimeout(e.orphanTimer);
    for (const [sid, s] of this.#sessions) {
      if (!s.leases.delete(leaseId)) continue;
      await this.engine.removeLease(sid, leaseId);
    }
  }

  /** Leases in force (diagnostics). */
  leases(): Lease[] {
    return [...this.#leases.values()].map((e) => structuredClone(e.lease));
  }

  /** Takes access to a domain away from every session of an app (an ACL change, an uninstall). */
  revoke(appId: string, domain: DomainId): void {
    for (const [id, s] of this.#sessions) {
      if (s.source.appId !== appId || !Object.hasOwn(s.grants, domain)) continue;
      delete s.grants[domain];
      this.engine.update(id, s.grants);
    }
  }

  /** Whether a graft.fs.change subscriber may see a domain's changes. */
  canWatch(source: Source, domain: DomainId): boolean {
    if (source.kind === "host") return true;
    const s = this.#sessions.get(source.instanceId);
    if (!s || s.source.appId !== source.appId) return false;
    return Object.hasOwn(s.grants, domain) || [...s.leases.values()].some((l) => l.domain === domain);
  }

  async close(): Promise<void> {
    this.#unlisten?.();
    await this.engine.close();
  }

  #register(router: StorageRouter): void {
    router.expose(
      "graft.fs.connect",
      // The data-plane port travels with the answer (docs/design/03 §3.6.1).
      async (...args: unknown[]) => {
        const r = await this.connect((args[args.length - 1] as CallContext).caller);
        return transfer(r, [r.port]);
      },
      { allow: "*" },
    );
    router.expose(
      "graft.fs.requestShared",
      (...args: unknown[]) => {
        const ctx = args[args.length - 1] as CallContext;
        return this.requestShared(ctx.caller, args[0] as string, (args.length > 2 ? args[1] : undefined) as Access | undefined);
      },
      { allow: "*" },
    );
    router.onChannel?.("*", (e) => {
      if (e.type === "disconnected" && e.role !== "loader" && this.#sessions.has(e.instanceId)) void this.disconnect(e.instanceId);
    });
    router.expose(
      "graft.fs.share",
      (...args: unknown[]) => {
        const ctx = args[args.length - 1] as CallContext;
        const o = (args[2] ?? {}) as { access?: Access; ttlMs?: number | null; persistAcrossNavigation?: boolean };
        return this.share(ctx.caller, args[0] as { domain: DomainId; path: string }, args[1] as string, o.access ?? "r", o.ttlMs, o.persistAcrossNavigation === true);
      },
      { allow: "*" },
    );
    router.expose("graft.fs.borrow", (...args: unknown[]) => this.borrow((args[args.length - 1] as CallContext).caller, args[0] as string), { allow: "*" });
    router.expose("graft.fs.revokeShare", (...args: unknown[]) => this.revokeLease(args[0] as string, (args[args.length - 1] as CallContext).caller), { allow: "*" });
    router.defineEvent("graft.fs.change", {
      match: (filter, payload, sub) => {
        const f = filter as WatchFilter | undefined;
        const records = payload as ChangeRecord[];
        if (!f || typeof f.domain !== "string" || records.length === 0) return false;
        if (records[0]!.domain !== f.domain && records[0]!.type !== "overflow") return false;
        return this.canWatch(sub.source, f.domain);
      },
    });
  }

  #dispatch(records: ChangeRecord[]): void {
    const byDomain = new Map<string, ChangeRecord[]>();
    for (const r of records) {
      const list = byDomain.get(r.domain) ?? [];
      list.push(r);
      byDomain.set(r.domain, list);
    }
    for (const w of this.#watchers) {
      const mine = byDomain.get(w.filter.domain);
      if (mine) w.cb(mine);
    }
    // One event per domain, sent only to instances that may read it.
    const router = this.#o.router;
    if (!router) return;
    for (const [domain, list] of byDomain) {
      const to = [...this.#sessions].filter(([, s]) => Object.hasOwn(s.grants, domain)).map(([id]) => id);
      if (to.length > 0) router.emit("graft.fs.change", list, { to });
      // Borrowers see only the changes under what they borrowed.
      for (const [id, s] of this.#sessions) {
        if (Object.hasOwn(s.grants, domain)) continue;
        const lent = [...s.leases.values()].filter((l) => l.domain === domain);
        if (lent.length === 0) continue;
        const mine = list.filter((r) => lent.some((l) => isWithin(r.path, l.path) || (r.oldPath !== undefined && isWithin(r.oldPath, l.path))));
        if (mine.length > 0) router.emit("graft.fs.change", mine, { to: [id] });
      }
    }
  }

  #hostPorts = 0;
  #hostSession(): Promise<StorageSession> {
    const info = this.#info;
    return (this.#host ??= import("@graftweb/app/storage").then(
      ({ StorageSession }) =>
        new StorageSession({
          connect: async () => {
            const ch = new MessageChannel();
            this.engine.attach(ch.port1, { id: `host:${++this.#hostPorts}`, source: HOST_SOURCE, grants: "all" });
            return { port: ch.port2, grants: "all", caps: info.caps, persistent: info.caps.persistent };
          },
          watch: (filter, cb) => this.#watchLocal(filter, cb),
        }),
    ));
  }

  #watchLocal(filter: WatchFilter, cb: (r: ChangeRecord[]) => void): Subscription {
    const w = { filter, cb };
    this.#watchers.add(w);
    return wrapSubscription(() => this.#watchers.delete(w));
  }

  #hostStorage(): HostStorage {
    const engine = this.engine;
    const domain = (id: DomainId): HostDomain => ({
      id,
      root: async () => {
        await engine.ensureDomain(id);
        return (await this.#hostSession()).domain(id);
      },
      info: () => engine.ensureDomain(id),
      usage: async () => (await engine.ensureDomain(id)).usage,
      getAcl: async () => (await engine.domainInfo(id))?.acl ?? null,
      setAcl: async (acl) => {
        const before = (await engine.domainInfo(id))?.acl ?? null;
        await engine.ensureDomain(id);
        await engine.setAcl(id, acl);
        if (before) {
          for (const s of [...this.#sessions.values()]) {
            if (Object.hasOwn(s.grants, id) && !(acl && aclAccess(acl, s.source.appId))) this.revoke(s.source.appId, id);
          }
        }
      },
      setQuota: async (bytes) => {
        await engine.ensureDomain(id);
        await engine.setQuota(id, bytes);
      },
      delete: async () => {
        for (const s of [...this.#sessions.values()]) if (Object.hasOwn(s.grants, id)) this.revoke(s.source.appId, id);
        await engine.deleteDomain(id);
      },
    });
    return {
      domain,
      system: (name) => {
        let s = this.#systems.get(name);
        if (!s) {
          s = domain(`sys:${name}` as DomainId)
            .root()
            .then((root) => contentStore(casOnDirectory(root)));
          this.#systems.set(name, s);
          s.catch(() => this.#systems.delete(name));
        }
        return s;
      },
      domains: () => engine.listDomains(),
      usage: async () => Object.fromEntries((await engine.listDomains()).map((d) => [d.id, d.usage])),
      estimate: () => engine.estimate(),
      requestPersistence: async () => {
        const storage = (globalThis as { navigator?: { storage?: StorageManager } }).navigator?.storage;
        return storage?.persist ? storage.persist() : false;
      },
      info: () => structuredClone(this.#info),
      // The archive code loads on first use.
      export: (id) => {
        let inner: ReadableStreamDefaultReader<Uint8Array> | undefined;
        return new ReadableStream<Uint8Array>(
          {
            pull: async (controller) => {
              inner ??= (await import("./archive.js")).exportDomain(domain(id).root()).getReader();
              const { done, value } = await inner.read();
              if (done) controller.close();
              else controller.enqueue(value);
            },
            cancel: (reason) => inner?.cancel(reason),
          },
          { highWaterMark: 0 },
        );
      },
      import: async (id, archive, options) => (await import("./archive.js")).importDomain(await domain(id).root(), archive, options),
      watch: (id, path, cb, options = {}) => {
        // The session's views load with it: the subscription starts once they are there.
        let inner: Subscription | null = null;
        let stopped = false;
        const revoked: ((e: GraftError) => void)[] = [];
        const subscribed = this.#hostSession().then((host) => {
          if (stopped) return;
          inner = host.watch({ domain: id, path, recursive: options.recursive ?? false }, cb);
          inner.onRevoked((e) => revoked.forEach((fn) => fn(e)));
          return inner.subscribed;
        });
        subscribed.catch(() => undefined);
        return Object.assign(
          () => {
            stopped = true;
            inner?.();
          },
          { subscribed, onRevoked: (fn: (e: GraftError) => void) => void revoked.push(fn) },
        );
      },
      leases: async () => this.leases(),
      sessions: async () =>
        [...this.#sessions].map(([instanceId, s]) => ({ instanceId, appId: s.source.appId, grants: { ...s.grants }, leases: [...s.leases.keys()] })),
      on: (type, fn) => {
        if (type === "lost") {
          this.#lostFns.add(fn);
          const lost = this.#lost;
          if (lost) queueMicrotask(() => fn(lost));
          return wrapSubscription(() => this.#lostFns.delete(fn));
        }
        this.#degraded.add(fn);
        if (this.#info.degraded) queueMicrotask(() => fn(this.#info.degraded));
        return wrapSubscription(() => this.#degraded.delete(fn));
      },
    };
  }
}

function grantOf(l: Lease): LeaseGrant {
  return { id: l.id, domain: l.domain, path: l.path, access: l.access };
}

/** Creates the storage service (docs/design/04 §SDK.3.1). */
export function createStorageService(options: StorageServiceOptions = {}): Promise<StorageService> {
  return StorageService.create(options);
}
