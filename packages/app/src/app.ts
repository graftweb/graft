import type {
  CallOptions,
  Contract,
  EmitOptions,
  EmitResult,
  EventHandler,
  ImplOf,
  RemoteOf,
  SubscribeOptions,
  Subscription,
  Target,
} from "@graft/protocol";
import { GraftError } from "@graft/protocol";
import { readContext, type AppContext } from "./context.js";
import type { AppStorage } from "./storage/index.js";
import type {
  AppEndpoint,
  CallScope,
  CreateAppStorage,
  DeclareEventOptions,
  DynamicRemote,
  EndpointState,
  ExposeOptions,
  JsonValue,
  MethodImpl,
  Unsubscribe,
} from "./deps.js";
import { installDiagnostics } from "./diagnostics.js";
import { Lifecycle, type NavigateHook, type ResumeHook, type SuspendHook, type UpdateHook } from "./lifecycle.js";

export interface AppOptions {
  /** Report route changes to the host by watching history (default true). */
  autoRoute?: boolean;
  /** Override what the manifest asked for (docs/design/04 §SDK.7.5). */
  diagnostics?: boolean | { errors?: boolean; console?: boolean };
  loadStorage?: () => Promise<CreateAppStorage>;
  window?: Window;
}

/**
 * app.storage: the storage session's asynchronous methods, loading the storage client on first use.
 * session() gives the session itself (watch, onRevoked) once loaded.
 */
export interface LazyStorage {
  app: AppStorage["app"];
  shared: AppStorage["shared"];
  batch: AppStorage["batch"];
  lock: AppStorage["lock"];
  acquire: AppStorage["acquire"];
  estimate: AppStorage["estimate"];
  info: AppStorage["info"];
  session(): Promise<AppStorage>;
  /** False when the host's storage fell back to memory; true until the client has loaded. */
  readonly persistent: boolean;
}

/** The app SDK (docs/design/04 §SDK.4.2). */
export class GraftApp {
  #ep: AppEndpoint;
  #context: AppContext;
  #contextListeners = new Set<(c: AppContext) => void>();
  #lifecycle: Lifecycle;
  #opts: AppOptions;
  #isReady = false;
  #route: string | undefined;
  #storage: AppStorage | undefined;
  #storageLoad: Promise<AppStorage> | undefined;
  #offs: Unsubscribe[] = [];

  constructor(endpoint: AppEndpoint, opts: AppOptions = {}) {
    this.#ep = endpoint;
    this.#opts = opts;
    this.#context = readContext(endpoint.context, endpoint, endpoint.host);
    this.#lifecycle = new Lifecycle();
    this.#offs.push(this.#lifecycle.attach(endpoint));
    const ctxSub = endpoint.on(
      "graft.context",
      (p) => {
        this.#context = readContext({ ...(p as Record<string, unknown>) }, endpoint, endpoint.host);
        for (const fn of this.#contextListeners) fn(this.#context);
      },
      { from: "host" },
    );
    this.#offs.push(ctxSub);
    this.#installDiagnostics();
  }

  get context(): AppContext {
    return this.#context;
  }

  onContext(fn: (c: AppContext) => void): Unsubscribe {
    this.#contextListeners.add(fn);
    return () => this.#contextListeners.delete(fn);
  }

  // —— methods ——

  expose(name: string, fn: MethodImpl, opts?: ExposeOptions): Unsubscribe;
  expose<C extends Contract>(contract: C, impl: ImplOf<C>, opts?: ExposeOptions): Unsubscribe;
  expose(a: string | Contract, b: unknown, opts?: ExposeOptions): Unsubscribe {
    return (this.#ep.expose as (a: unknown, b: unknown, o?: ExposeOptions) => Unsubscribe)(a, b, opts);
  }

  call(target: Target, method: string, ...args: unknown[]): Promise<unknown> {
    return this.#ep.call(target, method, ...args);
  }

  with(opts: CallOptions): CallScope {
    return this.#ep.with(opts);
  }

  remote<C extends Contract>(target: Target, contract: C): RemoteOf<C>;
  remote(target: Target): DynamicRemote;
  remote(target: Target, contract?: Contract): unknown {
    return contract ? this.#ep.remote(target, contract) : this.#ep.remote(target);
  }

  requestPort(opts: { purpose: string }): Promise<MessagePort> {
    return this.#ep.requestPort(opts);
  }

  // —— events ——

  on(event: string, fn: EventHandler, opts?: SubscribeOptions): Subscription {
    return this.#ep.on(event, fn, opts);
  }

  /** The next payload of an event. */
  once(event: string, opts?: SubscribeOptions): Promise<unknown> {
    return new Promise((resolve) => {
      const sub = this.#ep.on(
        event,
        (p) => {
          sub();
          resolve(p);
          return undefined;
        },
        opts,
      );
    });
  }

  emit(event: string, payload?: unknown, opts?: EmitOptions & { await?: false }): void;
  emit(event: string, payload: unknown, opts: EmitOptions & { await: true }): Promise<EmitResult>;
  emit(event: string, payload?: unknown, opts?: EmitOptions): Promise<EmitResult> | void {
    return this.#ep.emit(event, payload, opts);
  }

  declareEvent(name: string, opts: DeclareEventOptions): void {
    this.#ep.declareEvent(name, opts);
  }

  // —— storage (docs/design/03 §3.5), its code loaded on first use ——

  get storage(): LazyStorage {
    const self = this;
    const load = () => this.#loadStorage();
    return {
      app: () => load().then((s) => s.app()),
      shared: (name, o) => load().then((s) => s.shared(name, o)),
      batch: (fn, o) => load().then((s) => s.batch(fn, o)),
      lock: (name, fn, o) => load().then((s) => s.lock(name, fn, o)),
      acquire: (name, o) => load().then((s) => s.acquire(name, o)),
      estimate: (dir, o) => load().then((s) => s.estimate(dir, o)),
      info: () => load().then((s) => s.info()),
      session: load,
      get persistent() {
        return self.#storage ? self.#storage.persistent : true;
      },
    };
  }

  #loadStorage(): Promise<AppStorage> {
    if (!this.#storageLoad) {
      const loader = this.#opts.loadStorage;
      if (!loader) {
        return Promise.reject(new GraftError("E_STORAGE_UNSUPPORTED", "this build of @graft/app has no storage client"));
      }
      this.#storageLoad = loader().then((create) => (this.#storage = create(this.#ep)));
      this.#storageLoad.catch(() => (this.#storageLoad = undefined));
    }
    return this.#storageLoad;
  }

  // —— lifecycle ——

  /** Methods and subscriptions are registered: let the host deliver calls (docs/design/04 §SDK.4.1). */
  ready(): void {
    if (this.#isReady) return;
    this.#isReady = true;
    this.#ep.ready();
    if (this.#opts.autoRoute !== false) this.#watchRoute();
  }

  onSuspend(fn: SuspendHook): Unsubscribe {
    return this.#lifecycle.onSuspend(fn);
  }
  onResume(fn: ResumeHook): Unsubscribe {
    return this.#lifecycle.onResume(fn);
  }
  onUpdate(fn: UpdateHook): Unsubscribe {
    return this.#lifecycle.onUpdate(fn);
  }
  /** For router adapters: change route in place when the host asks (instance.navigate). */
  onNavigate(fn: NavigateHook): Unsubscribe {
    return this.#lifecycle.onNavigate(fn);
  }
  /** Small state (≤ 64 KB of JSON) the host keeps while the instance hibernates; onResume gets it back. */
  setSnapshot(data: JsonValue): void {
    this.#lifecycle.setSnapshot(data);
  }
  onState(fn: (s: EndpointState) => void): Unsubscribe {
    return this.#ep.onState(fn);
  }

  setTitle(title: string): void {
    this.#notify("graft.app.title", String(title));
  }

  reportRoute(route: string): void {
    if (route === this.#route) return;
    this.#route = route;
    this.#notify("graft.app.route", route);
  }

  /** Ask the host to end this instance. */
  exit(): void {
    this.#notify("graft.app.exit");
  }

  /** Disconnect this document (tests, or an app embedding the SDK twice). */
  close(): void {
    for (const off of this.#offs) off();
    this.#offs = [];
    this.#ep.close();
  }

  #notify(method: string, ...args: unknown[]): void {
    this.#ep.call("host", method, ...args).catch(() => {});
  }

  #installDiagnostics(): void {
    this.#takeOverEarly();
    const o = this.#opts.diagnostics;
    const base = this.#context.diagnostics;
    const errors = o === undefined ? base.errors : o === false ? false : o === true ? true : (o.errors ?? base.errors);
    const cons = o === undefined ? base.console : o === false ? false : o === true ? base.console : (o.console ?? base.console);
    if (!errors && !cons) return;
    const target = this.#opts.window ?? (typeof window === "undefined" ? undefined : window);
    this.#offs.push(
      installDiagnostics({
        errors,
        console: cons,
        send: (items) => this.#notify("graft.app.diag", items),
        ...(target ? { target } : {}),
      }),
    );
  }

  /**
   * The runtime's early.js (manifest diagnostics.early, docs/design/01 §5.4) reports errors from before
   * connect() as window-level diag messages. Stop it and send what it still buffers through the channel.
   */
  #takeOverEarly(): void {
    const g = (this.#opts.window ?? globalThis) as { __graftEarly?: { stop(): unknown[] } };
    const early = g.__graftEarly;
    if (!early || typeof early.stop !== "function") return;
    let items: unknown[] = [];
    try {
      items = early.stop() ?? [];
    } catch {
      return;
    }
    delete g.__graftEarly;
    if (items.length > 0) this.#notify("graft.app.diag", items.slice(0, 50));
  }

  /** SPA route changes: wrap pushState/replaceState and listen to popstate/hashchange. */
  #watchRoute(): void {
    const w = this.#opts.window ?? (typeof window === "undefined" ? undefined : window);
    if (!w || !w.history || !w.location) return;
    const report = () => this.reportRoute(w.location.pathname + w.location.search + w.location.hash);
    const h = w.history;
    const push = h.pushState;
    const replace = h.replaceState;
    h.pushState = function (this: History, ...args: Parameters<History["pushState"]>) {
      push.apply(this, args);
      report();
    };
    h.replaceState = function (this: History, ...args: Parameters<History["replaceState"]>) {
      replace.apply(this, args);
      report();
    };
    w.addEventListener("popstate", report);
    w.addEventListener("hashchange", report);
    this.#offs.push(() => {
      h.pushState = push;
      h.replaceState = replace;
      w.removeEventListener("popstate", report);
      w.removeEventListener("hashchange", report);
    });
    this.#route = undefined;
    report();
  }
}
