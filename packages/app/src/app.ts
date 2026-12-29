import type {
  CallOptions,
  Contract,
  EmitOptions,
  EmitResult,
  EventHandler,
  HostNavigationTarget,
  ImplOf,
  NavigateHostOptions,
  RemoteOf,
  SubscribeOptions,
  Subscription,
  Target,
} from "@graftweb/protocol";
import { GraftError } from "@graftweb/protocol";
import { readContext, syncDocument, type AppContext } from "./context.js";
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
import { historyShimOf } from "./history-shim.js";
import { Lifecycle, type NavigateHook, type ResumeHook, type SuspendHook, type UpdateHook } from "./lifecycle.js";

export interface AppOptions {
  /** Report route changes to the host by watching history (default true; off while a history shim reports them). */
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
  share: AppStorage["share"];
  borrow: AppStorage["borrow"];
  revokeShare: AppStorage["revokeShare"];
  session(): Promise<AppStorage>;
  /** False when the host's storage fell back to memory; true until the client has loaded. */
  readonly persistent: boolean;
}

/** The app's view of its history (app.history). */
export interface AppHistory {
  /** The host binds the app's routes to its URL: app entries are host entries. */
  readonly bound: boolean;
  /** "host" when bound, "isolated" when the app's history stays inside it, null without either. */
  readonly mode: "host" | "isolated" | null;
  /** The current entry's index and the history's length, as the app's history shows them. */
  readonly index: number;
  readonly length: number;
}

export interface NavigateOptions {
  /**
   * Also hand over traversals (back / forward) of a bound app: the hook is called instead of a popstate event,
   * with the entry's route and state. Without it, only navigations the host asks for come to the hook.
   */
  pop?: boolean;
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
  #closed = false;

  /** @internal connect() makes it. */
  constructor(endpoint: AppEndpoint, opts: AppOptions = {}) {
    this.#ep = endpoint;
    this.#opts = opts;
    this.#context = readContext(endpoint.context, endpoint, endpoint.host);
    syncDocument(this.#context);
    this.#lifecycle = new Lifecycle();
    this.#offs.push(this.#lifecycle.attach(endpoint));
    const ctxSub = endpoint.on(
      "graft.context",
      (p) => {
        this.#context = readContext({ ...(p as Record<string, unknown>) }, endpoint, endpoint.host);
        syncDocument(this.#context);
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
  expose<C extends Contract>(contract: C, impl: ImplOf<C, "first">, opts: ExposeOptions & { context: "first" }): Unsubscribe;
  expose<C extends Contract>(contract: C, impl: ImplOf<C>, opts?: ExposeOptions & { context?: "last" }): Unsubscribe;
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
    const load = () => this.#loadStorage();
    // Every asynchronous method waits for the client, then calls it.
    return new Proxy({} as LazyStorage, {
      get: (_t, key) =>
        key === "persistent"
          ? (this.#storage?.persistent ?? true)
          : key === "session"
            ? load
            : key === "then"
              ? undefined
              : (...args: unknown[]) => load().then((s) => (s[key as keyof AppStorage] as (...a: unknown[]) => unknown)(...args)),
    });
  }

  #loadStorage(): Promise<AppStorage> {
    if (!this.#storageLoad) {
      const loader = this.#opts.loadStorage;
      if (!loader) {
        return Promise.reject(new GraftError("E_STORAGE_UNSUPPORTED", "this build of @graftweb/app has no storage client"));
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
  /**
   * For router adapters: change route in place when the host asks (instance.navigate, or, when bound, a host
   * navigation to the app's part of the URL). With { pop: true }, back / forward of a bound app come here too.
   */
  onNavigate(fn: NavigateHook, opts: NavigateOptions = {}): Unsubscribe {
    const hook = { fn, pop: !!opts.pop };
    this.#nav.push(hook);
    this.#navChanged();
    return () => {
      const i = this.#nav.indexOf(hook);
      if (i >= 0) this.#nav.splice(i, 1);
      this.#navChanged();
    };
  }

  // The hooks of onNavigate, called in order. The lifecycle and the shim (one handler at a time) get one each.
  #nav: { fn: NavigateHook; pop: boolean }[] = [];
  #offNav: Unsubscribe | undefined;
  #offPop: Unsubscribe | undefined;
  #popTraverse = false;

  #navChanged(): void {
    const any = this.#nav.length > 0;
    const call = async (route: string, info: Parameters<NavigateHook>[1]) => {
      for (const h of [...this.#nav]) if (info.cause !== "traverse" || h.pop) await h.fn(route, info);
    };
    if (any && !this.#offNav) this.#offNav = this.#lifecycle.onNavigate(call);
    const shim = historyShimOf(this.#window());
    const traverse = this.#nav.some((h) => h.pop);
    if (!any) {
      this.#offNav?.();
      this.#offNav = undefined;
    }
    if (this.#offPop && (!any || traverse !== this.#popTraverse)) {
      this.#offPop();
      this.#offPop = undefined;
    }
    if (any && shim && !this.#offPop) {
      this.#popTraverse = traverse;
      this.#offPop = shim.onPop((e) => call(e.route, e), { traverse });
    }
  }

  /** The app's history now: whether the host binds it, and the index and length the app sees. */
  get history(): AppHistory {
    const w = this.#window();
    const s = historyShimOf(w);
    const length = s ? s.length : (w?.history?.length ?? 1);
    return { bound: !!s?.bound, mode: s ? s.mode : null, index: s ? s.index : length - 1, length };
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

  /**
   * Report the document's height for a host that sizes the frame to it (MountOptions.autoHeight). The runtime origin
   * reports the height of <html> by itself; from the first call on, the app's reports are the only ones.
   */
  reportSize(height: number): void {
    try {
      (globalThis as { __graftContext?: { stopSize?(): void } }).__graftContext?.stopSize?.();
    } catch {
      // Not the runtime's script.
    }
    this.#notify("graft.app.size", height);
  }

  /**
   * Ask the host to navigate its page: to a host path, or to an app's route (the host maps it, through the app's route
   * binding if it has one). Resolves once the host navigated; rejects with E_ACCESS_DENIED when it refuses, and
   * E_UNSUPPORTED_OPERATION when it does not navigate for apps (context.host.capabilities lacks "navigate-host").
   */
  navigateHost(to: HostNavigationTarget, opts?: NavigateHostOptions): Promise<void> {
    return this.#ep.call("host", "graft.app.navigate", to, opts) as Promise<void>;
  }

  /** Ask the host to end this instance. */
  exit(): void {
    this.#notify("graft.app.exit");
  }

  /** Disconnect this document (tests, or an app embedding the SDK twice). */
  close(): void {
    this.#closed = true;
    for (const off of this.#offs) off();
    this.#offs = [];
    this.#ep.close();
  }

  #notify(method: string, ...args: unknown[]): void {
    this.#ep.call("host", method, ...args).catch(() => {});
  }

  #installDiagnostics(): void {
    const o = this.#opts.diagnostics;
    const base = this.#context.diagnostics;
    const errors = o === undefined ? base.errors : o === false ? false : o === true ? true : (o.errors ?? base.errors);
    const cons = o === undefined ? base.console : o === false ? false : o === true ? base.console : (o.console ?? base.console);
    if (!errors && !cons) return;
    const target = this.#window();
    // A chunk of its own, loaded right after connect; errors before that are early.js's.
    void import("./diagnostics.js").then(({ installDiagnostics }) => {
      if (this.#closed) return;
      this.#offs.push(
        installDiagnostics({
          errors,
          console: cons,
          send: (items) => this.#notify("graft.app.diag", items),
          ...(target ? { target } : {}),
        }),
      );
    });
  }

  #window(): Window | undefined {
    return this.#opts.window ?? (typeof window === "undefined" ? undefined : window);
  }

  /** SPA route changes (route.ts, loaded at ready()). A history shim reports them itself. */
  #watchRoute(): void {
    const w = this.#window();
    if (!w || !w.history || !w.location || historyShimOf(w)) return;
    void import("./route.js").then(({ watchRoute }) => {
      if (this.#closed) return;
      this.#route = undefined;
      this.#offs.push(watchRoute(w, (route) => this.reportRoute(route)));
    });
  }

}
