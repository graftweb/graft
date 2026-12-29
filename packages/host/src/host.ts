import {
  GraftError,
  type AppId,
  type CallOptions,
  type DiagEntry,
  type Dom,
  type EmitOptions,
  type EmitResult,
  type EventHandler,
  type ExposeOptions,
  type HostEmitOptions,
  type HostStorage,
  type InstalledApp,
  type InstalledVersion,
  type InstallOptions,
  type InstanceId,
  type JsonValue,
  type Logger,
  type CallContext,
  type MethodImpl,
  type OnOptions,
  type PackageSource,
  type Registry,
  type RegistryEvent,
  type Router,
  type RouterInspection,
  type TraceEntry,
  type RouterOptions,
  type Runtime,
  type RuntimeCheck,
  type Subscription,
  type TabLike,
  type Target,
  type Unsubscribe,
  type ValidationResult,
} from "./deps.js";
import { AppInstance, autoHeightOf, type AutoHeight, type FrameAttributes, type InstanceState } from "./instance.js";
import { resolvePolicy, routerPolicy, type HostPolicy, type NavigateRequest, type ResolvedPolicy } from "./policy.js";
import { makeRemote, type Remote } from "./remote.js";
import { VERSION } from "./version.js";
import type { Grant } from "./registry/registry.js";
import { CAPS, describeToMarkdown, type CapabilityDescription, type Contract, type ImplOf, type MethodRef } from "@graftweb/protocol";
import { checkedImpl } from "./checked.js";
import type { BindingContext, BindingDiagnostics, HostBinding } from "./bind/binding.js";
import type { Binding, BindOptions, HostHistoryAdapter } from "./bind/types.js";

type BindModule = typeof import("./bind/load.js");

export interface HostContext {
  /** Shown to apps as app.context.host.name. */
  name?: string;
  locale?: string;
  theme?: { mode: "light" | "dark"; tokens?: Record<string, string> };
  /** Who is signed in, for display only: apps see id, displayName and avatar (a URL), nothing else. null: no one. */
  user?: HostUser | null;
  /** An IANA time zone name, such as "Asia/Shanghai". */
  timeZone?: string;
}

export interface HostUser {
  id: string;
  displayName: string;
  avatar?: string;
}

/** The context as the host keeps it: the user reduced to its display fields (no credentials), the time zone checked. */
function hostContext(ctx: Partial<HostContext>): Partial<HostContext> {
  const out = { ...ctx };
  const u = ctx.user;
  if (u) {
    if (typeof u.id !== "string" || typeof u.displayName !== "string" || (u.avatar !== undefined && typeof u.avatar !== "string")) {
      throw new TypeError("context.user: { id, displayName, avatar? } of strings, or null");
    }
    out.user = { id: u.id, displayName: u.displayName, ...(u.avatar !== undefined && { avatar: u.avatar }) };
  }
  // A RangeError for a name that is not an IANA time zone.
  if (ctx.timeZone !== undefined) new Intl.DateTimeFormat("en", { timeZone: ctx.timeZone });
  return out;
}

export interface CreateHostOptions extends HostContext {
  /** Where apps run (docs/guide/runtime-origin.md). Default: the public runtime origin, DEFAULT_RUNTIME_ORIGIN. */
  runtime?: {
    /** The origin template; {app} becomes a key derived from the app id. Default DEFAULT_RUNTIME_ORIGIN. */
    origin?: string;
    originSalt?: string;
    provider?: unknown;
    sandbox?: string;
    allow?: string;
  };
  /** A storage backend, or what to probe for: "auto" (default), "web-object", "idb", "memory" (docs/design/03 §3.4). */
  storage?: unknown;
  /**
   * Run the storage engine in this worker (running "@graftweb/host/storage-worker"): OPFS random access
   * needs a worker (docs/design/03 §3.2). Without one the engine runs on the page.
   */
  storageWorker?: Worker;
  policy?: HostPolicy;
  logger?: Logger;
  /** Development: ACL denials say why (E_ACCESS_DENIED + hint), wire tracing, globalThis.__GRAFT__. */
  debug?: boolean;
}

/** The parts createHost assembles; tests pass fakes. */
export interface HostComponents {
  router(opts: RouterOptions): Router;
  registry: Registry;
  runtime: Runtime;
  storage: HostStorage;
  dom: Dom;
  /** The adapter a binding uses when it names none (bind.adapter). */
  historyAdapter?: () => HostHistoryAdapter;
}

export interface LaunchOptions {
  instanceId?: InstanceId;
  version?: string;
  route?: string;
  params?: Record<string, JsonValue>;
  keepAlive?: boolean;
  /** Push the package and activate the app's service worker only; the instance stays hibernated until resume(). */
  prefetchOnly?: boolean;
  signal?: AbortSignal;
}
export interface MountOptions extends LaunchOptions {
  frame?: FrameAttributes;
  /**
   * Size the frame to the app document's height (docs/design/04 §SDK.3.2), within [min, max]: the runtime origin's
   * context.js reports it, or the app with app.reportSize(). Read at mount.
   */
  autoHeight?: boolean | AutoHeight;
  /**
   * Bind the instance to a host path or query parameter (docs/design/07): the host owns its history, and its
   * route follows the host URL (so route cannot be given too). The app's manifest must say routing.bindable.
   */
  bind?: BindOptions;
  /** "isolated": the app's navigations make no history entries; the host URL stays as it is. Needs routing.bindable too. */
  history?: "isolated";
}

/** The route bindings of the host page (docs/design/07 §4). */
export interface HostBindings {
  /**
   * Bind an instance; its next document starts bound. Resolves once the binding code has loaded; rejects with E_EXISTS
   * when another binding claims the path or parameter.
   */
  bind(instance: AppInstance, opts: BindOptions): Promise<Binding>;
  get(key: string): Binding | undefined;
  list(): Binding[];
}
/** host.openTab: the app in a tab of its own (docs/guide/runtime-unsupported.md). */
export interface TabOptions extends Omit<LaunchOptions, "prefetchOnly" | "keepAlive"> {
  /** While the tab is open, leaving the host page asks the user first: a guard against an app that navigates it away. */
  guard?: boolean;
}

export interface InstanceLifecycleEvent {
  instance: AppInstance;
  state: InstanceState;
  prev: InstanceState;
}
/** The watchdog (policy.watchdog): an instance's document stopped answering, or answers again. */
export interface InstanceWatchdogEvent {
  instance: AppInstance;
  /** How long its document had sent nothing. */
  silentMs: number;
  /** unresponsive only: policy.watchdog.action "terminate" terminates it now. */
  terminated?: boolean;
}
export interface HostLifecycleEvents {
  installed: { app: InstalledApp };
  updated: { app: InstalledApp; previousVersion: string };
  uninstalled: { appId: AppId };
  instance: InstanceLifecycleEvent;
  unresponsive: InstanceWatchdogEvent;
  responsive: InstanceWatchdogEvent;
}

export interface InstanceDiagnostics {
  id: InstanceId;
  appId: AppId;
  version: string;
  state: InstanceState;
  /** The watchdog found its document stuck (policy.watchdog). */
  unresponsive: boolean;
  keepAlive: boolean;
  lastActive: number;
  timings: AppInstance["timings"];
  pendingCalls?: number;
  oldestPendingMs?: number;
}
export interface HostDiagnostics {
  instances: InstanceDiagnostics[];
  bindings: BindingDiagnostics[];
  router: ReturnType<Router["stats"]>;
  policy: ResolvedPolicy;
}


export interface AppRegistry {
  install(source: PackageSource, opts?: InstallOptions): Promise<InstalledApp>;
  validate(source: PackageSource): Promise<ValidationResult>;
  /** Whether a package with this content hash is installed, as a version of any app (for syncing from a catalog). */
  has(contentHash: string): Promise<boolean>;
  list(): Promise<InstalledApp[]>;
  get(appId: AppId): Promise<InstalledApp | undefined>;
  versions(appId: AppId): Promise<InstalledVersion[]>;
  setActiveVersion(appId: AppId, version: string): Promise<void>;
  publish(draftId: AppId, opts?: { deleteDraft?: boolean }): Promise<InstalledApp>;
  uninstall(appId: AppId, opts?: { deleteStorage?: boolean; purgeRuntime?: boolean }): Promise<void>;
  export(appId: AppId, version?: string): Promise<Blob>;
  /** What the host granted the app of what its manifest asks for (docs/design/01 §2.4). */
  grant(appId: AppId): Promise<Grant>;
  /**
   * Replace the app's grant, without reinstalling. Frames made from now on use it: a running instance keeps its
   * CSP, sandbox and allow until its frame is made again (reload, hibernate and resume, or the next launch), unless
   * reload is "running", which reloads the app's running instances now. Default "next-launch".
   */
  setGrant(appId: AppId, grant: Grant, opts?: { reload?: "running" | "next-launch" }): Promise<void>;
}

let nextId = 0;
function newInstanceId(): InstanceId {
  const rand = Math.random().toString(36).slice(2, 10);
  return "i_" + (++nextId).toString(36) + rand;
}

export class GraftHost {
  readonly apps: AppRegistry;
  readonly storage: HostStorage;
  readonly policy: ResolvedPolicy;

  #router: Router;
  #registry: Registry;
  #runtime: Runtime;
  #dom: Dom;
  #logger: Logger;
  #context: HostContext;
  #instances = new Map<InstanceId, AppInstance>();
  #manifests = new Map<AppId, InstalledApp>();
  #listeners = new Map<keyof HostLifecycleEvents, Set<(e: any) => void>>();
  #offs: Unsubscribe[] = [];
  #disposed = false;
  #check: Promise<RuntimeCheck> | undefined;
  #bindCtx: BindingContext | undefined;
  #bindMod: Promise<BindModule> | undefined;
  #bindings = new Map<string, HostBinding>();
  #historyAdapter: (() => HostHistoryAdapter) | undefined;

  /** @internal createHost() makes it. */
  constructor(options: CreateHostOptions, parts: HostComponents, installed: InstalledApp[]) {
    this.#dom = parts.dom;
    this.#logger = options.logger ?? console;
    this.policy = resolvePolicy(options.policy, parts.dom.deviceMemory());
    const { locale, theme, user, timeZone } = options;
    this.#context = hostContext({ name: options.name ?? "", locale, theme, user, timeZone });
    for (const app of installed) this.#manifests.set(app.appId, app);
    this.#registry = parts.registry;
    this.#runtime = parts.runtime;
    this.storage = parts.storage;
    this.#historyAdapter = parts.historyAdapter;
    this.#router = parts.router({
      policy: routerPolicy(this.policy),
      watchdogMs: this.policy.watchdog.timeoutMs,
      debug: options.debug ?? false,
      logger: this.#logger,
      onDemand: (appId, instanceId) => this.#onDemand(appId, instanceId),
      caps: () => (this.policy.onNavigateRequest ? [CAPS.navigateHost] : []),
    });
    this.apps = this.#makeApps();
    this.#offs.push(this.#registry.subscribe((e) => this.#registryEvent(e)));
    const offLoad = this.#runtime.onLoadError?.((id, e) => this.#instances.get(id)?.fail(e));
    if (offLoad) this.#offs.push(offLoad);
    const offLoader = this.#runtime.onLoaderReady?.((id, navigate) => this.#instances.get(id)?.loaderReady(navigate));
    if (offLoader) this.#offs.push(offLoader);
    this.#exposeBuiltins();
  }

  get instances(): ReadonlyMap<InstanceId, AppInstance> {
    return this.#instances;
  }

  /** Route bindings: host paths and query parameters bound to instances (docs/design/07). */
  readonly bindings: HostBindings = {
    bind: (instance, opts) => this.#bind(instance, opts),
    get: (key) => this.#bindings.get(key),
    list: () => [...this.#bindings.values()],
  };

  /** The binding code, loaded on first use. */
  #bindModule(): Promise<BindModule> {
    return (this.#bindMod ??= import("./bind/load.js"));
  }

  async #bind(inst: AppInstance, opts: BindOptions): Promise<HostBinding> {
    const mod = await this.#bindModule();
    return this.#bindNow(mod, inst, opts);
  }

  #bindNow(mod: BindModule, inst: AppInstance, opts: BindOptions): HostBinding {
    this.#assertAlive();
    if (this.#instances.get(inst.id) !== inst || inst.state === "terminated") throw new GraftError("E_TARGET_UNAVAILABLE", "the instance is not running on this host");
    if (inst.mode === "tab") {
      throw new GraftError("E_UNSUPPORTED_OPERATION", "an app in a tab of its own cannot be bound", { detail: { reason: "tab" }, hint: "The tab has a URL of its own." });
    }
    this.#assertBindable(inst.appId);
    const key = mod.bindingKey(mod.resolveMapping(opts));
    const current = inst.binding as HostBinding | null;
    if (current?.key === key && current.options.adapter === opts.adapter) return current;
    const ctx = this.#bindingContext(mod);
    const binding = inst.attachBinding((bound) => new mod.HostBinding(ctx, bound, opts));
    this.#bindings.set(binding.key, binding);
    binding.onReleased(() => {
      if (this.#bindings.get(binding.key) === binding) this.#bindings.delete(binding.key);
    });
    return binding;
  }

  #assertBindable(appId: AppId): void {
    const app = this.#manifests.get(appId);
    if (app && (app.manifest as { routing?: { bindable?: boolean } }).routing?.bindable !== true) {
      throw new GraftError("E_UNSUPPORTED_OPERATION", appId + " does not support route binding", {
        detail: { reason: "not-bindable" },
        hint: 'The app\'s manifest must say "routing": { "bindable": true }.',
      });
    }
  }

  #bindingContext(mod: BindModule): BindingContext {
    if (this.#bindCtx) return this.#bindCtx;
    const env = this.#dom.bindEnv?.() ?? (typeof window === "undefined" ? null : mod.browserBindEnv(window));
    if (!env) throw new GraftError("E_UNSUPPORTED_OPERATION", "this host has no page history to bind to", { detail: { reason: "no-history" } });
    return (this.#bindCtx = {
      table: new mod.BindingTable(env),
      logger: this.#logger,
      defaultAdapter: () => (this.#historyAdapter ?? mod.historyAdapter)(),
      // Half the ready timeout: an app without the shim still has time to become ready, mirrored.
      shimTimeoutMs: this.policy.readyTimeoutMs / 2,
    });
  }

  // —— apps and instances ——

  mount(appId: AppId, container: unknown, opts: MountOptions = {}): AppInstance {
    return this.#open(appId, container, opts);
  }

  launch(appId: AppId, opts: LaunchOptions = {}): AppInstance {
    return this.#open(appId, null, opts);
  }

  /**
   * Run the app in a tab of its own, where the browser blocks the runtime origin's storage in frames
   * (docs/guide/runtime-unsupported.md). Call it synchronously from the user's click, or the browser blocks the
   * tab. Only for apps policy.tabMode allows: an app in a tab is not sandboxed and can navigate the host page.
   */
  openTab(appId: AppId, opts: TabOptions = {}): AppInstance {
    this.#assertAlive();
    const mode = this.policy.tabMode;
    if (mode !== "all" && !(Array.isArray(mode) && mode.includes(appId))) {
      throw new GraftError("E_ACCESS_DENIED", appId + " may not open in a tab of its own", {
        hint: 'Allow it with createHost({ policy: { tabMode: ["' + appId + '"] } }) (or "all"). An app in a tab is not sandboxed: it can navigate the host page away.',
      });
    }
    if (!this.#dom.openTab) throw new GraftError("E_RUNTIME_UNSUPPORTED", "this host cannot open tabs", { detail: { reason: "no-tabs" } });
    const existing = (opts.instanceId ? this.#instances.get(opts.instanceId) : undefined) ?? this.#singleRunning(appId);
    if (existing) {
      if (existing.appId !== appId) throw new GraftError("E_EXISTS", "instance " + existing.id + " belongs to " + existing.appId);
      if (existing.mode !== "tab") throw new GraftError("E_EXISTS", "instance " + existing.id + " runs in a frame", { hint: "Terminate it first." });
      existing.focus();
      return existing;
    }
    const tab = this.#dom.openTab(opts.guard ? { guard: true } : {});
    if (!tab) {
      throw new GraftError("E_RUNTIME_UNSUPPORTED", "the browser blocked the app's tab", {
        detail: { reason: "popup-blocked" },
        hint: "Call host.openTab synchronously in a click handler, before any await.",
      });
    }
    return this.#create(appId, null, { ...opts, tab });
  }

  /** The running instance of an app whose manifest allows a single one, unless policy.singleInstance rejects a second. */
  #singleRunning(appId: AppId): AppInstance | undefined {
    const app = this.#manifests.get(appId);
    if (app?.manifest.instances?.multiple !== false) return undefined;
    const running = [...this.#instances.values()].find((i) => i.appId === appId && i.state !== "terminated");
    if (running && this.policy.singleInstance === "reject") {
      throw new GraftError("E_SINGLE_INSTANCE", appId + " allows a single instance", {
        hint: "Use host.instances to find the running instance, or set policy.singleInstance to \"reuse\".",
      });
    }
    return running;
  }

  /**
   * Can apps run in frames here? Loads a hidden probe frame on the runtime origin once per page, before the user
   * opens an app, so that the host can offer a tab instead (docs/guide/runtime-unsupported.md).
   */
  checkRuntime(): Promise<RuntimeCheck> {
    this.#assertAlive();
    return (this.#check ??= this.#runtime.check ? this.#runtime.check() : Promise.resolve({ frame: "ok" }));
  }

  #open(appId: AppId, container: unknown | null, opts: MountOptions): AppInstance {
    this.#assertAlive();
    if (opts.bind && opts.route !== undefined) throw new TypeError("mount: a bound instance's route comes from the host URL; leave route out");
    if (opts.bind && opts.history === "isolated") throw new TypeError('mount: bind and history: "isolated" exclude each other');
    const before = new Set(this.#instances.keys());
    const inst = this.#openOrCreate(appId, container, opts);
    const bind = opts.bind;
    if (bind || (opts.history === "isolated" && !inst.historyMode)) {
      const pending = this.#bindModule().then((mod) => {
        if (bind) return void this.#bindNow(mod, inst, bind);
        this.#assertBindable(appId);
        const env = this.#bindingContext(mod).table.env;
        inst.attachIsolated((bound) => new mod.IsolatedHistory(bound, env, () => inst.route));
      });
      // A new instance waits for it before it makes its frame, and does not run unbound when it fails: it crashes.
      if (!before.has(inst.id)) inst.awaitHistory(pending);
      else pending.catch((e) => this.#logger.warn("graft: binding " + inst.id + " failed", e));
    }
    return inst;
  }

  #openOrCreate(appId: AppId, container: unknown | null, opts: MountOptions): AppInstance {
    if (opts.instanceId) {
      const existing = this.#instances.get(opts.instanceId);
      if (existing && existing.state !== "terminated") {
        if (existing.appId !== appId) throw new GraftError("E_EXISTS", "instance " + opts.instanceId + " belongs to " + existing.appId);
        void existing.resume(container ?? undefined);
        return existing;
      }
    }
    const running = this.#singleRunning(appId);
    if (running) {
      if (running.mode === "tab") running.focus();
      else if (container !== null && container !== running.container) void running.moveTo(container);
      else void running.resume();
      return running;
    }
    return this.#create(appId, container, opts);
  }

  #create(appId: AppId, container: unknown | null, opts: MountOptions & { tab?: TabLike }): AppInstance {
    const autoHeight = autoHeightOf(opts.autoHeight);
    const inst = new AppInstance(
      {
        router: this.#router,
        runtime: this.#runtime,
        dom: this.#dom,
        policy: this.policy,
        logger: this.#logger,
        getApp: (id) => this.#getApp(id),
        context: (i) => this.#instanceContext(i),
        stateChanged: (i, s, p) => this.#stateChanged(i, s, p),
        responsiveChanged: (i, unresponsive, r, terminated) =>
          unresponsive ? this.#emitLifecycle("unresponsive", { instance: i, ...r, terminated }) : this.#emitLifecycle("responsive", { instance: i, ...r }),
      },
      {
        id: opts.instanceId ?? newInstanceId(),
        appId,
        ...(opts.version !== undefined ? { version: opts.version } : {}),
        ...(opts.route !== undefined ? { route: opts.route } : {}),
        ...(opts.params !== undefined ? { params: opts.params } : {}),
        ...(opts.keepAlive !== undefined ? { keepAlive: opts.keepAlive } : {}),
        ...(opts.frame !== undefined ? { frame: opts.frame } : {}),
        ...(autoHeight ? { autoHeight } : {}),
        ...(opts.tab ? { tab: opts.tab } : {}),
      },
    );
    this.#instances.set(inst.id, inst);
    opts.signal?.addEventListener("abort", () => void inst.terminate("aborted"));
    if (opts.prefetchOnly) {
      void this.#prefetch(inst, container);
    } else {
      void inst.start(container);
      this.#enforceLimit(inst);
    }
    return inst;
  }

  async #prefetch(inst: AppInstance, container: unknown | null): Promise<void> {
    // The instance waits, without a frame, where resume() will start it.
    inst.park(container);
    try {
      await this.#runtime.prewarm(await this.#getApp(inst.appId));
    } catch (e) {
      this.#logger.warn("graft: prefetch of " + inst.appId + " failed", e);
    }
  }

  /** Push packages and activate service workers ahead of use (docs/design/01 §11). Default: apps of recent instances. */
  async prewarm(appIds?: AppId[]): Promise<void> {
    const ids = appIds ?? [...new Set([...this.#instances.values()].sort((a, b) => b.lastActive - a.lastActive).map((i) => i.appId))].slice(0, 3);
    await Promise.all(
      ids.map(async (id) => {
        try {
          await this.#runtime.prewarm(await this.#getApp(id));
        } catch (e) {
          this.#logger.warn("graft: prewarm of " + id + " failed", e);
        }
      }),
    );
  }

  async #getApp(appId: AppId): Promise<InstalledApp> {
    const app = (await this.#registry.get(appId)) ?? undefined;
    if (!app) {
      throw new GraftError("E_NOT_FOUND_APP", appId + " is not installed", { hint: "Install it with host.apps.install(source) first." });
    }
    this.#manifests.set(appId, app);
    return app;
  }

  #stateChanged(inst: AppInstance, state: InstanceState, prev: InstanceState): void {
    if (state === "terminated") this.#instances.delete(inst.id);
    this.#emitLifecycle("instance", { instance: inst, state, prev });
  }

  /** Hibernate least recently used background instances above maxLiveInstances (docs/design/04 §SDK.8.4). */
  #enforceLimit(keep?: AppInstance): void {
    // A tab costs the host page nothing, and cannot hibernate.
    const live = [...this.#instances.values()].filter((i) => i.live && i.mode === "frame");
    let excess = live.length - this.policy.maxLiveInstances;
    if (excess <= 0) return;
    const candidates = live
      .filter((i) => i !== keep && !i.keepAlive)
      .filter((i) => !i.frame || !this.#dom.isVisible(i.frame))
      .sort((a, b) => a.lastActive - b.lastActive);
    for (const inst of candidates) {
      if (excess-- <= 0) break;
      void inst.hibernate();
    }
    if (excess > 0) this.#logger.warn("graft: " + live.length + " live instances exceed maxLiveInstances; the others are visible or keepAlive");
  }

  /** Start or wake a provider for a call or a wakeOn event. */
  async #onDemand(appId: AppId, instanceId?: InstanceId): Promise<boolean> {
    if (instanceId) {
      const inst = this.#instances.get(instanceId);
      if (!inst || inst.appId !== appId || inst.state === "terminated") return false;
      if (inst.state === "hibernated") await inst.resume();
      if (inst.state === "crashed") return false;
      await inst.ready;
      return true;
    }
    const all = [...this.#instances.values()].filter((i) => i.appId === appId);
    const live = all.find((i) => i.live);
    if (live) {
      await live.ready;
      return true;
    }
    const sleeping = all.find((i) => i.state === "hibernated");
    if (sleeping) {
      await sleeping.resume();
      await sleeping.ready;
      return true;
    }
    if (!(await this.#mayStart(appId))) return false;
    const inst = this.launch(appId);
    await inst.ready;
    return true;
  }

  async #mayStart(appId: AppId): Promise<boolean> {
    if (this.policy.onDemand) return this.policy.onDemand(appId);
    const app = this.#manifests.get(appId) ?? (await this.#registry.get(appId));
    return app?.manifest.activation === "on-demand";
  }

  // —— host endpoint (docs/design/04 §SDK.3.5) ——

  expose(name: string, fn: MethodImpl, opts?: ExposeOptions): Unsubscribe;
  expose<C extends Contract>(contract: C, impl: ImplOf<C, "first">, opts: ExposeOptions & { context: "first" }): Unsubscribe;
  expose<C extends Contract>(contract: C, impl: ImplOf<C>, opts?: ExposeOptions & { context?: "last" }): Unsubscribe;
  expose(nameOrContract: string | Contract, fn: MethodImpl | Record<string, MethodImpl>, opts?: ExposeOptions): Unsubscribe {
    this.#assertAlive();
    if (typeof nameOrContract === "string") return this.#router.expose(nameOrContract, fn as MethodImpl, opts);
    const impl = fn as Record<string, MethodImpl>;
    const refs = nameOrContract.methods as Record<string, MethodRef>;
    const offs = Object.entries(refs).map(([key, ref]) => {
      const m = impl[key];
      if (typeof m !== "function") throw new TypeError("missing implementation of " + ref.name);
      const doc: ExposeOptions = {};
      if (ref.options.description !== undefined) doc.description = ref.options.description;
      if (ref.options.jsonSchema !== undefined) doc.schema = ref.options.jsonSchema;
      if (ref.options.interactive) doc.interactive = true;
      return this.#router.expose(ref.name, checkedImpl(ref, m, opts?.context), { ...doc, ...opts, context: "last" });
    });
    return () => offs.forEach((off) => off());
  }

  call(target: Target, method: string, ...args: unknown[]): Promise<unknown> {
    return this.#call(target, method, args, {});
  }

  // —— capability description (docs/design/04 §SDK.5.4, §SDK.7.2) ——

  /** Contracts published here appear, with their TypeScript source, in capability descriptions. */
  readonly contracts = {
    publish: (contract: Contract, opts: { source?: string } = {}): Unsubscribe => this.#router.publishContract(contract, opts),
  };

  /** What the host (or, with forApp, that app) may call and subscribe to. Apps get theirs from graft.describe. */
  describe(opts: { forApp?: AppId } = {}): CapabilityDescription {
    this.#assertAlive();
    const d = this.#router.describe(opts.forApp ? { kind: "app", appId: opts.forApp, instanceId: "" } : undefined);
    return this.#context.name ? { ...d, host: { ...d.host, name: this.#context.name } } : d;
  }

  /** The same as Markdown for a prompt: an AI assistant building or using an app gets the host's capabilities. */
  describeForAI(opts: { forApp?: AppId } = {}): string {
    return describeToMarkdown(this.describe(opts));
  }

  with(opts: CallOptions): { call(target: Target, method: string, ...args: unknown[]): Promise<unknown>; remote<C>(target: Target, contract?: C): Remote<C> } {
    return {
      call: (target, method, ...args) => this.#call(target, method, args, opts),
      remote: <C>(target: Target, contract?: C) => makeRemote<C>((m, a, o) => this.#call(target, m, a, { ...opts, ...o }), contract),
    };
  }

  remote<C>(target: Target, contract?: C): Remote<C> {
    return makeRemote<C>((m, a, o) => this.#call(target, m, a, o), contract);
  }

  #call(target: Target, method: string, args: unknown[], opts: CallOptions): Promise<unknown> {
    this.#assertAlive();
    if (typeof target === "object") this.#instances.get(target.instance)?.touch();
    return this.#router.call(target, method, args, opts);
  }

  emit(event: string, payload?: unknown, opts?: HostEmitOptions & { await?: false }): void;
  emit(event: string, payload: unknown, opts: HostEmitOptions & { await: true }): Promise<EmitResult>;
  emit(event: string, payload?: unknown, opts: HostEmitOptions = {}): Promise<EmitResult> | void {
    this.#assertAlive();
    const waking = this.#wakeFor(event, opts);
    if (waking.length === 0) return this.#router.emit(event, payload, opts);
    // wakeOn: start or wake the listed apps, then deliver (docs/design/04 §SDK.8.4).
    const delivered = Promise.allSettled(waking).then(() => this.#router.emit(event, payload, opts) as Promise<EmitResult> | undefined);
    if (opts.await) return delivered as Promise<EmitResult>;
    delivered.catch((e) => this.#logger.warn("graft: emit of " + event + " failed", e));
  }

  #wakeFor(event: string, opts: HostEmitOptions): Promise<unknown>[] {
    const out: Promise<unknown>[] = [];
    const wanted = (app: InstalledApp | undefined) => !!app?.manifest.wakeOn?.includes(event);
    const to = opts.to === undefined ? undefined : new Set(Array.isArray(opts.to) ? opts.to : [opts.to]);
    for (const inst of this.#instances.values()) {
      if (inst.state !== "hibernated" || !wanted(this.#manifests.get(inst.appId))) continue;
      if (to && !to.has(inst.id) && !to.has(inst.appId)) continue;
      out.push(inst.resume().then(() => inst.ready));
    }
    if (opts.to === undefined) {
      for (const app of this.#manifests.values()) {
        if (app.manifest.activation !== "on-demand" || !wanted(app)) continue;
        if ([...this.#instances.values()].some((i) => i.appId === app.appId && i.state !== "terminated")) continue;
        out.push(this.launch(app.appId).ready);
      }
    }
    return out;
  }

  /**
   * Declare a host event: who may subscribe (default every app), and whether it is awaited or
   * cancelable, which capability descriptions show (docs/design/02 §6.4).
   */
  declareEvent(name: string, opts: { allow?: "*" | "host" | string[]; await?: boolean; cancelable?: boolean; description?: string }): void {
    this.#assertAlive();
    this.#router.defineEvent(name, opts);
  }

  on(event: string, fn: EventHandler, opts?: OnOptions): Subscription {
    this.#assertAlive();
    return this.#router.on(event, fn, opts);
  }

  /**
   * Change what apps see as app.context (locale, theme, user, timeZone, ...); each instance gets a graft.context event.
   * user: null (or undefined) signs the user out of the context.
   */
  setContext(ctx: Partial<HostContext>): void {
    this.#context = { ...this.#context, ...hostContext(ctx) };
    for (const inst of this.#instances.values()) {
      inst.contextChanged();
      if (inst.state === "ready") this.#router.emit("graft.context", this.#instanceContext(inst), { to: inst.id });
    }
  }

  // —— lifecycle events, diagnostics ——

  onLifecycle<K extends keyof HostLifecycleEvents>(type: K, fn: (e: HostLifecycleEvents[K]) => void): Unsubscribe {
    let set = this.#listeners.get(type);
    if (!set) this.#listeners.set(type, (set = new Set()));
    set.add(fn);
    return () => set.delete(fn);
  }

  #emitLifecycle<K extends keyof HostLifecycleEvents>(type: K, e: HostLifecycleEvents[K]): void {
    for (const fn of this.#listeners.get(type) ?? []) {
      try {
        fn(e);
      } catch (err) {
        this.#logger.error("graft: lifecycle listener failed", err);
      }
    }
  }

  diagnostics(): HostDiagnostics {
    const stats = this.#router.stats();
    return {
      instances: [...this.#instances.values()].map((i) => {
        const d: InstanceDiagnostics = {
          id: i.id,
          appId: i.appId,
          version: i.version,
          state: i.state,
          unresponsive: i.unresponsive,
          keepAlive: i.keepAlive,
          lastActive: i.lastActive,
          timings: i.timings,
        };
        const per = stats.perInstance?.[i.id];
        if (per) {
          d.pendingCalls = per.pendingCalls;
          d.oldestPendingMs = per.oldestPendingMs;
        }
        return d;
      }),
      bindings: [
        ...[...this.#bindings.values()].map((b) => b.diagnostics()),
        ...[...this.#instances.values()].flatMap((i) => i.isolatedDiagnostics() ?? []),
      ],
      router: stats,
      policy: this.policy,
    };
  }

  /** What the router holds: methods, subscriptions, declared events and interest per instance (for tools). */
  inspect(): RouterInspection | undefined {
    return this.#router.inspect?.();
  }

  /** Every message through the router, summarized (no payloads), while fn is registered (for tools). */
  trace(fn: (e: TraceEntry) => void): Unsubscribe | undefined {
    return this.#router.tap?.(fn);
  }

  async dispose(): Promise<void> {
    if (this.#disposed) return;
    this.#disposed = true;
    await Promise.all([...this.#instances.values()].map((i) => i.terminate("host disposed")));
    for (const off of this.#offs) off();
    this.#router.dispose();
    this.#listeners.clear();
  }

  #assertAlive(): void {
    if (this.#disposed) throw new GraftError("E_TARGET_UNAVAILABLE", "the host was disposed");
  }

  // —— registry facade ——

  #makeApps(): AppRegistry {
    const r = this.#registry;
    return {
      install: (source, opts) => r.install(source, opts),
      validate: (source) => r.validate(source),
      has: (hash) => {
        if (!r.has) return Promise.reject(new GraftError("E_UNSUPPORTED_OPERATION", "this host's registry cannot look packages up by content hash"));
        return r.has(hash);
      },
      list: () => r.list(),
      get: (id) => r.get(id),
      versions: (id) => r.versions(id),
      setActiveVersion: (id, v) => r.setActiveVersion(id, v),
      publish: (draftId, opts) => r.publish(draftId, opts),
      uninstall: async (id, opts) => {
        await Promise.all([...this.#instances.values()].filter((i) => i.appId === id).map((i) => i.terminate("uninstalled")));
        await r.uninstall(id, opts);
      },
      export: (id, v) => r.export(id, v),
      grant: (id) => {
        if (!r.grant) return Promise.reject(new GraftError("E_UNSUPPORTED_OPERATION", "this host's registry keeps no grants"));
        return r.grant(id);
      },
      setGrant: async (id, grant, opts = {}) => {
        if (!r.setGrant) throw new GraftError("E_UNSUPPORTED_OPERATION", "this host's registry keeps no grants");
        const reload = opts.reload ?? "next-launch";
        if (reload !== "running" && reload !== "next-launch") throw new TypeError('setGrant: reload must be "running" or "next-launch"');
        await r.setGrant(id, grant);
        if (reload === "running") await Promise.all([...this.#instances.values()].filter((i) => i.appId === id && i.live).map((i) => i.reload()));
      },
    };
  }

  #registryEvent(e: RegistryEvent): void {
    switch (e.type) {
      case "installed":
        this.#manifests.set(e.app.appId, e.app);
        this.#emitLifecycle("installed", { app: e.app });
        break;
      case "updated":
        this.#manifests.set(e.app.appId, e.app);
        this.#emitLifecycle("updated", { app: e.app, previousVersion: e.previousVersion });
        void this.#notifyUpdate(e.app);
        break;
      case "uninstalled":
        this.#manifests.delete(e.appId);
        this.#emitLifecycle("uninstalled", { appId: e.appId });
        break;
    }
  }

  /** Running instances learn of a new version; the manifest's update mode says what follows (docs/design/01 §8.1). */
  async #notifyUpdate(app: InstalledApp): Promise<void> {
    const mode = app.manifest.update ?? "prompt";
    if (mode === "next-launch") return;
    for (const inst of [...this.#instances.values()]) {
      if (inst.appId !== app.appId || inst.state !== "ready" || inst.version === app.activeVersion) continue;
      try {
        const r = await this.#router.emit(
          "graft.lifecycle.update",
          { version: app.activeVersion },
          { await: true, cancelable: true, to: inst.id, timeoutMs: this.policy.suspendTimeoutMs },
        );
        if (mode === "reload" && !(r && r.cancelled)) await inst.reload({ version: app.activeVersion });
      } catch (err) {
        this.#logger.warn("graft: update notice to " + inst.id + " failed", err);
      }
    }
  }

  // —— built-in methods the app SDK calls (graft.app.*) ——

  #exposeBuiltins(): void {
    const own = (ctx: CallContext): AppInstance => {
      const c = ctx.caller;
      const inst = c.kind === "app" ? this.#instances.get(c.instanceId) : undefined;
      if (!inst) throw new GraftError("E_TARGET_UNAVAILABLE", "the caller is not an instance of this host");
      return inst;
    };
    const lastCtx = (args: unknown[]): CallContext => args[args.length - 1] as CallContext;
    const builtins: Record<string, (...args: any[]) => unknown> = {
      "graft.app.route": (route: unknown, ctx: CallContext) => {
        if (typeof route === "string") own(ctx).reportRoute(route);
      },
      "graft.app.title": (title: unknown, ctx: CallContext) => {
        if (typeof title === "string") own(ctx).reportTitle(title.slice(0, 500));
      },
      "graft.app.size": (height: unknown, ctx: CallContext) => {
        if (typeof height === "number") own(ctx).reportSize(height);
      },
      "graft.app.diag": (entries: unknown, ctx: CallContext) => {
        const inst = own(ctx);
        if (!Array.isArray(entries)) return;
        for (const e of entries.slice(0, 20) as DiagEntry[]) {
          if (e && typeof e.message === "string") inst.reportDiag({ ...e, message: e.message.slice(0, 4096) });
        }
      },
      "graft.app.exit": (...a) => {
        void own(lastCtx(a)).terminate("exited");
      },
    };
    for (const [name, fn] of Object.entries(builtins)) this.#offs.push(this.#router.expose(name, fn, { allow: "*" }));
    // app.navigateHost: the host decides, and may ask the user first.
    const navigate = async (ctx: CallContext, to: unknown, o: unknown): Promise<void> => {
      own(ctx);
      const decide = this.policy.onNavigateRequest;
      if (!decide) {
        throw new GraftError("E_UNSUPPORTED_OPERATION", "this host does not navigate for apps", { hint: "The host sets createHost({ policy: { onNavigateRequest } })." });
      }
      const answer: unknown = await decide(this.#navigateRequest(to, o), ctx.caller);
      if (answer === true) return;
      if (answer !== false) this.#logger.error(`graft: policy.onNavigateRequest returned ${answer === null ? "null" : typeof answer} instead of a boolean; refusing`);
      throw new GraftError("E_ACCESS_DENIED", "the host did not navigate");
    };
    this.#offs.push(this.#router.expose("graft.app.navigate", navigate, { allow: "*", interactive: true, context: "first" }));
  }

  /** What an app's navigateHost(to, opts) asks for, checked. */
  #navigateRequest(to: unknown, o: unknown): NavigateRequest {
    const opts = (o && typeof o === "object" ? o : {}) as { newTab?: unknown; replace?: unknown };
    const path = (v: unknown): v is string => typeof v === "string" && v.length <= 4096 && /^\/(?![/\\])[^\0-\x1f\\]*$/.test(v);
    const req = { newTab: opts.newTab === true, replace: opts.replace === true };
    if (path(to)) return { to, hostUrl: to, ...req };
    const t = to as { app?: unknown; route?: unknown } | null;
    const route = t?.route ?? "/";
    if (t && typeof t === "object" && typeof t.app === "string" && path(route)) {
      const binding = [...this.#bindings.values()].find((b) => b.appId === t.app);
      return { to: { app: t.app, route }, hostUrl: binding?.hostUrlFor(route) ?? null, ...req };
    }
    throw new GraftError("E_SERIALIZE", 'navigateHost: to must be a host path ("/…") or { app, route }');
  }

  /** app.context (docs/design/04 §SDK.4.1), sent in the welcome of each document. */
  #instanceContext(inst: AppInstance): Record<string, unknown> {
    const mode = inst.historyMode;
    return {
      appId: inst.appId,
      instanceId: inst.id,
      version: inst.version,
      params: inst.params,
      route: inst.route,
      binding: mode ? { mode } : null,
      ...this.#publicContext(),
    };
  }

  #publicContext() {
    return {
      host: { name: this.#context.name ?? "", sdkVersion: VERSION },
      ...(this.#context.locale ? { locale: this.#context.locale } : {}),
      ...(this.#context.theme ? { theme: this.#context.theme } : {}),
      ...(this.#context.user ? { user: this.#context.user } : {}),
      ...(this.#context.timeZone ? { timeZone: this.#context.timeZone } : {}),
    };
  }
}

/** Assemble a host from its parts (createHost does this with the real ones). */
export async function createHostWith(options: CreateHostOptions, parts: HostComponents): Promise<GraftHost> {
  const installed = await parts.registry.list();
  const host = new GraftHost(options, parts, installed);
  if (options.debug) (globalThis as { __GRAFT__?: GraftHost }).__GRAFT__ = host;
  return host;
}

export type { EmitOptions, InstanceState };
