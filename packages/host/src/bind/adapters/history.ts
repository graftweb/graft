/**
 * The History API host adapter, the default of every binding (docs/design/07 §9.2).
 */
import type { HostHistoryAdapter, HostNavigationKind } from "../types.js";
import { locationOf, withGraftState, type Listener } from "./state.js";

export interface HistoryAdapterOptions {
  /**
   * Also report the host page's own history.pushState / replaceState calls (default true): wraps the two
   * functions. Without it, only traversals and the adapter's own navigations are reported.
   */
  observeHostCalls?: boolean;
  window?: Window;
}

/** One per window: every historyAdapter() of a page shares its popstate listener and the wrapped functions. */
interface HistoryHub {
  w: Window;
  handles: Set<HistoryHandle>;
  own: number;
  push: History["pushState"];
  replace: History["replaceState"];
  wrapped: { push: History["pushState"]; replace: History["replaceState"] } | null;
  onPop: () => void;
}

interface HistoryHandle {
  observe: boolean;
  fns: Set<Listener>;
}

const hubs = new WeakMap<Window, HistoryHub>();

function fire(hub: HistoryHub, kind: HostNavigationKind, hostCall: boolean): void {
  const loc = locationOf(hub.w, hub.w.history.state);
  for (const h of [...hub.handles]) {
    if (hostCall && !h.observe) continue;
    for (const fn of [...h.fns]) fn({ ...loc }, kind);
  }
}

function hubFor(w: Window): HistoryHub {
  let hub = hubs.get(w);
  if (hub) return hub;
  const h = w.history;
  const created: HistoryHub = {
    w,
    handles: new Set(),
    own: 0,
    push: h.pushState,
    replace: h.replaceState,
    wrapped: null,
    onPop: () => fire(created, "traverse", false),
  };
  w.addEventListener("popstate", created.onPop);
  hubs.set(w, created);
  return created;
}

function wrap(hub: HistoryHub): void {
  if (hub.wrapped) return;
  const h = hub.w.history;
  const { push, replace } = hub;
  const wrapped = {
    push: function (this: History, ...args: Parameters<History["pushState"]>) {
      push.apply(this, args);
      if (hub.own === 0) fire(hub, "push", true);
    },
    replace: function (this: History, ...args: Parameters<History["replaceState"]>) {
      replace.apply(this, args);
      if (hub.own === 0) fire(hub, "replace", true);
    },
  };
  h.pushState = wrapped.push;
  h.replaceState = wrapped.replace;
  hub.wrapped = wrapped;
}

function release(hub: HistoryHub, handle: HistoryHandle): void {
  if (!hub.handles.delete(handle)) return;
  const h = hub.w.history;
  if (hub.wrapped && ![...hub.handles].some((x) => x.observe)) {
    // Someone may have wrapped them again since: then leave theirs in place (ours keeps passing calls through).
    if (h.pushState === hub.wrapped.push) h.pushState = hub.push;
    if (h.replaceState === hub.wrapped.replace) h.replaceState = hub.replace;
    if (h.pushState === hub.push && h.replaceState === hub.replace) hub.wrapped = null;
  }
  if (hub.handles.size === 0 && !hub.wrapped) {
    hub.w.removeEventListener("popstate", hub.onPop);
    hubs.delete(hub.w);
  }
}

/**
 * The History API adapter (the default of every binding). Entries carry Graft's state under history.state.graft;
 * a replace keeps the other keys of the current entry's state. popstate is a traversal. Several bindings on a
 * page can each call historyAdapter(): they share one listener and one wrapping of pushState / replaceState.
 */
export function historyAdapter(opts: HistoryAdapterOptions = {}): HostHistoryAdapter {
  const w = opts.window ?? window;
  const hub = hubFor(w);
  const handle: HistoryHandle = { observe: opts.observeHostCalls !== false, fns: new Set() };
  hub.handles.add(handle);
  if (handle.observe) wrap(hub);
  return {
    stateful: true,
    current: () => locationOf(w, w.history.state),
    navigate(url, o) {
      const h = w.history;
      hub.own++;
      try {
        if (o.replace) h.replaceState(withGraftState(h.state, o.state), "", url);
        else h.pushState(o.state === undefined ? null : { graft: o.state }, "", url);
      } finally {
        hub.own--;
      }
      fire(hub, o.replace ? "replace" : "push", false);
    },
    listen(fn) {
      handle.fns.add(fn);
      return () => handle.fns.delete(fn);
    },
    go: (delta) => w.history.go(delta),
    dispose: () => release(hub, handle),
  };
}

