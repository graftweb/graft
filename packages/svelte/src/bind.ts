/**
 * A host history adapter over SvelteKit (docs/design/07 §9.2). Call it during the initialisation of the layout that
 * renders the bound app (src/routes/products/+layout.svelte), passing SvelteKit's own functions:
 *
 *   import { goto, afterNavigate } from "$app/navigation";
 *   import { page } from "$app/state";
 *   const adapter = useHostHistoryAdapter({ goto, afterNavigate, page });
 *
 * Entries are shallow navigations, goto(url, { shallow: true, state: { graft }, persistState: true }): no load
 * function runs, and persistState keeps the slot across a reload. page.url and page.params keep the URL of the
 * last real navigation; the adapter reads location instead.
 */
import { graftStateOf, type HostHistoryAdapter, type HostLocation, type HostNavigationKind } from "@graftweb/host/bind";
import { untilDestroyed } from "./lifetime.js";

export interface SvelteKitNavigationLike {
  type: string;
}

export interface SvelteKitAdapterInput {
  goto: (url: string, opts: { shallow?: boolean; replace?: boolean; state?: unknown; persistState?: boolean }) => Promise<void>;
  afterNavigate: (fn: (nav: SvelteKitNavigationLike) => void) => void;
  /** $app/state's page (or anything with the current page state under .state). */
  page: { readonly state: unknown };
  /** How long after a popstate SvelteKit's silence means a traversal it did not report (default 100 ms). */
  popFallbackMs?: number;
}

const href = () => location.pathname + location.search + location.hash;

export function useHostHistoryAdapter(input: SvelteKitAdapterInput): HostHistoryAdapter {
  const fns = new Set<(loc: HostLocation, kind: HostNavigationKind) => void>();
  let pending: HostNavigationKind | null = null;
  let last = typeof location === "undefined" ? "" : href();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const here = (): HostLocation => {
    const loc: HostLocation = { pathname: location.pathname, search: location.search, hash: location.hash };
    const g = graftStateOf(input.page.state);
    if (g) loc.state = g;
    return loc;
  };
  const fire = (kind: HostNavigationKind) => {
    last = href();
    const loc = here();
    for (const fn of [...fns]) fn({ ...loc }, kind);
  };
  // A traversal from a shallow entry back to the entry of the last real navigation runs no afterNavigate.
  const onPop = () => {
    clearTimeout(timer);
    timer = setTimeout(() => {
      if (href() !== last) fire("traverse");
    }, input.popFallbackMs ?? 100);
  };
  if (typeof window !== "undefined") window.addEventListener("popstate", onPop);
  input.afterNavigate((nav) => {
    if (nav.type === "enter") return;
    const kind: HostNavigationKind = nav.type === "popstate" ? "traverse" : (pending ?? "push");
    pending = null;
    clearTimeout(timer);
    fire(kind);
  });
  const adapter: HostHistoryAdapter = {
    stateful: true,
    current: here,
    navigate(url, o) {
      pending = o.replace ? "replace" : "push";
      return input.goto(url, { shallow: true, replace: o.replace, state: { graft: o.state }, persistState: true });
    },
    listen(fn) {
      fns.add(fn);
      return () => fns.delete(fn);
    },
    go: (delta) => history.go(delta),
    dispose() {
      clearTimeout(timer);
      if (typeof window !== "undefined") window.removeEventListener("popstate", onPop);
      fns.clear();
    },
  };
  untilDestroyed(() => adapter.dispose!());
  return adapter;
}
