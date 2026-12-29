import {
  HISTORY_LIMITS,
  HISTORY_VERSION,
  decodeFrameName,
  encodeFrameName,
  isHistoryAppMessage,
  type HistoryHostMessage,
  type HistoryPopMessage,
  type HistoryScroll,
  type HistorySeed,
} from "@graftweb/protocol";
import type { AppId, InstanceId, Logger, Unsubscribe } from "../deps.js";
import { cloneSizeOver } from "../rpc/size.js";
import type { BindingTable } from "./table.js";
import type { Binding, BindOptions, GraftEntryState, GraftSlot, HostHistoryAdapter, HostLocation, HostNavigationKind } from "./types.js";
import { bindingKey, canonicalRoute, fromHostUrl, resolveMapping, sameRoute, toHostUrl, type UrlMapping } from "./url.js";

/** How the app's route changed, for instance.on("navigate"). */
export interface NavigateInfo {
  kind: "push" | "replace" | "pop";
  /** The host URL of the route; null when the binding did not write one (isolated, outside scope). */
  hostUrl: string | null;
}

/** What a binding drives on its instance. */
export interface BoundInstance {
  readonly id: InstanceId;
  readonly appId: AppId;
  /** Post to the current app document; false when there is none. */
  postHistory(msg: HistoryHostMessage): boolean;
  /** The frame name changed (the seed of the current entry). */
  setFrameName(name: string): void;
  /** Load a route in the frame in place: contentWindow.location.replace, no history entry. */
  replaceLocation(route: string): void;
  /** The app's route changed. */
  routed(route: string, info: NavigateInfo): void;
  /** The document's title, as the shim reports it. */
  reportTitle(title: string): void;
}

/** Why a binding did not act on something; devtools and host.diagnostics() show them. */
export type BindingDiag =
  | "stale-ack"
  | "rate-limited"
  | "unattended-push"
  | "out-of-scope"
  | "filtered"
  | "invalid-route"
  | "too-large"
  | "invalid-message"
  | "state-dropped"
  | "slot-mismatch"
  | "late-document"
  | "go-clamped"
  | "message-flood"
  | "history-shim-missing"
  | "seed-missing"
  | "host-navigation-failed";

/** One history message, or one change of the host's location ("host"), as the binding saw it. */
export interface BindingLogEntry {
  at: number;
  dir: "in" | "out" | "host";
  /** The message type (ready, push, replace, go, pop, sync), or for "host" the navigation kind. */
  t: string;
  route?: string;
  seq?: number;
  ack?: number;
  delta?: number;
  /** Set when the binding dropped the message or acted otherwise than it asked, and why. */
  diag?: BindingDiag;
}

export interface BindingDiagnostics {
  /** "path:/products", "param:panel"; an isolated instance: "isolated:<instanceId>". */
  key: string;
  mode: "path" | "param" | "isolated";
  appId: AppId;
  instanceId: InstanceId;
  /** The app route of the current host entry. */
  route: string;
  /** The current host URL (path, search and hash); "" for an isolated instance. */
  hostUrl: string;
  /** "active": the app's history shim said ready; "waiting": not yet; "mirror": it did not in time, the host URL follows the route the app's SDK reports. */
  shim: "waiting" | "active" | "mirror";
  seq: number;
  /** Entries the page's bindings made in this session, back and forward of the current one (what go is clamped to). */
  entries: { back: number; forward: number };
  /** How often each diagnostic happened. */
  counts: Partial<Record<BindingDiag, number>>;
  /** The last 100 messages and host location changes. */
  messages: BindingLogEntry[];
}

/** Limits of the binding core (docs/design/07 §3.4, §7.5). */
export const BINDING_LIMITS = {
  pushRate: 10,
  pushBurst: 30,
  replaceMergeMs: 100,
  messagesPerSecond: 100,
  messageBytes: 1024 * 1024,
  goMax: 100,
  lateRetries: 3,
  log: 100,
} as const;

let nextSlot = 0;
const slotId = () => (++nextSlot).toString(36) + Math.random().toString(36).slice(2, 8);
const hrefOf = (l: { pathname: string; search: string; hash: string }) => l.pathname + l.search + l.hash;
function partsOf(url: string): { pathname: string; search: string; hash: string } {
  const u = new URL(url, "https://host.invalid");
  return { pathname: u.pathname, search: u.search, hash: u.hash };
}

interface PendingNav {
  url: string;
  replace: boolean;
}

/** Shared by the bindings of a host. */
export interface BindingContext {
  table: BindingTable;
  logger: Logger;
  /** The default adapter (historyAdapter()). */
  defaultAdapter(): HostHistoryAdapter;
  /** How long the first document may take to say ready before the binding falls back. */
  shimTimeoutMs: number;
  /** Each log entry as it is made (devtools, a simulated host). */
  onLog?(entry: BindingLogEntry): void;
}

/**
 * One app instance bound to a host path or query parameter (docs/design/07 §9.1, spec A2). The host URL is the source
 * of truth: the app's reports are requests to change it, and every change of the current host entry reaches the app
 * as a pop.
 */
export class HostBinding implements Binding {
  readonly mode: "path" | "param";
  readonly key: string;
  readonly mapping: UrlMapping;
  readonly options: BindOptions;

  #ctx: BindingContext;
  #inst: BoundInstance;
  #adapter: HostHistoryAdapter;
  #offListen: Unsubscribe;
  #released = false;

  #route: string;
  /** The id of this binding's slot in the current entry. */
  #slotId: string | null = null;
  #state: unknown = null;
  #seq = 0;
  #pendingPop: { msg: HistoryPopMessage; retries: number } | null = null;
  /** hostNavigation "reload": the frame loads this route; until its document says ready, the old one's reports are late. */
  #awaitDoc: { route: string; retries: number } | null = null;
  #expect: PendingNav[] = [];
  #replaceTimer: ReturnType<typeof setTimeout> | undefined;
  #pendingReplace: { route: string; state: unknown } | null = null;
  #traversing = false;
  #goQueued = 0;
  #tokens: number = BINDING_LIMITS.pushBurst;
  #tokensAt = 0;
  #second = 0;
  #inSecond = 0;
  #shim: "waiting" | "active" | "mirror" = "waiting";
  #shimTimer: ReturnType<typeof setTimeout> | undefined;
  #readySinceLoad = false;
  #seedRef = false;
  #log: BindingLogEntry[] = [];
  #counts: Partial<Record<BindingDiag, number>> = {};

  constructor(ctx: BindingContext, inst: BoundInstance, options: BindOptions) {
    this.#ctx = ctx;
    this.#inst = inst;
    this.options = options;
    this.mapping = resolveMapping(options);
    this.mode = this.mapping.mode;
    this.key = bindingKey(this.mapping);
    ctx.table.add({ key: this.key, mapping: this.mapping, holder: { appId: inst.appId, instanceId: inst.id } });
    try {
      this.#adapter = options.adapter ?? ctx.defaultAdapter();
    } catch (e) {
      ctx.table.remove(this.key);
      throw e;
    }
    const loc = this.#adapter.current();
    const slot = this.#slotOf(loc);
    const route = this.#routeOf(loc);
    this.#route = route ?? "/";
    this.#adopt(slot && sameRoute(slot.route, this.#route) ? slot : undefined);
    this.#tokensAt = ctx.table.env.now();
    this.#offListen = this.#adapter.listen((l, kind) => this.#hostChanged(l, kind));
    if (slot) ctx.table.setIndex(slot.i);
    else if (route !== null && this.#adapter.stateful !== false) {
      // The entry the binding starts on gets its slot too: traversing back to it then tells its index.
      ctx.table.setIndex(ctx.table.index);
      const own = this.#newSlot(this.#route, null);
      this.#adopt(own);
      void this.#navigate(hrefOf(loc), true, this.#entryState(own, loc.state));
    }
  }

  get instanceId(): InstanceId {
    return this.#inst.id;
  }
  get appId(): AppId {
    return this.#inst.appId;
  }
  /** The app route of the current host entry. */
  get route(): string {
    return this.#route;
  }
  get released(): boolean {
    return this.#released;
  }

  hostUrlFor(route: string): string | null {
    if (this.options.filter && !this.options.filter(route)) return null;
    return toHostUrl(this.mapping, route, this.#adapter.current(), this.#extra());
  }

  routeFor(url: string): string | null {
    return fromHostUrl(this.mapping, partsOf(url), this.#extra());
  }

  release(): void {
    if (this.#released) return;
    this.#released = true;
    clearTimeout(this.#replaceTimer);
    clearTimeout(this.#shimTimer);
    this.#offListen();
    this.#adapter.dispose?.();
    this.#ctx.table.remove(this.key);
    for (const fn of this.#onRelease) fn();
    this.#onRelease.clear();
  }

  #onRelease = new Set<() => void>();
  /** @internal The instance and the host forget the binding when it is released. */
  onReleased(fn: () => void): void {
    this.#onRelease.add(fn);
  }

  // —— the frame ——

  /** The frame name for a new document of the instance: the seed of the current entry. */
  frameName(): string {
    const name = encodeFrameName(this.#inst.appId, this.#seedObject());
    // A state the seed could not carry follows in the sync that answers ready.
    this.#seedRef = !!name && !!decodeFrameName(name)?.seed?.ref;
    return name ?? encodeFrameName(this.#inst.appId)!;
  }

  /** The instance created a frame (first load, reload, resume): its documents should say ready soon. */
  frameCreated(): void {
    this.#readySinceLoad = false;
    if (this.#shim === "mirror") this.#shim = "waiting";
    clearTimeout(this.#shimTimer);
    this.#shimTimer = setTimeout(() => this.#noShim(), this.#ctx.shimTimeoutMs);
  }

  /** The frame loaded a document. One whose shim did not start (it found no seed) gets the seed in a sync. */
  frameLoaded(): void {
    if (!this.#readySinceLoad && this.#shim !== "mirror") {
      if (this.#shim === "active") this.#diag("seed-missing");
      this.#post({ ...this.#syncMsg(), seed: this.#seedObject() } as unknown as HistoryHostMessage);
    }
    this.#readySinceLoad = false;
  }

  /** The app's SDK reported a route (graft.app.route): only followed in mirror mode. */
  appReported(route: string): void {
    if (this.#shim !== "mirror" || this.#released) return;
    // Merged like the shim's replaces: an app reporting at its own pace must not drive the host's replaceState.
    this.#pendingReplace = { route, state: null };
    this.#replaceTimer ??= setTimeout(() => this.#flushReplace(), BINDING_LIMITS.replaceMergeMs);
  }

  /** The app's title (graft.app.title); with options.title it becomes the host document's. */
  titled(title: string): void {
    if (this.options.title && !this.#released) this.#ctx.table.env.setTitle(title);
  }

  /** instance.navigate on a bound instance: the host URL changes first, then the app follows (docs/design/07 §8.4). */
  async navigate(route: string, opts: { replace?: boolean } = {}): Promise<void> {
    const url = this.#mapRoute(route);
    if (url === null) {
      throw new TypeError("the route " + JSON.stringify(route) + " has no host URL in binding " + this.key + " (outside its scope, refused by its filter, or not a route)");
    }
    const replace = !!opts.replace;
    const canonical = this.routeFor(url) ?? route;
    const base = this.#adapter.current().state;
    const slot = this.#newSlot(canonical, null, replace ? this.#ctx.table.index : this.#ctx.table.pushed());
    this.#route = canonical;
    this.#adopt(slot);
    await this.#navigate(url, replace, this.#entryState(slot, base));
    this.#sendPop("host");
    this.#inst.routed(canonical, { kind: replace ? "replace" : "push", hostUrl: url });
  }

  // —— messages from the app ——

  /** A window-level history message from the instance's current document (sender already checked). */
  receive(data: unknown): void {
    if (this.#released) return;
    const now = this.#ctx.table.env.now();
    const second = Math.floor(now / 1000);
    if (second !== this.#second) {
      this.#second = second;
      this.#inSecond = 0;
    }
    const flood = ++this.#inSecond > BINDING_LIMITS.messagesPerSecond;
    if (!isHistoryAppMessage(data)) return flood ? undefined : this.#diag("invalid-message", "in", "?");
    if (cloneSizeOver([data], [], BINDING_LIMITS.messageBytes) !== undefined) return this.#diag("too-large", "in", data.t);
    const m = data;
    // A document that sends anything has its shim running (a multi-page app's new document starts with a push).
    this.#active();
    if (flood) {
      this.#diag("message-flood", "in", m.t);
      // The last route still counts: merged into a replace at the end of the second.
      if ((m.t === "push" || m.t === "replace") && m.ack >= this.#seq) {
        this.#pendingReplace = { route: m.route, state: m.state };
        clearTimeout(this.#replaceTimer);
        this.#replaceTimer = setTimeout(() => this.#flushReplace(), 1000 - (now % 1000) + 1);
      }
      return;
    }
    switch (m.t) {
      case "ready":
        return this.#ready(m.route, m.state);
      case "push":
        if (this.#late(m.t, m.route, m.arrived)) return;
        return this.#push(m.route, m.state, m.scroll, m.user, m.ack, !!m.arrived);
      case "replace":
        if (this.#late(m.t, m.route)) return;
        return this.#replace(m.route, m.state, m.ack, !!m.real);
      case "go":
        if (this.#late(m.t)) return;
        return this.#go(m.delta, m.ack);
      case "title":
        return this.#inst.reportTitle(m.title.slice(0, 500));
    }
  }

  #active(): void {
    this.#readySinceLoad = true;
    clearTimeout(this.#shimTimer);
    this.#shim = "active";
  }

  #ready(route: string, state: unknown): void {
    this.#note({ dir: "in", t: "ready", route });
    const awaited = this.#awaitDoc;
    if (awaited) {
      if (!sameRoute(route, awaited.route)) {
        this.#diag("late-document", "in", "ready", route);
        if (awaited.retries++ < BINDING_LIMITS.lateRetries) this.#inst.replaceLocation(awaited.route);
        return;
      }
      this.#awaitDoc = null;
    }
    const pending = this.#pendingPop;
    if (pending && !sameRoute(route, pending.msg.route)) {
      // A document that started loading before the latest traversal (rapid back in a multi-page app): the entry wins.
      this.#diag("late-document", "in", "ready", route);
      if (pending.retries++ < BINDING_LIMITS.lateRetries) {
        this.#post(this.#syncMsg());
        this.#post({ ...pending.msg, i: this.#ctx.table.index, length: this.#ctx.table.env.historyLength() });
      }
      return;
    }
    this.#pendingPop = null;
    const sync = this.#syncMsg();
    // A seed the frame name could not carry, or one that is out of date: Chromium and WebKit give a frame's later
    // documents the name it was created with, so a document of a multi-page app or a reload starts from that one.
    if (this.#seedRef || (sameRoute(route, this.#route) && this.#state !== null && this.#state !== undefined)) {
      (sync as { state?: unknown }).state = this.#state ?? null;
    }
    this.#post(sync);
    // The first report is a replace whatever it says: it takes in the runtime's trailingSlash and cleanUrls redirects.
    if (!sameRoute(route, this.#route)) this.#applyReplace(route, state === undefined ? this.#state : state, "ready");
  }

  /** A report from the document a "reload" host navigation replaces (a new multi-page document's arrival is not). */
  #late(t: string, route?: string, arrived?: boolean): boolean {
    const awaited = this.#awaitDoc;
    if (!awaited) return false;
    if (arrived && route !== undefined && sameRoute(route, awaited.route)) {
      this.#awaitDoc = null;
      return false;
    }
    this.#diag("late-document", "in", t, route);
    return true;
  }

  #push(route: string, state: unknown, scroll: HistoryScroll | undefined, user: boolean, ack: number, arrived: boolean): void {
    if (ack < this.#seq) return this.#diag("stale-ack", "in", "push", route);
    this.#pendingPop = null;
    this.#flushReplace();
    const url = this.#mapRoute(route, "push");
    if (url === null) return;
    const canonical = this.routeFor(url) ?? route;
    const table = this.#ctx.table;
    let asReplace: BindingDiag | undefined;
    if (!user && !table.hostInput) asReplace = "unattended-push";
    else if (!this.#take()) asReplace = "rate-limited";
    if (asReplace) {
      this.#diag(asReplace, "in", "push", route);
      return this.#applyReplace(canonical, state, "push");
    }
    this.#note({ dir: "in", t: arrived ? "push(arrived)" : "push", route });
    const loc = this.#adapter.current();
    const others = loc.state;
    const cur = scroll ? this.#slotOf(loc) : undefined;
    // The entry being left keeps where the app was scrolled.
    if (cur) void this.#navigate(hrefOf(loc), true, this.#entryState({ ...cur, scroll: scroll! }, others));
    const placed = this.#place(state);
    const slot = this.#newSlot(canonical, placed, table.pushed());
    this.#route = canonical;
    this.#adopt(slot, state);
    void this.#navigate(url, false, this.#entryState(slot, others));
    this.#afterEntry();
    this.#inst.routed(canonical, { kind: "push", hostUrl: url });
  }

  #replace(route: string, state: unknown, ack: number, real: boolean): void {
    if (ack < this.#seq) return this.#diag("stale-ack", "in", "replace", route);
    this.#pendingPop = null;
    if (real) {
      this.#flushReplace();
      return this.#applyReplace(route, state, "replace(real)");
    }
    // Merged: routers replace several times around one navigation (scroll saving, state updates).
    this.#pendingReplace = { route, state };
    if (this.#replaceTimer === undefined) {
      this.#replaceTimer = setTimeout(() => this.#flushReplace(), BINDING_LIMITS.replaceMergeMs);
    }
  }

  #flushReplace(): void {
    clearTimeout(this.#replaceTimer);
    this.#replaceTimer = undefined;
    const p = this.#pendingReplace;
    this.#pendingReplace = null;
    if (p && !this.#released) this.#applyReplace(p.route, p.state, "replace");
  }

  #applyReplace(route: string, state: unknown, t: string): void {
    const url = this.#mapRoute(route, t);
    if (url === null) return;
    const canonical = this.routeFor(url) ?? route;
    this.#note({ dir: "in", t, route });
    const loc = this.#adapter.current();
    const prev = this.#slotOf(loc);
    const slot = this.#newSlot(canonical, this.#place(state), this.#ctx.table.index);
    if (prev?.scroll) slot.scroll = prev.scroll;
    this.#route = canonical;
    this.#adopt(slot, state);
    void this.#navigate(url, true, this.#entryState(slot, loc.state));
    this.#afterEntry();
    this.#inst.routed(canonical, { kind: "replace", hostUrl: url });
  }

  #go(delta: number, ack: number): void {
    if (ack < this.#seq) return this.#diag("stale-ack", "in", "go");
    this.#note({ dir: "in", t: "go", delta, ack });
    if (this.#traversing) {
      // One traversal at a time: engines merge back-to-back history.go calls differently.
      this.#goQueued += delta;
      return;
    }
    this.#traverse(delta);
  }

  #traverse(delta: number): void {
    let d = Math.max(-BINDING_LIMITS.goMax, Math.min(BINDING_LIMITS.goMax, delta));
    if (!this.options.allowLeave) d = this.#ctx.table.clampGo(d);
    if (d !== delta) this.#diag("go-clamped", "in", "go");
    if (d === 0) return;
    this.#traversing = true;
    this.#flushReplace();
    if (this.#adapter.go) this.#adapter.go(d);
    else this.#ctx.table.env.go(d);
  }

  // —— the host's history ——

  #hostChanged(loc: HostLocation, kind: HostNavigationKind): void {
    if (this.#released) return;
    const href = hrefOf(loc);
    if (kind === "push" || kind === "replace") {
      const i = this.#expect.findIndex((e) => e.replace === (kind === "replace") && sameRoute(e.url, href));
      if (i >= 0) {
        // Our own navigation (or another binding's, which left this one's part of the URL as it was).
        this.#expect.splice(0, i + 1);
        return;
      }
    } else {
      this.#expect = [];
    }
    const route = this.#routeOf(loc);
    const traverse = kind === "traverse" || kind === "unknown";
    if (traverse) {
      this.#traversing = false;
      // A replace still merging belongs to the entry the user left.
      clearTimeout(this.#replaceTimer);
      this.#replaceTimer = undefined;
      this.#pendingReplace = null;
      this.#ctx.table.entryChanged();
    } else if (kind === "push" && !this.#ownedPush(loc)) {
      this.#ctx.table.foreignPush();
    }
    if (route === null) {
      // The URL is no longer this binding's (the host left the bound page); its component will release it.
      this.#note({ dir: "host", t: kind });
      return this.#afterTraverse();
    }
    let slot = this.#slotOf(loc);
    if (slot && !sameRoute(slot.route, route)) {
      // The entry's state does not match its URL (a host router rewrote it): the URL wins, the state is gone.
      this.#diag("slot-mismatch", "host", kind, route);
      slot = undefined;
    }
    if (traverse && slot) this.#ctx.table.setIndex(slot.i);
    else if (traverse) this.#ctx.table.setIndex(this.#anyIndex(loc));
    const changed = !sameRoute(route, this.#route) || (slot?.id ?? null) !== this.#slotId;
    if (!changed) return this.#afterTraverse();
    this.#note({ dir: "host", t: kind, route });
    this.#route = route;
    this.#adopt(slot);
    if (!traverse && !slot && this.#adapter.stateful !== false) {
      // The host navigated under the binding by itself: record the binding's slot in the entry it made.
      const own = this.#newSlot(route, null, this.#ctx.table.index);
      this.#adopt(own);
      void this.#navigate(href, true, this.#entryState(own, loc.state));
    }
    if (this.#shim === "mirror") {
      this.#inst.replaceLocation(route);
      this.#inst.setFrameName(this.frameName());
    } else {
      this.#sendPop(traverse ? "traverse" : "host", slot?.scroll);
    }
    this.#inst.routed(route, { kind: "pop", hostUrl: href });
    this.#afterTraverse();
  }

  #afterTraverse(): void {
    const q = this.#goQueued;
    this.#goQueued = 0;
    if (q !== 0) this.#traverse(q);
  }

  /** A push the adapter reports that a binding of this page made (another binding's echo). */
  #ownedPush(loc: HostLocation): boolean {
    const b = loc.state?.b;
    if (!b) return false;
    return Object.values(b).some((s) => s && s.i === this.#ctx.table.index);
  }

  #anyIndex(loc: HostLocation): number | null {
    for (const s of Object.values(loc.state?.b ?? {})) if (s && Number.isSafeInteger(s.i)) return s.i;
    return null;
  }

  #sendPop(cause: "traverse" | "host", scroll?: HistoryScroll): void {
    if (this.options.hostNavigation === "reload" && (this.#state === null || this.#state === undefined)) {
      // Routers that drive traversals by their own history state (Next.js, SvelteKit) ignore an entry without it: the
      // frame loads the route instead, in place, and the router writes its state for the entry as it starts.
      this.#pendingPop = null;
      this.#awaitDoc = { route: this.#route, retries: 0 };
      this.#inst.setFrameName(this.frameName());
      this.#note({ dir: "out", t: "reload", route: this.#route });
      this.#inst.replaceLocation(this.#route);
      return;
    }
    const msg: HistoryPopMessage = {
      graft: "history",
      t: "pop",
      route: this.#route,
      state: this.#state ?? null,
      i: this.#ctx.table.index,
      length: this.#ctx.table.env.historyLength(),
      seq: ++this.#seq,
      cause,
    };
    if (scroll) msg.scroll = scroll;
    this.#pendingPop = { msg, retries: 0 };
    this.#inst.setFrameName(this.frameName());
    this.#post(msg);
  }

  #afterEntry(): void {
    this.#inst.setFrameName(this.frameName());
    this.#post(this.#syncMsg());
  }

  #syncMsg(): HistoryHostMessage {
    return { graft: "history", t: "sync", i: this.#ctx.table.index, length: this.#ctx.table.env.historyLength(), seq: this.#seq };
  }

  #seedObject(): HistorySeed {
    const seed: HistorySeed & { seq?: number } = {
      v: HISTORY_VERSION,
      route: this.#route,
      i: this.#ctx.table.index,
      length: this.#ctx.table.env.historyLength(),
      host: this.#ctx.table.env.origin,
      mode: "host",
      seq: this.#seq,
      titles: true,
    };
    if (this.#state !== null && this.#state !== undefined) seed.state = this.#state;
    return seed;
  }

  #post(msg: HistoryHostMessage): void {
    if (!this.#inst.postHistory(msg)) return;
    const e: Omit<BindingLogEntry, "at"> = { dir: "out", t: msg.t };
    if ("route" in msg) e.route = msg.route;
    if (msg.seq !== undefined) e.seq = msg.seq;
    this.#note(e);
  }

  // —— fallbacks ——

  #noShim(): void {
    if (this.#shim !== "waiting" || this.#released) return;
    this.#diag("history-shim-missing");
    if (this.options.fallback === "refuse") {
      this.#ctx.logger.warn("graft: " + this.#inst.appId + " did not start its history shim; releasing binding " + this.key + " (fallback \"refuse\")");
      this.release();
      return;
    }
    this.#ctx.logger.warn("graft: " + this.#inst.appId + " did not start its history shim; binding " + this.key + " mirrors its reported route");
    this.#shim = "mirror";
  }

  // —— helpers ——

  #extra(): string[] | undefined {
    return this.mapping.mode === "path" ? this.#ctx.table.paramNames() : undefined;
  }

  /** The app route of a host location; null when it is outside a path binding's path. */
  #routeOf(loc: HostLocation): string | null {
    const route = fromHostUrl(this.mapping, loc, this.#extra());
    if (route !== null || this.mapping.mode === "path") return route;
    // A parameter value that is not a route (edited by hand, cut short): the app's root.
    this.#diag("invalid-route", "host", "url", hrefOf(loc).slice(0, 200));
    return "/";
  }

  #slotOf(loc: HostLocation | undefined): GraftSlot | undefined {
    if (this.#adapter.stateful === false) {
      const rec = this.#ctx.table.store.getRecord(this.key, loc ? hrefOf(loc) : "");
      return isSlot(rec) ? rec : undefined;
    }
    const s = loc?.state;
    if (!s || s.v !== 2 || typeof s.b !== "object" || s.b === null) return undefined;
    const slot = (s.b as Record<string, unknown>)[this.key];
    return isSlot(slot) ? slot : undefined;
  }

  /** The host URL for an app route, or null with the reason noted. */
  #mapRoute(route: string, t = "navigate"): string | null {
    if (this.options.filter && !this.options.filter(route)) {
      this.#diag("filtered", "in", t, route);
      return null;
    }
    const url = toHostUrl(this.mapping, route, this.#adapter.current(), this.#extra());
    if (url === null) this.#outside(route, t);
    return url;
  }

  #outside(route: string, t: string): void {
    // Outside the scope, or not a route: the host URL stays (docs/design/07 §3.1).
    const code: BindingDiag =
      canonicalRoute(route) !== null ? "out-of-scope" : new TextEncoder().encode(route).length > HISTORY_LIMITS.routeBytes ? "too-large" : "invalid-route";
    this.#diag(code, "in", t, route.slice(0, 200));
  }

  #place(state: unknown): { state?: unknown; ref?: string } {
    const p = this.#ctx.table.store.place(this.key, slotId(), state);
    if (p.dropped) this.#diag("state-dropped");
    return p.ref ? { ref: p.ref } : p.state !== undefined ? { state: p.state } : {};
  }

  #newSlot(route: string, placed: { state?: unknown; ref?: string } | null, i = this.#ctx.table.index): GraftSlot {
    const slot: GraftSlot = { app: this.#inst.appId, id: slotId(), route, i };
    if (placed?.state !== undefined) slot.state = placed.state;
    if (placed?.ref) slot.ref = placed.ref;
    return slot;
  }

  /** The current entry's slot is this one; state: the app state when the caller has it at hand. */
  #adopt(slot: GraftSlot | undefined, state?: unknown): void {
    this.#slotId = slot?.id ?? null;
    this.#state = state !== undefined ? state : slot ? this.#ctx.table.store.read(this.key, slot) : null;
  }

  /** The graft object for an entry: this binding's slot, the other bindings' slots of base kept. */
  #entryState(slot: GraftSlot, base?: GraftEntryState): GraftEntryState {
    const b: Record<string, GraftSlot> = {};
    if (base && base.v === 2 && base.b && typeof base.b === "object") {
      for (const [k, s] of Object.entries(base.b)) if (k !== this.key && isSlot(s)) b[k] = { ...s, i: slot.i };
    }
    b[this.key] = slot;
    return { v: 2, b };
  }

  #navigate(url: string, replace: boolean, state: GraftEntryState): Promise<void> {
    if (this.#adapter.stateful === false) this.#ctx.table.store.setRecord(this.key, url, state.b[this.key]);
    const exp = { url, replace };
    this.#expect.push(exp);
    if (this.#expect.length > 20) this.#expect.shift();
    let r: void | Promise<void>;
    try {
      r = this.#adapter.navigate(url, { replace, ...(this.#adapter.stateful === false ? {} : { state }) });
    } catch (e) {
      this.#navFailed(exp, e);
      return Promise.resolve();
    }
    return Promise.resolve(r).catch((e) => this.#navFailed(exp, e));
  }

  /** The host router refused (a guard): the app goes back to what the host URL says. */
  #navFailed(exp: PendingNav, e: unknown): void {
    this.#expect = this.#expect.filter((x) => x !== exp);
    this.#diag("host-navigation-failed", "host", "navigate", exp.url);
    this.#ctx.logger.debug("graft: host navigation to " + exp.url + " failed", e);
    if (this.#released) return;
    const loc = this.#adapter.current();
    const route = this.#routeOf(loc);
    if (route === null) return;
    const slot = this.#slotOf(loc);
    this.#route = route;
    this.#adopt(slot && sameRoute(slot.route, route) ? slot : undefined);
    this.#sendPop("host", slot?.scroll);
    this.#inst.routed(route, { kind: "pop", hostUrl: hrefOf(loc) });
  }

  #take(): boolean {
    const now = this.#ctx.table.env.now();
    this.#tokens = Math.min(BINDING_LIMITS.pushBurst, this.#tokens + ((now - this.#tokensAt) / 1000) * BINDING_LIMITS.pushRate);
    this.#tokensAt = now;
    if (this.#tokens < 1) return false;
    this.#tokens -= 1;
    return true;
  }

  #note(e: Omit<BindingLogEntry, "at">): void {
    const entry = { at: this.#ctx.table.env.now(), ...e };
    this.#log.push(entry);
    if (this.#log.length > BINDING_LIMITS.log) this.#log.shift();
    this.#ctx.onLog?.(entry);
  }

  #diag(code: BindingDiag, dir: BindingLogEntry["dir"] = "host", t: string = code, route?: string): void {
    this.#counts[code] = (this.#counts[code] ?? 0) + 1;
    this.#note({ dir, t, diag: code, ...(route !== undefined ? { route } : {}) });
    this.#ctx.logger.debug("graft: binding " + this.key + ": " + code + (route !== undefined ? " " + route : ""));
  }

  diagnostics(): BindingDiagnostics {
    return {
      key: this.key,
      mode: this.mode,
      appId: this.#inst.appId,
      instanceId: this.#inst.id,
      route: this.#route,
      hostUrl: hrefOf(this.#adapter.current()),
      shim: this.#shim,
      seq: this.#seq,
      entries: { back: -this.#ctx.table.clampGo(-1000), forward: this.#ctx.table.clampGo(1000) },
      counts: { ...this.#counts },
      messages: [...this.#log],
    };
  }
}

function isSlot(v: unknown): v is GraftSlot {
  if (!v || typeof v !== "object") return false;
  const s = v as Record<string, unknown>;
  return typeof s.id === "string" && typeof s.route === "string" && typeof s.app === "string" && Number.isSafeInteger(s.i);
}
