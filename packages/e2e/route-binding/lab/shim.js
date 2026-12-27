/*
 * Route binding prototype, App side: "virtual history". The lab harness's stand-in for the runtime's history shim.
 *
 * The lab server inserts it as the first classic script of every app document, before any router, as the runtime's
 * service worker does with its own:
 *   <script src="/__graft/history.js"></script>                   (SPA)
 *   <script src="/__graft/history.js" data-mode="mpa"></script>   (multi-page site)
 *
 * The frame never adds session history entries of its own; the host owns them.
 * - history.pushState becomes a local replaceState plus a "push" message; the host pushes on its own URL.
 * - history.replaceState is applied locally and mirrored to the host's current entry.
 * - On host traversal ("pop" with the entry's route and state) the shim puts them in place with replaceState and
 *   dispatches a synthetic popstate (and hashchange when the fragment changed): routers see a real traversal.
 * - history.back/forward/go are forwarded to the host; history.length is virtual (the host's index and length).
 * - Navigations that would create an entry without pushState (fragment navigations, Navigation API routers,
 *   same-origin document navigations) are turned into replace navigations plus a "push" message.
 *
 * Inactive unless the host bound the frame: the host passes the binding (and the current entry's state, index and
 * length) in the frame name, which the shim reads synchronously before any router initialises.
 */
(() => {
  const w = window;
  if (w.parent === w) return;
  let seed = null;
  try {
    const n = JSON.parse(w.name || "{}");
    seed = n && n.rb;
  } catch {}
  if (!seed) return;

  const h = w.history;
  const P = History.prototype;
  const native = { replace: P.replaceState };
  const script = document.currentScript;
  const mode = (script && script.dataset.mode) || "spa";
  const parent = w.parent;
  const nav = w.navigation;
  // (Lab: the "nonav" ablation takes the fallback path, as in a browser without the Navigation API.)
  const navApi = !!nav && typeof nav.addEventListener === "function" && !(Array.isArray(seed.ablate) && seed.ablate.includes("nonav"));
  // Prototype: "*". The real SDK sends this on its existing channel to the verified host origin.
  let reported = location.pathname + location.search + location.hash;
  const send = (m) => {
    if (m.route) reported = m.route;
    parent.postMessage({ rb: 1, ...m }, "*");
  };
  const route = () => location.pathname + location.search + location.hash;
  const log = [];
  w.__rb = { log, mode };

  // Seed: a router that reads history.state while it initialises (reload, deep link into an older entry) sees the
  // state it wrote for this entry.
  if (seed.state != null && h.state === null && seed.route === route()) native.replace.call(h, seed.state, "", location.href);

  // history.length: routers read it right after pushState (Solid Router keeps _depth = length - 1, vue-router a
  // position), before the host has pushed. Keep a virtual index and length, resynced from the host.
  let vidx = typeof seed.i === "number" ? seed.i : h.length - 1;
  let vlen = typeof seed.length === "number" ? seed.length : h.length;
  const off = (f) => Array.isArray(seed.ablate) && seed.ablate.includes(f); // lab only
  if (!off("nolength")) Object.defineProperty(h, "length", { configurable: true, get: () => vlen });
  const sync = (m) => {
    if (typeof m.i === "number") vidx = m.i;
    if (typeof m.length === "number") vlen = m.length;
  };
  const pushed = () => {
    popHref = null;
    vidx += 1;
    vlen = vidx + 1;
  };

  const POP_KEY = "rb:pending-pop";
  let applying = false;
  // A Navigation API router reacts to a host traversal with a navigation of its own, sometimes a "push" to the URL
  // already in place; that must not add an entry. Cleared by the next push elsewhere.
  let popHref = null;
  let popGen = 0;
  const followsPop = (url) => popHref !== null && new URL(url, location.href).href === popHref;
  const autoScroll = () => h.scrollRestoration === "auto";
  // The scroll position to keep for the entry being left. Routers that render the new route before pushState
  // (Solid Router does it inside a transition) have already shrunk the page by then, so prefer the position at
  // the user input that started the navigation (browsers keep it on the entry as the user scrolls).
  let inputScroll = null;
  const snap = () => (inputScroll = { x: w.scrollX, y: w.scrollY, at: performance.now() });
  for (const t of ["pointerdown", "keydown", "click"]) w.addEventListener(t, snap, true);
  const from = () => {
    if (!autoScroll()) return undefined;
    const s = inputScroll && performance.now() - inputScroll.at < 1000 ? inputScroll : { x: w.scrollX, y: w.scrollY };
    inputScroll = null;
    return { x: s.x, y: s.y };
  };

  // Our own replaceState calls: the currententrychange listener below must not report them again.
  let busy = false;
  const replaceHere = (state, title, url) => {
    busy = true;
    try {
      native.replace.call(h, state, title, url);
    } finally {
      busy = false;
    }
  };
  h.pushState = function (state, title, url) {
    const f = from();
    replaceHere(state, title, url);
    pushed();
    log.push("push " + route());
    send({ t: "push", route: route(), state: h.state, from: f });
  };
  h.replaceState = function (state, title, url) {
    replaceHere(state, title, url);
    if (applying) return;
    log.push("replace " + route());
    send({ t: "replace", route: route(), state: h.state });
  };
  h.go = function (delta) {
    const d = Number(delta) || 0;
    if (d === 0) return void location.reload();
    log.push("go " + d);
    send({ t: "go", delta: d });
  };
  h.back = function () {
    h.go(-1);
  };
  h.forward = function () {
    h.go(1);
  };
  if (off("nogo")) for (const k of ["go", "back", "forward"]) delete h[k];

  const fireHash = (oldURL) => {
    if (new URL(oldURL).hash !== location.hash) w.dispatchEvent(new HashChangeEvent("hashchange", { oldURL, newURL: location.href }));
  };

  // Scroll restoration the browser would do on a real traversal, for apps that leave it on "auto". Routers render
  // after popstate (often asynchronously), so retry for a few frames; stop on user input.
  let restoring = 0;
  const restore = (pos) => {
    const id = ++restoring;
    let frames = 0;
    const stop = () => (restoring = id + 1);
    w.addEventListener("wheel", stop, { once: true, passive: true });
    w.addEventListener("touchstart", stop, { once: true, passive: true });
    w.addEventListener("keydown", stop, { once: true });
    const step = () => {
      if (restoring !== id || frames++ > 30) return;
      if (Math.abs(w.scrollY - pos.y) > 1 || Math.abs(w.scrollX - pos.x) > 1) w.scrollTo(pos.x, pos.y);
      requestAnimationFrame(step);
    };
    requestAnimationFrame(step);
  };

  // Host traversal.
  w.addEventListener("message", (e) => {
    if (e.source !== parent) return;
    const m = e.data;
    if (!m || m.rb !== 1) return;
    if (m.t === "sync") return sync(m);
    if (m.t !== "pop") return;
    const before = vidx;
    sync(m);
    log.push("pop " + m.route);
    const now = new URL(location.href);
    const to = new URL(m.route, location.href);
    if (mode === "mpa" && (to.pathname !== now.pathname || to.search !== now.search)) {
      // Another document. A later traversal can arrive while it loads: the newest target is kept in sessionStorage
      // and the document that loads goes on to it.
      try {
        sessionStorage.setItem(POP_KEY, to.href);
      } catch {}
      location.replace(to.href);
      return;
    }
    const oldURL = location.href;
    applying = true;
    try {
      replaceHere(m.state === undefined ? null : m.state, "", to.href);
    } finally {
      applying = false;
    }
    // (A Navigation API router may defer the replace's commit: compare with the target, not location.href.)
    popHref = to.href;
    if (navApi && typeof m.i === "number" && m.i !== before) {
      // A Navigation API router that blocks the traversal (a guard) cancels this replace: undo the host's traversal,
      // as a cancelled traverse navigation would have left the browser where it was.
      // An AbortError is the router's previous navigation giving way to this one (a traversal while it still ran), not
      // a cancellation of this traversal; a later traversal takes over the watch.
      const gen = ++popGen;
      const done = () => {
        nav.removeEventListener("navigateerror", undo);
        nav.removeEventListener("navigatesuccess", done);
      };
      const undo = (ev) => {
        if (gen !== popGen) return done();
        if (ev && ev.error && ev.error.name === "AbortError") return;
        done();
        log.push("traversal cancelled by the app");
        popHref = null;
        send({ t: "go", delta: before - m.i });
      };
      nav.addEventListener("navigateerror", undo);
      nav.addEventListener("navigatesuccess", done);
    }
    w.dispatchEvent(new PopStateEvent("popstate", { state: h.state }));
    fireHash(oldURL);
    if (autoScroll() && m.scroll) restore(m.scroll);
  });

  // Navigations that create an entry without pushState: fragment navigations, same-origin link clicks no router
  // handled (a document navigation, or a Navigation API router that intercepts the navigate event), and
  // navigation.navigate() calls (Angular with withExperimentalPlatformNavigation, other Navigation API routers).
  const fragmentPush = (url) => {
    const oldURL = location.href;
    h.pushState(null, "", url);
    fireHash(oldURL);
    const id = decodeURIComponent(new URL(url).hash.slice(1));
    if (id) document.getElementById(id)?.scrollIntoView();
  };
  // A push turned into a replace: it either commits in this document (a Navigation API router intercepted it; see
  // currententrychange below) or loads a new one. A message posted right before the document unloads can be lost,
  // so a new document reports the push itself from a sessionStorage flag (the frame's sessionStorage survives its
  // own navigations).
  const KEY = "rb:pending-push";
  let pendingPush = null;
  const pushAsReplace = (u, go) => {
    const f = from();
    try {
      sessionStorage.setItem(KEY, JSON.stringify({ route: u.pathname + u.search + u.hash, from: f }));
    } catch {}
    if (navApi) pendingPush = { from: f };
    let res;
    try {
      res = go();
    } catch (e) {
      pendingPush = null;
      sessionStorage.removeItem(KEY);
      throw e;
    }
    if (res && res.committed) res.committed.catch(() => sessionStorage.removeItem(KEY));
    return res;
  };
  if (mode === "mpa") {
    let target = null;
    try {
      target = sessionStorage.getItem(POP_KEY);
      sessionStorage.removeItem(POP_KEY);
    } catch {}
    if (target && target !== location.href) {
      log.push("traversal moved on to " + target);
      location.replace(target);
      return;
    }
  }
  let arrived = null;
  try {
    arrived = JSON.parse(sessionStorage.getItem(KEY) || "null");
    sessionStorage.removeItem(KEY);
  } catch {}
  const sameDoc = (u) => u.origin === location.origin && u.pathname === location.pathname && u.search === location.search;

  // Link clicks: decide last, after every other click listener ran (routers handle their links on the document or
  // the window and call preventDefault). A bubble listener added to the window during its capture phase runs after
  // the window's own bubble listeners.
  w.addEventListener(
    "click",
    () => {
      w.addEventListener("click", lastChance, { once: true });
    },
    true,
  );
  function lastChance(e) {
    if (e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
    const a = e.target instanceof Element ? e.target.closest("a[href]") : null;
    if (!a || (a.target && !/^(_self)?$/i.test(a.target)) || a.hasAttribute("download")) return;
    const u = new URL(a.href, location.href);
    if (u.origin !== location.origin || u.href === location.href) return;
    if (sameDoc(u) && u.hash) {
      e.preventDefault();
      log.push("click fragment " + u.hash);
      fragmentPush(u.href);
    } else if (navApi) {
      // A Navigation API router intercepts the replace; otherwise the document loads in place.
      e.preventDefault();
      log.push("click push->replace " + u.pathname);
      pushAsReplace(u, () => nav.navigate(u.href, { history: "replace" }));
    } else if (mode === "mpa") {
      e.preventDefault();
      log.push("click document " + u.pathname);
      pushAsReplace(u, () => location.replace(u.href));
    }
  }

  if (navApi) {
    const N = Object.getPrototypeOf(nav);
    const navNavigate = N.navigate;
    nav.navigate = function (url, opts) {
      const o = opts || {};
      const u = new URL(url, location.href);
      if (o.history === "replace" || u.origin !== location.origin || (o.history !== "push" && u.href === location.href))
        return navNavigate.call(nav, url, opts);
      if (followsPop(u.href)) {
        log.push("navigate push->replace (follows traversal) " + u.pathname);
        return navNavigate.call(nav, url, { ...o, history: "replace" });
      }
      log.push("navigate push->replace " + u.pathname);
      return pushAsReplace(u, () => navNavigate.call(nav, u.href, { ...o, history: "replace" }));
    };
    // A precommit handler can turn the navigation back into a push (Angular's withExperimentalPlatformNavigation
    // commits through controller.redirect(url, { history: "push" })).
    const PC = w.NavigationPrecommitController && w.NavigationPrecommitController.prototype;
    if (PC && typeof PC.redirect === "function") {
      const redirect = PC.redirect;
      PC.redirect = function (url, opts) {
        if (opts && opts.history === "push") {
          // To the URL of the last host traversal (the router following it): a replace, not a new entry.
          const same = followsPop(url);
          log.push("precommit redirect push->replace" + (same ? " (follows traversal)" : ""));
          if (same) pendingPush = null;
          else if (!pendingPush) pendingPush = { from: from() };
          opts = { ...opts, history: "replace" };
        }
        return redirect.call(this, url, opts);
      };
    }
    // No entries of its own: traversals go to the host. The returned promises settle once the host has answered.
    const traversal = (d) => {
      h.go(d);
      const done = new Promise((r) => w.addEventListener("popstate", () => r(nav.currentEntry), { once: true }));
      return { committed: done, finished: done };
    };
    nav.back = () => traversal(-1);
    nav.forward = () => traversal(1);
    // Push navigations left: script-initiated ones (location.hash = ..., location.assign(...)). Cancel and redo
    // them as replace navigations. This listener is registered before any router's.
    nav.addEventListener("navigate", (e) => {
      if (e.navigationType !== "push" || !e.cancelable || e.downloadRequest != null || e.formData) return;
      const u = new URL(e.destination.url);
      if (u.origin !== location.origin) return;
      if (e.sourceElement && e.sourceElement.target && !/^(_self)?$/i.test(e.sourceElement.target)) return;
      e.preventDefault();
      if (e.hashChange) {
        log.push("nav-api fragment " + u.hash);
        fragmentPush(u.href);
        return;
      }
      log.push("nav-api push->replace " + u.pathname);
      const state = e.destination.getState();
      pushAsReplace(u, () => navNavigate.call(nav, u.href, { history: "replace", state, info: e.info }));
    });
    // Same-document commits that bypass history.pushState/replaceState (a Navigation API router intercepting a
    // navigation): a converted push, or the router's own replace navigations.
    nav.addEventListener("currententrychange", () => {
      if (pendingPush) {
        const f = pendingPush.from;
        pendingPush = null;
        sessionStorage.removeItem(KEY);
        pushed();
        log.push("nav-api push " + route());
        send({ t: "push", route: route(), state: h.state, from: f });
      } else if (route() !== reported && !applying && !busy) {
        log.push("nav-api replace " + route());
        send({ t: "replace", route: route(), state: h.state });
      }
      reported = route();
    });
  }
  // A real entry slipped through (location.hash = ... or a document navigation without the Navigation API): the
  // browser traverses it on its own. Keep the host URL in step with a replace; the entry stays in the joint history.
  const real = (what) => (e) => {
    if (!e.isTrusted) return;
    log.push("real " + what + " " + route());
    send({ t: "replace", route: route(), state: h.state, real: true });
  };
  w.addEventListener("hashchange", real("fragment"));
  w.addEventListener("popstate", real("traversal"));

  if (arrived && arrived.route === route()) {
    pushed();
    log.push("arrived by push " + route());
    send({ t: "push", route: route(), state: h.state, from: arrived.from, arrived: true });
  } else send({ t: "ready", route: route(), state: h.state, mode });
})();
