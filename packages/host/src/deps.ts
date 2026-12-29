// Interfaces of the host components the SDK facade assembles: the router (docs/design/02),
// the registry and runtime (docs/design/01) and the storage service (docs/design/03).
// The facade only programs against these; createHost wires the implementations.

import type {
  CallContext,
  CallOptions,
  CapabilityDescription,
  ContextPosition,
  Contract,
  MethodSchema,
  EmitOptions,
  EmitResult,
  EventHandler,
  SubscribeOptions,
  Subscription,
  Target,
} from "@graftweb/protocol";

export { GraftError } from "@graftweb/protocol";
export type {
  CallContext,
  CallOptions,
  EmitOptions,
  EmitResult,
  EventContext,
  EventHandler,
  Source,
  SubscribeOptions,
  Subscription,
  Target,
} from "@graftweb/protocol";

export type AppId = string;
export type InstanceId = string;
export type Unsubscribe = () => void;
export type JsonValue = null | boolean | number | string | JsonValue[] | { [key: string]: JsonValue };
export type MethodImpl = (...args: any[]) => unknown;
export type AccessList = "*" | "host" | string[];

export interface ExposeOptions {
  allow?: AccessList;
  /**
   * Where the implementation gets the call context: "last" (default), fn(...args, ctx), or "first", fn(ctx, ...args),
   * which stays in place when a caller leaves optional arguments out.
   */
  context?: ContextPosition;

  concurrency?: number;
  instances?: "primary" | "any";
  /** For capability descriptions (graft.describe, host.describeForAI). */
  description?: string;
  schema?: MethodSchema;
  /**
   * The method waits for the user (a consent dialog, a file picker): its calls have no deadline, neither the
   * caller's timeoutMs nor policy.callTimeoutMs or maxTimeoutMs. Only cancelling the call ends one: the caller's
   * signal, the caller's document going away, or ctx.signal on this side. Callers' SDKs stop their own timers.
   */
  interactive?: boolean;
}

/** Host-only: deliver to one instance, every instance of an app, or several (docs/design/02 §6.5). */
export interface HostEmitOptions extends EmitOptions {
  to?: InstanceId | AppId | Array<InstanceId | AppId>;
}
export type OnOptions = SubscribeOptions;

/** What the router reports about the channel of one instance. */
export type ChannelEvent =
  | { type: "connected"; instanceId: InstanceId; role: "loader" | "app"; docSeq: number; contentHash?: string }
  | { type: "ready"; instanceId: InstanceId; docSeq: number }
  | { type: "disconnected"; instanceId: InstanceId; reason?: string }
  | { type: "unresponsive"; instanceId: InstanceId; silentMs?: number }
  | { type: "responsive"; instanceId: InstanceId; silentMs?: number }
  | { type: "diag"; instanceId: InstanceId; items: DiagEntry[] }
  /** A window-level history message from the instance's document (route binding); its content is not checked yet. */
  | { type: "history"; instanceId: InstanceId; data: unknown }
  /** The document's height (context.js), with MountOptions.autoHeight. */
  | { type: "size"; instanceId: InstanceId; height: number };

export interface DiagEntry {
  kind: "error" | "unhandledrejection" | "console";
  level?: "error" | "warn";
  message: string;
  stack?: string;
  time: number;
}

export interface LoadEvents {
  addEventListener(type: "load", listener: () => void): void;
  removeEventListener(type: "load", listener: () => void): void;
}

export interface AttachedInstance {
  instanceId: InstanceId;
  appId: AppId;
  version: string;
  window: unknown; // the iframe's WindowProxy
  origin: string;
  /** The iframe: its load events tell the router the previous document is gone. */
  frame?: LoadEvents;
  /** Read at each welcome: what the app sees as app.context. */
  context?: () => Record<string, unknown>;
}

export interface RouterStats {
  channels: number;
  pendingCalls: number;
  oldestPendingMs: number;
  subscriptions: number;
  messagesPerSecond: number;
  bytesPerSecond: number;
  perInstance?: Record<InstanceId, { pendingCalls: number; oldestPendingMs: number }>;
}

export interface RouterPolicy {
  defaultMethodAccess: "host-only" | "open";
  defaultEventAccess: "open" | "host-only";
  defaultWaitableEventAccess: "host-only" | "open";
  wildcardSource: boolean;
  maxTimeoutMs: number;
  callTimeoutMs: number;
  canCall?: (caller: import("@graftweb/protocol").Source, target: Target, method: string) => boolean | Promise<boolean>;
  canSubscribe?: (subscriber: import("@graftweb/protocol").Source, source: string, event: string) => boolean;
}

export interface RouterOptions {
  policy: RouterPolicy;
  debug: boolean;
  logger: Logger;
  /** The target app has no running provider: start or wake it; resolves when it can take calls. */
  onDemand(appId: AppId, instanceId?: InstanceId): Promise<boolean>;
  /** The host window the router listens on for hello messages. */
  window?: unknown;
  /** How long an app document may leave a ping unanswered before it is unresponsive; 0: never. */
  watchdogMs?: number;
  /** Optional capabilities of the host (CAPS), told in welcomes and descriptions. */
  caps?(): readonly string[];
}

/** What the router holds, for tools (docs/design/04 §SDK.3.6). */
export interface RouterInspection {
  host: {
    methods: { name: string; allow?: unknown }[];
    subscriptions: { pattern: string; from?: unknown; priority?: number }[];
    events: { name: string; allow?: unknown; await?: boolean; cancelable?: boolean }[];
  };
  instances: {
    instanceId: InstanceId;
    appId: AppId;
    docSeq: number;
    methods: { name: string; allow?: unknown; instances?: string }[];
    subscriptions: { pattern: string; from?: unknown; priority?: number; filter?: boolean }[];
    events: { name: string; allow?: unknown; await?: boolean; cancelable?: boolean }[];
    interest: string[];
  }[];
}

/** One message through the router, without its payload. */
export interface TraceEntry {
  at: number;
  dir: "in" | "out";
  instanceId: InstanceId;
  role?: string;
  t: string;
  id?: number;
  name?: string;
  target?: unknown;
  code?: string;
  batch?: number;
}

export interface Router {
  /** For tools; routers that cannot tell leave them out. */
  inspect?(): RouterInspection;
  tap?(fn: (e: TraceEntry) => void): Unsubscribe;
  attach(inst: AttachedInstance): void;
  detach(instanceId: InstanceId, reason: string): void;
  onChannel(instanceId: InstanceId | "*", fn: (ev: ChannelEvent) => void): Unsubscribe;
  expose(name: string, fn: MethodImpl, opts?: ExposeOptions): Unsubscribe;
  call(target: Target, method: string, args: unknown[], opts?: CallOptions): Promise<unknown>;
  emit(name: string, payload: unknown, opts?: HostEmitOptions): Promise<EmitResult> | void;
  on(name: string, fn: EventHandler, opts?: SubscribeOptions): Subscription;
  /** Who may subscribe to a host event, and whether it is awaited or cancelable (docs/design/02 §6.4). */
  defineEvent(name: string, definition: { allow?: AccessList; await?: boolean; cancelable?: boolean; description?: string }): void;
  stats(): RouterStats;
  /** What a caller may call and subscribe to (docs/design/04 §SDK.5.4); the host by default. */
  describe(caller?: import("@graftweb/protocol").Source): CapabilityDescription;
  publishContract(contract: Contract, opts?: { source?: string }): Unsubscribe;
  dispose(): void;
}

export interface Logger {
  debug(...args: unknown[]): void;
  info(...args: unknown[]): void;
  warn(...args: unknown[]): void;
  error(...args: unknown[]): void;
}

// —— registry (docs/design/01 §8, 04 §SDK.3.3) ——

export type { PackageSource } from "@graftweb/pack";
export type { InstalledApp, InstalledVersion, InstallOptions, ValidationResult } from "./registry/registry.js";
import type { PackageSource } from "@graftweb/pack";
import type { Grant, InstalledApp, InstalledVersion, InstallOptions, ValidationResult } from "./registry/registry.js";

export type RegistryEvent =
  | { type: "installed"; app: InstalledApp }
  | { type: "updated"; app: InstalledApp; previousVersion: string }
  | { type: "uninstalled"; appId: AppId };

export interface Registry {
  install(source: PackageSource, opts?: InstallOptions): Promise<InstalledApp>;
  validate(source: PackageSource): Promise<ValidationResult>;
  /** Registries that can tell whether a package is installed by its content hash. */
  has?(contentHash: string): Promise<boolean>;
  list(): Promise<InstalledApp[]>;
  get(appId: AppId): Promise<InstalledApp | undefined>;
  versions(appId: AppId): Promise<InstalledVersion[]>;
  setActiveVersion(appId: AppId, version: string): Promise<void>;
  publish(draftId: AppId, opts?: { deleteDraft?: boolean }): Promise<InstalledApp>;
  uninstall(appId: AppId, opts?: { deleteStorage?: boolean; purgeRuntime?: boolean }): Promise<void>;
  export(appId: AppId, version?: string): Promise<Blob>;
  /** Registries that keep grants (docs/design/01 §2.4). */
  grant?(appId: AppId): Promise<Grant>;
  setGrant?(appId: AppId, grant: Grant): Promise<void>;
  subscribe(fn: (e: RegistryEvent) => void): Unsubscribe;
}

// —— runtime (docs/design/01 §3–§5, §10) ——

/** Everything needed to create the iframe of one instance. */
export interface FramePlan {
  src: string;
  origin: string;
  sandbox: string;
  allow: string;
  name: string;
  /** Load straight to the app (the host's contentHash hint matched, docs/design/01 §5.5). */
  direct: boolean;
  /** The frame's csp attribute: the CSP the browser requires of every document in it (docs/design/01 §6.3). */
  csp?: string;
  /**
   * The attribute for the app's documents, when csp is the one for the runtime's loader page (loaderCsp): it takes
   * csp's place once the loader is ready, before it navigates to the app.
   */
  appCsp?: string;
  /** A direct plan whose frame may meet the loader page anyway (an origin that lost the package): the plan to retry with. */
  fallback?: FramePlan;
}

export interface Runtime {
  /** loader: through the runtime's loader page, whatever the delivery hint says. */
  plan(app: InstalledApp, opts: { instanceId: InstanceId; version: string; route: string; loader?: boolean }): Promise<FramePlan>;
  /** Push the package and activate the service worker of this app's origin (docs/design/01 §11). */
  prewarm(app: InstalledApp): Promise<void>;
  /** Can apps run in frames here? A hidden probe frame on the runtime origin (host.checkRuntime). */
  check?(): Promise<RuntimeCheck>;
  /** The loader of an instance reported that it cannot load the app (E_RUNTIME_UNSUPPORTED, E_STORAGE_QUOTA, ...). */
  onLoadError?(fn: (instanceId: InstanceId, error: import("@graftweb/protocol").GraftError) => void): Unsubscribe;
  /**
   * The loader of an instance has the package in place and is about to navigate to the app (FramePlan.appCsp), to
   * navigate (a path of its origin) when it says so. fn answers true when the host took the frame there itself.
   */
  onLoaderReady?(fn: (instanceId: InstanceId, navigate?: string) => unknown): Unsubscribe;
}

/**
 * What host.checkRuntime() found (docs/guide/runtime-unsupported.md). frame "ok": apps run in frames. Otherwise the
 * reason, as E_RUNTIME_UNSUPPORTED reports it ("storage-blocked", "sw-unavailable", ...), or "unreachable" when the
 * runtime origin did not answer, with the error's code and message.
 */
export type RuntimeCheck = { frame: "ok" } | { frame: string; code: string; message: string };

// —— storage (docs/design/03 §3.3.3) ——

/** The host's own view of storage (docs/design/03 §3.3.3). */
export type HostStorage = import("./storage/service.js").HostStorage;

// —— DOM (injected so the facade runs under tests without a document) ——

export interface FrameLike {
  readonly contentWindow: unknown;
}
/** An app's tab of its own (host.openTab). */
export interface TabLike {
  /** The WindowProxy window.open returned: the same object across the tab's navigations. */
  readonly window: unknown;
  readonly closed: boolean;
  navigate(src: string): void;
  focus(): void;
  /** Close the tab (if open) and drop the guard. */
  close(): void;
}
export interface Dom {
  createFrame(plan: FramePlan, attrs: { title?: string; className?: string; style?: Record<string, string> }): FrameLike;
  /** Append the frame to a container, or to the host's hidden container when null. */
  place(frame: FrameLike, container: unknown | null): void;
  /** Move a live frame without reloading it when the browser can (Element.moveBefore); false otherwise. */
  move(frame: FrameLike, container: unknown): boolean;
  remove(frame: FrameLike): void;
  /** Give a frame its title, class and style anew, as createFrame does. */
  setAttributes?(frame: FrameLike, attrs: { title?: string; className?: string; style?: Record<string, string> }): void;
  /** Change a frame's csp attribute: the frame's next navigation requires the new one. */
  setCsp?(frame: FrameLike, csp: string): void;
  /**
   * Replace the frame's document with src, as the embedder: the browser applies the frame's attributes as they are
   * now, which a navigation started inside the frame does not guarantee (the change and the navigation come from
   * different processes).
   */
  navigateFrame?(frame: FrameLike, src: string): void;
  /** Set a style property of a frame; an empty value removes it. */
  setStyle?(frame: FrameLike, property: string, value: string): void;
  /**
   * Tab mode (host.openTab): open an empty tab, synchronously, from the user's click; null when the browser blocked
   * it. guard: while the tab is open, leaving the host page asks the user first.
   */
  openTab?(opts: { guard?: boolean }): TabLike | null;
  /** The host page's Cross-Origin-Opener-Policy cuts its tabs off (same-origin): tab mode cannot reach them. */
  openerBlocked?(): Promise<boolean>;
  isVisible(frame: FrameLike): boolean;
  /** What route bindings need of the host page (its history, sessionStorage, user input). */
  bindEnv?(): import("./bind/env.js").BindEnv;
  now(): number;
  deviceMemory(): number | undefined;
}
