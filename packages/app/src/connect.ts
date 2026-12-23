import { GraftError, isGraftError } from "@graft/protocol";
import { GraftApp, type AppOptions } from "./app.js";
import type { ConnectEndpoint, CreateAppStorage } from "./deps.js";

export interface ConnectOptions {
  /** Handshake timeout (default 10 000 ms). */
  timeoutMs?: number;
  /** Outside a host, run with a local stand-in instead of failing (development, previews). */
  fallback?: "standalone";
  /** Report SPA route changes to the host (default true). */
  autoRoute?: boolean;
  /** Override the manifest's diagnostics setting. */
  diagnostics?: AppOptions["diagnostics"];
}

export interface ConnectDeps {
  connectEndpoint: ConnectEndpoint;
  loadStorage?: () => Promise<CreateAppStorage>;
  window?: Window;
}

let pending: Promise<GraftApp> | undefined;

/** Connect to the host. Idempotent: every caller in the document gets the same app (docs/design/04 §SDK.4.1). */
export function connectWith(opts: ConnectOptions, deps: ConnectDeps): Promise<GraftApp> {
  if (!pending) {
    pending = open(opts, deps);
    pending.catch(() => (pending = undefined));
  }
  return pending;
}

/** For tests: forget the connected app. */
export function resetConnection(): void {
  pending = undefined;
}

async function open(opts: ConnectOptions, deps: ConnectDeps): Promise<GraftApp> {
  const w = deps.window ?? (typeof window === "undefined" ? undefined : window);
  const appOpts: AppOptions = {};
  if (opts.autoRoute !== undefined) appOpts.autoRoute = opts.autoRoute;
  if (opts.diagnostics !== undefined) appOpts.diagnostics = opts.diagnostics;
  if (deps.loadStorage) appOpts.loadStorage = deps.loadStorage;
  if (w) appOpts.window = w;
  const embedded = !!w && (w.parent !== w || !!w.opener);
  try {
    if (!embedded) {
      throw new GraftError("E_TARGET_UNAVAILABLE", "not inside a Graft host", {
        hint: "Open the app through host.mount(), or pass { fallback: \"standalone\" } to run it on its own.",
      });
    }
    const endpoint = await deps.connectEndpoint({ timeoutMs: opts.timeoutMs ?? 10_000 });
    return new GraftApp(endpoint, appOpts);
  } catch (e) {
    if (opts.fallback === "standalone" && (isGraftError(e, "E_TARGET_UNAVAILABLE") || isGraftError(e, "E_TIMEOUT"))) {
      // Loaded only when used: apps in a host never pay for it.
      const { createStandaloneEndpoint } = await import("./standalone.js");
      return new GraftApp(createStandaloneEndpoint(), { ...appOpts, autoRoute: false });
    }
    throw e;
  }
}
