// Adapters from the registry and runtime of docs/design/01 to the interfaces the SDK facade programs against (host/src/deps.ts).
import { GraftError } from "@graftweb/protocol";
import type { Dom, FramePlan, InstalledApp as FacadeApp, Registry as FacadeRegistry, RegistryEvent, Router, Runtime as FacadeRuntime, RuntimeCheck } from "../deps.js";
import type { Grant, InstalledApp, Registry } from "../registry/registry.js";
import { buildCsp, embeddedCsp, loaderCsp } from "./csp.js";
import { createLoaderService, localStorageHints } from "./loader.js";
import type { DeliveryHints, LoaderService, LoaderTarget } from "./loader.js";
import type { RuntimeProvider } from "./provider.js";

/** ResolvedManifest has no index signature; the facade's ManifestView reads a subset of it. */
const view = (a: InstalledApp): FacadeApp => a as unknown as FacadeApp;

/** The registry as the facade sees it: events with the installed app, uninstall options handled by the runtime. */
export function facadeRegistry(reg: Registry, onUninstall?: (appId: string, opts: { deleteStorage?: boolean; purgeRuntime?: boolean }) => Promise<void>): FacadeRegistry {
  return {
    install: async (s, o) => view(await reg.install(s, o as never)),
    validate: (s) => reg.validate(s),
    has: (h) => reg.has(h),
    list: async () => (await reg.list()) as unknown as FacadeApp[],
    get: async (id) => { const a = await reg.get(id); return a ? view(a) : undefined; },
    versions: (id) => reg.versions(id),
    setActiveVersion: (id, v) => reg.setActiveVersion(id, v),
    publish: async (id, o) => view(await reg.publish(id, o)),
    async uninstall(id, o = {}) {
      // Before removing it: a runtime purge loads the app's origin, which needs the app's grant and package.
      await onUninstall?.(id, o);
      await reg.uninstall(id);
    },
    export: (id, v) => reg.export(id, v),
    grant: (id) => reg.grant(id),
    setGrant: (id, g) => reg.setGrant(id, g),
    subscribe(fn: (e: RegistryEvent) => void) {
      const offs = [
        reg.on("installed", async (c) => { const app = await reg.get(c.appId); if (app) fn({ type: "installed", app: view(app) }); }),
        reg.on("updated", async (c) => {
          const app = await reg.get(c.appId);
          if (app) fn({ type: "updated", app: view(app), previousVersion: c.previousVersion ?? app.activeVersion });
        }),
        reg.on("uninstalled", (c) => fn({ type: "uninstalled", appId: c.appId })),
      ];
      return () => offs.forEach((o) => o());
    },
  };
}

export interface GraftRuntimeOptions {
  registry: Registry;
  provider: RuntimeProvider;
  hints?: DeliveryHints;
  /** Origins of the host's pages (frame-ancestors, env.json); default: this page's origin. */
  hostOrigins?: string[];
  /** The host page is cross-origin isolated; default: globalThis.crossOriginIsolated. */
  coi?: boolean;
  coep?: "credentialless" | "require-corp";
  baselineCsp?: Record<string, string[]>;
  /** How long a prewarm or purge may take, ms. */
  opTimeoutMs?: number;
  /** Frames carry the app's CSP in their csp attribute too (policy.enforceCsp, docs/design/01 §6.3). */
  enforceCsp?: boolean;
}

export interface GraftRuntime extends FacadeRuntime {
  readonly loader: LoaderService;
  /** Give the runtime the router (it registers graft.boot.*) and the DOM it creates frames with. */
  bind(router: Router, dom: Dom): void;
  /** Clear an app's runtime origin in this browser partition: caches, storage, service worker (docs/design/01 §8.3). */
  purge(appId: string): Promise<void>;
  check(): Promise<RuntimeCheck>;
}

/** Not a valid app id (docs/design/01 §2.4), so the probe's origin is no app's. */
const PROBE_APP = "graft:probe";
/** The probe's frame: scripts and same origin, nothing more. */
const PROBE_GRANT: Grant = { browser: [], popups: false, downloads: false, forms: false, modals: false, csp: {}, shared: [], exports: { methods: [], events: [] }, crossOriginIsolated: false };

/** The runtime the facade uses: frame plans with the direct-load hint (docs/design/01 §5.5), loader service, prewarm and purge. */
export function graftRuntime(opts: GraftRuntimeOptions): GraftRuntime {
  const { registry, provider } = opts;
  const targets = new Map<string, LoaderTarget>();
  const loading = new Set<string>();
  const waiting = new Map<string, { resolve(): void; reject(e: unknown): void }>();
  const loadErrors = new Set<(instanceId: string, error: GraftError) => void>();
  const loaderReady = new Set<(instanceId: string, navigate?: string) => unknown>();
  const coi = opts.coi ?? !!(globalThis as { crossOriginIsolated?: boolean }).crossOriginIsolated;
  const hostOrigins = opts.hostOrigins ?? (globalThis.location ? [globalThis.location.origin] : []);
  const loader = createLoaderService({
    registry,
    runtime: provider,
    hints: opts.hints ?? localStorageHints(),
    hostOrigins,
    coi,
    ...(opts.coep ? { coep: opts.coep } : {}),
    ...(opts.baselineCsp ? { baselineCsp: opts.baselineCsp } : {}),
    ...(opts.enforceCsp ? { enforceCsp: true } : {}),
    // graft.boot.* only for a loader document of an instance that is still loading: from its plan (or its loader
    // channel) until an app document of the instance connects.
    resolve: (c) => (c.kind === "app" && loading.has(c.instanceId) ? targets.get(c.instanceId) : undefined),
    // Before the answer: the loader navigates to the app once it has it, and the frame's attribute must be the app's by then.
    onReady: (c, _hash, navigate) => {
      if (c.kind !== "app") return;
      waiting.get(c.instanceId)?.resolve();
      let navigated = false;
      for (const fn of loaderReady) if (fn(c.instanceId, navigate) === true) navigated = true;
      return navigated;
    },
    onError: (c, r) => {
      if (c.kind !== "app") return;
      const err = new GraftError((r.code as never) ?? "E_RUNTIME_UNREACHABLE", r.message, { detail: { reason: r.reason } });
      const op = waiting.get(c.instanceId);
      if (op) op.reject(err);
      else for (const fn of loadErrors) fn(c.instanceId, err);
    },
  });
  let router: Router | null = null;
  let dom: Dom | null = null;
  let seq = 0;

  async function plan(app: FacadeApp, o: { instanceId: string; version: string; route: string; loader?: boolean }): Promise<FramePlan> {
    const index = await registry.index(app.appId, o.version);
    const grant = await registry.grant(app.appId);
    const isolation = index.manifest.isolation;
    const origin = await provider.originFor(app.appId, isolation === "instance" ? o.instanceId : undefined);
    const direct = !o.loader && loader.hints.get(origin) === index.contentHash;
    targets.set(o.instanceId, { appId: app.appId, version: o.version, isolation, instanceKey: o.instanceId });
    loading.add(o.instanceId);
    const pkg = provider.pushesPackages
      ? undefined
      : { index, blob: (h: string) => registry.blob(h), csp: buildCsp(grant, hostOrigins, opts.baselineCsp), hostOrigins };
    const spec = await provider.frameFor(app.appId, { grant, route: o.route, direct, coi, isolation, instanceKey: o.instanceId, ...(pkg ? { pkg } : {}) });
    const out: FramePlan = { src: spec.src, origin: spec.origin, sandbox: spec.sandbox, allow: spec.allow, name: spec.name, direct };
    if (!opts.enforceCsp) return out;
    const required = embeddedCsp(grant, opts.baselineCsp);
    out.csp = required;
    const forLoader = provider.pushesPackages ? loaderCsp(required) : null;
    if (!forLoader) return out;
    // The loader page cannot meet the app's attribute (loaderCsp): it gets its own, and the app's comes back before
    // the app does. A direct load meets the loader only when the origin lost the package; then it starts over that way.
    const viaLoader = async (): Promise<FramePlan> => {
      const s = direct ? await provider.frameFor(app.appId, { grant, route: o.route, direct: false, coi, isolation, instanceKey: o.instanceId }) : spec;
      return { src: s.src, origin: s.origin, sandbox: s.sandbox, allow: s.allow, name: s.name, direct: false, csp: forLoader, appCsp: required };
    };
    if (!direct) return viaLoader();
    out.fallback = await viaLoader();
    return out;
  }

  /** Opens the loader in a hidden frame for one operation and waits for it to report. */
  async function operate(appId: string, version: string | undefined, op: "prefetch" | "purge" | "probe"): Promise<void> {
    if (!provider.pushesPackages) {
      // A provider that serves packages itself has no loader: prefetching is handing it the package; its origins
      // keep no package cache of their own to purge.
      if (op === "prefetch") {
        const index = await registry.index(appId, version);
        const grant = await registry.grant(appId);
        await provider.frameFor(appId, { grant, coi, pkg: { index, blob: (h) => registry.blob(h), csp: buildCsp(grant, hostOrigins, opts.baselineCsp), hostOrigins } });
      }
      return;
    }
    if (!router || !dom) throw new GraftError("E_RUNTIME_UNSUPPORTED", "the runtime is not bound to a router yet");
    const id = "graft-" + op + "-" + (++seq).toString(36);
    const probe = op === "probe";
    const v = probe ? "" : (version ?? (await registry.get(appId))?.activeVersion);
    if (!probe && !v) throw new GraftError("E_NOT_FOUND_APP", appId + " is not installed");
    const grant = probe ? PROBE_GRANT : await registry.grant(appId);
    const spec = await provider.frameFor(appId, { grant, op, coi });
    targets.set(id, probe ? { appId, probe } : { appId, version: v });
    loading.add(id);
    const done = new Promise<void>((resolve, reject) => {
      waiting.set(id, { resolve, reject });
      setTimeout(() => reject(new GraftError("E_TIMEOUT", op + " of " + appId + " took too long")), opts.opTimeoutMs ?? (probe ? 10_000 : 30_000));
    });
    const framePlan: FramePlan = { src: spec.src, origin: spec.origin, sandbox: spec.sandbox, allow: spec.allow, name: spec.name, direct: false };
    // Only the loader page is ever in this frame.
    if (opts.enforceCsp) framePlan.csp = loaderCsp(embeddedCsp(grant, opts.baselineCsp)) ?? embeddedCsp(grant, opts.baselineCsp);
    const frame = dom.createFrame(framePlan, { title: "" });
    // An iframe has a contentWindow only once it is in the document.
    dom.place(frame, null);
    router.attach({ instanceId: id, appId, version: v!, window: frame.contentWindow, origin: spec.origin });
    try {
      await done;
    } finally {
      waiting.delete(id);
      targets.delete(id);
      loading.delete(id);
      router.detach(id, op + " done");
      dom.remove(frame);
    }
  }

  return {
    loader,
    plan,
    prewarm: (app) => operate(app.appId, app.activeVersion, "prefetch"),
    purge: (appId) => operate(appId, undefined, "purge"),
    onLoadError(fn) {
      loadErrors.add(fn);
      return () => loadErrors.delete(fn);
    },
    onLoaderReady(fn) {
      loaderReady.add(fn);
      return () => loaderReady.delete(fn);
    },
    async check() {
      try {
        await operate(PROBE_APP, undefined, "probe");
        return { frame: "ok" };
      } catch (e) {
        const err = e instanceof GraftError ? e : new GraftError("E_RUNTIME_UNREACHABLE", String(e));
        const reason = (err.detail as { reason?: string } | undefined)?.reason;
        return { frame: err.code === "E_RUNTIME_UNSUPPORTED" ? (reason ?? "unsupported") : "unreachable", code: err.code, message: err.message };
      }
    },
    bind(r, d) {
      router = r;
      dom = d;
      r.onChannel("*", (ev) => {
        if (ev.type !== "connected") return;
        if (ev.role === "loader") loading.add(ev.instanceId);
        else loading.delete(ev.instanceId);
      });
      loader.register(r as unknown as Parameters<LoaderService["register"]>[0]);
    },
  };
}
