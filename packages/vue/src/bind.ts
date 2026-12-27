/**
 * A host history adapter over vue-router (docs/design/07 §9.2):
 *
 *   const adapter = useHostHistoryAdapter(useRouter());
 *   <GraftApp app-id="com.acme.products" :bind="{ path: '/products', adapter }" />
 *
 * Takes the router object, not the router library. Bound views go on a route such as "/products/:rest(.*)*".
 */
import { getCurrentInstance, onBeforeUnmount } from "vue";
import { graftStateOf, type HostHistoryAdapter, type HostLocation, type HostNavigationKind } from "@graftweb/host/bind";

/** The part of a vue-router Router the adapter uses. */
export interface VueRouterLike {
  push(to: any): Promise<unknown>;
  replace(to: any): Promise<unknown>;
  go(delta: number): void;
  resolve(to: string): { path: string; query: Record<string, unknown>; hash: string };
  afterEach(fn: (to: unknown, from: unknown, failure?: unknown) => void): () => void;
  isReady(): Promise<void>;
  options: { history: { listen(fn: (...a: any[]) => void): () => void; base?: string } };
}

type Listener = (loc: HostLocation, kind: HostNavigationKind) => void;

interface RouterHub {
  router: VueRouterLike;
  users: number;
  fns: Set<Listener>;
  push: VueRouterLike["push"];
  replace: VueRouterLike["replace"];
  wrapped: { push: VueRouterLike["push"]; replace: VueRouterLike["replace"] };
  offs: Array<() => void>;
}

const hubs = new WeakMap<VueRouterLike, RouterHub>();

const here = (): HostLocation => {
  const loc: HostLocation = { pathname: location.pathname, search: location.search, hash: location.hash };
  const g = graftStateOf(history.state);
  if (g) loc.state = g;
  return loc;
};

function hubFor(router: VueRouterLike): RouterHub {
  const existing = hubs.get(router);
  if (existing) return existing;
  let pending: HostNavigationKind | null = null;
  let pop = false;
  let started = false;
  void router.isReady().then(() => (started = true));
  const push = router.push;
  const replace = router.replace;
  // RouterLink and the host's code call router.push / replace; marking them tells push from replace in afterEach.
  const wrapped = {
    push: function (this: unknown, to: unknown) {
      pending ??= "push";
      return push.call(router, to);
    },
    replace: function (this: unknown, to: unknown) {
      pending ??= "replace";
      return replace.call(router, to);
    },
  };
  router.push = wrapped.push;
  router.replace = wrapped.replace;
  const hub: RouterHub = { router, users: 0, fns: new Set(), push, replace, wrapped, offs: [] };
  hub.offs.push(
    router.options.history.listen(() => (pop = true)),
    router.afterEach((_to, _from, failure) => {
      const kind: HostNavigationKind = pop ? "traverse" : (pending ?? "push");
      pop = false;
      pending = null;
      // The initial navigation is not a change; a failed one (a guard said no) changed nothing.
      if (failure || !started) return;
      const loc = here();
      for (const fn of [...hub.fns]) fn({ ...loc }, kind);
    }),
  );
  hubs.set(router, hub);
  return hub;
}

function release(hub: RouterHub): void {
  if (--hub.users > 0) return;
  hub.offs.forEach((off) => off());
  if (hub.router.push === hub.wrapped.push) hub.router.push = hub.push;
  if (hub.router.replace === hub.wrapped.replace) hub.router.replace = hub.replace;
  hubs.delete(hub.router);
}

/**
 * Entries are made with router.push / replace({ path, query, hash, state: { graft } }); vue-router keeps its own
 * keys of history.state beside graft. A traversal is a history listener call followed by afterEach. In a
 * component's setup, the adapter is disposed when the component unmounts; elsewhere call dispose().
 */
export function useHostHistoryAdapter(router: VueRouterLike): HostHistoryAdapter {
  const hub = hubFor(router);
  hub.users++;
  const mine = new Set<Listener>();
  let disposed = false;
  const adapter: HostHistoryAdapter = {
    stateful: true,
    current: here,
    navigate(url, o) {
      const base = router.options.history.base ?? "";
      const r = router.resolve(base && url.startsWith(base) ? url.slice(base.length) || "/" : url);
      const to = { path: r.path, query: r.query, hash: r.hash, state: { graft: o.state } };
      return (o.replace ? router.replace(to) : router.push(to)).then(() => {});
    },
    listen(fn) {
      mine.add(fn);
      hub.fns.add(fn);
      return () => {
        mine.delete(fn);
        hub.fns.delete(fn);
      };
    },
    go: (delta) => router.go(delta),
    dispose() {
      if (disposed) return;
      disposed = true;
      for (const fn of mine) hub.fns.delete(fn);
      release(hub);
    },
  };
  if (getCurrentInstance()) onBeforeUnmount(() => adapter.dispose!());
  return adapter;
}
