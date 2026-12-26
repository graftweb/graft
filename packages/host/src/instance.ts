import {
  GraftError,
  type AppId,
  type CallOptions,
  type ChannelEvent,
  type DiagEntry,
  type Dom,
  type EmitOptions,
  type EmitResult,
  type EventHandler,
  type FrameLike,
  type FramePlan,
  type InstalledApp,
  type InstanceId,
  type JsonValue,
  type LoadEvents,
  type Logger,
  type Router,
  type Runtime,
  type Subscription,
  type TabLike,
  type Unsubscribe,
} from "./deps.js";
import type { ResolvedPolicy } from "./policy.js";
import { makeRemote, type Remote } from "./remote.js";

/** docs/design/04 §SDK.3.4 */
export type InstanceState = "loading" | "booting" | "ready" | "hibernated" | "crashed" | "terminated";

export interface FrameAttributes {
  className?: string;
  style?: Record<string, string>;
  title?: string;
}

export interface InstanceTimings {
  /** Milliseconds from the start of the current boot. */
  frameCreated?: number;
  loaderConnected?: number;
  appConnected?: number;
  appReady?: number;
}

export interface AppRuntimeError extends DiagEntry {
  instanceId: InstanceId;
}

/** The watchdog's report (policy.watchdog): how long the app's document had sent nothing. */
export interface WatchdogReport {
  silentMs: number;
}

/** The instance's own events (instance.on), besides app events. */
export interface LocalEvents {
  state: (state: InstanceState, prev: InstanceState) => void;
  error: (e: AppRuntimeError) => void;
  navigate: (route: string) => void;
  title: (title: string) => void;
  /** The app's document left a ping unanswered for policy.watchdog.timeoutMs. */
  unresponsive: (e: WatchdogReport) => void;
  /** An unresponsive document answers again. */
  responsive: (e: WatchdogReport) => void;
}
type LocalName = keyof LocalEvents;
const LOCAL = new Set<string>(["state", "error", "navigate", "title", "unresponsive", "responsive"]);

/** What an instance needs from its host. */
export interface InstanceEnv {
  router: Router;
  runtime: Runtime;
  dom: Dom;
  policy: ResolvedPolicy;
  logger: Logger;
  getApp(appId: AppId): Promise<InstalledApp>;
  /** What the app sees as app.context, read at each welcome. */
  context(inst: AppInstance): Record<string, unknown>;
  stateChanged(inst: AppInstance, state: InstanceState, prev: InstanceState): void;
  /** The watchdog's verdict changed; terminated: the policy terminates it now. */
  responsiveChanged(inst: AppInstance, unresponsive: boolean, report: WatchdogReport, terminated: boolean): void;
}

export interface InstanceInit {
  id: InstanceId;
  appId: AppId;
  version?: string;
  route?: string;
  params?: Record<string, JsonValue>;
  keepAlive?: boolean;
  frame?: FrameAttributes;
  /** Tab mode (host.openTab): the app runs in this tab instead of a frame. */
  tab?: TabLike;
}

const TAB_POLL_MS = 1_000;
/**
 * A frame whose document has not said hello after this share of readyTimeoutMs is loaded again, once per boot. While a
 * deployment of the runtime origin spreads, its page and the script it names can come from different versions.
 */
const HELLO_RETRY_SHARE = 1 / 3;

function hasLoadEvents(frame: FrameLike): frame is FrameLike & LoadEvents {
  return typeof (frame as Partial<LoadEvents>).addEventListener === "function";
}

class Deferred {
  promise: Promise<void>;
  resolve!: () => void;
  reject!: (e: unknown) => void;
  settled = false;
  constructor() {
    this.promise = new Promise<void>((res, rej) => {
      this.resolve = () => {
        this.settled = true;
        res();
      };
      this.reject = (e) => {
        this.settled = true;
        rej(e);
      };
    });
    // A rejected boot must not surface as an unhandled rejection when nobody awaited it.
    this.promise.catch(() => {});
  }
}

export class AppInstance {
  readonly id: InstanceId;
  readonly appId: AppId;
  keepAlive: boolean;
  /** Launch parameters, read by the app as app.context.params. */
  params: Record<string, JsonValue>;
  route: string;
  title = "";
  /** Last time the host saw this instance used (mount, resume, call, event); drives LRU hibernation. */
  lastActive: number;

  #env: InstanceEnv;
  #state: InstanceState = "loading";
  #version: string;
  #pinnedVersion: string | undefined;
  #frame: FrameLike | null = null;
  #container: unknown | null = null;
  #attrs: FrameAttributes;
  #boot = new Deferred();
  #waiters = new Set<{ resolve: () => void; reject: (e: unknown) => void }>();
  #readyTimer: ReturnType<typeof setTimeout> | undefined;
  #helloTimer: ReturnType<typeof setTimeout> | undefined;
  #offChannel: Unsubscribe | undefined;
  #snapshot: JsonValue | undefined;
  #bootStart = 0;
  #timings: InstanceTimings = {};
  #listeners = new Map<LocalName, Set<(...args: any[]) => void>>();
  #generation = 0;
  #unresponsive = false;
  #attached = false;
  #tab: TabLike | null;
  #tabPoll: ReturnType<typeof setInterval> | undefined;

  /** @internal host.mount() and host.launch() make instances. */
  constructor(env: InstanceEnv, init: InstanceInit) {
    this.#env = env;
    this.id = init.id;
    this.appId = init.appId;
    this.#pinnedVersion = init.version;
    this.#version = init.version ?? "";
    this.route = init.route ?? "/";
    this.params = init.params ?? {};
    this.keepAlive = init.keepAlive ?? false;
    this.#attrs = init.frame ?? {};
    this.#tab = init.tab ?? null;
    this.lastActive = env.dom.now();
  }

  /** "tab": the app runs in a tab of its own (host.openTab), without a frame; it cannot hibernate or move. */
  get mode(): "frame" | "tab" {
    return this.#tab ? "tab" : "frame";
  }

  get state(): InstanceState {
    return this.#state;
  }
  get version(): string {
    return this.#version;
  }
  get frame(): FrameLike | null {
    return this.#frame;
  }
  get container(): unknown | null {
    return this.#container;
  }
  /** Resolves when the current boot reaches ready; rejects if it crashes or the instance ends first. */
  get ready(): Promise<void> {
    return this.#boot.promise;
  }
  get timings(): InstanceTimings {
    return { ...this.#timings };
  }
  /** The watchdog found the app's document stuck, and it has not answered since (policy.watchdog). */
  get unresponsive(): boolean {
    return this.#unresponsive;
  }
  get live(): boolean {
    return this.#state === "loading" || this.#state === "booting" || this.#state === "ready";
  }

  // —— calls and events to the app ——

  async call(method: string, ...args: unknown[]): Promise<unknown> {
    return this.#call(method, args, {});
  }

  /** Same calls with options: inst.with({ timeoutMs }).call("x.y", 1) (appendix §1). */
  with(opts: CallOptions): { call(method: string, ...args: unknown[]): Promise<unknown>; remote<C>(contract?: C): Remote<C> } {
    return {
      call: (method, ...args) => this.#call(method, args, opts),
      remote: <C>(contract?: C) => makeRemote<C>((m, a, o) => this.#call(m, a, { ...opts, ...o }), contract),
    };
  }

  remote<C>(contract?: C): Remote<C> {
    return makeRemote<C>((m, a, o) => this.#call(m, a, o), contract);
  }

  async #call(method: string, args: unknown[], opts: CallOptions): Promise<unknown> {
    this.touch();
    const timeoutMs = opts.timeoutMs ?? this.#env.policy.callTimeoutMs;
    const started = this.#env.dom.now();
    await this.#whenReady(timeoutMs, opts.signal);
    const left = Math.max(1, timeoutMs - (this.#env.dom.now() - started));
    return this.#env.router.call({ app: this.appId, instance: this.id }, method, args, { ...opts, timeoutMs: left });
  }

  async emit(event: string, payload?: unknown, opts: EmitOptions = {}): Promise<EmitResult | void> {
    this.touch();
    await this.#whenReady(opts.timeoutMs ?? this.#env.policy.callTimeoutMs);
    return this.#env.router.emit(event, payload, { ...opts, to: this.id });
  }

  on<K extends LocalName>(type: K, fn: LocalEvents[K]): Unsubscribe;
  on(event: string, fn: EventHandler): Subscription;
  on(type: string, fn: (...args: any[]) => unknown): Unsubscribe | Subscription {
    if (LOCAL.has(type)) {
      const name = type as LocalName;
      let set = this.#listeners.get(name);
      if (!set) this.#listeners.set(name, (set = new Set()));
      set.add(fn);
      return () => set.delete(fn);
    }
    // An app event, only from this instance.
    return this.#env.router.on(
      type,
      (payload, ev) => {
        if (ev.source.kind === "app" && ev.source.instanceId === this.id) return fn(payload, ev);
        return undefined;
      },
      { from: this.appId },
    );
  }

  #fire<K extends LocalName>(type: K, ...args: Parameters<LocalEvents[K]>): void {
    for (const fn of this.#listeners.get(type) ?? []) {
      try {
        fn(...args);
      } catch (e) {
        this.#env.logger.error("graft: instance listener failed", e);
      }
    }
  }

  // —— lifecycle ——

  /** Create the frame and load the app; container null = the host's hidden container. */
  async start(container: unknown | null): Promise<void> {
    if (this.#state === "terminated") throw new GraftError("E_TARGET_UNAVAILABLE", "the instance was terminated");
    const gen = ++this.#generation;
    this.#container = container;
    if (this.#boot.settled) this.#boot = new Deferred();
    this.#timings = {};
    this.#bootStart = this.#env.dom.now();
    this.#setState("loading");
    this.touch();
    let app: InstalledApp;
    try {
      app = await this.#env.getApp(this.appId);
      if (gen !== this.#generation) return;
      this.#version = this.#pinnedVersion ?? app.activeVersion;
      if (this.#tab) {
        await this.#startTab(this.#tab, app, gen);
        return;
      }
      const plan = await this.#env.runtime.plan(app, { instanceId: this.id, version: this.#version, route: this.route });
      if (gen !== this.#generation) return;
      this.#mountFrame(plan, app.name, container);
      this.#armReadyTimer();
      clearTimeout(this.#helloTimer);
      this.#helloTimer = setTimeout(() => {
        if (gen !== this.#generation || this.#state !== "loading" || this.#timings.loaderConnected !== undefined || this.#timings.appConnected !== undefined) return;
        this.#env.logger.warn("graft: instance " + this.id + " heard nothing from its frame; loading it again");
        this.#unmountFrame("retry");
        this.#mountFrame(plan, app.name, container);
      }, this.#env.policy.readyTimeoutMs * HELLO_RETRY_SHARE);
    } catch (e) {
      if (gen === this.#generation) this.#crash(e instanceof GraftError ? e : new GraftError("E_RUNTIME_UNREACHABLE", String(e), { cause: e }));
    }
  }

  #mountFrame(plan: FramePlan, name: string, container: unknown | null): void {
    const frame = this.#env.dom.createFrame(plan, { ...this.#attrs, title: this.#attrs.title ?? name });
    this.#frame = frame;
    this.#offChannel = this.#env.router.onChannel(this.id, (ev) => this.#channel(ev));
    // An iframe has a contentWindow only once it is in the document; its hello comes later, in another task.
    this.#env.dom.place(frame, container);
    this.#env.router.attach({
      instanceId: this.id,
      appId: this.appId,
      version: this.#version,
      window: frame.contentWindow,
      origin: plan.origin,
      ...(hasLoadEvents(frame) ? { frame } : {}),
      context: () => this.#env.context(this),
    });
    this.#attached = true;
    this.#mark("frameCreated");
  }

  #unmountFrame(reason: string): void {
    this.#offChannel?.();
    this.#offChannel = undefined;
    if (this.#attached) {
      this.#attached = false;
      this.#env.router.detach(this.id, reason);
    }
    if (this.#frame) {
      this.#env.dom.remove(this.#frame);
      this.#frame = null;
    }
  }

  /** Tab mode: navigate the tab host.openTab opened to the runtime origin; no load events, only hello and bye. */
  async #startTab(tab: TabLike, app: InstalledApp, gen: number): Promise<void> {
    if (tab.closed) {
      void this.terminate("closed");
      return;
    }
    if (await this.#env.dom.openerBlocked?.()) {
      tab.close();
      throw new GraftError("E_RUNTIME_UNSUPPORTED", "the host page's Cross-Origin-Opener-Policy cuts its tabs off, so the app cannot reach it", {
        detail: { reason: "opener-blocked" },
        hint: "Serve the host page with Cross-Origin-Opener-Policy: same-origin-allow-popups (or none) to use host.openTab.",
      });
    }
    if (gen !== this.#generation) return;
    const plan = await this.#env.runtime.plan(app, { instanceId: this.id, version: this.#version, route: this.route });
    if (gen !== this.#generation) return;
    this.#offChannel = this.#env.router.onChannel(this.id, (ev) => this.#channel(ev));
    tab.navigate(plan.src);
    this.#env.router.attach({ instanceId: this.id, appId: this.appId, version: this.#version, window: tab.window, origin: plan.origin, context: () => this.#env.context(this) });
    this.#attached = true;
    this.#tabPoll ??= setInterval(() => {
      if (tab.closed) void this.terminate("closed");
    }, TAB_POLL_MS);
    this.#mark("frameCreated");
    this.#armReadyTimer();
  }

  /** The runtime could not load the app (its loader's report): the boot ends now, not at readyTimeoutMs. */
  fail(err: GraftError): void {
    this.#crash(err);
  }

  /** Bring the app to the user: its tab (tab mode) or its frame. */
  focus(): void {
    if (this.#tab) this.#tab.focus();
    else (this.#frame as { focus?: () => void } | null)?.focus?.();
  }

  #noTab(op: string): void {
    if (this.#tab) {
      throw new GraftError("E_UNSUPPORTED_OPERATION", "an app in a tab of its own cannot " + op, {
        hint: "Check instance.mode; terminate() ends a tab instance and closes its tab.",
      });
    }
  }

  #armReadyTimer(): void {
    clearTimeout(this.#readyTimer);
    this.#readyTimer = setTimeout(() => {
      this.#crash(
        new GraftError("E_CRASHED", "the app did not become ready in " + this.#env.policy.readyTimeoutMs + " ms", {
          hint: "Call app.ready() after connect() once the app has registered its methods and events.",
        }),
      );
    }, this.#env.policy.readyTimeoutMs);
  }

  #channel(ev: ChannelEvent): void {
    switch (ev.type) {
      case "connected":
        if (ev.role === "loader") {
          this.#mark("loaderConnected");
        } else {
          this.#mark("appConnected");
          if (this.#state === "loading" || this.#state === "ready") {
            // A new document (first load, or a full-page navigation of a ready app).
            if (this.#state === "ready") this.#armReadyTimer();
            this.#setState("booting");
          }
        }
        break;
      case "disconnected":
        // A document went away; a navigation brings a new one with a new hello. If none comes, the ready timer fires.
        if (this.#state === "ready") {
          this.#setState("booting");
          this.#armReadyTimer();
        }
        break;
      case "unresponsive":
        this.#watchdog(true, ev.silentMs ?? 0);
        break;
      case "responsive":
        this.#watchdog(false, ev.silentMs ?? 0);
        break;
      case "ready":
        this.markReady();
        break;
      case "diag":
        for (const entry of ev.items) this.reportDiag(entry);
        break;
    }
  }

  /** The app called app.ready(). */
  markReady(): void {
    if (this.#state !== "booting" && this.#state !== "loading") return;
    clearTimeout(this.#readyTimer);
    this.#mark("appReady");
    this.#setState("ready");
    this.#boot.resolve();
    for (const w of this.#waiters) w.resolve();
    this.#waiters.clear();
    if (this.#snapshot !== undefined) {
      const snapshot = this.#snapshot;
      this.#snapshot = undefined;
      this.#env.router.emit("graft.lifecycle.resume", { snapshot }, { to: this.id });
    }
  }

  reportRoute(route: string): void {
    if (route === this.route) return;
    this.route = route;
    this.#fire("navigate", route);
  }
  reportTitle(title: string): void {
    this.title = title;
    this.#fire("title", title);
  }
  reportDiag(entry: DiagEntry): void {
    this.#fire("error", { ...entry, instanceId: this.id });
  }

  /** Ask the app to change route; an app that does not handle it is reloaded at that route. */
  async navigate(route: string): Promise<void> {
    if (this.#state === "ready") {
      try {
        const r = await this.#env.router.emit("graft.lifecycle.navigate", { route }, { await: true, to: this.id, timeoutMs: 3_000 });
        if (r && (r.payload as { handled?: boolean } | undefined)?.handled) {
          this.reportRoute(route);
          return;
        }
      } catch {
        // not handled: reload below
      }
    }
    this.route = route;
    if (this.live) await this.reload();
  }

  /** Reload in place (same instance id); optionally switch version. */
  async reload(opts: { version?: string } = {}): Promise<void> {
    if (opts.version !== undefined) this.#pinnedVersion = opts.version;
    this.#teardown("reload");
    await this.start(this.#container);
  }

  /** Save a snapshot through the app's onSuspend hook, then remove the frame (docs/design/04 §SDK.8.4). */
  async hibernate(): Promise<void> {
    this.#noTab("hibernate");
    if (!this.live) return;
    if (this.#state === "ready") {
      try {
        const r = await this.#env.router.emit("graft.lifecycle.suspend", {}, {
          await: true,
          to: this.id,
          timeoutMs: this.#env.policy.suspendTimeoutMs,
        });
        const snap = r ? (r.payload as { snapshot?: JsonValue } | undefined)?.snapshot : undefined;
        if (snap !== undefined) this.#snapshot = snap;
      } catch (e) {
        this.#env.logger.warn("graft: suspend of " + this.id + " failed; hibernating without a snapshot", e);
      }
    }
    if (!this.live) return;
    this.#teardown("hibernate");
    this.#setState("hibernated");
  }

  async resume(container?: unknown): Promise<void> {
    if (this.#state === "terminated") throw new GraftError("E_TARGET_UNAVAILABLE", "the instance was terminated");
    if (this.live) {
      if (container !== undefined && container !== this.#container) await this.moveTo(container);
      return;
    }
    await this.start(container === undefined ? this.#container : container);
  }

  /** Moving an iframe in the DOM reloads it; keep state with moveBefore() when available, else hibernate and resume. */
  async moveTo(container: unknown): Promise<void> {
    this.#noTab("move");
    if (this.#frame && this.live && this.#env.dom.move(this.#frame, container)) {
      this.#container = container;
      return;
    }
    if (this.live) {
      await this.hibernate();
      await this.start(container);
      return;
    }
    this.#container = container;
  }

  async terminate(reason = "terminated"): Promise<void> {
    if (this.#state === "terminated") return;
    this.#generation++;
    this.#teardown(reason);
    clearInterval(this.#tabPoll);
    this.#tab?.close();
    this.#setState("terminated");
    const err = new GraftError("E_TARGET_UNAVAILABLE", "the instance was terminated: " + reason);
    if (!this.#boot.settled) this.#boot.reject(err);
    for (const w of this.#waiters) w.reject(err);
    this.#waiters.clear();
    this.#listeners.clear();
  }

  /** New launch parameters: the running app gets them as a graft.context event (app.context.params). */
  setParams(params: Record<string, JsonValue>): void {
    this.params = params;
    if (this.#state === "ready") this.#env.router.emit("graft.context", this.#env.context(this), { to: this.id });
  }

  /** A new instance that should not load yet (prefetchOnly): hibernated, without a frame, until resume(). */
  park(container: unknown | null): void {
    if (this.#frame || this.#state !== "loading") return;
    this.#container = container;
    this.#setState("hibernated");
  }

  touch(): void {
    this.lastActive = this.#env.dom.now();
  }

  // —— internals ——

  #whenReady(timeoutMs: number, signal?: AbortSignal): Promise<void> {
    if (this.#state === "ready") return Promise.resolve();
    if (this.#state === "terminated") return Promise.reject(new GraftError("E_TARGET_UNAVAILABLE", "the instance was terminated"));
    if (this.#state === "crashed") return Promise.reject(new GraftError("E_CRASHED", "the instance crashed"));
    if (this.#state === "hibernated") {
      // A call wakes a hibernated instance (docs/design/04 §SDK.3.4); it reloads where it was.
      void this.resume();
    }
    if (signal?.aborted) return Promise.reject(new GraftError("E_ABORTED", "aborted"));
    return new Promise<void>((resolve, reject) => {
      const done = () => {
        clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
      };
      const w = {
        resolve: () => {
          done();
          resolve();
        },
        reject: (e: unknown) => {
          done();
          reject(e);
        },
      };
      const onAbort = () => {
        this.#waiters.delete(w);
        w.reject(new GraftError("E_ABORTED", "aborted"));
      };
      const timer = setTimeout(() => {
        this.#waiters.delete(w);
        signal?.removeEventListener("abort", onAbort);
        reject(new GraftError("E_TIMEOUT", "the instance was not ready in " + timeoutMs + " ms"));
      }, timeoutMs);
      signal?.addEventListener("abort", onAbort, { once: true });
      this.#waiters.add(w);
    });
  }

  #watchdog(unresponsive: boolean, silentMs: number): void {
    if (unresponsive === this.#unresponsive || (unresponsive && !this.live)) return;
    this.#unresponsive = unresponsive;
    const terminate = unresponsive && this.#env.policy.watchdog.action === "terminate";
    const report = { silentMs };
    this.#env.responsiveChanged(this, unresponsive, report, terminate);
    this.#fire(unresponsive ? "unresponsive" : "responsive", report);
    if (terminate) {
      this.#env.logger.warn("graft: instance " + this.id + " did not answer for " + silentMs + " ms; terminating it (policy.watchdog)");
      void this.terminate("unresponsive");
    }
  }

  #teardown(reason: string): void {
    this.#unresponsive = false;
    clearTimeout(this.#readyTimer);
    clearTimeout(this.#helloTimer);
    this.#unmountFrame(reason);
  }

  #crash(err: GraftError): void {
    if (!this.live) return;
    clearTimeout(this.#readyTimer);
    clearTimeout(this.#helloTimer);
    this.#offChannel?.();
    this.#offChannel = undefined;
    if (this.#attached) {
      this.#attached = false;
      this.#env.router.detach(this.id, "crashed");
    }
    // The frame stays where it is: it may show what went wrong. terminate() removes it.
    this.#setState("crashed");
    this.#env.logger.warn("graft: instance " + this.id + " crashed: " + err.message);
    this.#boot.reject(err);
    for (const w of this.#waiters) w.reject(err);
    this.#waiters.clear();
  }

  #setState(next: InstanceState): void {
    const prev = this.#state;
    if (prev === next) return;
    this.#state = next;
    this.#env.stateChanged(this, next, prev);
    this.#fire("state", next, prev);
  }

  #mark(key: keyof InstanceTimings): void {
    this.#timings[key] = this.#env.dom.now() - this.#bootStart;
  }
}
