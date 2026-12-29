// The pieces the app SDK facade assembles: the endpoint (docs/design/02, the rpc layer)
// and the storage client (docs/design/03). connect() wires the implementations.
import type {
  CallOptions,
  ContextPosition,
  Contract,
  EmitOptions,
  EmitResult,
  EventHandler,
  EventSchema,
  ImplOf,
  MethodSchema,
  RemoteOf,
  RemoteMethod,
  SubscribeOptions,
  Subscription,
  Target,
} from "@graftweb/protocol";

export type Unsubscribe = () => void;
export type JsonValue = null | boolean | number | string | JsonValue[] | { [key: string]: JsonValue };
export type MethodImpl = (...args: any[]) => unknown;
export type AccessList = "*" | "host" | string[];
export type DynamicRemote = Record<string, RemoteMethod<(...args: any[]) => any>>;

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
}
export interface DeclareEventOptions {
  allow?: AccessList;
  await?: boolean;
  cancelable?: boolean;
  description?: string;
  schema?: EventSchema;
}

export type EndpointState = "connecting" | "ready" | "disconnected";

export interface CallScope {
  call(target: Target, method: string, ...args: unknown[]): Promise<unknown>;
  remote<C extends Contract>(target: Target, contract: C): RemoteOf<C>;
  remote(target: Target): DynamicRemote;
  emit(event: string, payload?: unknown, opts?: EmitOptions): Promise<EmitResult> | void;
}

/** One document's connection to the host. */
export interface AppEndpoint extends CallScope {
  readonly instanceId: string;
  readonly appId: string;
  readonly docSeq: number;
  readonly host: { origin: string; caps: string[] };
  /** From the welcome: what the host sends as app.context. */
  readonly context: Record<string, unknown>;
  expose(name: string, fn: MethodImpl, opts?: ExposeOptions): Unsubscribe;
  expose<C extends Contract>(contract: C, impl: ImplOf<C, "first">, opts: ExposeOptions & { context: "first" }): Unsubscribe;
  expose<C extends Contract>(contract: C, impl: ImplOf<C>, opts?: ExposeOptions & { context?: "last" }): Unsubscribe;
  with(opts: CallOptions): CallScope;
  on(event: string, fn: EventHandler, opts?: SubscribeOptions): Subscription;
  declareEvent(name: string, opts: DeclareEventOptions): void;
  requestPort(opts: { purpose: string }): Promise<MessagePort>;
  ready(): void;
  onState(fn: (s: EndpointState) => void): Unsubscribe;
  close(): void;
}

export interface ConnectEndpointOptions {
  timeoutMs?: number;
}
export type ConnectEndpoint = (opts: ConnectEndpointOptions) => Promise<AppEndpoint>;

/** Builds the storage session over the endpoint (docs/design/03 §3.5). */
export type CreateAppStorage = (endpoint: AppEndpoint) => import("./storage/index.js").AppStorage;
