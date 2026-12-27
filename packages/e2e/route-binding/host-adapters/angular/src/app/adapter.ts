import { Router, NavigationStart, NavigationEnd } from '@angular/router';
import { graftStateOf, type HostHistoryAdapter, type HostLocation, type HostNavigationKind } from '@graftweb/host/bind';

/**
 * A host history adapter over the Angular Router (an example: there is no Angular package). Entries are made with
 * navigateByUrl(url, { replaceUrl, state: { graft } }); the Router keeps its own keys beside graft in history.state.
 * NavigationStart.navigationTrigger tells traversals (popstate) from imperative navigations, whose extras say
 * replace or push; NavigationEnd reports, so a navigation a guard cancelled is not reported. Needs
 * withRouterConfig({ canceledNavigationResolution: 'computed' }): with the default, a cancelled back rewrites the
 * target entry.
 */
export function angularHistoryAdapter(router: Router): HostHistoryAdapter {
  const fns = new Set<(loc: HostLocation, kind: HostNavigationKind) => void>();
  let kind: HostNavigationKind = 'push';
  let first = true;
  const loc = (): HostLocation => {
    const l: HostLocation = { pathname: location.pathname, search: location.search, hash: location.hash };
    const g = graftStateOf(history.state);
    if (g) l.state = g;
    return l;
  };
  const sub = router.events.subscribe((e) => {
    if (e instanceof NavigationStart) {
      const nav = router.getCurrentNavigation();
      kind = e.navigationTrigger === 'popstate' ? 'traverse' : nav?.extras.replaceUrl ? 'replace' : 'push';
    }
    if (e instanceof NavigationEnd) {
      // The initial navigation is not a change.
      if (first) {
        first = false;
        return;
      }
      const l = loc();
      for (const fn of [...fns]) fn({ ...l }, kind);
    }
  });
  return {
    stateful: true,
    current: loc,
    navigate: (url, o) => router.navigateByUrl(url, { replaceUrl: o.replace, state: { graft: o.state } }).then(() => {}),
    listen(fn) {
      fns.add(fn);
      return () => fns.delete(fn);
    },
    go: (delta) => history.go(delta),
    dispose: () => sub.unsubscribe(),
  };
}
