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
import { safeRoute } from "./runtime/provider.js";
import type { BoundInstance, HostBinding, NavigateInfo } from "./bind/binding.js";
import type { IsolatedHistory } from "./bind/isolated.js";
import type { Binding } from "./bind/types.js";
import { FRAME_NAME_PREFIX, frameContextOf, withFrameContext, type FrameContext, type HistoryHostMessage } from "@graftweb/protocol";

/** docs/design/04 §SDK.3.4 */
export type InstanceState = "loading" | "booting" | "ready" | "hibernated" | "crashed" | "terminated";

export interface FrameAttributes {
  className?: string;
  style?: Record<string, string>;
  title?: string;
}

/** MountOptions.autoHeight: the frame's height follows the app document's, kept within [min, max] (CSS pixels). */
export interface AutoHeight {
  /** Default 1: a frame with no area is not rendered, and its document could not report growing again. */
  min?: number;
  /** Default 100000. */
  max?: number;
}

/** autoHeight as given to mount: checked, with its defaults. */
export function autoHeightOf(v: boolean | AutoHeight | undefined): Required<AutoHeight> | undefined {
  if (!v) return undefined;
  const { min = 1, max = 100_000 } = v === true ? {} : v;
  if (!(min >= 0 && max >= min && max < Infinity)) throw new TypeError("autoHeight: min and max must be numbers, 0 <= min <= max");
  return { min: Math.max(min, 1), max };
}

/** The frame's height changes at most this often; the last report in between is applied after it. */
const SIZE_INTERVAL_MS = 50;

export interface InstanceTimings {
  /** Milliseconds from the start of the current boot. */
  frameCreated?: number;
  loaderConnected?: number;
  appConnected?: number;
  appReady?: number;
  /** The history shim of a bound or isolated app said ready. An app without the SDK is ready without appConnected. */
  shimReady?: number;
}

/** After the shim's ready, and after each load event of the frame since, how long the host waits for the SDK's hello. */
const SDK_GRACE_MS = 1_000;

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
  /** The app's route changed: info.kind says how; info.hostUrl is the host URL a binding wrote for it (else null). */
  navigate: (route: string, info: NavigateInfo) => void;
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
  autoHeight?: Required<AutoHeight>;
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
  /** The plan of the current frame: its app attribute comes back when the loader is ready (FramePlan.appCsp). */
  #plan: FramePlan | null = null;
  /** Documents that announced themselves (hello, the shim's ready or arrival), and how many there were at the last load. */
  #docStarts = 0;
  #docStartsAtLoad = 0;
  /** The last load had no announcement before it: the next one is its document's. */
  #docAwaited = false;
  /** The SDK's channel went away and no document connected since: what a refused document follows. */
  #channelLost = false;
  #docTimer: ReturnType<typeof setTimeout> | undefined;
  /** The next start goes through the runtime's loader page. */
  #viaLoader = false;
  #container: unknown | null = null;
  #attrs: FrameAttributes;
  /** The frame's title when MountOptions.frame gives none: the app's name. */
  #title = "";
  #autoHeight: Required<AutoHeight> | undefined;
  /** The frame's height as last set (autoHeight), and the one reported since, applied when the interval is over. */
  #height: number | undefined;
  #nextHeight: number | undefined;
  #sizeTimer: ReturnType<typeof setTimeout> | undefined;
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
  #binding: HostBinding | null = null;
  #isolated: IsolatedHistory | null = null;
  #origin = "";
  #offLoad: (() => void) | undefined;
  /** A binding or isolated history still loading: the frame waits for it. */
  #historyReady: Promise<void> | null = null;
  /** The shim said ready and no SDK said hello yet. */
  #sdkWait = false;
  #sdkTimer: ReturnType<typeof setTimeout> | undefined;
  /** Ready without the SDK: no app channel to lose. */
  #noSdk = false;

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
    this.#autoHeight = init.autoHeight;
    this.#tab = init.tab ?? null;
    this.lastActive = env.dom.now();
  }

  /** The host path or query parameter the instance is bound to (docs/design/07), or null. */
  get binding(): Binding | null {
    return this.#binding;
  }

  /** How the instance's history works: bound ("path", "param"), "isolated", or null (the app's frame keeps its own entries). */
  get historyMode(): "path" | "param" | "isolated" | null {
    return this.#binding?.mode ?? (this.#isolated ? "isolated" : null);
  }

  /** @internal host.diagnostics() of an isolated instance. */
  isolatedDiagnostics(): import("./bind/binding.js").BindingDiagnostics | null {
    return this.#isolated?.diagnostics(this) ?? null;
  }

  /** @internal The binding code is loading: the next frame waits for it; when it fails, the boot crashes. */
  awaitHistory(p: Promise<void>): void {
    // A failure stays until a boot sees it: the instance must not start unbound.
    const ready = p.then(() => {
      if (this.#historyReady === ready) this.#historyReady = null;
    });
    ready.catch(() => {});
    this.#historyReady = ready;
  }

  /** @internal history: "isolated". */
  attachIsolated(make: (inst: BoundInstance) => IsolatedHistory): void {
    if (this.#tab) throw new GraftError("E_UNSUPPORTED_OPERATION", "an app in a tab of its own cannot be bound", { detail: { reason: "tab" } });
    this.#isolated = make(this.#bound());
    if (this.#frame) this.#setFrameName(this.#isolated.frameName());
  }

  /** @internal host.bindings.bind attaches a binding; its release detaches it. */
  attachBinding(make: (inst: BoundInstance) => HostBinding): HostBinding {
    if (this.#tab) throw new GraftError("E_UNSUPPORTED_OPERATION", "an app in a tab of its own cannot be bound", { detail: { reason: "tab" } });
    const old = this.#binding;
    let b: HostBinding;
    try {
      b = make(this.#bound());
    } catch (e) {
      // In the way of its own new binding (a nested path): it goes first. Any other failure keeps it.
      if (!old || !(e instanceof GraftError) || e.code !== "E_EXISTS" || (e.detail as { holder?: { instanceId?: string } })?.holder?.instanceId !== this.id) throw e;
      old.release();
      b = make(this.#bound());
    }
    if (old && this.#binding === old) old.release();
    this.#binding = b;
    this.#isolated = null;
    b.onReleased(() => {
      if (this.#binding !== b) return;
      this.#binding = null;
      this.#setFrameName(FRAME_NAME_PREFIX + this.appId);
    });
    this.route = b.route;
    if (this.#frame) {
      // Bound while running: the next document starts bound; a shim waiting in the current one gets the seed now.
      this.#setFrameName(b.frameName());
      b.frameCreated();
      b.frameLoaded();
    }
    return b;
  }

  #bound(): BoundInstance {
    return {
      id: this.id,
      appId: this.appId,
      postHistory: (msg: HistoryHostMessage) => {
        const w = this.#frame?.contentWindow as { postMessage?(m: unknown, origin: string): void } | null | undefined;
        if (!w?.postMessage || !this.#origin) return false;
        try {
          w.postMessage(msg, this.#origin);
          return true;
        } catch {
          return false;
        }
      },
      setFrameName: (name) => this.#setFrameName(name),
      replaceLocation: (route) => this.#replaceLocation(route),
      routed: (route, info) => {
        this.route = route;
        this.#fire("navigate", route, info);
      },
      reportTitle: (title) => this.reportTitle(title),
    };
  }

  #setFrameName(name: string): void {
    if (this.#frame) (this.#frame as { name?: string }).name = withFrameContext(name, this.#frameContext());
  }

  /** The theme and locale the frame name carries, for the document to read before it connects (04 §SDK.4.1). */
  #frameContext(): FrameContext | null {
    const ctx = frameContextOf(this.#env.context(this) as Parameters<typeof frameContextOf>[0]);
    return this.#autoHeight ? { ...ctx, size: true } : ctx;
  }

  /** The frame's color-scheme: the theme's mode, unless the host set one in MountOptions.frame.style. */
  #colorScheme(ctx: FrameContext | null): string | undefined {
    return this.#attrs.style?.["color-scheme"] !== undefined ? undefined : (ctx?.theme ?? "");
  }

  /** @internal The host's context changed: the frame's color-scheme now, the frame name for the next document. */
  contextChanged(): void {
    if (!this.#frame) return;
    const ctx = this.#frameContext();
    const scheme = this.#colorScheme(ctx);
    if (scheme !== undefined) this.#env.dom.setStyle?.(this.#frame, "color-scheme", scheme);
    this.#setFrameName((this.#binding ?? this.#isolated)?.frameName() ?? FRAME_NAME_PREFIX + this.appId);
  }

  /** Load a route in the frame in place: no history entry, unlike setting src (docs/design/07 §9.6). */
  #replaceLocation(route: string): boolean {
    const w = this.#frame?.contentWindow as { location?: { replace(url: string): void } } | null | undefined;
    if (!w?.location || !this.#origin) return false;
    try {
      w.location.replace(this.#origin + safeRoute(route));
      return true;
    } catch {
      return false;
    }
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
  /** MountOptions.frame as it is now. */
  get frameAttributes(): FrameAttributes {
    return { ...this.#attrs };
  }

  /**
   * Replace the frame's className, style and title (MountOptions.frame): the frame now has them, and so does every
   * frame made for the instance later (reload, resume after hibernation).
   */
  setFrameAttributes(attrs: FrameAttributes): void {
    this.#attrs = { ...attrs };
    if (this.#frame) this.#env.dom.setAttributes?.(this.#frame, this.#frameAttrs());
  }

  /**
   * The frame's attributes: MountOptions.frame, the app's name as the default title, the theme's color-scheme, and
   * with autoHeight the height the app last had (a frame made again or restyled keeps it).
   */
  #frameAttrs(): FrameAttributes {
    const scheme = this.#colorScheme(this.#frameContext());
    const style = { ...this.#attrs.style, ...(scheme ? { "color-scheme": scheme } : {}), ...(this.#height ? { height: this.#height + "px" } : {}) };
    return { ...this.#attrs, title: this.#attrs.title ?? this.#title, ...(Object.keys(style).length ? { style } : {}) };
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
      if (this.#historyReady) {
        try {
          await this.#historyReady;
        } catch (e) {
          throw e instanceof GraftError
            ? e
            : new GraftError("E_UNSUPPORTED_OPERATION", "the instance could not be bound: " + (e instanceof Error ? e.message : String(e)), { cause: e, detail: { reason: "invalid-options" } });
        }
        if (gen !== this.#generation) return;
        this.#historyReady = null;
      }
      this.#version = this.#pinnedVersion ?? app.activeVersion;
      if ((this.#binding || this.#isolated) && (app.manifest as { routing?: { bindable?: boolean } }).routing?.bindable !== true) {
        this.#binding?.release();
        this.#isolated = null;
        throw new GraftError("E_UNSUPPORTED_OPERATION", this.appId + " does not support route binding", {
          detail: { reason: "not-bindable" },
          hint: 'The app\'s manifest must say "routing": { "bindable": true }.',
        });
      }
      if (this.#binding) this.route = this.#binding.route;
      if (this.#tab) {
        await this.#startTab(this.#tab, app, gen);
        return;
      }
      const viaLoader = this.#viaLoader;
      this.#viaLoader = false;
      const plan = await this.#env.runtime.plan(app, { instanceId: this.id, version: this.#version, route: this.route, ...(viaLoader ? { loader: true } : {}) });
      if (gen !== this.#generation) return;
      this.#mountFrame(plan, app.name, container);
      this.#armReadyTimer();
      clearTimeout(this.#helloTimer);
      this.#helloTimer = setTimeout(() => {
        if (gen !== this.#generation || this.#state !== "loading" || this.#timings.loaderConnected !== undefined || this.#timings.appConnected !== undefined) return;
        this.#env.logger.warn("graft: instance " + this.id + " heard nothing from its frame; loading it again");
        this.#unmountFrame("retry");
        // A direct load that met the loader page under the app's attribute was refused: through the loader this time.
        this.#mountFrame(plan.fallback ?? plan, app.name, container);
      }, this.#env.policy.readyTimeoutMs * HELLO_RETRY_SHARE);
    } catch (e) {
      if (gen === this.#generation) this.#crash(e instanceof GraftError ? e : new GraftError("E_RUNTIME_UNREACHABLE", String(e), { cause: e }));
    }
  }

  #mountFrame(plan: FramePlan, name: string, container: unknown | null): void {
    // The seed goes into the frame name before the frame is in the document: the shim reads it before the app's router starts.
    const history = this.#binding ?? this.#isolated;
    this.#title = name;
    const frame = this.#env.dom.createFrame({ ...plan, name: withFrameContext(history ? history.frameName() : plan.name, this.#frameContext()) }, this.#frameAttrs());
    this.#frame = frame;
    this.#plan = plan;
    // A new frame: announcements of the one before are not its documents'.
    this.#docStartsAtLoad = this.#docStarts;
    this.#docAwaited = false;
    this.#channelLost = false;
    this.#origin = plan.origin;
    if (hasLoadEvents(frame)) {
      const onLoad = () => {
        this.#watchDocument(frame);
        this.#binding?.frameLoaded();
        // The document may still have been loading its scripts: the SDK's hello can come later than the shim's ready.
        if (this.#sdkWait) this.#waitForSdk();
      };
      frame.addEventListener("load", onLoad);
      this.#offLoad = () => frame.removeEventListener("load", onLoad);
    }
    this.#binding?.frameCreated();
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
    this.#offLoad?.();
    this.#offLoad = undefined;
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

  /**
   * A new document of a running instance whose frame has the app's csp attribute (FramePlan.appCsp, fallback): when the
   * runtime origin lost the package, the document is the loader page, which Chromium refuses under that attribute.
   * Nothing announces itself then (no hello, no shim): the instance loads again through the loader, sooner than the
   * ready timer a lost SDK channel arms.
   */
  #watchDocument(frame: FrameLike): void {
    const started = this.#docStarts > this.#docStartsAtLoad;
    this.#docStartsAtLoad = this.#docStarts;
    this.#docAwaited = !started;
    const p = this.#plan;
    // Only documents after the instance was ready once: the first is the hello retry's.
    if (started || this.#timings.appReady === undefined || !(p?.appCsp || p?.fallback)) return;
    clearTimeout(this.#docTimer);
    this.#docTimer = setTimeout(() => {
      // An app with the SDK whose channel is still there shows a document of its own without the SDK: left alone. (The
      // router may learn that the channel went away only on this load, or later: so it is asked now.)
      if (this.#frame !== frame || !this.live || (!this.#noSdk && !this.#channelLost)) return;
      this.#env.logger.warn("graft: instance " + this.id + ": the frame's new document said nothing; loading it again through the runtime's loader");
      this.#viaLoader = true;
      void this.reload().catch(() => undefined);
    }, this.#env.policy.readyTimeoutMs * HELLO_RETRY_SHARE);
  }

  #docStarted(): void {
    this.#docStarts++;
    if (!this.#docAwaited) return;
    // The document of the last load (its announcement came after the load event).
    this.#docAwaited = false;
    this.#docStartsAtLoad = this.#docStarts;
    clearTimeout(this.#docTimer);
  }

  /**
   * The loader has the package and navigates to the app next: the frame's attribute becomes the app's. A navigation the
   * loader starts could reach the browser before the new attribute does, and be refused under the loader's: with a
   * path to go to, the host navigates the frame itself, after the change, and answers true.
   */
  loaderReady(navigate?: string): boolean {
    const frame = this.#frame;
    const plan = this.#plan;
    if (!frame || !plan?.appCsp) return false;
    this.#env.dom.setCsp?.(frame, plan.appCsp);
    if (navigate === undefined || !this.#env.dom.navigateFrame) return false;
    const src = new URL(navigate, plan.origin);
    if (src.origin !== plan.origin) return false;
    this.#env.dom.navigateFrame(frame, src.href);
    return true;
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
        this.#docStarted();
        this.#channelLost = false;
        if (ev.role === "loader") {
          this.#mark("loaderConnected");
        } else {
          this.#mark("appConnected");
          this.#noSdk = false;
          this.#sdkWait = false;
          clearTimeout(this.#sdkTimer);
          if (this.#state === "loading" || this.#state === "ready") {
            // A new document (first load, or a full-page navigation of a ready app).
            if (this.#state === "ready") this.#armReadyTimer();
            this.#setState("booting");
          }
        }
        break;
      case "disconnected":
        this.#channelLost = true;
        // A document went away; a navigation brings a new one with a new hello. If none comes, the ready timer fires.
        // An app ready without the SDK has no channel: what went away was its loader's.
        if (this.#state === "ready" && !this.#noSdk) {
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
      case "size":
        this.reportSize(ev.height);
        break;
      case "history": {
        const h = this.#binding ?? this.#isolated;
        if (!h) break;
        const t = (ev.data as { t?: unknown; arrived?: unknown } | null)?.t;
        if (t === "ready" || (t === "push" && (ev.data as { arrived?: unknown }).arrived === true)) this.#docStarted();
        h.receive(ev.data);
        // ready, or the push a new document of a multi-page app sends first.
        this.#shimReady();
        break;
      }
    }
  }

  /**
   * A bound app's document runs (its history shim said ready). An app may run without the SDK: if no hello comes in a
   * moment, nor in a moment after a load event of the frame, it is ready as it is. (Where the shim's message arrives
   * after the load event, as in WebKit, the document has loaded already.)
   */
  #shimReady(): void {
    if (this.#state !== "loading" || this.#timings.appConnected !== undefined || this.#sdkWait) return;
    this.#mark("shimReady");
    // The document is there: loading it again would not help.
    clearTimeout(this.#helloTimer);
    this.#sdkWait = true;
    this.#waitForSdk();
  }

  #waitForSdk(): void {
    clearTimeout(this.#sdkTimer);
    this.#sdkTimer = setTimeout(() => {
      this.#sdkWait = false;
      if (this.#state !== "loading" || this.#timings.appConnected !== undefined) return;
      this.#noSdk = true;
      this.markReady();
    }, SDK_GRACE_MS);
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
    // A bound app's route comes from the host URL; its SDK's reports only count when the binding mirrors them.
    if (this.#binding) return this.#binding.appReported(route);
    if (route === this.route) return;
    this.route = route;
    this.#fire("navigate", route, { kind: "push", hostUrl: null });
  }
  reportTitle(title: string): void {
    this.title = title;
    this.#binding?.titled(title);
    this.#fire("title", title);
  }
  /** The app document's height (context.js, or app.reportSize): the frame's, with autoHeight, within its bounds. */
  reportSize(height: number): void {
    const a = this.#autoHeight;
    if (!a || !Number.isFinite(height)) return;
    this.#nextHeight = Math.min(a.max, Math.max(a.min, Math.ceil(height)));
    if (this.#sizeTimer === undefined) this.#applySize();
  }
  #applySize(): void {
    this.#sizeTimer = undefined;
    const h = this.#nextHeight;
    this.#nextHeight = undefined;
    if (h === undefined || h === this.#height || !this.#frame) return;
    this.#height = h;
    this.#env.dom.setStyle?.(this.#frame, "height", h + "px");
    this.#sizeTimer = setTimeout(() => this.#applySize(), SIZE_INTERVAL_MS);
  }
  reportDiag(entry: DiagEntry): void {
    this.#fire("error", { ...entry, instanceId: this.id });
  }

  /**
   * Change the app's route. Bound: the host URL changes and the app follows (replace: no new host entry).
   * Unbound: the app's onNavigate handler is asked; an app that does not handle it loads the route in place.
   */
  async navigate(route: string, opts: { replace?: boolean } = {}): Promise<void> {
    if (this.#binding) return this.#binding.navigate(route, opts);
    if (this.#state === "ready") {
      try {
        const r = await this.#env.router.emit("graft.lifecycle.navigate", { route }, { await: true, to: this.id, timeoutMs: 3_000 });
        if (r && (r.payload as { handled?: boolean } | undefined)?.handled) {
          this.reportRoute(route);
          return;
        }
      } catch {
        // not handled: load it in place below
      }
    }
    this.route = route;
    if (!this.live) return;
    if (this.#tab) return this.reload();
    if (this.#isolated) this.#setFrameName(this.#isolated.frameName());
    // contentWindow.location.replace keeps the frame and makes no history entry (setting src makes one).
    if (!this.#replaceLocation(route)) await this.reload();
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
    this.#binding?.release();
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
    clearTimeout(this.#docTimer);
    this.#unresponsive = false;
    this.#sdkWait = false;
    this.#noSdk = false;
    clearTimeout(this.#sdkTimer);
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
