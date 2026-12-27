import { lab, record, tagFrame, splitLocation } from "./lab.js";

/**
 * History API adapter. The entry state is { graft }; replace keeps the other keys of the current entry.
 * observeHostCalls wraps history.pushState / replaceState so that host code that calls them directly is seen too.
 */
function historyAdapter({ observeHostCalls = true } = {}) {
  const fns = new Set();
  const loc = () => ({ ...splitLocation(), state: history.state?.graft });
  const fire = (kind) => fns.forEach((f) => f(loc(), kind));
  const push = history.pushState.bind(history);
  const replace = history.replaceState.bind(history);
  let own = false;
  if (observeHostCalls) {
    history.pushState = (s, t, u) => { push(s, t, u); if (!own) fire("push"); };
    history.replaceState = (s, t, u) => { replace(s, t, u); if (!own) fire("replace"); };
  }
  addEventListener("popstate", () => fire("traverse"));
  return {
    stateful: true,
    current: loc,
    navigate(url, o) {
      own = true;
      try {
        if (o.replace) replace({ ...(history.state ?? {}), graft: o.state }, "", url);
        else push({ graft: o.state }, "", url);
      } finally {
        own = false;
      }
      fire(o.replace ? "replace" : "push");
    },
    listen(fn) { fns.add(fn); return () => fns.delete(fn); },
    go: (d) => history.go(d),
  };
}

/** Navigation API adapter: entries carry { graft } in navigation state; same-document navigations under the base are intercepted. */
function navigationAdapter(base) {
  const fns = new Set();
  const loc = () => ({ ...splitLocation(), state: navigation.currentEntry.getState()?.graft });
  navigation.addEventListener("navigate", (e) => {
    const u = new URL(e.destination.url);
    if (!e.canIntercept || u.origin !== location.origin || !(u.pathname === base || u.pathname.startsWith(base + "/"))) return;
    if (lab().block && e.navigationType === "traverse" && e.cancelable) { e.preventDefault(); return; }
    e.intercept({ handler: async () => {} });
  });
  navigation.addEventListener("currententrychange", (e) => {
    const t = e.navigationType;
    fns.forEach((f) => f(loc(), t === "traverse" ? "traverse" : t === "replace" ? "replace" : t === "push" ? "push" : "unknown"));
  });
  return {
    stateful: true,
    current: loc,
    async navigate(url, o) {
      await navigation.navigate(url, { state: { graft: o.state }, history: o.replace ? "replace" : "push" }).committed;
    },
    listen(fn) { fns.add(fn); return () => fns.delete(fn); },
    go: (d) => history.go(d),
  };
}

const mode = new URLSearchParams(location.search).get("adapter") ?? sessionStorage.getItem("adapter") ?? "history";
sessionStorage.setItem("adapter", mode);
const L = lab();
L.mode = mode;
L.adapter = mode === "navigation" && "navigation" in window ? navigationAdapter("/products") : historyAdapter();
L.adapter.listen(record);
L.mounts++;
const page = document.getElementById("page");
const frame = document.createElement("iframe");
frame.srcdoc = "<p>app frame</p>";
page.appendChild(frame);
tagFrame(frame);

// Host code navigating by itself (not through the adapter).
document.getElementById("host-link").addEventListener("click", (e) => { e.preventDefault(); history.pushState(null, "", "/products/9"); });
document.getElementById("host-replace").addEventListener("click", (e) => { e.preventDefault(); history.replaceState(history.state, "", "/products/9r"); });
