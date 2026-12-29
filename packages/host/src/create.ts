import { GraftError } from "@graftweb/protocol";
import type { Dom, FramePlan, Runtime } from "./deps.js";
import { browserDom } from "./dom.js";
import { createHostWith, type CreateHostOptions, type GraftHost } from "./host.js";
import { resolvePolicy, routerPolicy } from "./policy.js";
import { createRegistry, type ContentStore } from "./registry/index.js";
import { createRouter, type RouterOptions, type WindowLike } from "./rpc/index.js";
import { facadeRegistry, graftRuntime, swRuntime, type RuntimeProvider } from "./runtime/index.js";
import type { StorageBackend } from "./storage/backend.js";
import type { BackendSpec } from "./storage/backends.js";
// Not the storage index: it also exports the engine, which loads on first use.
import { createStorageService, type ManifestStorage, type StoragePolicy } from "./storage/service.js";

/**
 * Create a host (docs/design/04 §SDK.3.1): the router on this page's window, the storage, the
 * package registry on the storage's sys:packages domain, the runtime provider with its loader
 * service, and the SDK facade over them.
 */
export function createHost(options: CreateHostOptions): Promise<GraftHost> {
  return assembleHost(options, { window: window as unknown as WindowLike, dom: browserDom() });
}

/**
 * createHost with the page's window and DOM given (tests run it with in-process windows).
 *
 * A browser that refuses the host page its own storage (Safari's "Block all cookies") throws SecurityError from the
 * first storage call: that becomes E_RUNTIME_UNSUPPORTED with reason "storage-blocked" and where "host", since no
 * app can run then, in a frame or a tab (docs/guide/runtime-unsupported.md).
 */
export async function assembleHost(options: CreateHostOptions, env: { window: WindowLike; dom: Dom; heartbeatMs?: number }): Promise<GraftHost> {
  try {
    return await assemble(options, env);
  } catch (e) {
    if ((e as { name?: unknown } | null)?.name !== "SecurityError") throw e;
    throw new GraftError("E_RUNTIME_UNSUPPORTED", "the browser refuses this page its storage: " + (e as Error).message, {
      detail: { reason: "storage-blocked", where: "host" },
      hint: 'The browser blocks website storage for this site, as Safari does with "Block all cookies" (Safari Settings → Privacy on macOS, Settings → Apps → Safari on iOS). Ask the user to allow it; opening apps in a tab does not help.',
      cause: e,
    });
  }
}

async function assemble(options: CreateHostOptions, env: { window: WindowLike; dom: Dom; heartbeatMs?: number }): Promise<GraftHost> {
  const { dom } = env;
  const logger = options.logger ?? console;
  const policy = resolvePolicy(options.policy, dom.deviceMemory());

  // The router exists before the host; its on-demand hook reaches the host once it is built.
  let onDemand: RouterOptions["onDemand"] = async () => false;
  let caps: () => readonly string[] = () => [];
  const router = createRouter({
    window: env.window,
    ...(env.heartbeatMs !== undefined ? { heartbeatMs: env.heartbeatMs } : {}),
    watchdogMs: policy.watchdog.timeoutMs,
    policy: routerPolicy(policy),
    limits: { messageBytes: policy.maxMessageBytes },
    debug: options.debug ?? false,
    logger,
    onDemand: (appId, instanceId) => onDemand!(appId, instanceId),
    caps: () => caps(),
  });

  let registry: ReturnType<typeof createRegistry> | undefined;
  const service = await createStorageService({
    ...storageBackend(options.storage),
    ...(options.storageWorker ? { worker: options.storageWorker } : {}),
    router,
    policy: { sharedStorage: policy.sharedStorage as StoragePolicy["sharedStorage"] & object, storageQuota: policy.storageQuota },
    // The manifest's storage section: quota and declared shared domains (docs/design/03 §3.3.2).
    resolveApp: async (appId) => (await registry?.get(appId))?.manifest as { storage?: ManifestStorage } | undefined,
  });
  registry = createRegistry({
    store: (await service.storage.system("packages")) as unknown as ContentStore,
    ...(policy.decideGrant ? { decide: policy.decideGrant } : {}),
  });
  const runtime = graftRuntime({
    registry,
    provider: (options.runtime?.provider as RuntimeProvider | undefined) ?? swRuntime(runtimeOptions(options.runtime ?? {})),
    enforceCsp: policy.enforceCsp,
  });
  runtime.bind(router, dom);

  return createHostWith(options, {
    router: (o) => {
      onDemand = o.onDemand;
      if (o.caps) caps = o.caps;
      return router;
    },
    registry: facadeRegistry(registry, (appId, o) => (o.purgeRuntime ? runtime.purge(appId) : Promise.resolve())),
    runtime: capRuntime(runtime, options.runtime ?? {}),
    storage: service.storage,
    dom,
  });
}

/**
 * The public runtime origin (docs/guide/runtime-origin.md). It runs the latest runtime; hosts and runtime agree
 * through the handshake's protocol version range (E_PROTOCOL_VERSION when they cannot). Self-host to pin a version.
 */
export const DEFAULT_RUNTIME_ORIGIN = "https://{app}.graftrun.top";

function runtimeOptions(r: NonNullable<CreateHostOptions["runtime"]>): { origin: string; originSalt?: string } {
  const origin = r.origin ?? DEFAULT_RUNTIME_ORIGIN;
  return r.originSalt === undefined ? { origin } : { origin, originSalt: r.originSalt };
}

/** options.storage: a backend, or what to probe for (docs/design/03 §3.4.2). */
function storageBackend(spec: unknown): { backend?: StorageBackend | BackendSpec } {
  if (spec === undefined) return {};
  if (typeof spec === "string") return { backend: spec as BackendSpec };
  if (spec && typeof spec === "object" && "openDomain" in spec) return { backend: spec as StorageBackend };
  throw new TypeError("createHost: storage must be a storage backend or one of \"auto\", \"web-object\", \"idb\", \"memory\"");
}

/**
 * createHost's runtime.sandbox / runtime.allow are upper bounds on what grants give a frame
 * (docs/design/01 §4): the frame gets the grant's tokens and features that the host lists.
 * Not set: the grant decides alone.
 */
export function capRuntime(runtime: Runtime, caps: { sandbox?: string; allow?: string }): Runtime {
  if (caps.sandbox === undefined && caps.allow === undefined) return runtime;
  return {
    prewarm: (app) => runtime.prewarm(app),
    plan: async (app, o) => capPlan(await runtime.plan(app, o), caps),
    ...(runtime.check ? { check: () => runtime.check!() } : {}),
    ...(runtime.onLoadError ? { onLoadError: (fn: Parameters<NonNullable<Runtime["onLoadError"]>>[0]) => runtime.onLoadError!(fn) } : {}),
    ...(runtime.onLoaderReady ? { onLoaderReady: (fn: Parameters<NonNullable<Runtime["onLoaderReady"]>>[0]) => runtime.onLoaderReady!(fn) } : {}),
  };
}

export function capPlan(plan: FramePlan, caps: { sandbox?: string; allow?: string }): FramePlan {
  const out = { ...plan };
  if (plan.fallback) out.fallback = capPlan(plan.fallback, caps);
  if (caps.sandbox !== undefined) {
    const allowed = new Set(caps.sandbox.split(/\s+/).filter(Boolean));
    out.sandbox = plan.sandbox
      .split(/\s+/)
      .filter((t) => t && allowed.has(t))
      .join(" ");
  }
  if (caps.allow !== undefined) {
    const feature = (d: string) => d.trim().split(/\s+/)[0] ?? "";
    const allowed = new Set(caps.allow.split(";").map(feature).filter(Boolean));
    out.allow = plan.allow
      .split(";")
      .filter((d) => allowed.has(feature(d)))
      .map((d) => d.trim())
      .join("; ");
  }
  return out;
}
