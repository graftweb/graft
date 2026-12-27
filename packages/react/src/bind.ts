/**
 * A host history adapter over a React router (docs/design/07 §9.2), react-router's hooks by default:
 *
 *   const adapter = useHostHistoryAdapter({ location: useLocation(), navigationType: useNavigationType(), navigate: useNavigate() });
 *   <GraftApp appId="com.acme.products" bind={{ path: "/products", adapter }} />
 *
 * Takes the router's values, not the router library itself.
 */
import { useEffect, useRef } from "react";
import { graftStateOf, withGraftState, type HostHistoryAdapter, type HostLocation, type HostNavigationKind } from "@graftweb/host/bind";

export interface RouterLocationLike {
  pathname: string;
  search: string;
  hash: string;
  state?: unknown;
}

export interface HostHistoryAdapterInput {
  /** The router's current location (react-router: useLocation()). Its pathname is below basename. */
  location: RouterLocationLike;
  /** How the router got there (react-router: useNavigationType()); "POP" is a traversal. */
  navigationType: "POP" | "PUSH" | "REPLACE";
  /** Navigate (react-router: useNavigate()): a path below basename with { replace, state }, or a delta. */
  navigate: (to: any, opts?: { replace?: boolean; state?: unknown }) => unknown;
  /** The router's basename; host URLs carry it, the router's paths do not. */
  basename?: string;
}

/**
 * Call it in the component that renders the bound <GraftApp>; the adapter it returns is the same object for the
 * component's lifetime. Entries carry Graft's state under location.state.graft; a replace keeps the other keys.
 */
export function useHostHistoryAdapter(input: HostHistoryAdapterInput): HostHistoryAdapter {
  const latest = useRef(input);
  latest.current = input;
  const fns = useRef(new Set<(loc: HostLocation, kind: HostNavigationKind) => void>());
  const adapter = useRef<HostHistoryAdapter | null>(null);
  const toLoc = (l: RouterLocationLike): HostLocation => {
    const loc: HostLocation = { pathname: (latest.current.basename ?? "") + l.pathname, search: l.search, hash: l.hash };
    const g = graftStateOf(l.state);
    if (g) loc.state = g;
    return loc;
  };
  if (!adapter.current) {
    adapter.current = {
      stateful: true,
      current: () => toLoc(latest.current.location),
      navigate(url, o) {
        const { navigate, basename = "", location } = latest.current;
        const to = basename && url.startsWith(basename) ? url.slice(basename.length) || "/" : url;
        const state = o.replace ? withGraftState(location.state, o.state) : o.state === undefined ? null : { graft: o.state };
        return navigate(to, { replace: o.replace, state }) as void | Promise<void>;
      },
      listen(fn) {
        fns.current.add(fn);
        return () => fns.current.delete(fn);
      },
      go: (delta) => void latest.current.navigate(delta),
    };
  }
  const first = useRef(true);
  const { location, navigationType } = input;
  useEffect(() => {
    // The location at mount is the initial one: not a change.
    if (first.current) {
      first.current = false;
      return;
    }
    const kind: HostNavigationKind = navigationType === "POP" ? "traverse" : navigationType === "REPLACE" ? "replace" : "push";
    const loc = toLoc(location);
    for (const fn of [...fns.current]) fn({ ...loc }, kind);
    // A new location object is a navigation.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [location]);
  return adapter.current;
}
