// The pieces the app SDK facade assembles: the endpoint (docs/design/02, the rpc layer)
// and the storage client (docs/design/03). connect() wires the implementations.
import type {
  CallOptions,
  Contract,
  EmitOptions,
  EmitResult,
  EventHandler,
  ImplOf,
  RemoteOf,
  RemoteMethod,
  SubscribeOptions,
  Subscription,
  Target,
} from "@graft/protocol";

export type Unsubscribe = () => void;
export type JsonValue = null | boolean | number | string | JsonValue[] | { [key: string]: JsonValue };
export type MethodImpl = (...args: any[]) => unknown;
export type AccessList = "*" | "host" | string[];
export type DynamicRemote = Record<string, RemoteMethod<(...args: any[]) => any>>;

export interface ExposeOptions {
  allow?: AccessList;
  concurrency?: number;
  instances?: "primary" | "any";
}
export interface DeclareEventOptions {
  allow?: AccessList;
  await?: boolean;
  cancelable?: boolean;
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
  expose<C extends Contract>(contract: C, impl: ImplOf<C>, opts?: ExposeOptions): Unsubscribe;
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

/** The storage client's surface (docs/design/03 §3.5); its full types come with the storage package. */
export interface AppStorage {
  app(): Promise<unknown>;
  shared(name: string): Promise<unknown>;
  batch(fn: (b: unknown) => void, opts?: { signal?: AbortSignal; timeoutMs?: number }): Promise<unknown>;
  lock<T>(name: string, fn: () => Promise<T>, opts?: { mode?: "exclusive" | "shared"; signal?: AbortSignal; timeoutMs?: number }): Promise<T>;
  estimate(): Promise<unknown>;
  readonly persistent: boolean;
}
export type CreateAppStorage = (endpoint: AppEndpoint) => AppStorage;
