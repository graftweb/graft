/** Report SPA route changes: wrap pushState/replaceState and listen to popstate/hashchange. Returns the undo. */
export function watchRoute(w: Window, report: (route: string) => void): () => void {
  const current = () => report(w.location.pathname + w.location.search + w.location.hash);
  const h = w.history;
  const push = h.pushState;
  const replace = h.replaceState;
  h.pushState = function (this: History, ...args: Parameters<History["pushState"]>) {
    push.apply(this, args);
    current();
  };
  h.replaceState = function (this: History, ...args: Parameters<History["replaceState"]>) {
    replace.apply(this, args);
    current();
  };
  w.addEventListener("popstate", current);
  w.addEventListener("hashchange", current);
  current();
  return () => {
    h.pushState = push;
    h.replaceState = replace;
    w.removeEventListener("popstate", current);
    w.removeEventListener("hashchange", current);
  };
}
