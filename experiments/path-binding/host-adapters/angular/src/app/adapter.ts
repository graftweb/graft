import { Router, NavigationStart, NavigationEnd } from '@angular/router';

export interface GraftEntryState { v: 1; app: string; route: string; state?: unknown; n: number }
export interface HostLocation { pathname: string; search: string; hash: string; state?: GraftEntryState }
export type Kind = 'traverse' | 'push' | 'replace' | 'unknown';

const loc = (): HostLocation => ({ pathname: location.pathname, search: location.search, hash: location.hash, state: history.state?.graft });

/**
 * A host history adapter over the Angular Router: navigateByUrl(url, { replaceUrl, state: { graft } }) creates entries
 * (the Router merges navigationId and its page id into the same history.state); NavigationStart.navigationTrigger
 * tells popstate (traverse) from imperative navigations, whose extras say replace or push.
 */
export function angularAdapter(router: Router) {
  const fns = new Set<(l: HostLocation, k: Kind) => void>();
  let kind: Kind = 'push';
  let first = true;
  router.events.subscribe((e) => {
    if (e instanceof NavigationStart) {
      const nav = router.getCurrentNavigation();
      kind = e.navigationTrigger === 'popstate' ? 'traverse' : nav?.extras.replaceUrl ? 'replace' : 'push';
    }
    if (e instanceof NavigationEnd) {
      if (first) { first = false; return; }
      fns.forEach((f) => f(loc(), kind));
    }
  });
  return {
    stateful: true,
    current: loc,
    navigate: (url: string, o: { replace: boolean; state?: GraftEntryState }) =>
      router.navigateByUrl(url, { replaceUrl: o.replace, state: { graft: o.state } }).then(() => {}),
    listen(fn: (l: HostLocation, k: Kind) => void) { fns.add(fn); return () => fns.delete(fn); },
    go: (d: number) => history.go(d),
  };
}
