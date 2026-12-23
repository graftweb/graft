import { GraftError } from "@graft/protocol";
import type { GraftApp } from "./app.js";
import { connectWith, type ConnectOptions } from "./connect.js";
import type { ConnectEndpoint, CreateAppStorage } from "./deps.js";

export const VERSION = "0.0.0";

// The endpoint (rpc) and the storage client are wired here as they land.
const connectEndpoint: ConnectEndpoint = () =>
  Promise.reject(new GraftError("E_RUNTIME_UNSUPPORTED", "this build of @graft/app has no rpc endpoint yet", { detail: { reason: "component-missing" } }));
const loadStorage = (): Promise<CreateAppStorage> =>
  Promise.reject(new GraftError("E_STORAGE_UNSUPPORTED", "this build of @graft/app has no storage client yet"));

/** Connect this document to its host (docs/design/04 §SDK.4.1). */
export function connect(opts: ConnectOptions = {}): Promise<GraftApp> {
  return connectWith(opts, { connectEndpoint, loadStorage });
}

export { GraftApp } from "./app.js";
export type { AppOptions } from "./app.js";
export type { ConnectOptions } from "./connect.js";
export type { AppContext } from "./context.js";
export type { AppStorage, DeclareEventOptions, ExposeOptions, JsonValue } from "./deps.js";
export type { NavigateHook, ResumeHook, SuspendHook, UpdateHook } from "./lifecycle.js";
export { GraftError, defineContract, event, method, transfer } from "@graft/protocol";
export type { CallContext, CallOptions, EmitOptions, EmitResult, EventContext, Source, Subscription, Target, Transfer } from "@graft/protocol";
