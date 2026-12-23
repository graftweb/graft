/**
 * The app side of a channel (docs/design/02 §5–§6): methods it exposes, calls it makes,
 * its subscriptions and the events it emits. One endpoint per port: the main channel of
 * the document, or an additional port handed to a worker.
 */
import {
  GraftError,
  Link,
  collectTransferables,
  fromWireError,
  isContract,
  isTransferred,
  toWireError,
  unwrapTransfers,
  withPorts,
  type AccessList,
  type CallContext,
  type CallOptions,
  type Cancellation,
  type Contract,
  type EmitErrors,
  type EmitOptions,
  type EmitResult,
  type EventContext,
  type EventHandler,
  type EventMeta,
  type EventSchema,
  type MethodMeta,
  type MethodRef,
  type MethodSchema,
  type PortLike,
  type PortMessage,
  type RemoteOf,
  type Source,
  type StreamSet,
  type SubFrom,
  type SubscribeOptions,
  type Subscription,
  type Target,
  type WireTarget,
} from "@graft/protocol";

export type MethodImpl = (...args: any[]) => unknown;

export interface ExposeOptions {
  /** Who may call it besides the host and this app's other instances. Default: nobody else. */
  allow?: AccessList;
  /** Extra local check of the caller. */
  check?: (caller: Source) => boolean;
  /** Transfer the transferables found in the result. */
  transferResult?: "auto" | "none";
  /** At most this many calls run at once in this document; the rest wait. */
  concurrency?: number;
  instances?: "primary" | "any";
  /** For capability descriptions (graft.describe, describeForAI). */
  description?: string;
  schema?: MethodSchema;
}

export type ConnectionState = "connecting" | "ready" | "disconnected";

export interface EndpointIdentity {
  appId: string;
  instanceId: string;
}

/** What the welcome told the document (absent on additional ports). */
export interface EndpointInfo {
  docSeq: number;
  host: { origin: string; caps: string[] };
  context: Record<string, unknown>;
}

const DEFAULT_TIMEOUT_MS = 30_000;
const DEFAULT_SUBSCRIBER_TIMEOUT_MS = 3_000;
const MAX_PENDING = 1024;

interface Pending {
  resolve(value: unknown): void;
  reject(error: GraftError): void;
  /** For requests answered with ret carrying a value + transfers. */
}

interface LocalMethod {
  fn: MethodImpl;
  opts: ExposeOptions;
  running: number;
  waiting: (() => void)[];
}

interface LocalSub {
  sid: number;
  pattern: string;
  from: SubFrom;
  prio: number;
  seq: number;
  filter?: unknown;
  fn: EventHandler;
  revoked: ((e: GraftError) => void)[];
}

type Streams = typeof import("./streams.js");
let streamsModule: Promise<Streams> | undefined;
const loadStreams = (): Promise<Streams> => (streamsModule ??= import("./streams.js"));

/** Whether value holds a stream (or, with marker, a stream marker) where encodeStreams looks. */
function holds(v: unknown, marker: boolean, depth = 0): boolean {
  if (typeof v !== "object" || v === null || depth > 8) return false;
  if (marker ? "__graftStream" in v : (typeof ReadableStream === "function" && v instanceof ReadableStream) || (typeof WritableStream === "function" && v instanceof WritableStream)) return true;
  const proto = Object.getPrototypeOf(v);
  if (!Array.isArray(v) && proto !== Object.prototype && proto !== null) return false;
  return Object.values(v).some((x) => holds(x, marker, depth + 1));
}

const CANCEL = Symbol("graft.cancel");
/** The signal of deliveries nothing can abort. */
const NEVER = new AbortController().signal;
const notCancelable = (): never => {
  throw new GraftError("E_ABORTED", "a fire-and-forget event cannot be cancelled");
};
type CancelMark = Cancellation & { [CANCEL]: true };

function isCancelMark(v: unknown): v is CancelMark {
  return typeof v === "object" && v !== null && (v as Record<symbol, unknown>)[CANCEL] === true;
}

function toWireTarget(target: Target): WireTarget {
  if (target === "host") return { kind: "host" };
  if (typeof target === "string") return { kind: "app", appId: target };
  return { kind: "app", appId: target.app, instanceId: target.instance };
}

/**
 * The local re-check of an allow list (the host already checked; docs/design/02 §7.2).
 * Kept small on purpose: exact ids, "*", and prefixes, which never match draft ids.
 */
function allows(list: AccessList, caller: Source): boolean {
  if (list === "*") return true;
  if (caller.kind === "host") return true;
  if (list === "host") return false;
  const id = caller.appId;
  return list.some((p) => p === "*" || p === id || (p.endsWith(".*") && !id.includes("--") && id.startsWith(p.slice(0, -1))));
}

// Names (docs/design/02 §4.4), checked here with one pattern; the host checks them again.
const NAME = /^[a-z][a-z0-9-]*(\.[a-z][a-z0-9-]*)*$/i;
function assertName(name: string, what: string, reservedOk = false, pattern = false): void {
  const base = pattern && name.endsWith(".*") ? name.slice(0, -2) : name;
  if (typeof name !== "string" || name.length > 128 || !NAME.test(base)) {
    throw new GraftError("E_INVALID_NAME", `invalid ${what}: ${name}`, { hint: "Dot-separated segments of letters, digits and '-', each starting with a letter; at most 128 characters." });
  }
  if (!reservedOk && (base === "graft" || base.startsWith("graft."))) throw new GraftError("E_RESERVED", `${what} '${name}' is in the reserved graft namespace`);
}
const assertPattern = (p: string) => assertName(p, "event pattern", true, true);
const matchPattern = (p: string, name: string) => (p.endsWith(".*") ? name.startsWith(p.slice(0, -1)) : p === name);

/** The fields of o that are set. */
function pick<T extends object, K extends keyof T>(o: T, keys: readonly K[]): Pick<T, K> {
  const out = {} as Pick<T, K>;
  for (const k of keys) if (o[k] !== undefined) out[k] = o[k];
  return out;
}

function fromMatches(from: SubFrom, source: Source): boolean {
  if (from === "*") return true;
  const key = source.kind === "host" ? "host" : source.appId;
  return Array.isArray(from) ? from.includes(key) : from === key;
}

function abortError(signal: AbortSignal): GraftError {
  const reason = signal.reason;
  if (reason instanceof GraftError) return reason;
  return new GraftError("E_ABORTED", reason instanceof Error ? reason.message : "aborted");
}

export class Endpoint {
  private readonly link: Link;
  private nextId = 1;
  private nextSid = 1;
  private subSeq = 0;
  private readonly pending = new Map<number, Pending>();
  private readonly methods = new Map<string, LocalMethod>();
  private readonly events = new Map<string, EventMeta>();
  private readonly subs = new Map<number, LocalSub>();
  /** Patterns of subscribers elsewhere that listen to this document's events. */
  private readonly interest = new Set<string>();
  /** Incoming calls and event deliveries in progress, by the host's request id. */
  private readonly incoming = new Map<number, AbortController>();
  private readonly stateListeners = new Set<(s: ConnectionState) => void>();
  private stateValue: ConnectionState = "connecting";
  private readyResolve!: () => void;
  private readyReject!: (e: GraftError) => void;
  /** Resolves when the host answered the sync with ready. */
  readonly connected: Promise<void>;
  private appReadySent = false;
  /** Streams passed in calls over this endpoint; failed if it closes. Created with the stream module. */
  private streams: StreamSet | undefined;

  readonly docSeq: number;
  readonly host: { origin: string; caps: string[] };
  readonly context: Record<string, unknown>;

  constructor(
    port: PortLike,
    readonly identity: EndpointIdentity,
    options: { batching?: boolean; info?: EndpointInfo } = {},
  ) {
    this.docSeq = options.info?.docSeq ?? 0;
    this.host = options.info?.host ?? { origin: "", caps: [] };
    this.context = options.info?.context ?? {};
    this.connected = new Promise((resolve, reject) => {
      this.readyResolve = resolve;
      this.readyReject = reject;
    });
    this.link = new Link(port, (m) => this.receive(m), options);
    this.link.send({ t: "sync", methods: [], events: [], subs: [] });
  }

  get appId(): string {
    return this.identity.appId;
  }

  get instanceId(): string {
    return this.identity.instanceId;
  }

  get source(): Source {
    return { kind: "app", appId: this.identity.appId, instanceId: this.identity.instanceId };
  }

  get state(): ConnectionState {
    return this.stateValue;
  }

  onState(fn: (s: ConnectionState) => void): () => void {
    this.stateListeners.add(fn);
    return () => this.stateListeners.delete(fn);
  }

  private setState(s: ConnectionState): void {
    if (this.stateValue === s) return;
    this.stateValue = s;
    for (const fn of this.stateListeners) fn(s);
  }

  /** Tell the host the app finished registering (app.ready()). */
  ready(): void {
    if (this.appReadySent) return;
    this.appReadySent = true;
    this.link.send({ t: "appready" });
  }

  close(): void {
    if (this.link.isClosed) return;
    this.link.send({ t: "bye" });
    this.link.close();
    this.fail(new GraftError("E_DISCONNECTED", "channel closed"));
  }

  private fail(error: GraftError): void {
    this.setState("disconnected");
    this.readyReject(error);
    this.streams?.failAll(error);
    for (const p of this.pending.values()) p.reject(error);
    this.pending.clear();
    for (const c of this.incoming.values()) c.abort(error);
    this.incoming.clear();
  }

  // ---------------------------------------------------------------- methods

  expose(name: string, fn: MethodImpl, opts?: ExposeOptions): () => void;
  expose<C extends Contract>(contract: C, impl: Record<string, MethodImpl>, opts?: ExposeOptions): () => void;
  expose(nameOrContract: string | Contract, fn: MethodImpl | Record<string, MethodImpl>, opts: ExposeOptions = {}): () => void {
    if (isContract(nameOrContract)) {
      const impl = fn as Record<string, MethodImpl>;
      const offs = Object.entries(nameOrContract.methods as Record<string, MethodRef>).map(([key, ref]) => {
        const f = impl[key];
        if (typeof f !== "function") throw new GraftError("E_NOT_FOUND_METHOD", `missing implementation of ${ref.name}`);
        return this.expose(ref.name, f.bind(impl), { description: ref.options.description, schema: ref.options.jsonSchema, ...opts } as ExposeOptions);
      });
      return () => offs.forEach((off) => off());
    }
    const name = nameOrContract;
    assertName(name, "method name");
    if (this.methods.has(name)) throw new GraftError("E_EXISTS", `method '${name}' is already exposed`);
    this.methods.set(name, { fn: fn as MethodImpl, opts, running: 0, waiting: [] });
    const meta: MethodMeta = pick(opts, ["allow", "instances", "description", "schema"]);
    this.link.send({ t: "reg", m: name, opts: meta });
    return () => {
      if (this.methods.get(name)?.fn !== fn) return;
      this.methods.delete(name);
      this.link.send({ t: "unreg", m: name });
    };
  }

  call(target: Target, method: string, ...args: unknown[]): Promise<unknown> {
    return this.callWith({}, target, method, args);
  }

  with(options: CallOptions & EmitOptions): {
    call: (target: Target, method: string, ...args: unknown[]) => Promise<unknown>;
    remote: <C extends Contract>(target: Target, contract?: C) => RemoteOf<C>;
    emit: (event: string, payload?: unknown, opts?: EmitOptions) => Promise<EmitResult> | void;
  } {
    return {
      call: (target, method, ...args) => this.callWith(options, target, method, args),
      remote: (target, contract) => this.remote(target, contract, options),
      emit: (event, payload, opts) => this.emit(event, payload, { ...options, ...opts }),
    };
  }

  async callWith(options: CallOptions, target: Target, method: string, args: unknown[]): Promise<unknown> {
    assertName(method, "method name", target === "host");
    let attempt = 0;
    for (;;) {
      try {
        return await this.callOnce(options, target, method, args);
      } catch (error) {
        if (!(error instanceof GraftError) || error.code !== "E_DISCONNECTED" || attempt >= (options.retry ?? 0)) throw error;
        await new Promise((r) => setTimeout(r, attempt === 0 ? 100 : 400));
        attempt++;
      }
    }
  }

  /** Replace streams by ports (docs/design/02 §8.1); the stream code loads on first use. */
  private async encode(values: unknown[], xs: Transferable[]): Promise<unknown[]> {
    if (!values.some((v) => holds(v, false))) return values;
    const m = await loadStreams();
    const set = (this.streams ??= new m.StreamSet());
    return values.map((v) => m.encodeStreams(v, xs, { set }));
  }

  private async decode(values: unknown[]): Promise<unknown[]> {
    if (!values.some((v) => holds(v, true))) return values;
    const m = await loadStreams();
    const set = (this.streams ??= new m.StreamSet());
    return values.map((v) => m.decodeStreams(v, { set }));
  }

  private async callOnce(options: CallOptions, target: Target, method: string, args: unknown[]): Promise<unknown> {
    const { signal } = options;
    if (signal?.aborted) throw abortError(signal);
    if (this.pending.size >= MAX_PENDING) throw new GraftError("E_BACKPRESSURE", "too many calls in flight");
    const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    const unwrapped = unwrapTransfers(args, options.transfer);
    const streamPorts = unwrapped.xs;
    const values = await this.encode(unwrapped.values, streamPorts);
    const xs = withPorts(values, streamPorts);
    const msg: PortMessage = { t: "call", id: this.nextId++, to: toWireTarget(target), m: method, a: values, dl: timeoutMs };
    if (options.waitForProviderMs !== undefined) msg.wp = options.waitForProviderMs;
    return this.request(msg, xs, timeoutMs, signal, method);
  }

  /**
   * Send a request (call or awaited emit) and wait for its answer: rejects with
   * E_TIMEOUT or E_ABORTED (and tells the host to cancel), or with what the host sends.
   */
  private request(msg: Extract<PortMessage, { t: "call" | "emit" }>, xs: Transferable[], timeoutMs: number, signal: AbortSignal | undefined, what: string): Promise<any> {
    const id = msg.id!;
    return new Promise((resolve, reject) => {
      if (signal?.aborted) return reject(abortError(signal));
      let timer: ReturnType<typeof setTimeout> | undefined;
      const done = () => {
        this.pending.delete(id);
        clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
      };
      const giveUp = (error: GraftError) => {
        if (!this.pending.has(id)) return;
        done();
        this.link.send({ t: "cancel", id, reason: error.code });
        reject(error);
      };
      const onAbort = () => giveUp(abortError(signal!));
      this.pending.set(id, {
        resolve: (v) => (done(), resolve(v)),
        reject: (err) => (done(), reject(err)),
      });
      if (timeoutMs > 0) timer = setTimeout(() => giveUp(new GraftError("E_TIMEOUT", `'${what}' timed out after ${timeoutMs} ms`)), timeoutMs);
      signal?.addEventListener("abort", onAbort, { once: true });
      if (xs.length) msg.xs = xs;
      try {
        this.link.send(msg, xs);
      } catch (error) {
        done();
        reject(error);
      }
    });
  }

  remote<C extends Contract>(target: Target, contract?: C, options: CallOptions = {}): RemoteOf<C> {
    const make = (name: string, opts: CallOptions) => {
      const fn = (...args: unknown[]) => this.callWith(opts, target, name, args);
      return Object.assign(fn, { with: (o: CallOptions) => (...args: unknown[]) => this.callWith({ ...opts, ...o }, target, name, args) });
    };
    if (contract) {
      const out: Record<string, unknown> = {};
      for (const [key, ref] of Object.entries(contract.methods as Record<string, MethodRef>)) out[key] = make(ref.name, options);
      return Object.freeze(out) as RemoteOf<C>;
    }
    // Without a contract: remote("host").erp.getOrder(id) calls "erp.getOrder".
    const proxy = (path: string[]): unknown =>
      new Proxy(function () {}, {
        get: (_t, prop) => {
          if (typeof prop !== "string" || prop === "then") return undefined;
          if (prop === "with" && path.length) return (o: CallOptions) => (...args: unknown[]) => this.callWith({ ...options, ...o }, target, path.join("."), args);
          return proxy([...path, prop]);
        },
        apply: (_t, _this, args) => this.callWith(options, target, path.join("."), args),
      });
    return proxy([]) as RemoteOf<C>;
  }

  private async runCall(id: number, msg: Extract<PortMessage, { t: "call" }>): Promise<void> {
    const entry = this.methods.get(msg.m);
    const caller = msg.from;
    if (!entry || !caller) {
      this.link.send({ t: "err", id, e: { code: "E_NOT_FOUND_METHOD", message: `no method '${msg.m}'` } });
      return;
    }
    // Defense in depth: the host already checked access.
    const sameApp = caller.kind === "app" && caller.appId === this.identity.appId;
    if (!sameApp && entry.opts.allow !== undefined && !allows(entry.opts.allow, caller)) {
      this.link.send({ t: "err", id, e: { code: "E_NOT_FOUND_METHOD", message: `no method '${msg.m}'` } });
      return;
    }
    if (entry.opts.check && !entry.opts.check(caller)) {
      this.link.send({ t: "err", id, e: { code: "E_ACCESS_DENIED", message: `caller refused by '${msg.m}'` } });
      return;
    }
    const controller = new AbortController();
    this.incoming.set(id, controller);
    const dl = msg.dl ?? 0;
    const deadline = dl > 0 ? performance.now() + dl : Infinity;
    const timer = dl > 0 ? setTimeout(() => controller.abort(new GraftError("E_TIMEOUT", "deadline passed")), dl) : undefined;
    try {
      const limit = entry.opts.concurrency;
      if (limit !== undefined && entry.running >= limit) await new Promise<void>((r) => entry.waiting.push(r));
      entry.running++;
      try {
        if (controller.signal.aborted) throw abortError(controller.signal);
        const ctx: CallContext = { caller, signal: controller.signal, deadline };
        if (msg.fv !== undefined) ctx.callerVersion = msg.fv;
        const args = await this.decode(msg.a);
        const result = await entry.fn(...args, ctx);
        if (controller.signal.aborted) return;
        let value = result;
        let xs: Transferable[];
        if (isTransferred(result)) {
          value = result.value;
          xs = [...result.list];
        } else {
          xs = entry.opts.transferResult === "auto" ? collectTransferables(result) : [];
        }
        [value] = await this.encode([value], xs);
        xs = withPorts([value], xs);
        try {
          this.link.send(xs.length ? { t: "ret", id, v: value, xs } : { t: "ret", id, v: value }, xs);
        } catch (error) {
          this.link.send({ t: "err", id, e: toWireError(error) });
        }
      } finally {
        entry.running--;
        entry.waiting.shift()?.();
      }
    } catch (error) {
      this.link.send({ t: "err", id, e: toWireError(error) });
    } finally {
      if (timer) clearTimeout(timer);
      this.incoming.delete(id);
    }
  }

  /** Ask the host for an additional port with this document's identity (docs/design/02 §3.4). */
  requestPort(opts: { purpose: string } | string): Promise<MessagePort> {
    const purpose = typeof opts === "string" ? opts : opts.purpose;
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve: (v) => resolve(v as MessagePort), reject });
      this.link.send({ t: "port", id, purpose });
    });
  }

  // ----------------------------------------------------------------- events

  declareEvent(name: string, opts: { allow?: AccessList; await?: boolean; cancelable?: boolean; description?: string; schema?: EventSchema } = {}): void {
    assertName(name, "event name");
    const meta: EventMeta = pick(opts, ["allow", "await", "cancelable", "description", "schema"]);
    this.events.set(name, meta);
    this.link.send({ t: "decl", ev: name, opts: meta });
  }

  on(pattern: string | { name: string }, fn: EventHandler<any>, opts: SubscribeOptions = {}): Subscription {
    const name = typeof pattern === "string" ? pattern : pattern.name;
    assertPattern(name);
    const sid = this.nextSid++;
    const from: SubFrom = opts.from ?? "*";
    const sub: LocalSub = { sid, pattern: name, from, prio: opts.priority ?? 0, seq: this.subSeq++, fn, revoked: [] };
    if (opts.filter !== undefined) sub.filter = opts.filter;
    this.subs.set(sid, sub);
    const id = this.nextId++;
    const subscribed = new Promise<void>((resolve, reject) => {
      this.pending.set(id, {
        resolve: () => resolve(),
        reject: (e) => {
          this.subs.delete(sid);
          reject(e);
        },
      });
    });
    subscribed.catch(() => {});
    const msg: PortMessage = { t: "sub", id, sid, ev: name, from, prio: sub.prio };
    if (sub.filter !== undefined) msg.filter = sub.filter;
    this.link.send(msg);
    const off = () => {
      if (!this.subs.delete(sid)) return;
      this.link.send({ t: "unsub", sid });
    };
    return Object.assign(off, {
      subscribed,
      onRevoked: (cb: (e: GraftError) => void) => {
        sub.revoked.push(cb);
      },
    });
  }

  private hasRemoteInterest(name: string): boolean {
    for (const p of this.interest) if (matchPattern(p, name)) return true;
    return false;
  }

  private localSubsFor(name: string): LocalSub[] {
    const self = this.source;
    return [...this.subs.values()]
      .filter((s) => matchPattern(s.pattern, name) && fromMatches(s.from, self))
      .sort((a, b) => b.prio - a.prio || a.seq - b.seq);
  }

  emit(name: string, payload: unknown, opts: EmitOptions & { await: true }): Promise<EmitResult>;
  emit(name: string, payload?: unknown, opts?: EmitOptions): Promise<EmitResult> | void;
  emit(name: string, payload?: unknown, opts: EmitOptions = {}): Promise<EmitResult> | void {
    assertName(name, "event name");
    const decl = this.events.get(name);
    const cancelable = opts.cancelable ?? decl?.cancelable ?? false;
    let value = payload;
    let xs: Transferable[] = [...(opts.transfer ?? [])];
    if (isTransferred(payload)) {
      value = payload.value;
      xs = [...new Set([...xs, ...payload.list])];
    }
    xs = withPorts([value], xs);
    if (!opts.await) {
      const local = this.localSubsFor(name);
      for (const s of local) this.notify(s, value, this.source, name);
      if (this.hasRemoteInterest(name)) {
        const msg: PortMessage = { t: "emit", ev: name, p: value, wait: false, cancelable: false };
        if (xs.length) msg.xs = xs;
        this.link.send(msg, xs);
      }
      return;
    }
    if (!this.hasRemoteInterest(name)) return this.emitLocally(name, value, cancelable, opts);
    const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    const msg: PortMessage = { t: "emit", id: this.nextId++, ev: name, p: value, wait: true, cancelable, dl: timeoutMs };
    if (opts.subscriberTimeoutMs !== undefined) msg.st = opts.subscriberTimeoutMs;
    if (opts.onError !== undefined) msg.onError = opts.onError;
    return this.request(msg, xs, timeoutMs, opts.signal, name);
  }

  /** An awaited event nobody else listens to: run the local chain here, no messages. */
  private async emitLocally(name: string, payload: unknown, cancelable: boolean, opts: EmitOptions): Promise<EmitResult> {
    const self = this.source;
    const r = await this.chain(this.localSubsFor(name), payload, self, name, cancelable, opts.subscriberTimeoutMs ?? DEFAULT_SUBSCRIBER_TIMEOUT_MS, opts.signal, opts.onError === "abort");
    const errors: EmitErrors = r.errs.map((x) => ({ by: self, error: fromWireError(x.e) }));
    if (!r.cancel) return { cancelled: false, payload: r.value, errors };
    const out: EmitResult = { cancelled: true, payload: r.value, by: self, errors };
    if (r.cancel.reason !== undefined) out.reason = r.cancel.reason;
    return out;
  }

  /**
   * Handlers of an awaited event in order: each gets the payload the previous one left
   * (a returned value, or the one changed in place); a cancellation ends the chain; errors
   * are collected (or, with stopOnError, thrown).
   */
  private async chain(subs: LocalSub[], payload: unknown, source: Source, name: string, cancelable: boolean, timeoutMs: number | undefined, signal: AbortSignal | undefined, stopOnError = false) {
    let value = payload;
    let xs: Transferable[] = [];
    const errs: { sid: number; e: ReturnType<typeof toWireError> }[] = [];
    for (const s of subs) {
      if (signal?.aborted) throw abortError(signal);
      try {
        let r = await this.invoke(s, value, source, name, true, cancelable, timeoutMs, signal);
        if (signal?.aborted) throw abortError(signal);
        if (isCancelMark(r)) return { value, xs, errs, cancel: r };
        if (isTransferred(r)) {
          xs = [...r.list];
          r = r.value;
        }
        if (r !== undefined) value = r;
      } catch (error) {
        if (signal?.aborted || stopOnError) throw error;
        errs.push({ sid: s.sid, e: toWireError(error) });
      }
    }
    return { value, xs, errs, cancel: undefined };
  }

  /**
   * A fire-and-forget delivery: the handler runs now, with a context that has nothing
   * to cancel (cheap enough for bursts of thousands of events).
   */
  private notify(s: LocalSub, payload: unknown, source: Source, name: string): void {
    try {
      const r = s.fn(payload, { source, name, awaitable: false, cancelable: false, signal: NEVER, cancel: notCancelable }) as { then?: unknown } | undefined;
      if (r && typeof r.then === "function") (r as Promise<unknown>).then(undefined, () => {});
    } catch {
      // a subscriber's error stays with it
    }
  }

  /** Run one handler; resolves to its result (new payload, a cancellation, or undefined). */
  private invoke(
    s: LocalSub,
    payload: unknown,
    source: Source,
    name: string,
    awaitable: boolean,
    cancelable: boolean,
    timeoutMs: number | undefined,
    parent?: AbortSignal,
  ): Promise<unknown> {
    const controller = new AbortController();
    const onParent = () => controller.abort(parent!.reason);
    parent?.addEventListener("abort", onParent, { once: true });
    const ev: EventContext = {
      source,
      name,
      awaitable,
      cancelable,
      signal: controller.signal,
      cancel: (reason?: string): Cancellation => {
        if (!cancelable || !awaitable) throw new GraftError("E_ABORTED", `event '${name}' is not cancelable`);
        const mark = { cancelled: true as const, [CANCEL]: true as const } as CancelMark;
        if (reason !== undefined) (mark as { reason?: string }).reason = reason;
        return mark;
      },
    };
    const run = Promise.resolve().then(() => s.fn(payload, ev));
    if (!timeoutMs) return run.finally(() => parent?.removeEventListener("abort", onParent));
    let timer: ReturnType<typeof setTimeout>;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        const e = new GraftError("E_TIMEOUT", `subscriber of '${name}' timed out after ${timeoutMs} ms`);
        controller.abort(e);
        reject(e);
      }, timeoutMs);
    });
    return Promise.race([run, timeout]).finally(() => {
      clearTimeout(timer);
      parent?.removeEventListener("abort", onParent);
    });
  }

  private async runDelivery(msg: Extract<PortMessage, { t: "ev" }>): Promise<void> {
    const subs = msg.sids.map((sid) => this.subs.get(sid)).filter((s): s is LocalSub => !!s);
    if (!msg.wait || msg.id === undefined) {
      for (const s of subs) this.notify(s, msg.p, msg.from, msg.ev);
      return;
    }
    const id = msg.id;
    const controller = new AbortController();
    this.incoming.set(id, controller);
    try {
      const r = await this.chain(subs, msg.p, msg.from, msg.ev, msg.cancelable, undefined, controller.signal);
      // p always goes back: a handler may have changed the payload in place.
      const ack: PortMessage = { t: "evack", id, p: r.value };
      if (r.cancel) {
        ack.cancelled = true;
        if (r.cancel.reason !== undefined) ack.reason = r.cancel.reason;
      }
      if (r.errs.length) ack.errs = r.errs;
      this.sendAck(ack, r.xs);
    } catch {
      // cancelled by the host: nothing to answer
    } finally {
      this.incoming.delete(id);
    }
  }

  private sendAck(ack: Extract<PortMessage, { t: "evack" }>, xs: Transferable[]): void {
    if ("p" in ack) xs = withPorts([ack.p], xs);
    if (xs.length) ack.xs = xs;
    try {
      this.link.send(ack, xs);
    } catch (error) {
      this.link.send({ t: "evack", id: ack.id, errs: [{ sid: -1, e: toWireError(error) }] });
    }
  }

  // --------------------------------------------------------------- receive

  private take(id: number): Pending | undefined {
    const p = this.pending.get(id);
    this.pending.delete(id);
    return p;
  }

  private receive(raw: unknown): void {
    const msg = raw as PortMessage;
    if (!msg || typeof msg !== "object") return;
    switch (msg.t) {
      case "ready":
        for (const p of msg.interest) this.interest.add(p);
        this.setState("ready");
        this.readyResolve();
        break;
      case "interest":
        for (const p of msg.add) this.interest.add(p);
        for (const p of msg.del) this.interest.delete(p);
        if (msg.id !== undefined) this.link.send({ t: "ret", id: msg.id });
        break;
      case "call":
        void this.runCall(msg.id, msg);
        break;
      case "ret": {
        const p = this.take(msg.id);
        if (!p) break;
        if (msg.v === undefined) p.resolve(msg.xs?.[0]);
        else this.decode([msg.v]).then(([v]) => p.resolve(v), (err) => p.reject(err));
        break;
      }
      case "err":
        this.take(msg.id)?.reject(fromWireError(msg.e));
        break;
      case "evret": {
        const p = this.take(msg.id);
        if (!p) break;
        const errors = msg.errs.map((x) => ({ by: x.by, error: fromWireError(x.e) }));
        const result: EmitResult = msg.cancelled
          ? { cancelled: true, payload: msg.p, by: msg.by!, errors }
          : { cancelled: false, payload: msg.p, errors };
        if (msg.cancelled && msg.reason !== undefined) (result as { reason?: string }).reason = msg.reason;
        p.resolve(result);
        break;
      }
      case "cancel":
        this.incoming.get(msg.id)?.abort(new GraftError("E_ABORTED", msg.reason ?? "cancelled by the caller"));
        break;
      case "ev":
        void this.runDelivery(msg);
        break;
      case "revoke": {
        const sub = this.subs.get(msg.sid);
        if (!sub) break;
        this.subs.delete(msg.sid);
        const e = fromWireError(msg.e);
        for (const cb of sub.revoked) cb(e);
        break;
      }
      case "ping":
        this.link.send({ t: "pong" });
        break;
      case "bye":
        // The host closed this channel (instance terminated or replaced).
        this.link.close();
        this.fail(new GraftError("E_DISCONNECTED", "the host closed the channel"));
        break;
      default:
        break;
    }
  }
}
