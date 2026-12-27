/**
 * The Navigation API host adapter (optional; docs/design/07 §9.2).
 */
import { GraftError } from "@graftweb/protocol";
import type { HostHistoryAdapter, HostLocation, HostNavigationKind } from "../types.js";
import { graftStateOf, locationOf, withGraftState, type Listener } from "./state.js";

// The part of the Navigation API the adapter uses (not in TypeScript's DOM library yet).
interface NavHistoryEntry {
  getState(): unknown;
}
interface NavNavigateEvent extends Event {
  readonly navigationType: "push" | "replace" | "reload" | "traverse";
  readonly destination: { readonly url: string };
  readonly canIntercept: boolean;
  readonly hashChange: boolean;
  readonly downloadRequest: string | null;
  readonly formData: FormData | null;
  intercept(opts?: { handler?: () => Promise<void> }): void;
}
interface NavCurrentEntryChangeEvent extends Event {
  readonly navigationType: "push" | "replace" | "reload" | "traverse" | null;
}
interface NavLike extends EventTarget {
  readonly currentEntry: NavHistoryEntry | null;
  navigate(url: string, opts?: { state?: unknown; history?: "auto" | "push" | "replace" }): { committed: Promise<unknown>; finished: Promise<unknown> };
}

export interface NavigationAdapterOptions {
  /**
   * Same-document navigations of the host page to intercept, besides the adapter's own: return true for a URL the
   * page handles without loading (a link to another sub-path of a binding, for instance). Default: none.
   */
  intercept?: (url: URL) => boolean;
  window?: Window;
}

/**
 * The Navigation API adapter (optional). Entries carry Graft's state under navigation.currentEntry.getState().graft;
 * currententrychange tells traversals from pushes and replaces. Do not use it to block traversals in WebKit: after
 * a cancelled traversal, the next one skips its target there. Throws E_UNSUPPORTED_OPERATION without the API.
 */
export function navigationAdapter(opts: NavigationAdapterOptions = {}): HostHistoryAdapter {
  const w = opts.window ?? window;
  const nav = (w as unknown as { navigation?: NavLike }).navigation;
  if (!nav) throw new GraftError("E_UNSUPPORTED_OPERATION", "navigationAdapter: this browser has no Navigation API");
  const fns = new Set<Listener>();
  let own = 0;
  const loc = (): HostLocation => locationOf(w, { graft: graftStateOf(nav.currentEntry?.getState()) });
  const onNavigate = (ev: Event) => {
    const e = ev as NavNavigateEvent;
    if (!e.canIntercept || e.downloadRequest !== null || e.formData !== null || e.navigationType === "reload") return;
    const url = new URL(e.destination.url);
    if (url.origin !== w.location.origin) return;
    if (own > 0 || opts.intercept?.(url)) e.intercept({ handler: async () => {} });
  };
  const onChange = (ev: Event) => {
    const t = (ev as NavCurrentEntryChangeEvent).navigationType;
    if (t === "reload") return;
    const kind: HostNavigationKind = t === "traverse" ? "traverse" : t === "push" ? "push" : t === "replace" ? "replace" : "unknown";
    const l = loc();
    for (const fn of [...fns]) fn({ ...l }, kind);
  };
  nav.addEventListener("navigate", onNavigate);
  nav.addEventListener("currententrychange", onChange);
  return {
    stateful: true,
    current: loc,
    async navigate(url, o) {
      const state = o.replace ? withGraftState(nav.currentEntry?.getState(), o.state) : o.state === undefined ? undefined : { graft: o.state };
      own++;
      let r: { committed: Promise<unknown> };
      try {
        // The navigate event fires synchronously, inside this call.
        r = nav.navigate(url, { state, history: o.replace ? "replace" : "push" });
      } finally {
        own--;
      }
      await r.committed;
    },
    listen(fn) {
      fns.add(fn);
      return () => fns.delete(fn);
    },
    go: (delta) => w.history.go(delta),
    dispose() {
      nav.removeEventListener("navigate", onNavigate);
      nav.removeEventListener("currententrychange", onChange);
      fns.clear();
    },
  };
}
