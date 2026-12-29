/**
 * The history shim (docs/design/07 §5): the app side of route binding. The runtime inserts it as /__graft/history.js,
 * first in the head of a bindable app's HTML documents, before any of its scripts; @graftweb/app/history installs it
 * from a module where a document's own CSP refuses that script. Inactive unless the host bound the frame (a seed in
 * the frame name, §6). Then the frame adds no session history entries of its own: the host owns them.
 * - history.pushState becomes a local replaceState plus a "push" message; the host pushes on its own URL.
 * - history.replaceState is applied locally and reported as "replace".
 * - A host traversal arrives as "pop": the entry's route and state are put in place with replaceState and a synthetic
 *   popstate (and hashchange) is dispatched, so routers handle it as a real traversal.
 * - history.back/forward/go go to the host; history.length is virtual (the host's index and length).
 * - Navigations that would add an entry without pushState (fragments, Navigation API routers, links no router
 *   handled, GET forms, documents of a multi-page site) are redone as replace navigations and reported as "push".
 * In isolated mode the shim keeps the entries itself and reports every change as a replace.
 */
import { decodeFrameName, isHistoryHostMessage, HISTORY_LIMITS, HISTORY_VERSION } from "./history.js";
import type { HistoryMode, HistoryPopMessage, HistoryScroll, HistorySeed } from "./history.js";

/** What a pop gives the app's own handler (__graftHistory.onPop). */
export interface HistoryPopEvent {
  route: string;
  state: unknown;
  cause: "traverse" | "host";
}

/** globalThis.__graftHistory while the shim is active (docs/design/07 §5.4). */
export interface GraftHistoryShim {
  readonly v: 1;
  readonly mode: HistoryMode;
  /** The host owns the history (mode "host"). */
  readonly bound: boolean;
  /** Virtual index and length: the host's, updated on push, pop and sync. */
  readonly index: number;
  readonly length: number;
  /**
   * Take over pops: the shim puts the entry's route and state in place, then calls fn instead of dispatching popstate
   * and hashchange, and restores the scroll position once fn settles. With traverse false only the host's own
   * navigations (cause "host") go to fn. One handler at a time: a later one replaces it. Returns the removal.
   */
  onPop(fn: (e: HistoryPopEvent) => void | Promise<void>, opts?: { traverse?: boolean }): () => void;
  /** index or length changed. */
  onChange(fn: () => void): () => void;
}

export interface HistoryShimOptions {
  /** "mpa": every route is a document of its own (routes.mode "static"). Default "spa". */
  mode?: "spa" | "mpa";
  /** The seed; default the one in the frame name. */
  seed?: HistorySeed | null;
}

type Pop = Pick<HistoryPopMessage, "route" | "state" | "scroll"> & Partial<Pick<HistoryPopMessage, "i" | "length" | "seq" | "cause">>;
type Nav = EventTarget & { navigate(url: string, o?: object): unknown; back(): unknown; forward(): unknown; currentEntry: unknown };
interface NavigateEvent extends Event {
  navigationType: string; downloadRequest: unknown; formData: unknown; hashChange: boolean; info: unknown;
  destination: { url: string; getState(): unknown }; sourceElement?: Element | null;
}

const PUSH_KEY = "graft:history:push";
const POP_KEY = "graft:history:pop";
const NAME_KEY = "graft:history:name";
const ISO_KEY = "graft:history:entries";
const SEED_KEY = "graft:history:seed";
const num = (v: unknown): v is number => typeof v === "number";
const def = Object.defineProperty;

/**
 * Installs the shim in a window, once: nothing when the window is not a bound app frame (no seed), or the shim is
 * already there. Without a seed it waits for one in a sync from the host (§6.2).
 */
export function installHistoryShim(win: Window, opts: HistoryShimOptions = {}): void {
  const g = win as Window & { __graftHistory?: unknown; __graftHistoryWait?: boolean };
  if (win.parent === win || g.__graftHistory || g.__graftHistoryWait) return;
  const seed = opts.seed !== undefined ? opts.seed : latest(win, decodeFrameName(win.name)?.seed ?? null);
  if (seed) return activate(win as Window & typeof globalThis, seed, opts.mode === "mpa" ? "mpa" : "spa", false);
  g.__graftHistoryWait = true;
  const wait = (e: MessageEvent) => {
    const m = e.data;
    const s = e.source === win.parent && isHistoryHostMessage(m) && m.t === "sync" ? m.seed : null;
    if (!s || e.origin !== s.host) return;
    win.removeEventListener("message", wait);
    activate(win as Window & typeof globalThis, s, opts.mode === "mpa" ? "mpa" : "spa", true);
  };
  win.addEventListener("message", wait);
}

/**
 * The seed for a document that is not its frame's first: Chromium and WebKit keep the name a frame was created with,
 * so the documents after the first read a seed that may predate the host's later entries (§6.2). The shim keeps the
 * latest one in sessionStorage, under the name it started from; the newer of the two wins, the kept one on a tie.
 */
function latest(win: Window, named: HistorySeed | null): HistorySeed | null {
  if (!named || named.mode === "isolated") return named;
  try {
    const k = JSON.parse(win.sessionStorage.getItem(SEED_KEY) ?? "null") as { name?: unknown; seed?: unknown } | null;
    const kept = k && k.name === win.name ? decodeFrameName("graft:-\n" + JSON.stringify(k.seed))?.seed : null;
    if (kept && (kept.seq ?? 0) >= (named.seq ?? 0)) return { ...kept, host: named.host, mode: named.mode, ...(named.titles ? { titles: true as const } : {}) };
  } catch { /* storage blocked: the name's seed */ }
  return named;
}

function activate(w: Window & typeof globalThis, seed: HistorySeed, mode: "spa" | "mpa", late: boolean): void {
  const parent = w.parent;
  const h = w.history;
  const P = w.History.prototype;
  const loc = w.location;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const on = w.addEventListener.bind(w) as (type: string, fn: (e: any) => void, o?: AddEventListenerOptions | boolean) => void;
  const ss = (k: string, v?: string | null): string | null => {
    try {
      const s = w.sessionStorage;
      if (v === undefined) return s.getItem(k);
      if (v === null) s.removeItem(k);
      else s.setItem(k, v);
    } catch { /* storage blocked */ }
    return null;
  };
  const take = (k: string): unknown => { const v = ss(k); ss(k, null); try { return v === null ? null : JSON.parse(v); } catch { return null; } };
  // A record for the next document is good for a few seconds: a navigation that never committed (a 204, a download)
  // leaves one behind, which a later document must not take for its own.
  const taken = (k: string) => { const r = take(k) as { at?: unknown } | null; return r && num(r.at) && Math.abs(Date.now() - r.at) < 10_000 ? r : null; };
  const isolated = seed.mode === "isolated";
  const nav = (w as unknown as { navigation?: Nav }).navigation;
  const navApi = !!nav && typeof nav.addEventListener === "function";
  const native = P.replaceState;
  const route = () => loc.pathname + loc.search + loc.hash;
  let stopped = false;
  let ack = seed.seq ?? 0;

  // window.name: the seed stays the browsing context's name; the app reads and writes a value of its own.
  const nameDesc = Object.getOwnPropertyDescriptor(w, "name");
  const realName = w.name;
  let name = ss(NAME_KEY) ?? realName.split("\n")[0]!;
  try {
    def(w, "name", { configurable: true, enumerable: true, get: () => name, set: (v) => { name = String(v); ss(NAME_KEY, name); } });
  } catch { /* the real name then */ }

  // Messages go to the seed's host once it is known to be the embedder: location.ancestorOrigins where there is one,
  // the runtime's host origins otherwise (Firefox). Until then they wait.
  let queue: object[] | null = [];
  const post = (m: object) => { try { parent.postMessage(m, seed.host); } catch { /* a state that does not clone */ } };
  // The latest seed, for the frame's next document (latest()). A state JSON does not keep as it is stays out: the
  // host's sync brings it.
  const keepSeed = (r: string = route(), state: unknown = h.state) => {
    if (isolated) return;
    const base = { v: HISTORY_VERSION, route: r, i: vidx, length: vlen, seq: ack, host: seed.host, mode: seed.mode };
    let v: string;
    try {
      v = JSON.stringify({ name: realName, seed: { ...base, state } }, function (this: Record<string, unknown>, k, x) {
        const o = this[k];
        if (o === undefined || (typeof o === "number" && !isFinite(o)) || (o !== null && typeof o === "object" && !Array.isArray(o) && ![Object.prototype, null].includes(Object.getPrototypeOf(o)))) throw 0;
        return x;
      });
      if (v.length > HISTORY_LIMITS.seedStateBytes) throw 0;
    } catch {
      v = JSON.stringify({ name: realName, seed: { ...base, ref: true } });
    }
    ss(SEED_KEY, v);
  };
  const send = (m: { t: string; route?: string; state?: unknown; [k: string]: unknown }) => {
    if (stopped) return;
    if (m.route) keepSeed(m.route, m.state);
    const msg = { graft: "history", ...m, ack };
    if (queue) queue.push(msg);
    else post(msg);
  };
  const verified = (ok: boolean) => {
    const q = queue ?? [];
    queue = null;
    if (!ok) return stop();
    q.forEach(post);
  };

  // Seed: a router that reads history.state while it initialises (reload, deep link into an older entry) sees the
  // state it wrote for this entry. A state left out of the seed (ref) comes with the first sync.
  const seedState = (s: unknown) => { if (s != null && h.state === null && seed.route === route()) native.call(h, s, "", loc.href); };
  if (!seed.ref) seedState(seed.state);

  // Isolated: the entries are the shim's, kept across the documents of a multi-page site.
  const saved = isolated ? (take(ISO_KEY) as { e: Pop[]; i: number } | null) : null;
  const entries: Pop[] = saved?.e ?? [{ route: route(), state: h.state }];
  let vidx = isolated ? (saved?.i ?? 0) : seed.i;
  let vlen = isolated ? entries.length : seed.length;
  const keep = () => { if (isolated) ss(ISO_KEY, JSON.stringify({ e: entries, i: vidx })); };
  try { def(h, "length", { configurable: true, get: () => vlen }); } catch { /* the real length then */ }
  const changes = new Set<() => void>();
  const sync = (m: { i?: unknown; length?: unknown; seq?: unknown }) => {
    const [i, l] = [vidx, vlen];
    if (num(m.i)) vidx = m.i;
    if (num(m.length)) vlen = m.length;
    if (num(m.seq)) ack = m.seq;
    if (i !== vidx || l !== vlen) changes.forEach((f) => f());
  };

  // A Navigation API router reacts to a traversal with a navigation of its own, sometimes a push to the URL already
  // in place, and so does an SDK that handles pops itself: neither is a new entry.
  let popHref: string | null = null;
  const followsPop = (url: string | URL | null | undefined) => popHref !== null && new URL(String(url ?? loc.href), loc.href).href === popHref;

  // User input since the last entry (Safari skips entries added without it, §9.5), and the scroll position at the
  // input that started a navigation: routers that render before pushState have already changed the page by then.
  let input = false;
  let inputScroll: (HistoryScroll & { at: number }) | null = null;
  for (const t of ["pointerdown", "keydown", "touchstart", "click"]) on(t, (e: Event) => {
    if (!e.isTrusted) return;
    input = true;
    inputScroll = { x: w.scrollX, y: w.scrollY, at: performance.now() };
  }, true);
  const autoScroll = () => h.scrollRestoration === "auto";
  const leaving = (): HistoryScroll | undefined => {
    if (!autoScroll()) return undefined;
    const s = inputScroll && performance.now() - inputScroll.at < 1000 ? inputScroll : { x: w.scrollX, y: w.scrollY };
    inputScroll = null;
    return { x: s.x, y: s.y };
  };
  const user = () => { const u = input; input = false; return u; };

  let busy = false;
  let applying = false;
  const replaceHere = (state: unknown, url?: string | URL | null) => {
    busy = true;
    try { native.call(h, state, "", url); } finally { busy = false; }
  };
  const report = (real?: boolean) => {
    if (isolated) entries[vidx] = { ...entries[vidx], route: route(), state: h.state };
    keep();
    send({ t: "replace", route: route(), state: h.state, real });
  };
  const push = (scroll: HistoryScroll | undefined, u: boolean, arrived?: boolean) => {
    popHref = null;
    if (isolated) {
      entries[vidx] = { ...entries[vidx]!, scroll };
      entries.length = vidx + 1;
      entries.push({ route: route(), state: h.state });
      sync({ i: vidx + 1, length: vidx + 2 });
      return report();
    }
    sync({ i: vidx + 1, length: vidx + 2 });
    send({ t: "push", route: route(), state: h.state, scroll, user: u, arrived });
  };

  h.pushState = function (state: unknown, title: string, url?: string | URL | null) {
    if (stopped) return P.pushState.call(h, state, title, url);
    const f = followsPop(url);
    const scroll = f ? undefined : leaving();
    replaceHere(state, url);
    if (f) report();
    else push(scroll, user());
  };
  h.replaceState = function (state: unknown, _title: string, url?: string | URL | null) {
    replaceHere(state, url);
    if (!applying && !stopped) report();
  };
  let delta = 0;
  h.go = function (d?: number) {
    if (stopped) return P.go.call(h, d);
    const n = Math.trunc(Number(d) || 0);
    if (n === 0) return loc.reload();
    // Calls in one task are one traversal: engines differ in how they combine them.
    if (delta === 0) queueMicrotask(() => { const x = delta; delta = 0; traverse(x); });
    delta += n;
  };
  h.back = () => h.go(-1);
  h.forward = () => h.go(1);
  const traverse = (d: number) => {
    if (!isolated) return send({ t: "go", delta: d });
    const i = Math.max(0, Math.min(entries.length - 1, vidx + d));
    if (i === vidx) return;
    // The new document of a multi-page site reads the index.
    vidx = i;
    keep();
    apply({ ...entries[i]!, i, length: entries.length, cause: "traverse" });
    report();
  };

  const fireHash = (oldURL: string) => {
    if (new URL(oldURL).hash !== loc.hash) w.dispatchEvent(new w.HashChangeEvent("hashchange", { oldURL, newURL: loc.href }));
  };
  // The scroll restoration of a real traversal, for apps that leave it on "auto". Routers render after popstate, often
  // asynchronously and late (Solid Router in a transition; in Safari later than a few frames): keep at it for two
  // seconds, on timers rather than animation frames (which a cross-origin frame may get few of), until user input.
  let restoring = 0;
  const restore = (pos?: HistoryScroll) => {
    if (!pos || !autoScroll()) return;
    const id = ++restoring;
    const end = performance.now() + 2000;
    const halt = () => { restoring = id + 1; };
    for (const t of ["wheel", "touchstart", "keydown", "pointerdown"]) on(t, halt, { once: true, passive: true });
    const step = () => {
      if (restoring !== id || performance.now() > end) return;
      if (Math.abs(w.scrollY - pos.y) > 1 || Math.abs(w.scrollX - pos.x) > 1) w.scrollTo(pos.x, pos.y);
      setTimeout(step, 16);
    };
    step();
  };

  // Routers that drive traversals from history.state alone ignore an entry without the state they wrote: Next.js
  // returns on a null state, SvelteKit without its history index only updates its URL (and then takes no later
  // traversal back to its own entries for one). Such an entry, which the host made, is a document of its own for them.
  const stateDriven = () => "__next_f" in w || "__NEXT_DATA__" in w || Object.keys(w).some((k) => k.startsWith("__sveltekit_"));
  let pops = 0;
  let handler: { fn: (e: HistoryPopEvent) => void | Promise<void>; traverse: boolean } | null = null;
  // A traversal, or a host navigation that changed this app's route: the entry's route and state take the place of
  // the current ones, as a real traversal would have done.
  const apply = (m: Pop) => {
    const before = vidx;
    sync(m);
    input = false;
    const to = new URL(m.route, loc.href);
    if (to.origin !== loc.origin) return;
    const elsewhere = to.pathname !== loc.pathname || to.search !== loc.search;
    if (elsewhere && (mode === "mpa" || (m.state == null && !handler && stateDriven()))) {
      // Another document. A later traversal can arrive while it loads: the newest target is kept, and the document
      // that loads goes on to it.
      ss(POP_KEY, JSON.stringify({ href: to.href, ack, at: Date.now() }));
      keepSeed(to.pathname + to.search + to.hash, m.state ?? null);
      return loc.replace(to.href);
    }
    const oldURL = loc.href;
    applying = true;
    try { replaceHere(m.state === undefined ? null : m.state, to.href); } finally { applying = false; }
    keepSeed();
    popHref = to.href;
    const cause = m.cause === "host" ? "host" : "traverse";
    if (handler && (handler.traverse || cause === "host")) {
      const done = () => restore(m.scroll);
      try { Promise.resolve(handler.fn({ route: route(), state: h.state, cause })).then(done, done); } catch (e) { done(); setTimeout(() => { throw e; }); }
      return;
    }
    if (navApi && !isolated && num(m.i) && m.i !== before) {
      // A Navigation API router that blocks the traversal (a guard) cancels the navigation that follows it: undo the
      // host's traversal, as a cancelled traversal would have left the browser where it was. Not when the navigation
      // was only superseded by the router's next one (an AbortError, as on a second traversal in a row), and only for
      // the latest traversal.
      const gen = ++pops;
      const n = nav!;
      const done = () => { n.removeEventListener("navigateerror", undo); n.removeEventListener("navigatesuccess", done); };
      const undo = (e: Event) => {
        done();
        if (gen !== pops || (e as ErrorEvent).error?.name === "AbortError") return;
        popHref = null;
        send({ t: "go", delta: before - m.i! });
      };
      n.addEventListener("navigateerror", undo);
      n.addEventListener("navigatesuccess", done);
    }
    w.dispatchEvent(new w.PopStateEvent("popstate", { state: h.state }));
    fireHash(oldURL);
    restore(m.scroll);
  };

  const onMessage = (e: MessageEvent) => {
    const m = e.data;
    if (stopped || e.source !== parent || e.origin !== seed.host || !isHistoryHostMessage(m)) return;
    if (m.t === "sync") {
      sync(m);
      if ("state" in m) seedState(m.state);
      keepSeed();
    } else if (!isolated) apply(m);
  };
  on("message", onMessage);

  // A push redone as a replace navigation: it commits in this document (a Navigation API router intercepted it, see
  // currententrychange) or loads a new one. A message posted right before a document unloads can be lost, so the new
  // document reports the push itself from a sessionStorage record (the frame's sessionStorage survives its navigations).
  let pending: { scroll?: HistoryScroll; user: boolean } | null = null;
  const pushAsReplace = (u: URL, go: () => unknown) => {
    const p = { scroll: leaving(), user: user() };
    ss(PUSH_KEY, JSON.stringify({ route: u.pathname + u.search + u.hash, ack, at: Date.now(), ...p }));
    if (navApi) pending = p;
    let r: unknown;
    try { r = go(); } catch (e) { pending = null; ss(PUSH_KEY, null); throw e; }
    (r as { committed?: Promise<unknown> } | undefined)?.committed?.catch(() => ss(PUSH_KEY, null));
    return r;
  };
  const fragmentPush = (url: string) => {
    const oldURL = loc.href;
    h.pushState(null, "", url);
    fireHash(oldURL);
    const raw = new URL(url).hash.slice(1);
    let id = raw;
    try { id = decodeURIComponent(raw); } catch { /* not percent-encoded UTF-8: the fragment as it is */ }
    if (id) w.document.getElementById(id)?.scrollIntoView();
  };
  const sameDoc = (u: URL) => u.pathname === loc.pathname && u.search === loc.search;
  const self = (t: string | null | undefined) => !t || /^_self$/i.test(t);

  // Link clicks and form submissions are decided last, after every other listener ran (routers handle their links on
  // the document or the window and call preventDefault): a bubble listener added to the window during its capture
  // phase runs after the window's own bubble listeners.
  const last = (type: string, fn: (e: Event) => void) => on(type, () => on(type, fn, { once: true }), true);
  last("click", (ev) => {
    const e = ev as MouseEvent;
    if (stopped || e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
    const a = (e.target as Element | null)?.closest?.("a[href],area[href]") as HTMLAnchorElement | null | undefined;
    if (!a || !self(a.getAttribute("target")) || a.hasAttribute("download")) return;
    const u = new URL(a.href, loc.href);
    if (u.origin !== loc.origin || u.href === loc.href) return;
    e.preventDefault();
    if (sameDoc(u) && u.hash) fragmentPush(u.href);
    else if (navApi) pushAsReplace(u, () => navNavigate!.call(nav, u.href, { history: "replace" }));
    else pushAsReplace(u, () => loc.replace(u.href));
  });
  // GET forms, without the Navigation API (with it, the navigate listener below takes them). POST forms keep their
  // native behavior: their body cannot be replayed with location.replace.
  if (!navApi) last("submit", (ev) => {
    const e = ev as SubmitEvent;
    const f = e.target as HTMLFormElement;
    const s = e.submitter;
    const attr = (n: string) => s?.getAttribute("form" + n) ?? f.getAttribute(n);
    if (stopped || e.defaultPrevented || (attr("method") || "get").toLowerCase() !== "get" || !self(attr("target"))) return;
    const u = new URL(attr("action") || "", loc.href);
    if (u.origin !== loc.origin) return;
    u.search = new URLSearchParams([...new FormData(f, s)].map(([k, v]) => [k, typeof v === "string" ? v : v.name])).toString();
    e.preventDefault();
    pushAsReplace(u, () => loc.replace(u.href));
  });

  let navNavigate: Nav["navigate"] | undefined;
  let redirect: ((url: string, o?: { history?: string }) => unknown) | undefined;
  const PC = (w as unknown as { NavigationPrecommitController?: { prototype: { redirect?: typeof redirect } } }).NavigationPrecommitController?.prototype;
  if (navApi) {
    const n = nav!;
    navNavigate = Object.getPrototypeOf(n).navigate;
    n.navigate = function (url: string, o: { history?: string } = {}) {
      const u = new URL(url, loc.href);
      if (stopped || o.history === "replace" || u.origin !== loc.origin || (o.history !== "push" && u.href === loc.href)) return navNavigate!.call(n, url, o);
      if (followsPop(u)) return navNavigate!.call(n, url, { ...o, history: "replace" });
      return pushAsReplace(u, () => navNavigate!.call(n, u.href, { ...o, history: "replace" }));
    };
    // A precommit handler can turn the navigation back into a push (Angular's withExperimentalPlatformNavigation
    // commits through controller.redirect(url, { history: "push" })).
    if (PC && typeof PC.redirect === "function") {
      redirect = PC.redirect;
      PC.redirect = function (this: unknown, url: string, o?: { history?: string }) {
        if (!stopped && o?.history === "push") {
          if (followsPop(url)) pending = null;
          else pending ??= { scroll: leaving(), user: user() };
          o = { ...o, history: "replace" };
        }
        return redirect!.call(this, url, o);
      };
    }
    // No entries of its own: traversals go to the host; the promises settle when the traversal arrives.
    const back = (d: number) => () => {
      h.go(d);
      const done = new Promise((r) => on("popstate", () => r(n.currentEntry), { once: true }));
      return { committed: done, finished: done };
    };
    n.back = back(-1);
    n.forward = back(1);
    // Push navigations left (location.hash = …, location.assign(…), links and GET forms): cancelled and redone as
    // replace navigations. Registered before any router's listener.
    n.addEventListener("navigate", (ev) => {
      const e = ev as NavigateEvent;
      if (stopped || e.navigationType !== "push" || !e.cancelable || e.downloadRequest != null || e.formData) return;
      const u = new URL(e.destination.url);
      if (u.origin !== loc.origin || !self(e.sourceElement?.getAttribute("target"))) return;
      e.preventDefault();
      if (e.hashChange) return fragmentPush(u.href);
      pushAsReplace(u, () => navNavigate!.call(n, u.href, { history: "replace", state: e.destination.getState(), info: e.info }));
    });
    // Same-document commits that bypass history.pushState/replaceState (a Navigation API router intercepting a
    // navigation): a converted push, or the router's own replace navigations.
    let reported = route();
    n.addEventListener("currententrychange", () => {
      if (stopped) return;
      if (pending) {
        const p = pending;
        pending = null;
        ss(PUSH_KEY, null);
        push(p.scroll, p.user);
      } else if (route() !== reported && !applying && !busy) report();
      reported = route();
    });
  }
  // A real entry slipped through (location.hash = … or a document navigation without the Navigation API): the browser
  // traverses it on its own. The host URL follows with a replace; the entry stays in the joint history.
  const real = (e: Event) => { if (e.isTrusted && !stopped) report(true); };
  on("hashchange", real);
  on("popstate", real);

  /** Back to the browser's own history: the host could not be verified. */
  function stop(): void {
    stopped = true;
    for (const k of ["pushState", "replaceState", "go", "back", "forward", "length"]) delete (h as unknown as Record<string, unknown>)[k];
    if (nav) for (const k of ["navigate", "back", "forward"]) delete (nav as unknown as Record<string, unknown>)[k];
    if (PC && redirect) PC.redirect = redirect;
    if (nameDesc) try { def(w, "name", nameDesc); } catch { /* none */ }
    delete (w as { __graftHistory?: unknown }).__graftHistory;
  }

  const api: GraftHistoryShim = {
    v: HISTORY_VERSION,
    mode: seed.mode,
    bound: !isolated,
    get index() { return vidx; },
    get length() { return vlen; },
    onPop(fn, o) {
      const me = { fn, traverse: o?.traverse !== false };
      handler = me;
      return () => { if (handler === me) handler = null; };
    },
    onChange(fn) {
      changes.add(fn);
      return () => void changes.delete(fn);
    },
  };
  def(w, "__graftHistory", { configurable: true, value: Object.freeze(api) });

  // The document's title, for a host that follows it (seed.titles): an app without the SDK has no other way to tell
  // it. Changes in one task are one message; an empty title is not reported.
  if (seed.titles) {
    const d = w.document;
    let sent = "";
    let queued = false;
    const title = () => {
      if (queued) return;
      queued = true;
      queueMicrotask(() => {
        queued = false;
        const t = d.title.slice(0, 500);
        if (t && t !== sent) send({ t: "title", title: (sent = t) });
      });
    };
    new w.MutationObserver(title).observe(d.head ?? d.documentElement, { subtree: true, childList: true, characterData: true });
    title();
  }

  // Firefox masks the ancestor origins of a no-referrer frame ("null"): the runtime's host origins decide there.
  const anc = (loc as Location & { ancestorOrigins?: DOMStringList }).ancestorOrigins?.[0];
  if (anc && anc !== "null") verified(anc === seed.host);
  else w.fetch("/__graft/env.json").then((r) => r.json()).then((env: { hostOrigins?: string[] }) => verified(!!env.hostOrigins?.includes(seed.host)), () => verified(false));

  // A new document goes on from where the one before it was: the last pop it applied (the seed may predate it), and
  // the newest traversal target that sent a document elsewhere, which wins over the document that was loading.
  const handed = (r: { ack?: unknown } | null) => { if (r && num(r.ack) && r.ack > ack) ack = r.ack; };
  const target = late ? null : (taken(POP_KEY) as { href?: string; ack?: number } | null);
  handed(target);
  if (typeof target?.href === "string" && target.href !== loc.href) {
    ss(POP_KEY, JSON.stringify(target));
    return loc.replace(target.href);
  }
  const arrived = late ? null : (taken(PUSH_KEY) as { route?: string; scroll?: HistoryScroll; user?: boolean; ack?: number } | null);
  handed(arrived);
  if (arrived && arrived.route === route()) push(arrived.scroll, !!arrived.user, true);
  else {
    if (isolated && !saved) keep();
    send({ t: "ready", v: HISTORY_VERSION, route: route(), state: h.state, mode: seed.mode });
  }
}
