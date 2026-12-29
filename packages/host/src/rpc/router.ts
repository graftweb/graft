/**
 * The host's side of communication (docs/design/02): the handshake with each app
 * document, the identity of every channel, access control, forwarding of calls between
 * apps, the aggregated subscription table with on-demand forwarding, awaited event
 * chains, targeted host events, timeouts, cancellation, limits and heartbeats.
 */
import {
  CAPS,
  GraftError,
  HOST_SOURCE,
  Link,
  PROTOCOL_RANGE,
  contextAt,
  StreamSet,
  decodeStreams,
  encodeStreams,
  assertName,
  assertPattern,
  fromWireError,
  isAnyAppId,
  isAppToHostMessage,
  isContract,
  isDiagMessage,
  isHelloMessage,
  isReservedName,
  isSizeMessage,
  isTransferred,
  isValidPattern,
  matchAccess,
  matchPattern,
  negotiateVersion,
  toWireError,
  unwrapTransfers,
  withPorts,
  type AccessList,
  type CallContext,
  type CapabilityDescription,
  type DescribedApp,
  type DescribedEvent,
  type DescribedMethod,
  type EventSchema,
  type MethodSchema,
  type CallOptions,
  type Cancellation,
  type ContextPosition,
  type Contract,
  type EmitErrors,
  type EmitOptions,
  type EmitResult,
  type EventContext,
  type EventHandler,
  type EventMeta,
  type HelloMessage,
  type MethodMeta,
  type MethodRef,
  type PortMessage,
  type RemoteOf,
  type Role,
  type Source,
  type SubFrom,
  type SubscribeOptions,
  type Subscription,
  type Target,
  type WelcomeMessage,
  type WireError,
  type WireTarget,
} from "@graftweb/protocol";
import { checkedImpl } from "../checked.js";
import { cloneSizeOver } from "./size.js";

// ------------------------------------------------------------------ types

/** The host window, where hello and diag messages arrive (injectable for tests). */
export interface WindowLike {
  addEventListener(type: "message", listener: (event: MessageEvent) => void): void;
  removeEventListener(type: "message", listener: (event: MessageEvent) => void): void;
}

export interface RouterPolicy {
  /** App methods without allow: "host-only" (default: the host and the app's own instances) or "open". */
  defaultMethodAccess?: "host-only" | "open";
  /** Fire-and-forget app events without allow: "open" (default) or "host-only". */
  defaultEventAccess?: "open" | "host-only";
  /** Awaited or cancelable app events without allow: "host-only" (default) or "open". */
  defaultWaitableEventAccess?: "host-only" | "open";
  /**
   * Whether caller may call method of target. A promise holds the call until it settles, within the call's deadline.
   * Anything but true or false (or a promise of one) refuses the call.
   */
  canCall?(caller: Source, target: Target, method: string): boolean | Promise<boolean>;
  /**
   * source: "host" or the emitting appId. Synchronous: it is asked on every delivery. Anything but true or false,
   * a promise included, refuses.
   */
  canSubscribe?(subscriber: Source, source: string, event: string): boolean;
  /** Whether subscriptions with from "*" are allowed (default true). */
  wildcardSource?: boolean;
  /** Upper bound of call and event timeouts; also applies to "no timeout". */
  maxTimeoutMs?: number;
  /** Timeout of host-initiated calls without one, default 30 000. */
  callTimeoutMs?: number;
  /**
   * A call targets an app with no attached instance. Return true once an instance is
   * starting (the call then waits for the method), false to fail with
   * E_TARGET_UNAVAILABLE, or throw a GraftError (E_HIBERNATED, E_NOT_FOUND_APP ...).
   */
  onDemand?(appId: string): boolean | Promise<boolean>;
}

export interface RouterLimits {
  /** Requests in flight from one channel. */
  inflight: number;
  /** Subscriptions of one channel. */
  subscriptions: number;
  /** Messages per second from one instance: its document and every additional port together. */
  messageRate: number;
  /** Methods one channel may register. */
  methods: number;
  /** Events one channel may declare. */
  events: number;
  /** Additional ports (app.requestPort) one document may hold. */
  ports: number;
  /** Window messages (hello, diag) per second from one instance's window. */
  windowRate: number;
  /** Malformed messages before the channel is closed. */
  violations: number;
  /** Diagnostic items accepted per diag message. */
  diagItems: number;
  /** Estimated clone size of one message from a channel, bytes; transferred buffers do not count. */
  messageBytes: number;
}

export interface Logger {
  debug?(message: string, data?: unknown): void;
  warn?(message: string, data?: unknown): void;
  error?(message: string, data?: unknown): void;
}

export interface RouterOptions {
  window: WindowLike;
  policy?: RouterPolicy;
  /** Takes precedence over policy.onDemand; same contract. */
  onDemand?(appId: string, instanceId?: string): boolean | Promise<boolean>;
  /** Debug mode: access errors say why, stacks cross the channel, messages are logged. */
  debug?: boolean;
  logger?: Logger;
  limits?: Partial<RouterLimits>;
  /**
   * How long an app document may leave a ping unanswered before it is reported unresponsive (its main thread is busy
   * or stuck), default 10 000 ms; 0 reports nothing.
   */
  watchdogMs?: number;
  /** How often idle channels are pinged and the watchdog looks, default a quarter of watchdogMs (≤ 15 000 ms); 0 disables both. */
  heartbeatMs?: number;
  /** How long a probe after an iframe load waits for an answer, default 2 000 ms. */
  probeMs?: number;
  /** Bounded wait of on()/sub for the sources to learn of a subscription, default 1 000 ms. */
  interestAckMs?: number;
  /** The host page's origin as told in welcomes; default location.origin. */
  hostOrigin?: string;
  /** How long a loader hello waits to learn whether the app document it would replace is still there, default 250 ms. */
  loaderGateMs?: number;
  /** Offer graft.describe to apps (default true). */
  describe?: boolean;
  /** The host's name in capability descriptions. */
  name?: string;
  /** Optional capabilities of the host (CAPS) beyond the protocol's, told in welcomes and descriptions. */
  caps?: () => readonly string[];
}

export interface FrameLike {
  addEventListener(type: "load", listener: () => void): void;
  removeEventListener(type: "load", listener: () => void): void;
  /** The iframe's current window: a new one once the iframe is removed and inserted again. */
  readonly contentWindow?: unknown;
}

export interface AttachOptions {
  instanceId: string;
  appId: string;
  version?: string;
  /** The iframe's contentWindow, or the WindowProxy window.open returned. */
  window: unknown;
  /** The instance's runtime origin. */
  origin: string;
  /** The launch context handed over in every welcome. */
  context?: () => Record<string, unknown> | undefined;
  /** The iframe: its load events are a sign that the previous document is gone. */
  frame?: FrameLike;
}

export type ChannelEvent =
  | { type: "connected"; instanceId: string; docSeq: number; role: Role; contentHash?: string }
  | { type: "ready"; instanceId: string; docSeq: number }
  | { type: "disconnected"; instanceId: string; docSeq: number; role: Role; reason: string }
  /** The app document left a ping unanswered for watchdogMs; silentMs since it last sent anything. */
  | { type: "unresponsive"; instanceId: string; docSeq: number; silentMs: number }
  /** An unresponsive app document answers again; silentMs is how long it was silent. */
  | { type: "responsive"; instanceId: string; docSeq: number; silentMs: number }
  | { type: "diag"; instanceId: string; items: DiagEntry[] }
  /** A window-level history message (route binding), passed on unchecked: the instance's binding checks and limits it. */
  | { type: "history"; instanceId: string; data: unknown }
  /** The document's height (context.js, when the frame is sized to it): the instance clamps and limits it. */
  | { type: "size"; instanceId: string; height: number };

/** An early error report from a document (sanitized: it comes from untrusted code). */
export interface DiagEntry {
  kind: "error" | "unhandledrejection" | "console";
  level?: "error" | "warn";
  message: string;
  stack?: string;
  time: number;
}

const DIAG_TEXT_MAX = 4096;

function toDiagEntry(item: unknown): DiagEntry | undefined {
  if (!item || typeof item !== "object") return undefined;
  const v = item as Record<string, unknown>;
  const kind = v.kind === "unhandledrejection" || v.kind === "console" ? v.kind : "error";
  const entry: DiagEntry = { kind, message: String(v.message ?? "").slice(0, DIAG_TEXT_MAX), time: typeof v.time === "number" && Number.isFinite(v.time) ? v.time : Date.now() };
  if (v.level === "error" || v.level === "warn") entry.level = v.level;
  if (typeof v.stack === "string") entry.stack = v.stack.slice(0, DIAG_TEXT_MAX);
  return entry;
}

export type HostMethodImpl = (...args: any[]) => unknown;

export interface HostExposeOptions {
  /** Apps that may call it; default: every app. */
  allow?: AccessList;
  /**
   * Where the implementation gets the call context: "last" (default), fn(...args, ctx), or "first", fn(ctx, ...args),
   * which stays in place when a caller leaves optional arguments out.
   */
  context?: ContextPosition;

  /** Offered only to loader documents (graft.boot.*), and only those. */
  loader?: boolean;
  /** For capability descriptions (graft.describe, describeForAI). */
  description?: string;
  schema?: MethodSchema;
  /**
   * The method waits for the user (a consent dialog, a file picker): its calls have no deadline, neither the
   * caller's timeoutMs nor policy.callTimeoutMs or maxTimeoutMs; only cancelling the call (its signal, the caller's
   * document going away) ends one. The caller's SDK is told to stop its own timer.
   */
  interactive?: boolean;
}

export interface HostEventDefinition {
  allow?: AccessList;
  await?: boolean;
  cancelable?: boolean;
  description?: string;
  schema?: EventSchema;
  /** Targeted delivery: called for every subscription that carries a filter. */
  match?(filter: unknown, payload: unknown, sub: { source: Source; pattern: string }): boolean;
}

export interface HostEmitOptions extends EmitOptions {
  /** Deliver only to these instances or apps. */
  to?: string | string[];
}

/** What the router knows of registrations, for tools (docs/design/04 §SDK.3.6). */
export interface RouterInspection {
  host: {
    methods: { name: string; allow?: AccessList }[];
    subscriptions: { pattern: string; from: SubFrom; priority: number }[];
    events: { name: string; allow?: AccessList; await?: boolean; cancelable?: boolean }[];
  };
  instances: {
    instanceId: string;
    appId: string;
    docSeq: number;
    methods: { name: string; allow?: AccessList; instances?: string }[];
    subscriptions: { pattern: string; from: SubFrom; priority: number; filter?: boolean }[];
    events: { name: string; allow?: AccessList; await?: boolean; cancelable?: boolean }[];
    /** The patterns the router told this instance it has subscribers for. */
    interest: string[];
  }[];
}

/** One message through the router, without its payload. */
export interface TraceEntry {
  at: number;
  dir: "in" | "out";
  instanceId: string;
  role: Role;
  t: string;
  id?: number;
  /** The method or event name. */
  name?: string;
  /** Of a call: "host", or the app (and instance). */
  target?: string;
  /** Of an error. */
  code?: string;
  /** Position in the batch the message came in. */
  batch?: number;
}

export interface ChannelStats {
  instanceId: string;
  appId: string;
  docSeq: number;
  role: Role;
  aux: boolean;
  inflight: number;
  outgoing: number;
  methods: number;
  subscriptions: number;
  unresponsive: boolean;
}

export interface RouterStats {
  instances: number;
  channels: number;
  /** Requests in flight through the router (calls, awaited event segments, acks). */
  pendingCalls: number;
  oldestPendingMs: number;
  subscriptions: number;
  /** Messages received from app documents during the last full second. */
  messagesPerSecond: number;
  /** Not measured: structured clones have no cheap size. Always 0. */
  bytesPerSecond: number;
  perInstance: Record<string, { pendingCalls: number; oldestPendingMs: number }>;
  hostMethods: number;
  hostSubscriptions: number;
  channelList: ChannelStats[];
}

const DEFAULT_LIMITS: RouterLimits = {
  inflight: 1024,
  subscriptions: 1000,
  messageRate: 5000,
  methods: 1000,
  events: 1000,
  ports: 64,
  windowRate: 50,
  violations: 100,
  diagItems: 50,
  messageBytes: 64 * 2 ** 20,
};
const DEFAULT_TIMEOUT_MS = 30_000;
const DEFAULT_SUBSCRIBER_TIMEOUT_MS = 3_000;
const DEFAULT_WAIT_PROVIDER_MS = 10_000;

// ----------------------------------------------------------- internals

interface Instance {
  id: string;
  appId: string;
  version: string | undefined;
  window: unknown;
  origin: string;
  context: (() => Record<string, unknown> | undefined) | undefined;
  docSeq: number;
  main: Channel | undefined;
  aux: Set<Channel>;
  frame: FrameLike | undefined;
  onLoad: (() => void) | undefined;
  /** The second the message rate is counted in, and the messages of all its channels in it. */
  rateWindow: number;
  rateCount: number;
  /** The same for window messages (hello, diag). */
  windowSecond: number;
  windowCount: number;
}

interface Outgoing {
  resolve(msg: PortMessage): void;
  reject(error: GraftError): void;
  at?: number;
}

interface Inflight {
  cancel(reason: GraftError): void;
  at?: number;
}

type Owner = Channel | "host";

interface Sub {
  owner: Owner;
  sid: number;
  pattern: string;
  from: SubFrom;
  prio: number;
  seq: number;
  filter?: unknown;
  fn?: EventHandler;
}

let channelSeq = 0;

/** A map of requests that remembers when each was added (for diagnostics). */
class StampedMap<V extends { at?: number }> extends Map<number, V> {
  override set(key: number, value: V): this {
    value.at ??= Date.now();
    return super.set(key, value);
  }
}

class Channel {
  readonly seq = ++channelSeq;
  link!: Link;
  nextId = 1;
  readonly methods = new Map<string, MethodMeta>();
  readonly events = new Map<string, EventMeta>();
  readonly subs = new Map<number, Sub>();
  readonly interest = new Set<string>();
  readonly inflight = new StampedMap<Inflight>();
  readonly outgoing = new StampedMap<Outgoing>();
  lastRx = Date.now();
  /** When the oldest ping that nothing has answered yet was sent; 0: none. */
  pingAt = 0;
  unresponsive = false;
  violations = 0;
  synced = false;
  closed = false;
  /** The app called ready(). */
  appReady = false;
  /** Pongs received (liveness checks). */
  pongs = 0;
  /** Streams this channel's calls carry to or from the host. */
  readonly streams = new StreamSet();

  constructor(
    readonly inst: Instance,
    readonly role: Role,
    readonly docSeq: number,
    readonly aux: boolean,
  ) {}

  get source(): Source {
    return { kind: "app", appId: this.inst.appId, instanceId: this.inst.id };
  }
}

interface HostMethod {
  fn: HostMethodImpl;
  opts: HostExposeOptions;
}

const CANCEL = Symbol("graft.cancel");
type CancelMark = Cancellation & { [CANCEL]: true };
const isCancelMark = (v: unknown): v is CancelMark => typeof v === "object" && v !== null && (v as Record<symbol, unknown>)[CANCEL] === true;

function fromMatches(from: SubFrom, source: Source): boolean {
  if (from === "*") return true;
  const key = source.kind === "host" ? "host" : source.appId;
  return Array.isArray(from) ? from.includes(key) : from === key;
}

function explicitSources(from: SubFrom): string[] {
  if (from === "*") return [];
  return Array.isArray(from) ? from : [from];
}

function toWireTarget(target: Target): WireTarget {
  if (target === "host") return { kind: "host" };
  if (typeof target === "string") return { kind: "app", appId: target };
  return { kind: "app", appId: target.app, instanceId: target.instance };
}

function abortError(signal: AbortSignal): GraftError {
  const r = signal.reason;
  return r instanceof GraftError ? r : new GraftError("E_ABORTED", r instanceof Error ? r.message : "aborted");
}

function isThenable(v: unknown): v is PromiseLike<unknown> {
  return (typeof v === "object" || typeof v === "function") && v !== null && typeof (v as { then?: unknown }).then === "function";
}

function graftError(e: unknown): GraftError {
  return e instanceof GraftError ? e : fromWireError(toWireError(e));
}

function docOf(o: { description?: string; jsonSchema?: MethodSchema; interactive?: boolean }): { description?: string; schema?: MethodSchema; interactive?: boolean } {
  const d: { description?: string; schema?: MethodSchema; interactive?: boolean } = {};
  if (o.description !== undefined) d.description = o.description;
  if (o.jsonSchema !== undefined) d.schema = o.jsonSchema;
  if (o.interactive) d.interactive = true;
  return d;
}

/** graft.* host methods a host may offer apps (the graft.ui contract): described, and capabilities when exposed. */
const isOffered = (name: string): boolean => name.startsWith("graft.ui.");

function timerUnref(t: ReturnType<typeof setInterval>): void {
  (t as { unref?: () => void }).unref?.();
}

interface ChainResult {
  p: unknown;
  xs: Transferable[];
  cancelled: boolean;
  by?: Source;
  reason?: string;
  errs: EmitErrors;
}

// ------------------------------------------------------------------ router

export class Router {
  private readonly policy: RouterPolicy;
  private readonly limits: RouterLimits;
  private readonly debug: boolean;
  private readonly logger: Logger;
  private readonly instances = new Map<string, Instance>();
  private readonly byWindow = new Map<unknown, Instance>();
  private readonly hostMethods = new Map<string, HostMethod>();
  private readonly hostEvents = new Map<string, HostEventDefinition>();
  private readonly hostSubs = new Map<number, Sub>();
  private readonly waiters = new Map<string, Set<() => void>>();
  private readonly listeners = new Map<string, Set<(e: ChannelEvent) => void>>();
  private readonly roundRobin = new Map<string, number>();
  private readonly contracts = new Map<string, { contract: Contract; source?: string }>();
  private readonly taps = new Set<(e: TraceEntry) => void>();
  private nextHostSid = 1;
  private subSeq = 0;
  private heartbeat: ReturnType<typeof setInterval> | undefined;
  private lastBeat = 0;
  private readonly onWindowMessage: (event: MessageEvent) => void;
  private closed = false;
  private rxSecond = 0;
  private rxCount = 0;
  private rxLast = 0;
  private readonly badVerdicts = new Set<string>();

  constructor(private readonly options: RouterOptions) {
    this.policy = options.policy ?? {};
    this.limits = { ...DEFAULT_LIMITS, ...options.limits };
    this.debug = options.debug ?? false;
    this.logger = options.logger ?? {};
    this.onWindowMessage = (event) => this.windowMessage(event);
    options.window.addEventListener("message", this.onWindowMessage);
    if (options.describe !== false) this.expose("graft.describe", (ctx: CallContext) => this.describe(ctx.caller));
  }

  // ------------------------------------------------------------ instances

  attach(opts: AttachOptions): void {
    if (this.instances.has(opts.instanceId)) throw new GraftError("E_EXISTS", `instance '${opts.instanceId}' is already attached`);
    const inst: Instance = {
      id: opts.instanceId,
      appId: opts.appId,
      version: opts.version,
      window: opts.window,
      origin: opts.origin,
      context: opts.context,
      docSeq: 0,
      main: undefined,
      aux: new Set(),
      frame: opts.frame,
      onLoad: undefined,
      rateWindow: 0,
      rateCount: 0,
      windowSecond: 0,
      windowCount: 0,
    };
    if (opts.frame) {
      inst.onLoad = () => this.probe(inst);
      opts.frame.addEventListener("load", inst.onLoad);
    }
    this.instances.set(inst.id, inst);
    this.byWindow.set(inst.window, inst);
    this.startHeartbeat();
    this.notifyWaiters(inst.appId);
  }

  detach(instanceId: string, reason = "detached"): void {
    const inst = this.instances.get(instanceId);
    if (!inst) return;
    if (inst.frame && inst.onLoad) inst.frame.removeEventListener("load", inst.onLoad);
    this.instances.delete(instanceId);
    this.byWindow.delete(inst.window);
    if (inst.main) this.closeChannel(inst.main, reason);
    for (const ch of [...inst.aux]) this.closeChannel(ch, reason);
  }

  isAttached(instanceId: string): boolean {
    return this.instances.has(instanceId);
  }

  onChannel(instanceId: string | "*", fn: (e: ChannelEvent) => void): () => void {
    let set = this.listeners.get(instanceId);
    if (!set) this.listeners.set(instanceId, (set = new Set()));
    set.add(fn);
    return () => set!.delete(fn);
  }

  private fire(e: ChannelEvent): void {
    for (const key of [e.instanceId, "*"]) {
      for (const fn of this.listeners.get(key) ?? []) {
        try {
          fn(e);
        } catch (error) {
          this.logger.warn?.("channel listener threw", error);
        }
      }
    }
  }

  /** Same as close(). */
  dispose(): void {
    this.close();
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.options.window.removeEventListener("message", this.onWindowMessage);
    if (this.heartbeat) clearInterval(this.heartbeat);
    for (const id of [...this.instances.keys()]) this.detach(id, "closed");
  }

  // ------------------------------------------------------------ handshake

  private windowMessage(event: MessageEvent): void {
    const inst = event.source ? (this.byWindow.get(event.source) ?? this.reinserted(event.source)) : undefined;
    if (!inst || event.origin !== inst.origin) return;
    const data = event.data as { graft?: unknown } | null;
    if (data && typeof data === "object" && data.graft === "history") {
      // Its own budget: an app's navigations must not starve its hellos, nor the reverse.
      this.fire({ type: "history", instanceId: inst.id, data });
      return;
    }
    if (isSizeMessage(data)) return this.fire({ type: "size", instanceId: inst.id, height: data.height });
    // Each hello makes a channel and replaces the current one: a window that floods them is ignored for the second.
    const second = Math.floor(Date.now() / 1000);
    if (second !== inst.windowSecond) {
      inst.windowSecond = second;
      inst.windowCount = 0;
    }
    if (++inst.windowCount > this.limits.windowRate) {
      if (inst.windowCount === this.limits.windowRate + 1) this.logger.warn?.(`instance ${inst.id}: more than ${this.limits.windowRate} window messages in a second; ignoring the rest of it`);
      return;
    }
    if (isHelloMessage(event.data)) this.hello(inst, event);
    else if (isDiagMessage(event.data)) {
      const items = event.data.items.slice(0, this.limits.diagItems).map(toDiagEntry).filter((x): x is DiagEntry => !!x);
      if (items.length) this.fire({ type: "diag", instanceId: inst.id, items });
    }
  }

  /**
   * An iframe moved in the DOM (removed and inserted again) gets a new window, whose documents say hello from it:
   * the instance is the iframe's, whatever its window now.
   */
  private reinserted(source: unknown): Instance | undefined {
    for (const inst of this.instances.values()) {
      if (inst.frame?.contentWindow !== source || inst.window === source) continue;
      this.byWindow.delete(inst.window);
      inst.window = source;
      this.byWindow.set(source, inst);
      return inst;
    }
    return undefined;
  }

  private hello(inst: Instance, event: MessageEvent): void {
    const hello = event.data as HelloMessage;
    const live = inst.main;
    if (hello.role === "loader" && live && !live.closed && live.role === "app") {
      // A loader comes with a new document. An app document that is still there asking to be
      // a loader would get the loader's methods (graft.boot.*): refuse it while it answers.
      void this.alive(live, this.options.loaderGateMs ?? 250).then((alive) => {
        if (!alive || live.closed || inst.main !== live) return this.welcome(inst, event, hello);
        this.logger.warn?.(`instance ${inst.id}: a loader hello from a live app document was refused`);
        const refusal: WelcomeMessage = {
          graft: "welcome", v: PROTOCOL_RANGE[1], instanceId: inst.id, appId: inst.appId, host: { origin: "", caps: [] }, docSeq: inst.docSeq,
          error: { code: "E_ACCESS_DENIED", message: "a live app document cannot become a loader" },
        };
        (event.source as unknown as { postMessage(m: unknown, origin: string): void }).postMessage(refusal, event.origin);
      });
      return;
    }
    this.welcome(inst, event, hello);
  }

  /** Whether the document of ch answers a ping within ms. */
  private alive(ch: Channel, ms: number): Promise<boolean> {
    const before = ch.pongs;
    ch.link.send({ t: "ping" });
    ch.link.flush();
    return new Promise((resolve) => {
      const t = setTimeout(() => resolve(ch.pongs > before), ms);
      timerUnref(t);
    });
  }

  /** Optional capabilities of the host: the options', and the graft.ui methods it exposes. */
  private hostCaps(): string[] {
    return [...(this.options.caps?.() ?? []), ...[...this.hostMethods.keys()].filter(isOffered).sort()];
  }

  private welcome(inst: Instance, event: MessageEvent, hello: HelloMessage): void {
    const target = event.source as unknown as { postMessage(m: unknown, origin: string, transfer?: Transferable[]): void };
    const version = negotiateVersion(hello.v);
    const base = { graft: "welcome" as const, instanceId: inst.id, appId: inst.appId, host: { origin: "", caps: [CAPS.batch, ...this.hostCaps()] }, docSeq: inst.docSeq + 1 };
    if (version === null) {
      const refusal: WelcomeMessage = {
        ...base,
        v: PROTOCOL_RANGE[1],
        error: { code: "E_PROTOCOL_VERSION", message: `host speaks protocol ${PROTOCOL_RANGE[0]}–${PROTOCOL_RANGE[1]}, document ${hello.v[0]}–${hello.v[1]}` },
      };
      target.postMessage(refusal, event.origin);
      return;
    }
    if (inst.main) this.closeChannel(inst.main, "replaced");
    for (const ch of [...inst.aux]) this.closeChannel(ch, "replaced");
    inst.docSeq++;
    const ch = new Channel(inst, hello.role, inst.docSeq, false);
    const mc = new MessageChannel();
    ch.link = new Link(mc.port1, (m) => this.receive(ch, m), { batching: hello.caps.includes(CAPS.batch), onSendError: (m, e) => this.logger.warn?.(`a '${m.t}' message to ${inst.id} could not be sent`, e) });
    ch.link.onSend = (m) => this.taps.size && this.trace(ch, "out", m);
    inst.main = ch;
    const welcome: WelcomeMessage = { ...base, v: version, docSeq: inst.docSeq };
    welcome.host.origin = this.options.hostOrigin ?? (typeof location !== "undefined" ? location.origin : "");
    const context = inst.context?.();
    if (context) welcome.context = context;
    target.postMessage(welcome, event.origin, [mc.port2]);
    const connected: ChannelEvent = { type: "connected", instanceId: inst.id, docSeq: inst.docSeq, role: hello.role };
    if (hello.contentHash !== undefined) connected.contentHash = hello.contentHash;
    this.fire(connected);
  }

  /** After an iframe load: if the current channel does not answer, its document is gone. */
  private probe(inst: Instance): void {
    const ch = inst.main;
    if (!ch || ch.closed) return;
    const sentAt = Date.now();
    ch.link.send({ t: "ping" });
    const t = setTimeout(() => {
      if (!ch.closed && ch.lastRx < sentAt) this.closeChannel(ch, "navigated");
    }, this.options.probeMs ?? 2000);
    timerUnref(t);
  }

  /**
   * The watchdog (docs/design/04 §SDK.8.4): a channel silent for a period gets a ping; a document that leaves it
   * unanswered for watchdogMs is unresponsive. Only the main document is reported: an app's worker may compute for long.
   */
  private startHeartbeat(): void {
    const watchdog = this.options.watchdogMs ?? 10_000;
    const period = this.options.heartbeatMs ?? (watchdog > 0 ? Math.min(15_000, Math.max(100, watchdog / 4)) : 15_000);
    if (this.heartbeat || period <= 0) return;
    this.lastBeat = Date.now();
    this.heartbeat = setInterval(() => {
      const now = Date.now();
      // This page's own timers ran late (a frozen or throttled tab, a sleeping computer): what looks like silence may be
      // ours, so ask again instead of judging.
      const late = now - this.lastBeat > 3 * period;
      this.lastBeat = now;
      for (const inst of this.instances.values()) {
        for (const ch of [inst.main, ...inst.aux]) {
          if (!ch || ch.closed) continue;
          if (late) ch.pingAt = 0;
          if (ch.pingAt === 0) {
            if (now - ch.lastRx >= period) {
              ch.pingAt = now;
              ch.link.send({ t: "ping" });
            }
          } else if (watchdog > 0 && !ch.unresponsive && now - ch.pingAt >= watchdog) {
            ch.unresponsive = true;
            if (!ch.aux) this.fire({ type: "unresponsive", instanceId: inst.id, docSeq: ch.docSeq, silentMs: now - ch.lastRx });
          }
        }
      }
    }, period);
    timerUnref(this.heartbeat);
  }

  private closeChannel(ch: Channel, reason: string): void {
    if (ch.closed) return;
    ch.closed = true;
    // Tell a document that is still there (detach, protocol violations) so that its
    // pending calls fail now instead of at their timeouts.
    if (reason !== "bye") ch.link.send({ t: "bye" });
    ch.link.close();
    const inst = ch.inst;
    if (inst.main === ch) {
      inst.main = undefined;
      for (const aux of [...inst.aux]) this.closeChannel(aux, reason);
    }
    inst.aux.delete(ch);
    const gone = new GraftError("E_DISCONNECTED", `the document of instance '${inst.id}' is gone (${reason})`);
    for (const o of ch.outgoing.values()) o.reject(gone);
    ch.outgoing.clear();
    for (const i of ch.inflight.values()) i.cancel(new GraftError("E_ABORTED", "the caller's document is gone"));
    ch.inflight.clear();
    ch.streams.failAll(gone);
    const hadSubs = ch.subs.size > 0;
    ch.subs.clear();
    ch.methods.clear();
    if (hadSubs) this.refreshInterest(ch);
    if (!ch.aux) this.fire({ type: "disconnected", instanceId: inst.id, docSeq: ch.docSeq, role: ch.role, reason });
  }

  // -------------------------------------------------------------- receive

  private receive(ch: Channel, raw: unknown): void {
    if (ch.closed) return;
    const now = Date.now();
    const silentMs = now - ch.lastRx;
    ch.lastRx = now;
    ch.pingAt = 0;
    if (ch.unresponsive) {
      ch.unresponsive = false;
      if (!ch.aux) this.fire({ type: "responsive", instanceId: ch.inst.id, docSeq: ch.docSeq, silentMs });
    }
    const second = Math.floor(ch.lastRx / 1000);
    if (second !== this.rxSecond) {
      this.rxLast = second === this.rxSecond + 1 ? this.rxCount : 0;
      this.rxSecond = second;
      this.rxCount = 0;
    }
    this.rxCount++;
    // Counted per instance: additional ports must not multiply the rate.
    const inst = ch.inst;
    if (second !== inst.rateWindow) {
      inst.rateWindow = second;
      inst.rateCount = 0;
    }
    const count = (raw as { t?: unknown; ms?: unknown } | null)?.t === "batch" && Array.isArray((raw as { ms: unknown[] }).ms) ? (raw as { ms: unknown[] }).ms.length : 1;
    inst.rateCount += count;
    if (inst.rateCount > this.limits.messageRate) {
      const id = (raw as { id?: unknown } | null)?.id;
      const t = (raw as { t?: unknown } | null)?.t;
      if (typeof id === "number" && (t === "call" || t === "sub" || t === "emit" || t === "port")) {
        ch.link.send({ t: "err", id, e: { code: "E_BACKPRESSURE", message: "message rate limit exceeded" } });
      }
      return;
    }
    if (!isAppToHostMessage(raw)) return this.violation(ch, raw);
    const msg = raw;
    if (this.debug) this.logger.debug?.(`← ${ch.inst.id} ${msg.t}`, msg);
    if (msg.t === "batch") {
      msg.ms.forEach((m, i) => {
        if (this.taps.size) this.trace(ch, "in", m, i);
        this.dispatch(ch, m);
      });
      return;
    }
    if (this.taps.size) this.trace(ch, "in", msg);
    this.dispatch(ch, msg);
  }

  private violation(ch: Channel, raw: unknown): void {
    this.logger.warn?.(`malformed message from instance ${ch.inst.id}`, raw);
    if (++ch.violations > this.limits.violations) this.closeChannel(ch, "protocol violations");
  }

  /** A message over the size limit: whoever waits for it learns why, and it goes no further. */
  private tooLarge(ch: Channel, msg: PortMessage, size: number): void {
    const limit = this.limits.messageBytes;
    const error = new GraftError("E_MESSAGE_TOO_LARGE", `a message of about ${size} bytes is over the limit of ${limit}`, {
      detail: { size, limit },
      hint: "Send large data with transfer() or as a stream.",
    });
    this.logger.warn?.(`message from instance ${ch.inst.id} too large`, { t: msg.t, size, limit });
    switch (msg.t) {
      case "call":
      case "sub":
        ch.link.send({ t: "err", id: msg.id, e: this.wireError(error) });
        return;
      case "emit":
        if (msg.id !== undefined) ch.link.send({ t: "err", id: msg.id, e: this.wireError(error) });
        return;
      case "ret":
      case "err":
      case "evack": {
        const o = ch.outgoing.get(msg.id);
        ch.outgoing.delete(msg.id);
        o?.reject(error);
        return;
      }
      default:
        return this.violation(ch, { t: msg.t });
    }
  }

  private dispatch(ch: Channel, msg: PortMessage): void {
    const size = cloneSizeOver([msg], (msg as { xs?: unknown[] }).xs ?? [], this.limits.messageBytes);
    if (size !== undefined) return this.tooLarge(ch, msg, size);
    switch (msg.t) {
      case "sync":
        if (ch.synced) return this.violation(ch, msg);
        ch.synced = true;
        if (ch.role === "app") {
          for (const d of msg.methods) this.register(ch, d.m, d.opts);
          for (const d of msg.events) this.declare(ch, d.ev, d.opts);
          for (const d of msg.subs) this.subscribe(ch, d.sid, d.ev, d.from, d.prio, d.filter).catch(() => {});
        }
        ch.link.send({ t: "ready", interest: [...this.computeInterest(ch)].sort() });
        for (const p of this.computeInterest(ch)) ch.interest.add(p);
        return;
      case "reg":
        return this.register(ch, msg.m, msg.opts);
      case "unreg":
        ch.methods.delete(msg.m);
        return;
      case "decl":
        return this.declare(ch, msg.ev, msg.opts);
      case "sub":
        this.subscribe(ch, msg.sid, msg.ev, msg.from, msg.prio, msg.filter).then(
          () => ch.link.send({ t: "ret", id: msg.id }),
          (e) => ch.link.send({ t: "err", id: msg.id, e: this.wireError(e) }),
        );
        return;
      case "unsub":
        if (ch.subs.delete(msg.sid)) this.refreshInterest(ch);
        return;
      case "call":
        return this.incomingCall(ch, msg);
      case "ret":
      case "err":
      case "evack": {
        const o = ch.outgoing.get(msg.id);
        if (!o) return;
        ch.outgoing.delete(msg.id);
        if (msg.t === "err") o.reject(fromWireError(msg.e));
        else o.resolve(msg);
        return;
      }
      case "cancel":
        ch.inflight.get(msg.id)?.cancel(new GraftError("E_ABORTED", msg.reason ?? "cancelled by the caller"));
        ch.inflight.delete(msg.id);
        return;
      case "emit":
        return this.incomingEmit(ch, msg);
      case "port":
        return this.issuePort(ch, msg.id, msg.purpose);
      case "ping":
        ch.link.send({ t: "pong" });
        return;
      case "pong":
        ch.pongs++;
        return;
      case "bye":
        return this.closeChannel(ch, "bye");
      case "appready":
        ch.appReady = true;
        if (!ch.aux) this.fire({ type: "ready", instanceId: ch.inst.id, docSeq: ch.docSeq });
        return;
      default:
        return this.violation(ch, msg);
    }
  }

  private wireError(e: unknown): WireError {
    return toWireError(e, this.debug);
  }

  private register(ch: Channel, name: string, meta: MethodMeta): void {
    if (ch.role !== "app") return;
    try {
      assertName(name, "method name");
    } catch {
      return this.violation(ch, { t: "reg", m: name });
    }
    if (!ch.methods.has(name) && ch.methods.size >= this.limits.methods) {
      this.logger.warn?.(`instance ${ch.inst.id} registered more than ${this.limits.methods} methods; '${name}' is ignored`);
      return this.violation(ch, { t: "reg", m: name });
    }
    ch.methods.set(name, meta);
    this.notifyWaiters(ch.inst.appId);
  }

  private declare(ch: Channel, name: string, meta: EventMeta): void {
    if (ch.role !== "app") return;
    try {
      assertName(name, "event name");
    } catch {
      return this.violation(ch, { t: "decl", ev: name });
    }
    if (!ch.events.has(name) && ch.events.size >= this.limits.events) {
      this.logger.warn?.(`instance ${ch.inst.id} declared more than ${this.limits.events} events; '${name}' is ignored`);
      return this.violation(ch, { t: "decl", ev: name });
    }
    ch.events.set(name, meta);
    // Subscriptions made before the declaration that it now forbids are withdrawn.
    const emitter = ch.source;
    for (const sub of this.allSubs()) {
      if (sub.owner === "host" || sub.pattern !== name || !explicitSources(sub.from).includes(ch.inst.appId)) continue;
      const subscriber = sub.owner.source;
      if (this.mayReceive(subscriber, emitter, name, !!(meta.await || meta.cancelable), meta)) continue;
      sub.owner.subs.delete(sub.sid);
      sub.owner.link.send({ t: "revoke", sid: sub.sid, e: { code: "E_ACCESS_DENIED", message: `'${ch.inst.appId}' does not let '${sub.owner.inst.appId}' subscribe to '${name}'` } });
    }
    void this.refreshInterest(null);
  }

  private issuePort(ch: Channel, id: number, purpose: string): void {
    if (ch.role !== "app" || ch.aux) {
      ch.link.send({ t: "err", id, e: { code: "E_ACCESS_DENIED", message: "additional ports are issued to app documents only" } });
      return;
    }
    const inst = ch.inst;
    if (inst.aux.size >= this.limits.ports) {
      // A port whose end went away without a bye (a terminated worker) stays open here: make room by closing the one
      // that has been quiet longest, so that the document's ports stay bounded.
      let oldest: Channel | undefined;
      for (const a of inst.aux) if (!oldest || a.lastRx < oldest.lastRx) oldest = a;
      this.logger.warn?.(`instance ${inst.id} holds ${this.limits.ports} additional ports; closing the one quiet longest`);
      this.closeChannel(oldest!, "too many ports");
    }
    const aux = new Channel(inst, "app", ch.docSeq, true);
    const mc = new MessageChannel();
    aux.link = new Link(mc.port1, (m) => this.receive(aux, m));
    aux.link.onSend = (m) => this.taps.size && this.trace(aux, "out", m);
    inst.aux.add(aux);
    this.logger.debug?.(`port '${purpose}' issued to ${inst.id}`);
    ch.link.send({ t: "ret", id, xs: [mc.port2] }, [mc.port2]);
  }

  // ---------------------------------------------------------------- calls

  private incomingCall(ch: Channel, msg: Extract<PortMessage, { t: "call" }>): void {
    if (ch.inflight.size >= this.limits.inflight) {
      ch.link.send({ t: "err", id: msg.id, e: { code: "E_BACKPRESSURE", message: "too many calls in flight" } });
      return;
    }
    const controller = new AbortController();
    ch.inflight.set(msg.id, { cancel: (e) => controller.abort(e) });
    const options: RouteOptions = { timeoutMs: msg.dl ?? 0, signal: controller.signal, role: ch.role, streams: ch.streams };
    if (msg.wp !== undefined) options.waitForProviderMs = msg.wp;
    options.onInteractive = () => ch.inflight.has(msg.id) && ch.link.send({ t: "wait", id: msg.id });
    if (ch.inst.version !== undefined) options.callerVersion = ch.inst.version;
    this.route(ch.source, msg.to, msg.m, msg.a, msg.xs ?? [], options).then(
      ({ v, xs }) => {
        if (!ch.inflight.delete(msg.id)) return;
        try {
          ch.link.send(xs.length ? { t: "ret", id: msg.id, v, xs } : { t: "ret", id: msg.id, v }, xs);
        } catch (e) {
          ch.link.send({ t: "err", id: msg.id, e: this.wireError(e) });
        }
      },
      (e) => {
        if (!ch.inflight.delete(msg.id)) return;
        ch.link.send({ t: "err", id: msg.id, e: this.wireError(e) });
      },
    );
  }

  private denied(caller: Source, method: string, why: string): GraftError {
    if (this.debug) return new GraftError("E_ACCESS_DENIED", why, { hint: `Add the caller to 'allow' when exposing '${method}'.` });
    return new GraftError("E_NOT_FOUND_METHOD", `no method '${method}'`);
  }

  private notFound(method: string): GraftError {
    return new GraftError("E_NOT_FOUND_METHOD", `no method '${method}'`);
  }

  private effectiveTimeout(ms: number | undefined): number {
    let t = ms ?? DEFAULT_TIMEOUT_MS;
    const max = this.policy.maxTimeoutMs;
    if (max !== undefined && max > 0 && (t <= 0 || t > max)) t = max;
    return t;
  }

  /** Resolve a call to its provider, check access, deliver it and wait for the answer. */
  private async route(caller: Source, to: WireTarget, method: string, args: unknown[], xs: Transferable[], options: RouteOptions): Promise<{ v: unknown; xs: Transferable[] }> {
    const timeoutMs = this.effectiveTimeout(options.timeoutMs);
    const started = Date.now();
    const remaining = () => (timeoutMs > 0 ? Math.max(1, timeoutMs - (Date.now() - started)) : 0);
    /** Time left before the deadline, 0 or less once it passed; Infinity without one. */
    const left = () => (timeoutMs > 0 ? timeoutMs - (Date.now() - started) : Infinity);
    const signal = options.signal;
    if (signal?.aborted) throw abortError(signal);

    if (to.kind === "host") {
      const hm = this.hostMethods.get(method);
      const loaderCall = options.role === "loader";
      if (!hm || !!hm.opts.loader !== loaderCall) throw this.notFound(method);
      if (caller.kind === "app") {
        if (hm.opts.allow !== undefined && !matchAccess(hm.opts.allow, caller)) throw this.denied(caller, method, `'${caller.appId}' may not call '${method}'`);
        if (!(await this.policyAllowsCall(caller, "host", method, left, signal))) throw this.denied(caller, method, `policy refuses '${caller.appId}' calling '${method}'`);
      }
      if (hm.opts.interactive) options.onInteractive?.();
      return this.runHostMethod(hm, caller, args, hm.opts.interactive ? 0 : remaining(), signal, options.callerVersion, options.streams);
    }

    if (options.role === "loader") throw this.notFound(method);
    if (!isAnyAppId(to.appId) || isReservedName(method)) throw this.notFound(method);
    const ch = await this.findOrWait(to.appId, to.instanceId, method, options.waitForProviderMs, remaining, signal);
    const meta = ch.methods.get(method)!;
    if (caller.kind === "app" && caller.appId !== ch.inst.appId) {
      const allowed = meta.allow !== undefined ? matchAccess(meta.allow, caller) : this.policy.defaultMethodAccess === "open";
      if (!allowed) throw this.denied(caller, method, `'${ch.inst.appId}' does not let '${caller.appId}' call '${method}'`);
    }
    if (caller.kind === "app" && !(await this.policyAllowsCall(caller, { app: ch.inst.appId, instance: ch.inst.id }, method, left, signal))) {
      throw this.denied(caller, method, `policy refuses '${caller.appId}' calling '${method}'`);
    }
    if (caller.kind === "host") {
      // The host's own call: its streams are tied to the target's channel.
      args = args.map((a) => encodeStreams(a, xs, { set: ch.streams }));
      const r = await this.deliverCall(ch, caller, method, args, xs, remaining(), signal, options.callerVersion);
      return { v: decodeStreams(r.v, { set: ch.streams }), xs: r.xs };
    }
    return this.deliverCall(ch, caller, method, args, xs, remaining(), signal, options.callerVersion);
  }

  /**
   * policy.canCall for one call. A promise holds the call until it settles, bounded by the call's deadline and
   * signal; an answer that is not a boolean refuses (fail closed).
   */
  private async policyAllowsCall(caller: Source, target: Target, method: string, left: () => number, signal: AbortSignal | undefined): Promise<boolean> {
    const canCall = this.policy.canCall;
    if (!canCall) return true;
    let verdict: unknown = canCall.call(this.policy, caller, target, method);
    if (isThenable(verdict)) verdict = await this.withinDeadline(verdict, left(), signal, `the policy's decision on '${method}' timed out`);
    return this.verdict("canCall", verdict);
  }

  /** A policy predicate's answer: true allows, false refuses, anything else refuses and is logged (once per predicate). */
  private verdict(predicate: "canCall" | "canSubscribe", value: unknown): boolean {
    if (typeof value === "boolean") return value;
    if (!this.badVerdicts.has(predicate)) {
      this.badVerdicts.add(predicate);
      const why = isThenable(value) ? "a promise (canSubscribe must answer synchronously)" : `${value === null ? "null" : typeof value}`;
      const log = this.logger.error ?? this.logger.warn;
      log?.call(this.logger, `policy.${predicate} returned ${why} instead of a boolean; refusing`);
    }
    return false;
  }

  /** p, unless the deadline passes first (leftMs: 0 or less once it passed, Infinity without one) or signal aborts. */
  private withinDeadline<T>(p: PromiseLike<T>, leftMs: number, signal: AbortSignal | undefined, message: string): Promise<T> {
    if (signal?.aborted) return Promise.reject(abortError(signal));
    if (!(leftMs > 0)) return Promise.reject(new GraftError("E_TIMEOUT", message));
    return new Promise<T>((resolve, reject) => {
      const timer = leftMs !== Infinity ? setTimeout(() => done(() => reject(new GraftError("E_TIMEOUT", message))), leftMs) : undefined;
      const onAbort = () => done(() => reject(abortError(signal!)));
      const done = (settle: () => void) => {
        if (timer) clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
        settle();
      };
      signal?.addEventListener("abort", onAbort, { once: true });
      p.then(
        (v) => done(() => resolve(v)),
        (e) => done(() => reject(e)),
      );
    });
  }

  private async findOrWait(appId: string, instanceId: string | undefined, method: string, waitMs: number | undefined, remaining: () => number, signal?: AbortSignal): Promise<Channel> {
    const found = this.findProvider(appId, instanceId, method);
    if (found) return found;
    const attached = [...this.instances.values()].some((i) => i.appId === appId && (instanceId === undefined || i.id === instanceId));
    if (!attached) {
      const onDemand = this.options.onDemand ?? this.policy.onDemand;
      if (!onDemand) throw new GraftError("E_TARGET_UNAVAILABLE", `app '${appId}' is not running`);
      const started = await onDemand.call(this.options.onDemand ? this.options : this.policy, appId, instanceId);
      if (!started) throw new GraftError("E_TARGET_UNAVAILABLE", `app '${appId}' is not running`);
    }
    const budget = Math.min(waitMs ?? DEFAULT_WAIT_PROVIDER_MS, remaining() || Infinity);
    return new Promise<Channel>((resolve, reject) => {
      let set = this.waiters.get(appId);
      if (!set) this.waiters.set(appId, (set = new Set()));
      const cleanup = () => {
        set!.delete(check);
        clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
      };
      const check = () => {
        const ch = this.findProvider(appId, instanceId, method);
        if (!ch) return;
        cleanup();
        resolve(ch);
      };
      const onAbort = () => {
        cleanup();
        reject(abortError(signal!));
      };
      const timer = setTimeout(() => {
        cleanup();
        const running = [...this.instances.values()].some((i) => i.appId === appId && i.main);
        reject(running ? this.notFound(method) : new GraftError("E_TARGET_UNAVAILABLE", `app '${appId}' did not start in time`));
      }, budget);
      set.add(check);
      signal?.addEventListener("abort", onAbort, { once: true });
    });
  }

  private notifyWaiters(appId: string): void {
    const set = this.waiters.get(appId);
    if (!set) return;
    for (const fn of [...set]) fn();
  }

  private findProvider(appId: string, instanceId: string | undefined, method: string): Channel | undefined {
    const candidates: Channel[] = [];
    for (const inst of this.instances.values()) {
      if (inst.appId !== appId || (instanceId !== undefined && inst.id !== instanceId)) continue;
      for (const ch of [inst.main, ...inst.aux]) if (ch && !ch.closed && ch.role === "app" && ch.methods.has(method)) candidates.push(ch);
    }
    if (candidates.length === 0) return undefined;
    candidates.sort((a, b) => a.seq - b.seq);
    if (candidates[0]!.methods.get(method)?.instances === "any" && candidates.length > 1) {
      const key = `${appId}\u0000${method}`;
      const n = (this.roundRobin.get(key) ?? -1) + 1;
      this.roundRobin.set(key, n);
      return candidates[n % candidates.length];
    }
    return candidates[0];
  }

  private deliverCall(ch: Channel, caller: Source, method: string, args: unknown[], xs: Transferable[], timeoutMs: number, signal: AbortSignal | undefined, callerVersion: string | undefined): Promise<{ v: unknown; xs: Transferable[] }> {
    const id = ch.nextId++;
    return new Promise((resolve, reject) => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const cleanup = () => {
        ch.outgoing.delete(id);
        if (timer) clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
      };
      const giveUp = (e: GraftError) => {
        if (!ch.outgoing.has(id)) return;
        cleanup();
        ch.link.send({ t: "cancel", id, reason: e.code });
        reject(e);
      };
      const onAbort = () => giveUp(abortError(signal!));
      ch.outgoing.set(id, {
        resolve: (m) => {
          cleanup();
          const r = m as Extract<PortMessage, { t: "ret" }>;
          resolve({ v: r.v, xs: r.xs ?? [] });
        },
        reject: (e) => {
          cleanup();
          reject(e);
        },
      });
      if (timeoutMs > 0) timer = setTimeout(() => giveUp(new GraftError("E_TIMEOUT", `call to '${method}' timed out`)), timeoutMs);
      signal?.addEventListener("abort", onAbort, { once: true });
      const msg: PortMessage = { t: "call", id, to: { kind: "app", appId: ch.inst.appId, instanceId: ch.inst.id }, m: method, a: args, dl: timeoutMs, from: caller };
      if (callerVersion !== undefined) msg.fv = callerVersion;
      if (xs.length) msg.xs = xs;
      try {
        ch.link.send(msg, xs);
      } catch (e) {
        cleanup();
        reject(e);
      }
    });
  }

  private async runHostMethod(hm: HostMethod, caller: Source, args: unknown[], timeoutMs: number, signal: AbortSignal | undefined, callerVersion: string | undefined, streams: StreamSet | undefined): Promise<{ v: unknown; xs: Transferable[] }> {
    const set = streams ?? new StreamSet();
    args = args.map((a) => decodeStreams(a, { set }));
    const controller = new AbortController();
    const onAbort = () => controller.abort(signal!.reason);
    signal?.addEventListener("abort", onAbort, { once: true });
    const timer = timeoutMs > 0 ? setTimeout(() => controller.abort(new GraftError("E_TIMEOUT", "deadline passed")), timeoutMs) : undefined;
    try {
      const ctx: CallContext = { caller, signal: controller.signal, deadline: timeoutMs > 0 ? performance.now() + timeoutMs : Infinity };
      if (callerVersion !== undefined && caller.kind === "app") ctx.callerVersion = callerVersion;
      const result = await Promise.race([
        Promise.resolve().then(() => hm.fn(...args, ctx)),
        new Promise<never>((_, reject) => controller.signal.addEventListener("abort", () => reject(abortError(controller.signal)), { once: true })),
      ]);
      const xs: Transferable[] = isTransferred(result) ? [...result.list] : [];
      const v = encodeStreams(isTransferred(result) ? result.value : result, xs, { set });
      // Ports cannot be cloned: a result that carries one transfers it.
      return { v, xs: withPorts([v], xs) };
    } finally {
      if (timer) clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
    }
  }

  // --------------------------------------------------- host as an endpoint

  expose(name: string, fn: HostMethodImpl, opts?: HostExposeOptions): () => void;
  expose<C extends Contract>(contract: C, impl: Record<string, HostMethodImpl>, opts?: HostExposeOptions): () => void;
  expose(nameOrContract: string | Contract, fn: HostMethodImpl | Record<string, HostMethodImpl>, opts: HostExposeOptions = {}): () => void {
    if (isContract(nameOrContract)) {
      const impl = fn as Record<string, HostMethodImpl>;
      const offs = Object.entries(nameOrContract.methods as Record<string, MethodRef>).map(([key, ref]) => {
        const f = impl[key];
        if (typeof f !== "function") throw new GraftError("E_NOT_FOUND_METHOD", `missing implementation of ${ref.name}`);
        return this.expose(ref.name, checkedImpl(ref, f.bind(impl), opts.context), { ...docOf(ref.options), ...opts, context: "last" });
      });
      return () => offs.forEach((off) => off());
    }
    const name = nameOrContract;
    assertName(name, "method name", true);
    if (this.hostMethods.has(name)) throw new GraftError("E_EXISTS", `method '${name}' is already exposed`);
    const entry: HostMethod = { fn: contextAt(fn as HostMethodImpl, opts.context), opts };
    this.hostMethods.set(name, entry);
    return () => {
      if (this.hostMethods.get(name) === entry) this.hostMethods.delete(name);
    };
  }

  /** Call a method of an app (or of the host itself). */
  call(target: Target, method: string, args: unknown[] = [], options: CallOptions = {}): Promise<unknown> {
    return this.callWith(options, target, method, args);
  }

  with(options: CallOptions & HostEmitOptions) {
    return {
      call: (target: Target, method: string, ...args: unknown[]) => this.callWith(options, target, method, args),
      remote: <C extends Contract>(target: Target, contract?: C) => this.remote(target, contract, options),
      emit: (event: string, payload?: unknown, opts?: HostEmitOptions) => this.emit(event, payload, { ...options, ...opts }),
    };
  }

  async callWith(options: CallOptions, target: Target, method: string, args: unknown[]): Promise<unknown> {
    const unwrapped = unwrapTransfers(args, options.transfer);
    const values = unwrapped.values;
    const xs = withPorts(values, unwrapped.xs);
    const route: RouteOptions = { timeoutMs: options.timeoutMs ?? this.policy.callTimeoutMs ?? DEFAULT_TIMEOUT_MS, role: "app" };
    if (options.signal) route.signal = options.signal;
    if (options.waitForProviderMs !== undefined) route.waitForProviderMs = options.waitForProviderMs;
    let attempt = 0;
    for (;;) {
      try {
        const { v } = await this.route(HOST_SOURCE, toWireTarget(target), method, values, xs, route);
        return v;
      } catch (error) {
        if (!(error instanceof GraftError) || error.code !== "E_DISCONNECTED" || attempt >= (options.retry ?? 0)) throw error;
        await new Promise((r) => setTimeout(r, attempt === 0 ? 100 : 400));
        attempt++;
      }
    }
  }

  remote<C extends Contract>(target: Target, contract?: C, options: CallOptions = {}): RemoteOf<C> {
    const make = (name: string) =>
      Object.assign((...args: unknown[]) => this.callWith(options, target, name, args), {
        with: (o: CallOptions) => (...args: unknown[]) => this.callWith({ ...options, ...o }, target, name, args),
      });
    if (contract) {
      const out: Record<string, unknown> = {};
      for (const [key, ref] of Object.entries(contract.methods as Record<string, MethodRef>)) out[key] = make(ref.name);
      return Object.freeze(out) as RemoteOf<C>;
    }
    const proxy = (path: string[]): unknown =>
      new Proxy(function () {}, {
        get: (_t, prop) => {
          if (typeof prop !== "string" || prop === "then") return undefined;
          if (prop === "with" && path.length) return make(path.join(".")).with;
          return proxy([...path, prop]);
        },
        apply: (_t, _this, args) => this.callWith(options, target, path.join("."), args),
      });
    return proxy([]) as RemoteOf<C>;
  }

  defineEvent(name: string, definition: HostEventDefinition = {}): void {
    assertName(name, "event name", true);
    this.hostEvents.set(name, definition);
    this.refreshInterest(null);
  }

  on(pattern: string | { name: string }, fn: EventHandler<any>, opts: SubscribeOptions = {}): Subscription {
    const name = typeof pattern === "string" ? pattern : pattern.name;
    assertPattern(name);
    const sid = this.nextHostSid++;
    const sub: Sub = { owner: "host", sid, pattern: name, from: opts.from ?? "*", prio: opts.priority ?? 0, seq: this.subSeq++, fn };
    this.hostSubs.set(sid, sub);
    const subscribed = this.refreshInterest(null);
    const off = () => {
      if (this.hostSubs.delete(sid)) void this.refreshInterest(null);
    };
    return Object.assign(off, { subscribed, onRevoked: () => {} });
  }

  emit(name: string, payload: unknown, opts: HostEmitOptions & { await: true }): Promise<EmitResult>;
  emit(name: string, payload?: unknown, opts?: HostEmitOptions): Promise<EmitResult> | void;
  emit(name: string, payload?: unknown, opts: HostEmitOptions = {}): Promise<EmitResult> | void {
    assertName(name, "event name", true);
    let value = payload;
    let xs = [...(opts.transfer ?? [])];
    if (isTransferred(payload)) {
      value = payload.value;
      xs = [...new Set([...xs, ...payload.list])];
    }
    xs = withPorts([value], xs);
    const def = this.hostEvents.get(name);
    const wait = opts.await ?? false;
    const cancelable = opts.cancelable ?? def?.cancelable ?? false;
    const to = opts.to === undefined ? undefined : Array.isArray(opts.to) ? opts.to : [opts.to];
    const chain = this.chainFor(HOST_SOURCE, null, name, value, wait, cancelable, undefined, to);
    if (!wait) {
      this.deliverFire(chain, HOST_SOURCE, name, value, xs);
      return;
    }
    const timeoutMs = this.effectiveTimeout(opts.timeoutMs);
    const runOpts: ChainOptions = { cancelable, timeoutMs, subscriberTimeoutMs: opts.subscriberTimeoutMs ?? DEFAULT_SUBSCRIBER_TIMEOUT_MS, onError: opts.onError ?? "continue" };
    if (opts.signal) runOpts.signal = opts.signal;
    return this.runChain(chain, HOST_SOURCE, name, value, xs, runOpts).then((r) => {
      if (r.cancelled) {
        const out: EmitResult = { cancelled: true, payload: r.p, by: r.by!, errors: r.errs };
        if (r.reason !== undefined) out.reason = r.reason;
        return out;
      }
      return { cancelled: false, payload: r.p, errors: r.errs };
    });
  }

  // --------------------------------------------------------------- events

  private allSubs(): Sub[] {
    const out: Sub[] = [...this.hostSubs.values()];
    for (const inst of this.instances.values()) {
      for (const ch of [inst.main, ...inst.aux]) if (ch && !ch.closed) out.push(...ch.subs.values());
    }
    return out;
  }

  private ownerSource(owner: Owner): Source {
    return owner === "host" ? HOST_SOURCE : owner.source;
  }

  /** The declaration of an event by an app (any of its documents). */
  private appDecl(appId: string, name: string): EventMeta | undefined {
    for (const inst of this.instances.values()) {
      if (inst.appId !== appId) continue;
      for (const ch of [inst.main, ...inst.aux]) {
        const d = ch && !ch.closed ? ch.events.get(name) : undefined;
        if (d) return d;
      }
    }
    return undefined;
  }

  /** Whether subscriber may receive event name from emitter (docs/design/02 §6.4, §7.3). */
  private mayReceive(subscriber: Source, emitter: Source, name: string, waitable: boolean, decl: EventMeta | undefined): boolean {
    if (subscriber.kind === "host") return true;
    if (this.policy.canSubscribe) {
      const verdict: unknown = this.policy.canSubscribe(subscriber, emitter.kind === "host" ? "host" : emitter.appId, name);
      if (isThenable(verdict)) verdict.then(undefined, () => {});
      if (!this.verdict("canSubscribe", verdict)) return false;
    }
    if (emitter.kind === "host") {
      const def = this.hostEvents.get(name);
      return def?.allow === undefined || matchAccess(def.allow, subscriber);
    }
    if (subscriber.appId === emitter.appId) return true;
    if (decl?.allow !== undefined) return matchAccess(decl.allow, subscriber);
    const awaited = waitable || !!decl?.await || !!decl?.cancelable;
    return awaited ? this.policy.defaultWaitableEventAccess === "open" : this.policy.defaultEventAccess !== "host-only";
  }

  private async subscribe(ch: Channel, sid: number, pattern: string, from: SubFrom, prio: number, filter: unknown): Promise<void> {
    if (ch.role !== "app") throw new GraftError("E_ACCESS_DENIED", "loader documents do not subscribe");
    assertPattern(pattern);
    const sources = explicitSources(from);
    if (sources.some((s) => s !== "host" && !isAnyAppId(s))) throw new GraftError("E_INVALID_NAME", "invalid subscription source");
    if (from === "*" && this.policy.wildcardSource === false) throw new GraftError("E_ACCESS_DENIED", "subscriptions to every source are not allowed here", { hint: "Name the sources in 'from'." });
    if (!ch.subs.has(sid) && ch.subs.size >= this.limits.subscriptions) throw new GraftError("E_BACKPRESSURE", "too many subscriptions");
    const subscriber = ch.source;
    if (isValidPattern(pattern) && !pattern.endsWith(".*")) {
      for (const s of sources) {
        const emitter: Source = s === "host" ? HOST_SOURCE : { kind: "app", appId: s, instanceId: "" };
        const decl = s === "host" ? undefined : this.appDecl(s, pattern);
        const known = s === "host" ? this.hostEvents.has(pattern) : decl !== undefined;
        if ((known || this.policy.canSubscribe) && !this.mayReceive(subscriber, emitter, pattern, false, decl)) {
          throw new GraftError("E_ACCESS_DENIED", `'${ch.inst.appId}' may not subscribe to '${pattern}' from '${s}'`, {
            hint: `The emitter must list the subscriber in the event's 'allow'.`,
          });
        }
      }
    }
    const sub: Sub = { owner: ch, sid, pattern, from, prio, seq: this.subSeq++ };
    if (filter !== undefined) sub.filter = filter;
    ch.subs.set(sid, sub);
    await this.refreshInterest(ch);
  }

  /** Patterns subscribed by others to events this channel emits. */
  private computeInterest(ch: Channel): Set<string> {
    const out = new Set<string>();
    if (ch.role !== "app") return out;
    const emitter = ch.source;
    for (const sub of this.allSubs()) {
      if (sub.owner === ch || !fromMatches(sub.from, emitter)) continue;
      if (!sub.pattern.endsWith(".*")) {
        const decl = ch.events.get(sub.pattern);
        if (decl && !this.mayReceive(this.ownerSource(sub.owner), emitter, sub.pattern, false, decl)) continue;
      }
      out.add(sub.pattern);
    }
    return out;
  }

  /**
   * Recompute and send the interest of every channel after a change, and wait (bounded)
   * until those that changed acknowledged it (the subscribed guarantee, docs/design/02 §6.5).
   */
  private refreshInterest(_changed: Channel | null): Promise<void> {
    const acks: Promise<unknown>[] = [];
    for (const inst of this.instances.values()) {
      for (const ch of [inst.main, ...inst.aux]) {
        if (!ch || ch.closed || !ch.synced || ch.role !== "app") continue;
        const next = this.computeInterest(ch);
        const add = [...next].filter((p) => !ch.interest.has(p));
        const del = [...ch.interest].filter((p) => !next.has(p));
        if (!add.length && !del.length) continue;
        for (const p of add) ch.interest.add(p);
        for (const p of del) ch.interest.delete(p);
        const id = ch.nextId++;
        acks.push(
          new Promise<void>((resolve) => {
            const t = setTimeout(() => {
              ch.outgoing.delete(id);
              resolve();
            }, this.options.interestAckMs ?? 1000);
            ch.outgoing.set(id, {
              resolve: () => {
                clearTimeout(t);
                resolve();
              },
              reject: () => {
                clearTimeout(t);
                resolve();
              },
            });
            ch.link.send({ t: "interest", id, add, del });
          }),
        );
      }
    }
    return Promise.all(acks).then(() => undefined);
  }

  /** Subscriptions that receive one emission, in chain order. */
  private chainFor(emitter: Source, emitterCh: Channel | null, name: string, payload: unknown, wait: boolean, cancelable: boolean, decl: EventMeta | undefined, to: string[] | undefined): Sub[] {
    const def = emitter.kind === "host" ? this.hostEvents.get(name) : undefined;
    const waitable = wait || cancelable;
    return this.allSubs()
      .filter((sub) => {
        if (!matchPattern(sub.pattern, name) || !fromMatches(sub.from, emitter)) return false;
        if (sub.owner === emitterCh && !wait) return false;
        if (to) {
          if (sub.owner === "host") return false;
          if (!to.includes(sub.owner.inst.id) && !to.includes(sub.owner.inst.appId)) return false;
        }
        if (!this.mayReceive(this.ownerSource(sub.owner), emitter, name, waitable, decl)) return false;
        if (def?.match && sub.filter !== undefined && !def.match(sub.filter, payload, { source: this.ownerSource(sub.owner), pattern: sub.pattern })) return false;
        return true;
      })
      .sort((a, b) => b.prio - a.prio || a.seq - b.seq);
  }

  /** Fire-and-forget: one message per document; transferables go to the first only. */
  private deliverFire(chain: Sub[], emitter: Source, name: string, payload: unknown, xs: Transferable[]): void {
    const groups = new Map<Owner, number[]>();
    for (const sub of chain) {
      const list = groups.get(sub.owner);
      if (list) list.push(sub.sid);
      else groups.set(sub.owner, [sub.sid]);
    }
    let transferred = false;
    for (const [owner, sids] of groups) {
      if (owner === "host") {
        for (const sid of sids) {
          const sub = this.hostSubs.get(sid);
          if (sub?.fn) this.invokeHost(sub, payload, emitter, name, false, false, undefined).catch((e) => this.logger.warn?.(`host subscriber of '${name}' threw`, e));
        }
        continue;
      }
      const msg: PortMessage = { t: "ev", ev: name, p: payload, from: emitter, sids, wait: false, cancelable: false };
      try {
        if (!transferred && xs.length) {
          transferred = true;
          owner.link.send({ ...msg, xs }, xs);
        } else {
          // Batched: a burst of small events reaches each document in a few messages.
          owner.link.send(msg, undefined, true);
        }
      } catch (e) {
        this.logger.warn?.(`event '${name}' could not be delivered to ${owner.inst.id}`, e);
      }
    }
  }

  private incomingEmit(ch: Channel, msg: Extract<PortMessage, { t: "emit" }>): void {
    try {
      if (ch.role !== "app") throw new GraftError("E_ACCESS_DENIED", "loader documents do not emit");
      assertName(msg.ev, "event name");
    } catch (e) {
      if (msg.id !== undefined) ch.link.send({ t: "err", id: msg.id, e: this.wireError(e) });
      return;
    }
    const emitter = ch.source;
    const decl = ch.events.get(msg.ev);
    const chain = this.chainFor(emitter, ch, msg.ev, msg.p, msg.wait, msg.cancelable, decl, undefined);
    if (!msg.wait || msg.id === undefined) {
      this.deliverFire(chain, emitter, msg.ev, msg.p, msg.xs ?? []);
      return;
    }
    const id = msg.id;
    if (ch.inflight.size >= this.limits.inflight) {
      ch.link.send({ t: "err", id, e: { code: "E_BACKPRESSURE", message: "too many requests in flight" } });
      return;
    }
    const controller = new AbortController();
    ch.inflight.set(id, { cancel: (e) => controller.abort(e) });
    const runOpts: ChainOptions = {
      cancelable: msg.cancelable,
      timeoutMs: this.effectiveTimeout(msg.dl ?? 0),
      subscriberTimeoutMs: msg.st ?? DEFAULT_SUBSCRIBER_TIMEOUT_MS,
      onError: msg.onError ?? "continue",
      signal: controller.signal,
    };
    this.runChain(chain, emitter, msg.ev, msg.p, msg.xs ?? [], runOpts).then(
      (r) => {
        if (!ch.inflight.delete(id)) return;
        const out: PortMessage = { t: "evret", id, p: r.p, cancelled: r.cancelled, errs: r.errs.map((x) => ({ by: x.by, e: this.wireError(x.error) })) };
        if (r.by) out.by = r.by;
        if (r.reason !== undefined) out.reason = r.reason;
        try {
          if (r.xs.length) ch.link.send({ ...out, xs: r.xs }, r.xs);
          else ch.link.send(out);
        } catch (e) {
          ch.link.send({ t: "err", id, e: this.wireError(e) });
        }
      },
      (e) => {
        if (!ch.inflight.delete(id)) return;
        ch.link.send({ t: "err", id, e: this.wireError(e) });
      },
    );
  }

  /** Run an awaited event through its chain, segment by segment (docs/design/02 §6.3). */
  private async runChain(chain: Sub[], emitter: Source, name: string, payload: unknown, xs: Transferable[], opts: ChainOptions): Promise<ChainResult> {
    const errs: EmitErrors = [];
    let p = payload;
    let pxs = xs;
    const started = Date.now();
    const remaining = () => (opts.timeoutMs > 0 ? opts.timeoutMs - (Date.now() - started) : Infinity);
    const segments: Sub[][] = [];
    for (const sub of chain) {
      const last = segments[segments.length - 1];
      if (last && last[0]!.owner === sub.owner) last.push(sub);
      else segments.push([sub]);
    }
    for (const seg of segments) {
      if (opts.signal?.aborted) throw abortError(opts.signal);
      const left = remaining();
      if (left <= 0) throw new GraftError("E_TIMEOUT", `event '${name}' timed out`);
      const owner = seg[0]!.owner;
      const by = this.ownerSource(owner);
      const segTimeout = Math.min(opts.subscriberTimeoutMs * seg.length, left);
      if (owner === "host") {
        for (const sub of seg) {
          try {
            let r = await this.invokeHost(sub, p, emitter, name, true, opts.cancelable, Math.min(opts.subscriberTimeoutMs, remaining()), opts.signal);
            if (isCancelMark(r)) {
              const out: ChainResult = { p, xs: pxs, cancelled: true, by, errs };
              if (r.reason !== undefined) out.reason = r.reason;
              return out;
            }
            if (isTransferred(r)) {
              pxs = [...r.list];
              r = r.value;
            }
            if (r !== undefined) {
              p = r;
              pxs = withPorts([p], pxs);
            }
          } catch (error) {
            const e = graftError(error);
            if (opts.signal?.aborted) throw abortError(opts.signal);
            if (opts.onError === "abort") throw e;
            errs.push({ by, error: e });
          }
        }
        continue;
      }
      let ack: Extract<PortMessage, { t: "evack" }>;
      try {
        ack = await this.deliverSegment(owner, seg, emitter, name, p, pxs, opts.cancelable, segTimeout, left, opts.signal);
      } catch (error) {
        const e = graftError(error);
        if (opts.signal?.aborted) throw abortError(opts.signal);
        if (opts.onError === "abort") throw e;
        errs.push({ by, error: e });
        continue;
      }
      if (ack.p !== undefined || "p" in ack) {
        p = ack.p;
        pxs = ack.xs ?? [];
      }
      if (ack.errs?.length) {
        const first = fromWireError(ack.errs[0]!.e);
        if (opts.onError === "abort") throw first;
        for (const x of ack.errs) errs.push({ by, error: fromWireError(x.e) });
      }
      if (ack.cancelled) {
        if (!opts.cancelable) continue;
        const out: ChainResult = { p, xs: pxs, cancelled: true, by, errs };
        if (ack.reason !== undefined) out.reason = ack.reason;
        return out;
      }
    }
    return { p, xs: pxs, cancelled: false, errs };
  }

  private deliverSegment(ch: Channel, seg: Sub[], emitter: Source, name: string, p: unknown, xs: Transferable[], cancelable: boolean, timeoutMs: number, deadlineMs: number, signal?: AbortSignal): Promise<Extract<PortMessage, { t: "evack" }>> {
    const id = ch.nextId++;
    return new Promise((resolve, reject) => {
      const cleanup = () => {
        ch.outgoing.delete(id);
        clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
      };
      const giveUp = (e: GraftError) => {
        if (!ch.outgoing.has(id)) return;
        cleanup();
        ch.link.send({ t: "cancel", id, reason: e.code });
        reject(e);
      };
      const onAbort = () => giveUp(abortError(signal!));
      const timer = setTimeout(() => giveUp(new GraftError("E_TIMEOUT", `subscriber of '${name}' in instance '${ch.inst.id}' timed out`)), timeoutMs);
      signal?.addEventListener("abort", onAbort, { once: true });
      ch.outgoing.set(id, {
        resolve: (m) => {
          cleanup();
          resolve(m as Extract<PortMessage, { t: "evack" }>);
        },
        reject: (e) => {
          cleanup();
          reject(e);
        },
      });
      const msg: PortMessage = { t: "ev", id, ev: name, p, from: emitter, sids: seg.map((s) => s.sid), wait: true, cancelable, dl: Number.isFinite(deadlineMs) ? Math.max(1, Math.floor(deadlineMs)) : 0 };
      try {
        if (xs.length) ch.link.send({ ...msg, xs }, xs);
        else ch.link.send(msg);
      } catch (e) {
        cleanup();
        reject(e);
      }
    });
  }

  private invokeHost(sub: Sub, payload: unknown, source: Source, name: string, awaitable: boolean, cancelable: boolean, timeoutMs: number | undefined, parent?: AbortSignal): Promise<unknown> {
    const controller = new AbortController();
    const onParent = () => controller.abort(parent!.reason);
    parent?.addEventListener("abort", onParent, { once: true });
    const ev: EventContext = {
      source,
      name,
      awaitable,
      cancelable,
      signal: controller.signal,
      cancel: (reason?: string) => {
        if (!cancelable || !awaitable) throw new GraftError("E_ABORTED", `event '${name}' is not cancelable`);
        const mark = { cancelled: true as const, [CANCEL]: true as const } as CancelMark;
        if (reason !== undefined) (mark as { reason?: string }).reason = reason;
        return mark;
      },
    };
    const run = Promise.resolve().then(() => sub.fn!(payload, ev));
    if (!timeoutMs || !Number.isFinite(timeoutMs)) return run.finally(() => parent?.removeEventListener("abort", onParent));
    let timer: ReturnType<typeof setTimeout>;
    return Promise.race([
      run,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          const e = new GraftError("E_TIMEOUT", `host subscriber of '${name}' timed out`);
          controller.abort(e);
          reject(e);
        }, timeoutMs);
      }),
    ]).finally(() => {
      clearTimeout(timer);
      parent?.removeEventListener("abort", onParent);
    });
  }

  // ------------------------------------------------- capability description

  /** Publish a contract (and its TypeScript source) in capability descriptions. */
  publishContract(contract: Contract, options: { source?: string } = {}): () => void {
    const entry: { contract: Contract; source?: string } = { contract };
    if (options.source !== undefined) entry.source = options.source;
    this.contracts.set(contract.namespace, entry);
    return () => {
      if (this.contracts.get(contract.namespace) === entry) this.contracts.delete(contract.namespace);
    };
  }

  /**
   * What caller may call and subscribe to (docs/design/04 §SDK.5.4): host methods and
   * events, the methods and declared events of running apps, published contracts.
   * Allow lists are shown to the host only. graft.* is left out (the SDK documents it), but for the graft.ui methods
   * the host offers.
   */
  describe(caller: Source = HOST_SOURCE): CapabilityDescription {
    const forHost = caller.kind === "host";
    const callable = (allow: AccessList | undefined, appId: string | undefined, method: string, target: Target): boolean => {
      if (caller.kind === "host") return true;
      if (appId !== undefined && caller.appId === appId) return true;
      const allowed = allow !== undefined ? matchAccess(allow, caller) : appId === undefined || this.policy.defaultMethodAccess === "open";
      if (!allowed || !this.policy.canCall) return allowed;
      // An answer that takes a promise is not known here: such methods are left out, as refused ones are.
      const verdict: unknown = this.policy.canCall(caller, target, method);
      if (isThenable(verdict)) {
        verdict.then(undefined, () => {});
        return false;
      }
      return this.verdict("canCall", verdict);
    };
    const method = (name: string, doc: { description?: string; schema?: MethodSchema; allow?: AccessList; interactive?: boolean }): DescribedMethod => {
      const m: DescribedMethod = { name };
      if (doc.description !== undefined) m.description = doc.description;
      if (doc.schema !== undefined) m.schema = doc.schema;
      if (doc.interactive) m.interactive = true;
      if (forHost && doc.allow !== undefined) m.allow = doc.allow;
      return m;
    };
    const event = (name: string, d: { await?: boolean; cancelable?: boolean; description?: string; schema?: EventSchema; allow?: AccessList }): DescribedEvent => {
      const e: DescribedEvent = { name, await: !!d.await, cancelable: !!d.cancelable };
      if (d.description !== undefined) e.description = d.description;
      if (d.schema !== undefined) e.schema = d.schema;
      if (forHost && d.allow !== undefined) e.allow = d.allow;
      return e;
    };
    const hostMethods = [...this.hostMethods]
      .filter(([name, hm]) => (!isReservedName(name) || isOffered(name)) && !hm.opts.loader && callable(hm.opts.allow, undefined, name, "host"))
      .map(([name, hm]) => method(name, hm.opts))
      .sort((a, b) => a.name.localeCompare(b.name));
    const hostEvents = [...this.hostEvents]
      .filter(([name, def]) => !isReservedName(name) && this.mayReceive(caller, HOST_SOURCE, name, !!(def.await || def.cancelable), undefined))
      .map(([name, def]) => event(name, def))
      .sort((a, b) => a.name.localeCompare(b.name));
    const apps = new Map<string, DescribedApp & { m: Map<string, DescribedMethod>; e: Map<string, DescribedEvent> }>();
    for (const inst of this.instances.values()) {
      if (caller.kind === "app" && caller.appId === inst.appId) continue;
      let app = apps.get(inst.appId);
      if (!app) {
        app = { appId: inst.appId, instances: 0, methods: [], events: [], m: new Map(), e: new Map() };
        if (inst.version !== undefined) app.version = inst.version;
        apps.set(inst.appId, app);
      }
      if (inst.main && !inst.main.closed) app.instances++;
      for (const ch of [inst.main, ...inst.aux]) {
        if (!ch || ch.closed || ch.role !== "app") continue;
        for (const [name, meta] of ch.methods) {
          if (app.m.has(name) || !callable(meta.allow, inst.appId, name, { app: inst.appId, instance: inst.id })) continue;
          app.m.set(name, method(name, meta));
        }
        for (const [name, meta] of ch.events) {
          if (app.e.has(name) || !this.mayReceive(caller, ch.source, name, !!(meta.await || meta.cancelable), meta)) continue;
          app.e.set(name, event(name, meta));
        }
      }
    }
    const appList: DescribedApp[] = [...apps.values()]
      .map(({ m, e, ...a }) => ({ ...a, methods: [...m.values()].sort((x, y) => x.name.localeCompare(y.name)), events: [...e.values()].sort((x, y) => x.name.localeCompare(y.name)) }))
      .sort((a, b) => a.appId.localeCompare(b.appId));
    const contracts = [...this.contracts.values()].map(({ contract, source }) => {
      const c: CapabilityDescription["contracts"][number] = {
        namespace: contract.namespace,
        methods: Object.values(contract.methods as Record<string, MethodRef>).map((r) => r.name),
        events: Object.values(contract.events as Record<string, { name: string }>).map((r) => r.name),
      };
      if (source !== undefined) c.source = source;
      return c;
    });
    const host: CapabilityDescription["host"] = { methods: hostMethods, events: hostEvents };
    if (this.options.name !== undefined) host.name = this.options.name;
    const caps = this.hostCaps();
    if (caps.length) host.capabilities = caps;
    return { for: caller.kind === "host" ? { kind: "host" } : { kind: "app", appId: caller.appId }, host, apps: appList, contracts };
  }

  // ---------------------------------------------------------- diagnostics

  /** Listen to a summary of every message in and out (no payloads); costs nothing without listeners. */
  tap(fn: (e: TraceEntry) => void): () => void {
    this.taps.add(fn);
    return () => this.taps.delete(fn);
  }

  private trace(ch: Channel, dir: "in" | "out", m: PortMessage, batch?: number): void {
    const e: TraceEntry = { at: Date.now(), dir, instanceId: ch.inst.id, role: ch.role, t: m.t };
    const r = m as unknown as Partial<Record<string, unknown>>;
    if (typeof r.id === "number") e.id = r.id;
    const name = r.m ?? r.ev;
    if (typeof name === "string") e.name = name;
    if (m.t === "call") e.target = m.to.kind === "host" ? "host" : m.to.instanceId ? `${m.to.appId}/${m.to.instanceId}` : m.to.appId;
    if (m.t === "err" || m.t === "revoke") e.code = m.e.code;
    if (batch !== undefined) e.batch = batch;
    for (const fn of this.taps) {
      try {
        fn(e);
      } catch {
        // a tool's listener does not break routing
      }
    }
  }

  /** Every registration the router holds: host methods, events and subscriptions, and each instance's. */
  inspect(): RouterInspection {
    const ev = (name: string, d: { allow?: AccessList; await?: boolean; cancelable?: boolean }) => {
      const out: RouterInspection["host"]["events"][number] = { name };
      if (d.allow !== undefined) out.allow = d.allow;
      if (d.await !== undefined) out.await = d.await;
      if (d.cancelable !== undefined) out.cancelable = d.cancelable;
      return out;
    };
    const host: RouterInspection["host"] = {
      methods: [...this.hostMethods].map(([name, m]) => (m.opts.allow !== undefined ? { name, allow: m.opts.allow } : { name })),
      subscriptions: [...this.hostSubs.values()].map((s) => ({ pattern: s.pattern, from: s.from, priority: s.prio })),
      events: [...this.hostEvents].map(([name, d]) => ev(name, d)),
    };
    const instances: RouterInspection["instances"] = [];
    for (const inst of this.instances.values()) {
      const channels = [inst.main, ...inst.aux].filter((c): c is Channel => !!c && !c.closed);
      const methods: RouterInspection["instances"][number]["methods"] = [];
      const subscriptions: RouterInspection["instances"][number]["subscriptions"] = [];
      const events: RouterInspection["instances"][number]["events"] = [];
      const interest = new Set<string>();
      for (const ch of channels) {
        for (const [name, m] of ch.methods) {
          const item: (typeof methods)[number] = { name };
          if (m.allow !== undefined) item.allow = m.allow;
          if (m.instances !== undefined) item.instances = m.instances;
          methods.push(item);
        }
        for (const sub of ch.subs.values()) {
          const item: (typeof subscriptions)[number] = { pattern: sub.pattern, from: sub.from, priority: sub.prio };
          if (sub.filter !== undefined) item.filter = true;
          subscriptions.push(item);
        }
        for (const [name, d] of ch.events) events.push(ev(name, d));
        for (const p of ch.interest) interest.add(p);
      }
      instances.push({ instanceId: inst.id, appId: inst.appId, docSeq: inst.docSeq, methods, subscriptions, events, interest: [...interest].sort() });
    }
    return { host, instances };
  }

  stats(): RouterStats {
    const now = Date.now();
    const channelList: ChannelStats[] = [];
    const perInstance: RouterStats["perInstance"] = {};
    let pendingCalls = 0;
    let oldest = now;
    let subscriptions = this.hostSubs.size;
    for (const inst of this.instances.values()) {
      let instPending = 0;
      let instOldest = now;
      for (const ch of [inst.main, ...inst.aux]) {
        if (!ch || ch.closed) continue;
        subscriptions += ch.subs.size;
        for (const r of [...ch.inflight.values(), ...ch.outgoing.values()]) {
          instPending++;
          if (r.at !== undefined && r.at < instOldest) instOldest = r.at;
        }
        channelList.push({
          instanceId: inst.id,
          appId: inst.appId,
          docSeq: ch.docSeq,
          role: ch.role,
          aux: ch.aux,
          inflight: ch.inflight.size,
          outgoing: ch.outgoing.size,
          methods: ch.methods.size,
          subscriptions: ch.subs.size,
          unresponsive: ch.unresponsive,
        });
      }
      perInstance[inst.id] = { pendingCalls: instPending, oldestPendingMs: now - instOldest };
      pendingCalls += instPending;
      if (instOldest < oldest) oldest = instOldest;
    }
    const second = Math.floor(now / 1000);
    const messagesPerSecond = second === this.rxSecond + 1 ? this.rxCount : second === this.rxSecond ? this.rxLast : 0;
    return {
      instances: this.instances.size,
      channels: channelList.length,
      pendingCalls,
      oldestPendingMs: now - oldest,
      subscriptions,
      messagesPerSecond,
      bytesPerSecond: 0,
      perInstance,
      hostMethods: this.hostMethods.size,
      hostSubscriptions: this.hostSubs.size,
      channelList,
    };
  }

  /** Requests in flight to and from an instance. */
  pendingFor(instanceId: string): number {
    const inst = this.instances.get(instanceId);
    if (!inst) return 0;
    let n = 0;
    for (const ch of [inst.main, ...inst.aux]) if (ch && !ch.closed) n += ch.inflight.size + ch.outgoing.size;
    return n;
  }
}

interface RouteOptions {
  /** The caller channel's streams (for host methods). */
  streams?: StreamSet;
  timeoutMs?: number;
  signal?: AbortSignal;
  waitForProviderMs?: number;
  role: Role;
  callerVersion?: string;
  /** The call reached an interactive host method: it has no deadline from now on. */
  onInteractive?: () => void;
}

interface ChainOptions {
  cancelable: boolean;
  timeoutMs: number;
  subscriberTimeoutMs: number;
  onError: "continue" | "abort";
  signal?: AbortSignal;
}

export function createRouter(options: RouterOptions): Router {
  return new Router(options);
}
