import type { GraftApp } from "./app.js";
import { connectWith, type ConnectOptions } from "./connect.js";
import type { ConnectEndpoint, CreateAppStorage } from "./deps.js";
import { connectEndpoint as rpcConnect } from "./rpc/index.js";

export const VERSION = "0.0.0";

const connectEndpoint: ConnectEndpoint = (o) => rpcConnect(o.timeoutMs === undefined ? {} : { timeoutMs: o.timeoutMs });
// A separate chunk: apps that do not use storage do not load it (docs/design/04 §SDK.2).
const loadStorage = (): Promise<CreateAppStorage> => import("./storage/index.js").then((m) => m.createAppStorage as CreateAppStorage);

/** Connect this document to its host (docs/design/04 §SDK.4.1). */
export function connect(opts: ConnectOptions = {}): Promise<GraftApp> {
  return connectWith(opts, { connectEndpoint, loadStorage });
}

export { GraftApp } from "./app.js";
export type { ConnectOptions } from "./connect.js";
export type { AppContext } from "./context.js";
export type { AccessList, CallScope, DeclareEventOptions, DynamicRemote, EndpointState, ExposeOptions, JsonValue, MethodImpl, Unsubscribe } from "./deps.js";
export type { AppHistory, LazyStorage, NavigateOptions } from "./app.js";
export type { AppStorage, Directory, Entry, File, FileHandle, FileWriteOptions } from "./storage/index.js";
export type { NavigateHook, NavigateInfo, ResumeHook, SuspendHook, UpdateHook } from "./lifecycle.js";
export { GraftError, defineContract, event, isGraftError, method, transfer } from "@graftweb/protocol";
export type {
  CallContext,
  CallOptions,
  ChangeRecord,
  ContextPosition,
  Contract,
  EmitOptions,
  EmitResult,
  EventContext,
  GraftErrorCode,
  HostNavigationTarget,
  ImplOf,
  NavigateHostOptions,
  NodeInfo,
  RemoteOf,
  Source,
  SubscribeOptions,
  Subscription,
  Target,
  Transfer,
} from "@graftweb/protocol";
