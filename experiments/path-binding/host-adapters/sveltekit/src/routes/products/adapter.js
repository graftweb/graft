import { goto, afterNavigate, beforeNavigate } from "$app/navigation";
import { page } from "$app/state";

const href = () => location.pathname + location.search + location.hash;
const loc = () => ({ pathname: location.pathname, search: location.search, hash: location.hash, state: page.state?.graft });

/**
 * A host history adapter for SvelteKit (call during component initialisation).
 * - Entries are shallow navigations, goto(url, { shallow: true, state: { graft }, replace, persistState: true }):
 *   no load function runs and the slot is page.state.graft (persistState keeps it across a reload).
 * - Traversals come from afterNavigate (type popstate), which a cancelled traversal (beforeNavigate cancel()) never
 *   reaches. A traversal from a shallow entry back to the entry of the last real navigation runs no afterNavigate
 *   (SvelteKit sees no navigation): popstate catches it, 100 ms later, if the URL is still not the one reported last.
 * - Host navigations (links, goto) come from afterNavigate.
 * - page.url and page.params keep the URL of the last real navigation; read location instead.
 */
export function kitAdapter() {
  const fns = new Set();
  let pending = null;
  let last = typeof location === "undefined" ? "" : href();
  const fire = (kind) => {
    last = href();
    fns.forEach((f) => f(loc(), kind));
  };
  const onPop = () => setTimeout(() => { if (href() !== last) fire("traverse"); }, 100);
  if (typeof window !== "undefined") addEventListener("popstate", onPop);
  afterNavigate((nav) => {
    if (nav.type === "enter") return;
    const kind = nav.type === "popstate" ? "traverse" : pending ?? "push";
    pending = null;
    fire(kind);
  });
  return {
    stateful: true,
    current: loc,
    navigate(url, o) {
      pending = o.replace ? "replace" : "push";
      return goto(url, { shallow: true, replace: o.replace, state: { graft: o.state }, persistState: true });
    },
    listen(fn) { fns.add(fn); return () => fns.delete(fn); },
    go: (d) => history.go(d),
    dispose: () => removeEventListener("popstate", onPop),
  };
}

export { beforeNavigate };
