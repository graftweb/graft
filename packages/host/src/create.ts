import { GraftError } from "@graft/protocol";
import type { Dom, FramePlan, HostStorage, Runtime } from "./deps.js";
import { browserDom } from "./dom.js";
import { createHostWith, type CreateHostOptions, type GraftHost } from "./host.js";
import { resolvePolicy, routerPolicy } from "./policy.js";
import { createRegistry, type ContentStore } from "./registry/index.js";
import { createRouter, type RouterOptions, type WindowLike } from "./rpc/index.js";
import { facadeRegistry, graftRuntime, swRuntime, type RuntimeProvider } from "./runtime/index.js";
import { contentStore, detectBackend, type BackendSpec, type StorageBackend } from "./storage/index.js";

/**
 * Create a host (docs/design/04 §SDK.3.1): the router on this page's window, the storage, the
 * package registry on the storage's sys:packages domain, the runtime provider with its loader
 * service, and the SDK facade over them.
 */
export function createHost(options: CreateHostOptions): Promise<GraftHost> {
  return assembleHost(options, { window: window as unknown as WindowLike, dom: browserDom() });
}

/** createHost with the page's window and DOM given (tests run it with in-process windows). */
export async function assembleHost(options: CreateHostOptions, env: { window: WindowLike; dom: Dom; heartbeatMs?: number }): Promise<GraftHost> {
  const { dom } = env;
  const logger = options.logger ?? console;
  const policy = resolvePolicy(options.policy, dom.deviceMemory());

  // The router exists before the host; its on-demand hook reaches the host once it is built.
  let onDemand: RouterOptions["onDemand"] = async () => false;
  const router = createRouter({
    window: env.window,
    ...(env.heartbeatMs !== undefined ? { heartbeatMs: env.heartbeatMs } : {}),
    policy: routerPolicy(policy),
    debug: options.debug ?? false,
    logger,
    onDemand: (appId, instanceId) => onDemand!(appId, instanceId),
  });

  const { storage, packages } = await openStorage(options.storage);
  const registry = createRegistry({ store: packages });
  const runtime = graftRuntime({
    registry,
    provider: (options.runtime.provider as RuntimeProvider | undefined) ?? swRuntime(runtimeOptions(options.runtime)),
  });
  runtime.bind(router, dom);

  return createHostWith(options, {
    router: (o) => {
      onDemand = o.onDemand;
      return router;
    },
    registry: facadeRegistry(registry, (appId, o) => (o.purgeRuntime ? runtime.purge(appId) : Promise.resolve())),
    runtime: capRuntime(runtime, options.runtime),
    storage,
    dom,
  });
}

function runtimeOptions(r: CreateHostOptions["runtime"]): { origin: string; originSalt?: string } {
  return r.originSalt === undefined ? { origin: r.origin } : { origin: r.origin, originSalt: r.originSalt };
}

/**
 * The host's storage and the sys:packages content store of the registry. Until the storage
 * service is wired in, the registry sits directly on a backend and the host storage facade
 * reports itself as unavailable.
 */
async function openStorage(spec: unknown): Promise<{ storage: HostStorage; packages: ContentStore }> {
  const backend: StorageBackend =
    spec && typeof spec === "object" && "openDomain" in spec ? (spec as StorageBackend) : (await detectBackend((spec as BackendSpec | undefined) ?? "auto")).backend;
  const packages = contentStore(await backend.openDomain("sys:packages", { create: true })) as unknown as ContentStore;
  const unavailable = (): never => {
    throw new GraftError("E_RUNTIME_UNSUPPORTED", "this build of @graft/host has no storage service yet", { detail: { reason: "component-missing", part: "storage" } });
  };
  const storage = new Proxy({} as HostStorage, { get: (_t, p) => (p === "then" ? undefined : unavailable) });
  return { storage, packages };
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
  };
}

export function capPlan(plan: FramePlan, caps: { sandbox?: string; allow?: string }): FramePlan {
  const out = { ...plan };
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
