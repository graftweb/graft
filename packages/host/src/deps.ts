// Interfaces of the host components the SDK facade assembles: the router (docs/design/02),
// the registry and runtime (docs/design/01) and the storage service (docs/design/03).
// The facade only programs against these; createHost wires the implementations.

import type {
  CallContext,
  CallOptions,
  CapabilityDescription,
  Contract,
  MethodSchema,
  EmitOptions,
  EmitResult,
  EventHandler,
  SubscribeOptions,
  Subscription,
  Target,
} from "@graft/protocol";

export { GraftError } from "@graft/protocol";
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
} from "@graft/protocol";

export type AppId = string;
export type InstanceId = string;
export type Unsubscribe = () => void;
export type JsonValue = null | boolean | number | string | JsonValue[] | { [key: string]: JsonValue };
export type MethodContext = CallContext;
export type MethodImpl = (...args: any[]) => unknown;
export type AccessList = "*" | "host" | string[];

export interface ExposeOptions {
  allow?: AccessList;
  concurrency?: number;
  instances?: "primary" | "any";
  /** For capability descriptions (graft.describe, host.describeForAI). */
  description?: string;
  schema?: MethodSchema;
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
  | { type: "unresponsive"; instanceId: InstanceId }
  | { type: "diag"; instanceId: InstanceId; items: DiagEntry[] };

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
  canCall?: (caller: import("@graft/protocol").Source, target: Target, method: string) => boolean;
  canSubscribe?: (subscriber: import("@graft/protocol").Source, source: string, event: string) => boolean;
}

export interface RouterOptions {
  policy: RouterPolicy;
  debug: boolean;
  logger: Logger;
  /** The target app has no running provider: start or wake it; resolves when it can take calls. */
  onDemand(appId: AppId, instanceId?: InstanceId): Promise<boolean>;
  /** The host window the router listens on for hello messages. */
  window?: unknown;
}

export interface Router {
  attach(inst: AttachedInstance): void;
  detach(instanceId: InstanceId, reason: string): void;
  onChannel(instanceId: InstanceId | "*", fn: (ev: ChannelEvent) => void): Unsubscribe;
  expose(name: string, fn: MethodImpl, opts?: ExposeOptions): Unsubscribe;
  call(target: Target, method: string, args: unknown[], opts?: CallOptions): Promise<unknown>;
  emit(name: string, payload: unknown, opts?: HostEmitOptions): Promise<EmitResult> | void;
  on(name: string, fn: EventHandler, opts?: SubscribeOptions): Subscription;
  stats(): RouterStats;
  /** What a caller may call and subscribe to (docs/design/04 §SDK.5.4); the host by default. */
  describe(caller?: import("@graft/protocol").Source): CapabilityDescription;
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

export type PackageSource =
  | ArrayBuffer
  | Uint8Array
  | Blob
  | { files: Record<string, string | Uint8Array | Blob> }
  | { url: string }
  | { directory: FileSystemDirectoryHandle };

export interface InstallOptions {
  activate?: boolean;
  draft?: boolean;
  keepVersions?: number;
  trust?: "untrusted" | "trusted";
  grant?: Record<string, unknown>;
  provenance?: Record<string, unknown>;
}

/** The manifest fields the facade reads (docs/design/01 §2.4). */
export interface ManifestView {
  id: AppId;
  name: string;
  version: string;
  activation?: "on-open" | "on-demand";
  wakeOn?: string[];
  update?: "reload" | "prompt" | "next-launch";
  instances?: { multiple?: boolean };
  hibernate?: boolean;
  [key: string]: unknown;
}

export interface InstalledApp {
  appId: AppId;
  name: string;
  activeVersion: string;
  manifest: ManifestView;
  contentHash: string;
  installedAt: number;
  size: number;
  draftOf?: AppId;
}
export interface InstalledVersion {
  version: string;
  contentHash: string;
  installedAt: number;
  active: boolean;
}
export interface ValidationIssue {
  severity: "error" | "warning";
  code: string;
  message: string;
  path?: string;
  hint?: string;
}
export interface ValidationResult {
  ok: boolean;
  issues: ValidationIssue[];
}

export type RegistryEvent =
  | { type: "installed"; app: InstalledApp }
  | { type: "updated"; app: InstalledApp; previousVersion: string }
  | { type: "uninstalled"; appId: AppId };

export interface Registry {
  install(source: PackageSource, opts?: InstallOptions): Promise<InstalledApp>;
  validate(source: PackageSource): Promise<ValidationResult>;
  list(): Promise<InstalledApp[]>;
  get(appId: AppId): Promise<InstalledApp | undefined>;
  versions(appId: AppId): Promise<InstalledVersion[]>;
  setActiveVersion(appId: AppId, version: string): Promise<void>;
  publish(draftId: AppId, opts?: { deleteDraft?: boolean }): Promise<InstalledApp>;
  uninstall(appId: AppId, opts?: { deleteStorage?: boolean; purgeRuntime?: boolean }): Promise<void>;
  export(appId: AppId, version?: string): Promise<Blob>;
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
}

export interface Runtime {
  plan(app: InstalledApp, opts: { instanceId: InstanceId; version: string; route: string }): Promise<FramePlan>;
  /** Push the package and activate the service worker of this app's origin (docs/design/01 §11). */
  prewarm(app: InstalledApp): Promise<void>;
}

// —— storage (docs/design/03 §3.3.3) ——

/** The host's own view of storage (docs/design/03 §3.3.3). */
export type HostStorage = import("./storage/service.js").HostStorage;

// —— DOM (injected so the facade runs under tests without a document) ——

export interface FrameLike {
  readonly contentWindow: unknown;
}
export interface Dom {
  createFrame(plan: FramePlan, attrs: { title?: string; className?: string; style?: Record<string, string> }): FrameLike;
  /** Append the frame to a container, or to the host's hidden container when null. */
  place(frame: FrameLike, container: unknown | null): void;
  /** Move a live frame without reloading it when the browser can (Element.moveBefore); false otherwise. */
  move(frame: FrameLike, container: unknown): boolean;
  remove(frame: FrameLike): void;
  isVisible(frame: FrameLike): boolean;
  now(): number;
  deviceMemory(): number | undefined;
}
