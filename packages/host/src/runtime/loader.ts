import { BOOT_METHODS, GraftError } from "@graftweb/protocol";
import type { BootErrorReport, BootPlan, BootReady, BootReadyAnswer, Source } from "@graftweb/protocol";
import type { Registry } from "../registry/registry.js";
import { buildCsp } from "./csp.js";
import type { RuntimeProvider } from "./provider.js";

export const RUNTIME_VERSION = "0.0.0";

/** Which package an origin last received completely, so that a later load can open the app directly (docs/design/01 §5.5). A hint only; "" means none. */
export interface DeliveryHints {
  get(origin: string): string | undefined;
  set(origin: string, contentHash: string): void;
}

export function memoryHints(): DeliveryHints {
  const m = new Map<string, string>();
  return { get: (o) => m.get(o), set: (o, h) => void m.set(o, h) };
}

/** Hints kept in the host origin's localStorage (shared by its tabs, as the runtime origin's cache is). */
export function localStorageHints(key = "graft:delivered"): DeliveryHints {
  const ls = (() => { try { return globalThis.localStorage ?? null; } catch { return null; } })();
  if (!ls) return memoryHints();
  const read = (): Record<string, string> => { try { return JSON.parse(ls.getItem(key) ?? "{}") as Record<string, string>; } catch { return {}; } };
  return {
    get: (o) => read()[o],
    set: (o, h) => { const m = read(); m[o] = h; try { ls.setItem(key, JSON.stringify(m)); } catch { /* quota: hints are optional */ } },
  };
}

/** A load in progress, as the host knows it: which app and version the instance runs. */
export interface LoaderTarget {
  appId: string;
  version?: string;
  instanceKey?: string;
  isolation?: "app" | "instance";
  /** A probe (host.checkRuntime): the loader reports whether it can run apps, and gets no package. */
  probe?: boolean;
}

export interface LoaderServiceOptions {
  registry: Registry;
  runtime: RuntimeProvider;
  /** The app and version an instance is loading; undefined refuses the caller. */
  resolve(caller: Source): LoaderTarget | undefined | Promise<LoaderTarget | undefined>;
  hints?: DeliveryHints;
  /** Origins of the host's pages, for frame-ancestors and env.json. */
  hostOrigins: string[];
  /** The host page is cross-origin isolated: app responses get CORP and COEP. */
  coi?: boolean;
  /** COEP to use for app documents when coi (credentialless where supported). */
  coep?: "credentialless" | "require-corp";
  baselineCsp?: Record<string, string[]>;
  /** Frames carry the app's CSP in their csp attribute (policy.enforceCsp): the boot policy says so. */
  enforceCsp?: boolean;
  onError?(caller: Source, report: BootErrorReport): void;
  /** navigate: where the loader goes next (BootReady.navigate); true when the host took the frame there itself. */
  onReady?(caller: Source, contentHash: string, navigate?: string): unknown;
}

interface CallCtx {
  caller: Source;
}

/** The host side of the loader protocol (docs/design/01 §5.3): graft.boot.* for channels of role "loader". */
export interface LoaderService {
  readonly methods: Record<string, (arg: unknown, ctx: CallCtx) => unknown>;
  register(router: { expose(name: string, fn: (...args: unknown[]) => unknown, opts: Record<string, unknown>): unknown }): void;
  readonly hints: DeliveryHints;
}

const MAX_BATCH = 256;

export function createLoaderService(opts: LoaderServiceOptions): LoaderService {
  const hints = opts.hints ?? memoryHints();
  /** Per instance: the hashes its current plan may fetch, and its origin. */
  const plans = new Map<string, { hashes: Set<string>; origin: string; contentHash: string }>();
  const key = (c: Source) => (c.kind === "app" ? c.appId + "\0" + c.instanceId : "host");

  const target = async (c: Source): Promise<LoaderTarget> => {
    if (c.kind !== "app") throw new GraftError("E_ACCESS_DENIED", "graft.boot.* is for loaders");
    const t = await opts.resolve(c);
    if (!t || t.appId !== c.appId) throw new GraftError("E_ACCESS_DENIED", "no load in progress for this instance");
    return t;
  };
  const packageTarget = async (c: Source): Promise<LoaderTarget> => {
    const t = await target(c);
    if (t.probe) throw new GraftError("E_ACCESS_DENIED", "a probe gets no package");
    return t;
  };

  const methods: LoaderService["methods"] = {
    async [BOOT_METHODS.begin](_arg, ctx): Promise<BootPlan> {
      const t = await packageTarget(ctx.caller);
      const index = await opts.registry.index(t.appId, t.version);
      const grant = await opts.registry.grant(t.appId);
      const origin = await opts.runtime.originFor(t.appId, t.isolation === "instance" ? t.instanceKey : undefined);
      plans.set(key(ctx.caller), { hashes: new Set(Object.values(index.files).map((f) => f.h)), origin, contentHash: index.contentHash });
      const m = index.manifest;
      return {
        appId: index.appId,
        version: index.version,
        contentHash: index.contentHash,
        entry: m.entry,
        routes: m.routes,
        headers: m.headers
          .map((h) => ({ source: h.source, headers: Object.fromEntries(Object.entries(h.headers).filter(([k]) => k !== "content-type")) }))
          .filter((h) => Object.keys(h.headers).length > 0),
        files: index.files,
        policy: {
          csp: buildCsp(grant, opts.hostOrigins, opts.baselineCsp),
          corp: !!opts.coi,
          ...(m.diagnostics.early ? { early: true } : {}),
          ...(m.routing.bindable ? { history: true } : {}),
          ...(opts.enforceCsp ? { embedded: true } : {}),
          ...(opts.coi ? { coep: opts.coep ?? "credentialless" } : {}),
        },
        env: { hostOrigins: opts.hostOrigins, appId: index.appId, version: index.version, contentHash: index.contentHash, runtimeVersion: RUNTIME_VERSION },
      };
    },

    async [BOOT_METHODS.blobs](arg, ctx): Promise<Blob[]> {
      await packageTarget(ctx.caller);
      const hashes = arg as string[];
      if (!Array.isArray(hashes) || hashes.length > MAX_BATCH) throw new GraftError("E_SERIALIZE", "graft.boot.blobs takes at most " + MAX_BATCH + " hashes");
      const plan = plans.get(key(ctx.caller));
      if (!plan) throw new GraftError("E_ACCESS_DENIED", "call graft.boot.begin first");
      for (const h of hashes) if (typeof h !== "string" || !plan.hashes.has(h)) throw new GraftError("E_ACCESS_DENIED", "file " + String(h) + " is not part of this package");
      return Promise.all(hashes.map((h) => opts.registry.blob(h)));
    },

    async [BOOT_METHODS.ready](arg, ctx): Promise<BootReadyAnswer | void> {
      const t = await target(ctx.caller);
      const r = arg as BootReady;
      if (t.probe) {
        if (!r?.probe) throw new GraftError("E_ACCESS_DENIED", "a probe reports a probe");
        opts.onReady?.(ctx.caller, "");
        return;
      }
      const plan = plans.get(key(ctx.caller));
      if (!plan || r?.contentHash !== plan.contentHash) throw new GraftError("E_ACCESS_DENIED", "ready for a package that was not planned");
      hints.set(plan.origin, r.purged ? "" : plan.contentHash);
      plans.delete(key(ctx.caller));
      // A path of the loader's own origin only.
      const navigate = typeof r.navigate === "string" && r.navigate.startsWith("/") && !r.navigate.startsWith("//") ? r.navigate : undefined;
      if (opts.onReady?.(ctx.caller, r.purged ? "" : plan.contentHash, navigate) === true) return { navigated: true };
    },

    async [BOOT_METHODS.error](arg, ctx): Promise<void> {
      const r = arg as BootErrorReport;
      plans.delete(key(ctx.caller));
      opts.onError?.(ctx.caller, { code: String(r?.code ?? "E_CRASHED"), message: String(r?.message ?? ""), ...(r?.reason ? { reason: String(r.reason) } : {}) });
    },
  };

  return {
    methods,
    hints,
    register(router) {
      for (const [name, fn] of Object.entries(methods)) {
        router.expose(name, (...args: unknown[]) => fn(args[0], args[args.length - 1] as CallCtx), { loader: true });
      }
    },
  };
}
