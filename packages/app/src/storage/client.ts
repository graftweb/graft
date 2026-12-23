import {
  DEFAULT_LIMITS,
  GraftError,
  fromWireError,
  storageError,
  type Access,
  type BackendCaps,
  type DomainId,
  type FsNotice,
  type FsOp,
  type FsRequest,
  type FsResponse,
  type LeaseGrant,
  type SessionLimits,
} from "@graftweb/protocol";

export interface CallOpts {
  signal?: AbortSignal;
  /** 0 or absent: no timeout. */
  timeoutMs?: number;
}

/** What opening a data-plane session yields: the port and what it may do. */
export interface SessionInit {
  port: MessagePort;
  app?: DomainId;
  grants: Record<string, Access> | "all";
  caps?: BackendCaps;
  limits?: Partial<SessionLimits>;
  persistent?: boolean;
  leases?: LeaseGrant[];
}

type Pending = {
  resolve: (v: unknown) => void;
  reject: (e: unknown) => void;
  cleanup: () => void;
};

type Body<O extends FsOp> = FsRequest extends infer R ? (R extends { op: infer P } ? (O extends P ? Omit<R, "id" | "op"> : never) : never) : never;

/**
 * The client end of a data-plane port (docs/design/03 §3.6): numbered requests, sent in one
 * message per microtask, with a limit on requests in flight, timeouts and cancellation.
 */
export class StorageClient {
  readonly port: MessagePort;
  readonly limits: SessionLimits;
  readonly caps: BackendCaps | undefined;
  readonly persistent: boolean;
  readonly app: DomainId | undefined;
  grants: Record<string, Access> | "all";
  /** Paths other apps lent to this one. */
  readonly leases = new Map<string, LeaseGrant>();
  closed: GraftError | null = null;
  onNotice: ((n: FsNotice) => void) | null = null;

  #nextId = 1;
  readonly #pending = new Map<number, Pending>();
  #outbox: FsRequest[] = [];
  #xs: Transferable[] = [];
  #queued = false;
  #waiting: Array<() => void> = [];

  constructor(init: SessionInit) {
    this.port = init.port;
    this.limits = { ...DEFAULT_LIMITS, ...init.limits };
    this.caps = init.caps;
    this.persistent = init.persistent ?? false;
    this.app = init.app;
    this.grants = init.grants === "all" ? "all" : { ...init.grants };
    for (const l of init.leases ?? []) this.leases.set(l.id, l);
    this.port.onmessage = (ev) => this.#receive(ev.data);
    this.port.start?.();
  }

  access(domain: DomainId): Access | undefined {
    return this.grants === "all" ? "rw" : this.grants[domain];
  }

  /** Access to a path: the domain's, or a lease's that covers it. */
  accessTo(domain: DomainId, path: string): Access | undefined {
    const whole = this.access(domain);
    if (whole) return whole;
    let best: Access | undefined;
    for (const l of this.leases.values()) {
      if (l.domain !== domain || !(path === l.path || l.path === "" || path.startsWith(l.path + "/"))) continue;
      if (l.access === "rw") return "rw";
      best = "r";
    }
    return best;
  }

  async call<O extends FsOp>(op: O, body: Body<O>, opts: CallOpts = {}, transfer?: Transferable[]): Promise<unknown> {
    if (this.closed) throw this.closed;
    while (this.#pending.size >= this.limits.maxInFlight) {
      await new Promise<void>((r) => this.#waiting.push(r));
      if (this.closed) throw this.closed;
    }
    opts.signal?.throwIfAborted?.();
    const id = this.#nextId++;
    return new Promise((resolve, reject) => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const onAbort = () => {
        this.#finish(id);
        this.#send({ id: this.#nextId++, op: "cancel", target: id } as FsRequest);
        reject(new GraftError("E_ABORTED", `storage ${op} aborted`));
      };
      const cleanup = () => {
        if (timer) clearTimeout(timer);
        opts.signal?.removeEventListener("abort", onAbort);
      };
      this.#pending.set(id, { resolve, reject, cleanup });
      if (opts.timeoutMs) {
        timer = setTimeout(() => {
          this.#finish(id);
          this.#send({ id: this.#nextId++, op: "cancel", target: id } as FsRequest);
          reject(new GraftError("E_TIMEOUT", `storage ${op} timed out after ${opts.timeoutMs} ms`));
        }, opts.timeoutMs);
      }
      opts.signal?.addEventListener("abort", onAbort, { once: true });
      this.#send({ id, op, ...body } as unknown as FsRequest, transfer);
    });
  }

  close(reason = "closed"): void {
    this.#fail(storageError("E_STORAGE_CLOSED", `storage session closed (${reason})`));
    this.port.close();
  }

  #send(req: FsRequest, transfer?: Transferable[]): void {
    this.#outbox.push(req);
    if (transfer) this.#xs.push(...transfer);
    if (this.#queued) return;
    this.#queued = true;
    queueMicrotask(() => {
      this.#queued = false;
      const out = this.#outbox;
      const xs = this.#xs;
      this.#outbox = [];
      this.#xs = [];
      if (out.length === 0 || this.closed) return;
      try {
        this.port.postMessage(out.length === 1 ? out[0] : out, xs);
      } catch (e) {
        const err = storageError("E_STORAGE_INVALID", `a storage request could not be sent: ${(e as Error).message}`);
        for (const r of out) this.#settle(r.id, undefined, err);
      }
    });
  }

  #finish(id: number): Pending | undefined {
    const p = this.#pending.get(id);
    if (!p) return undefined;
    this.#pending.delete(id);
    p.cleanup();
    this.#waiting.shift()?.();
    return p;
  }

  #settle(id: number, value: unknown, error?: unknown): void {
    const p = this.#finish(id);
    if (!p) return;
    if (error) p.reject(error);
    else p.resolve(value);
  }

  #receive(data: unknown): void {
    for (const m of Array.isArray(data) ? data : [data]) {
      if (!m || typeof m !== "object") continue;
      if ("notice" in m) {
        const n = m as FsNotice;
        if (n.notice === "revoked" && this.grants !== "all") delete this.grants[n.domain];
        if (n.notice === "lease") this.leases.set(n.lease.id, n.lease);
        if (n.notice === "lease-revoked") this.leases.delete(n.lease);
        if (n.notice === "closed") this.#fail(storageError("E_STORAGE_CLOSED", `storage session closed (${n.reason})`));
        this.onNotice?.(n);
        continue;
      }
      const r = m as FsResponse;
      if (r.ok) this.#settle(r.id, r.value);
      else this.#settle(r.id, undefined, fromWireError(r.error));
    }
  }

  #fail(err: GraftError): void {
    if (this.closed) return;
    this.closed = err;
    for (const id of [...this.#pending.keys()]) this.#settle(id, undefined, err);
    for (const w of this.#waiting.splice(0)) w();
  }
}
