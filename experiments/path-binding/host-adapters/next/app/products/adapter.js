"use client";
import { useEffect, useRef } from "react";
import { usePathname, useSearchParams } from "next/navigation";

const href = () => location.pathname + location.search + location.hash;

// Registered when the module loads, before the App Router hydrates: Next.js renders the traversal synchronously in
// its own popstate listener, so a listener added later (in an effect) runs after the pathname effect.
const pops = new Set();
if (typeof window !== "undefined") window.addEventListener("popstate", (e) => pops.forEach((fn) => fn(e)), true);

/**
 * A host history adapter for the App Router.
 * - Entries are created with the native history.pushState / replaceState: Next.js syncs them into usePathname /
 *   useSearchParams without a server request and keeps the extra keys of the state (graft).
 * - Traversals are taken from popstate itself, with the slot read from event.state: when Next.js has to fetch the
 *   page again (no cache after a reload), it replaces the entry's state with its own and drops graft; the adapter
 *   then writes the slot back.
 * - Host navigations (next/link, router.push) are seen as a pathname / search change nobody announced.
 */
export function useNextHistoryAdapter() {
  const pathname = usePathname();
  const search = useSearchParams();
  const fns = useRef(new Set());
  const st = useRef({ last: null, slot: null });
  const ref = useRef(null);
  const fire = (kind, slot) => fns.current.forEach((fn) => fn({ pathname: location.pathname, search: location.search, hash: location.hash, state: slot }, kind));
  if (!ref.current) {
    ref.current = {
      stateful: true,
      current: () => ({ pathname: location.pathname, search: location.search, hash: location.hash, state: history.state?.graft ?? (st.current.slot?.url === href() ? st.current.slot.value : undefined) }),
      navigate(url, o) {
        if (o.replace) window.history.replaceState({ ...(history.state ?? {}), graft: o.state }, "", url);
        else window.history.pushState({ graft: o.state }, "", url);
        st.current.last = href();
        st.current.slot = { url: href(), value: o.state };
        fire(o.replace ? "replace" : "push", o.state);
      },
      listen(fn) { fns.current.add(fn); return () => fns.current.delete(fn); },
      go: (d) => history.go(d),
    };
  }
  useEffect(() => {
    const onPop = (e) => {
      const slot = e.state?.graft;
      st.current.last = href();
      st.current.slot = { url: href(), value: slot };
      fire("traverse", slot);
    };
    pops.add(onPop);
    st.current.last = href();
    return () => pops.delete(onPop);
  }, []);
  useEffect(() => {
    const s = st.current;
    const url = href();
    // Next.js replaced the entry's state after fetching the page again: put the slot back.
    if (s.slot && s.slot.url === url && s.slot.value !== undefined && history.state && history.state.graft === undefined) {
      window.history.replaceState({ ...history.state, graft: s.slot.value }, "", url);
      if (window.__lab) window.__lab.note = "slot restored after Next.js replaced the state";
    }
    if (s.last !== null && url !== s.last) {
      s.last = url;
      s.slot = null;
      fire("push", undefined);
    }
  }, [pathname, search]);
  return ref.current;
}
