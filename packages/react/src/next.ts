/**
 * A host history adapter for the Next.js App Router (docs/design/07 §9.2). In a client layout that renders the bound
 * app (app/products/layout.tsx, whose page returns null: a page under [[...path]] would mount again on each <Link>):
 *
 *   "use client";
 *   const adapter = useNextHistoryAdapter({ pathname: usePathname(), searchParams: useSearchParams() });
 *   <GraftApp appId="com.acme.products" bind={{ path: "/products", adapter }} />
 *
 * - Entries are made with the native history.pushState / replaceState: the App Router takes them into usePathname /
 *   useSearchParams with no server request, and keeps graft beside its own keys in the entry state.
 * - Traversals are read from popstate itself, with the slot from event.state. Next.js renders a traversal in its own
 *   popstate listener, so this module listens on window in the capture phase from the moment it loads, before the
 *   App Router does. When Next.js fetches a page again (after a reload) it replaces the entry's state and drops graft;
 *   the adapter then writes the slot back.
 * - Other changes of the pathname or search (next/link, router.push) are the host's own pushes.
 * - useParams() keeps its old value after a native push; read usePathname() or location.
 */
import { useEffect, useRef } from "react";
import { graftStateOf, withGraftState, type GraftEntryState, type HostHistoryAdapter, type HostLocation, type HostNavigationKind } from "@graftweb/host/bind";

const pops = new Set<(e: PopStateEvent) => void>();
if (typeof window !== "undefined") window.addEventListener("popstate", (e) => pops.forEach((fn) => fn(e)), true);

const href = () => location.pathname + location.search + location.hash;

export interface NextHistoryAdapterInput {
  /** usePathname() */
  pathname: string;
  /** useSearchParams(): any value that changes when the search does. */
  searchParams: unknown;
}

export function useNextHistoryAdapter(input: NextHistoryAdapterInput): HostHistoryAdapter {
  const fns = useRef(new Set<(loc: HostLocation, kind: HostNavigationKind) => void>());
  const st = useRef<{ last: string | null; slot: { url: string; value: GraftEntryState | undefined } | null }>({ last: null, slot: null });
  const adapter = useRef<HostHistoryAdapter | null>(null);
  const fire = (kind: HostNavigationKind, state: GraftEntryState | undefined) => {
    const loc: HostLocation = { pathname: location.pathname, search: location.search, hash: location.hash };
    if (state) loc.state = state;
    for (const fn of [...fns.current]) fn({ ...loc }, kind);
  };
  if (!adapter.current) {
    adapter.current = {
      stateful: true,
      current() {
        const loc: HostLocation = { pathname: location.pathname, search: location.search, hash: location.hash };
        const slot = st.current.slot;
        const g = graftStateOf(history.state) ?? (slot && slot.url === href() ? slot.value : undefined);
        if (g) loc.state = g;
        return loc;
      },
      navigate(url, o) {
        if (o.replace) window.history.replaceState(withGraftState(history.state, o.state), "", url);
        else window.history.pushState(o.state === undefined ? null : { graft: o.state }, "", url);
        st.current.last = href();
        st.current.slot = { url: href(), value: o.state };
        fire(o.replace ? "replace" : "push", o.state);
      },
      listen(fn) {
        fns.current.add(fn);
        return () => fns.current.delete(fn);
      },
      go: (delta) => history.go(delta),
    };
  }
  useEffect(() => {
    const onPop = (e: PopStateEvent) => {
      const slot = graftStateOf(e.state);
      st.current.last = href();
      st.current.slot = { url: href(), value: slot };
      fire("traverse", slot);
    };
    pops.add(onPop);
    st.current.last = href();
    return () => {
      pops.delete(onPop);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  const { pathname, searchParams } = input;
  useEffect(() => {
    const s = st.current;
    const url = href();
    // Next.js replaced the entry's state after fetching the page again: put the slot back.
    if (s.slot && s.slot.url === url && s.slot.value !== undefined && history.state && graftStateOf(history.state) === undefined) {
      window.history.replaceState(withGraftState(history.state, s.slot.value), "", url);
    }
    if (s.last !== null && url !== s.last) {
      s.last = url;
      s.slot = null;
      fire("push", undefined);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pathname, searchParams]);
  return adapter.current;
}
