import { useEffect, useRef } from "react";
import { record, lab } from "@lab";

/**
 * A host history adapter over react-router hooks: navigate(url, { replace, state: { graft } }) creates entries,
 * useNavigationType() tells POP (traverse) from PUSH / REPLACE, location.state.graft is the slot.
 */
export function useHostHistoryAdapter({ location, navigationType, navigate, basename = "" }) {
  const latest = useRef({ location, navigate });
  latest.current = { location, navigate };
  const fns = useRef(new Set());
  const ref = useRef(null);
  const toLoc = (l) => ({ pathname: basename + l.pathname, search: l.search, hash: l.hash, state: l.state?.graft });
  if (!ref.current) {
    ref.current = {
      stateful: true,
      current: () => toLoc(latest.current.location),
      navigate: (url, o) => latest.current.navigate(url.slice(basename.length), { replace: o.replace, state: { graft: o.state } }),
      listen: (fn) => { fns.current.add(fn); return () => fns.current.delete(fn); },
      go: (d) => latest.current.navigate(d),
    };
  }
  const first = useRef(true);
  useEffect(() => {
    if (first.current) { first.current = false; return; }
    const kind = navigationType === "POP" ? "traverse" : navigationType === "REPLACE" ? "replace" : "push";
    fns.current.forEach((f) => f(toLoc(location), kind));
  }, [location]);
  return ref.current;
}

export function useLabAdapter(adapter) {
  useEffect(() => {
    const L = lab();
    L.adapter = adapter;
    return adapter.listen(record);
  }, [adapter]);
}
