# Route binding

By default an app's routes live inside its iframe: the host page's URL does not change when the user moves around the app, and the browser's back button, a reload or a copied link do not bring the user back to where they were in it. **Route binding** ties an app's routes to the host's URL. The host owns the history: every route the app goes to is an entry of the host page, so back and forward, reloads and deep links reach the right route of the app, and the host's own router sees every entry.

An app only says that it **can** be bound. Whether it is bound, and how, is the host's choice: the same app can be bound to a path on one page, to a query parameter on another, and not bound at all elsewhere.

| | |
|---|---|
| **Path binding** `bind: { path: "/products" }` | the app's routes are host paths below `/products`: app `/42/edit?tab=a` ↔ host `/products/42/edit?tab=a` |
| **Parameter binding** `bind: { param: "panel" }` | the app's route is the value of one host query parameter: app `/42/edit` ↔ host `/dash?panel=%2F42%2Fedit` |
| **Isolated** `history: "isolated"` | the app's navigations make no history entries at all: back never stops inside it, the host URL does not change |

A page has at most one path binding and any number of parameter bindings (one per parameter name), so a page can show a main app on its path and side panels on parameters. Nothing changes for apps that are not bound.

## The app: declare it

```json
{ "graft": 1, "id": "com.acme.products", "version": "1.0.0", "routing": { "bindable": true } }
```

That is all. The runtime origin then inserts a small script, `/__graft/history.js`, at the start of the app's HTML documents. It does nothing until a host binds the app; when one does, it turns the app's `history.pushState` into requests to the host, and the host's back and forward into `popstate` events, before any of the app's own scripts run. The app needs **no SDK and no router changes**: React Router 7/8 (data, declarative and Framework mode as an SPA), TanStack Router, vue-router and Nuxt, SvelteKit, Angular, Solid Router, preact-iso, wouter, Next.js static exports, hash routers and plain links all work as they are. `npm create @graftweb my-app -- --template react-router` starts such an app (React Router in data mode, bindable).

**Multi-page sites** (`routes.mode: "static"`) are supported the same way: the script turns link clicks and GET form submissions into replacements of the document, so every page of the site is one host entry, and back and forward load the right page.

With `@graftweb/app`, an app can do more, but does not have to:

| | |
|---|---|
| `app.history` | `{ bound, mode, index, length }`: whether the host binds the app (`mode` `"host"` or `"isolated"`), and the index and length its history shows |
| `app.onNavigate(fn, { pop: true })` | handle back and forward yourself: `fn(route, { state, cause })` is called instead of a `popstate` event |
| `app.context.binding` | `{ mode: "path" \| "param" \| "isolated" }`, or `null` |

While the app is bound, the SDK does not report routes itself (the history script does), and `useGraftRouteSync` and router adapters keep working as before.

## The host: bind it

```ts
const products = host.mount("com.acme.products", main, { bind: { path: "/products", hostParams: ["lang"] } });
const chat = host.mount("com.acme.chat", aside, { bind: { param: "chat" } });
```

A bound instance gets its route from the host URL, so `mount` takes no `route` with `bind` (giving both, or `bind` with `history: "isolated"`, is a `TypeError`). To bind an instance that already runs, `await host.bindings.bind(instance, options)`; `instance.binding` is its binding (or `null`), and `binding.release()` ends it without changing the host URL. Bind in the component that shows the app and release when it goes: with `keepAlive`, the instance can be bound again on another page later.

The binding code is a chunk of its own, loaded the first time a page binds. So `mount` still returns the instance at once, `instance.binding` is set a moment later (before the app's frame exists), and a binding that fails does not throw from `mount`: the instance crashes with the error, `instance.ready` rejects with it, and the framework components show their error fallback. `host.bindings.bind` rejects instead.

| Error | When |
|---|---|
| `E_UNSUPPORTED_OPERATION` | `detail.reason`: `"not-bindable"` (the manifest does not say `routing.bindable`), `"tab"` (an app in a tab of its own has its own URL), `"no-history"` (a host without a page history) |
| `E_EXISTS` | another binding on the page claims the path (the same one, or one nested in it) or the parameter; `detail` has its `key` and `holder` |

### Options

| Option | | Default |
|---|---|---|
| `path` | the host path prefix the app owns (path binding) | |
| `param` | the host query parameter that carries the app's route (parameter binding) | |
| `scope` | the app route prefix that is bound: with `scope: "/app"`, app `/app/42` ↔ host `/products/42`; the app's routes outside it do not change the host URL | `"/"` |
| `search` | path binding: `"app"`, the app's query parameters are in the host URL (but see `hostParams`); `"host"`, the search is the host's and app routes have none | `"app"` |
| `hostParams` | path binding: the host's own query parameters, such as `["lang", "utm_*"]` (a trailing `*` matches a prefix); they are kept as they are and not given to the app | none |
| `paramPrefix` | path binding: the prefix of the app's parameters that have the name of a host parameter | `"app."` |
| `hash` | `"app"`: the fragment is the app's; `"host"`: the host keeps its own. A parameter binding is always `"host"` (the app's hash is in the parameter's value) | path `"app"` |
| `trailingSlash` | path binding: the app's root is `/products` (`"never"`) or `/products/` (`"always"`) | `"never"` |
| `adapter` | how the binding reaches the host's router (below) | `historyAdapter()` |
| `fallback` | when the app's documents have no history script (an older runtime origin, a blocking CSP): `"mirror"`, the host URL follows the routes the app reports, by replacing the current entry; `"refuse"`, the binding fails | `"mirror"` |
| `allowLeave` | let the app's `history.back()` / `go(-n)` go past the entries this page's bindings made | `false` |
| `title` | mirror the app's document title into the host's (`document.title`, as the history shim reports it, or `app.setTitle`) | `false` |
| `filter(route)` | return `false` to refuse an app route for the host URL | |
| `hostNavigation` | how the host's own navigations (`instance.navigate`, a host link or the host's router going to a URL of the binding) reach the app: `"pop"`, a `popstate` event in place; `"reload"`, the frame loads the route in place (`location.replace`, no history entry), and the app's router writes its own state for the entry. Next.js static exports and SvelteKit are handled without it (see Limits); use `"reload"` for an app whose router ignores a `popstate` whose state it did not write | `"pop"` |

### Path binding

The host serves its page for every URL below `path` (its server, or its SPA fallback). The rest of the path is the app's route:

| App route | Host URL (`path: "/products"`, `hostParams: ["lang"]`, host at `/products?lang=zh`) |
|---|---|
| `/` | `/products?lang=zh` |
| `/42/edit?tab=a#x` | `/products/42/edit?lang=zh&tab=a#x` |
| `/中文/` | `/products/%E4%B8%AD%E6%96%87/?lang=zh` |
| `/../admin` | `/products/admin?lang=zh`: routes are resolved in the app's own URL space first, so none can lead out of `/products` |
| `//evil.com`, a backslash, control characters | refused |

**Query parameters.** The host and the app share the search. Parameters the host names in `hostParams` stay the host's; an app parameter of the same name does not overwrite it, it gets `paramPrefix` in front, and so does an app parameter that already starts with the prefix, so that every app parameter comes back as it was:

| App route | Host URL (`hostParams: ["lang", "utm_*"]`, host at `?lang=zh&utm_source=m`) |
|---|---|
| `/42?lang=en&q=1` | `/products/42?lang=zh&utm_source=m&app.lang=en&q=1` |
| `/42?utm_source=x` | `/products/42?lang=zh&utm_source=m&app.utm_source=x` |
| `/42?app.x=1` | `/products/42?lang=zh&utm_source=m&app.app.x=1` |

The host's parameters come first, the app's follow in its order. Names and values keep their encoding (`%20` stays `%20`). The parameters of the page's parameter bindings count as host parameters of its path binding. A `paramPrefix` that a `hostParams` entry matches (`hostParams: ["app.*"]`) is refused, since the mapping would no longer be reversible.

### Parameter binding

The app's whole route (path, search and hash, without `scope`) is the parameter's value, encoded with `encodeURIComponent`. At the app's root the parameter is removed, so a page whose panel is at its start has a clean URL; the host's path, other parameters and hash never change:

| App route | Host URL (`param: "panel"`, host at `/dash?tab=1#top`) |
|---|---|
| `/` | `/dash?tab=1#top` |
| `/42/edit?tab=a#x` | `/dash?tab=1&panel=%2F42%2Fedit%3Ftab%3Da%23x#top` |

A missing or empty parameter is the app's root; a value that is not a valid route is too, with a diagnostic. A parameter binding needs nothing from the host's server.

### Several apps on one page

The host has one history; all bindings of the page share it:

- when one app goes to a new route, the host makes one entry, changing only that binding's part of the URL; the other bindings keep their routes;
- back and forward reach only the apps whose part of the URL changed;
- an app's `history.back()` or `go(-n)` stays within the entries this page's bindings made in this session (unless `allowLeave`); like the browser's back button, it can go back to another app's previous route.

Apps that should not touch the host URL at all, such as a widget, mount with `history: "isolated"` (the manifest must say `bindable` for this too): their navigations make no entries, and the browser's back button goes past them.

## Host routers

A binding reaches the host's router through an **adapter**: it reads the current location, makes or replaces entries (storing Graft's part of the entry's state), is told about every committed navigation and traverses. Without one, a binding uses `historyAdapter()`, the History API; it sees the host's own `pushState` / `replaceState` calls too (`observeHostCalls`, default `true`). All bindings of a page share one, so it wraps the History API once.

| Host router | Use | Put the bound app in | Notes |
|---|---|---|---|
| none, or one on the History API | the default | any element | |
| React Router 7/8 | `useHostHistoryAdapter({ location: useLocation(), navigationType: useNavigationType(), navigate: useNavigate() })` from `@graftweb/react/host` | the element of `<Route path="/products/*">` | pass `basename` if the router has one; `useBlocker` (data routers) can stop a back navigation |
| vue-router 4 | `useHostHistoryAdapter(useRouter())` from `@graftweb/vue/host` | the component of `/products/:rest(.*)*` | a `beforeEach` guard that returns `false` stops a back navigation cleanly |
| SvelteKit | `useHostHistoryAdapter({ goto, afterNavigate, page })` from `@graftweb/svelte/host`, in `src/routes/products/+layout.svelte` | that layout | entries are shallow routes; read `location`, not `page.url` (it stays at the last real navigation); in Firefox a cancelled back navigation does not restore the URL |
| Next.js App Router | `useNextHistoryAdapter({ pathname: usePathname(), searchParams: useSearchParams() })` from `@graftweb/react/host`: entries are native `pushState` calls, which Next.js follows without a server round trip | `app/products/layout.tsx` (its `page` returns `null`): in a `[[...path]]/page`, the host's own `<Link>`s remount the app | read `usePathname()`, not `useParams()` (it keeps the old value after a native `pushState`); Next.js has no navigation guards |
| Angular | the adapter below | a route `{ path: "products", component, children: [{ path: "**", component: Empty }] }` | **needs** `withRouterConfig({ canceledNavigationResolution: "computed" })`: with the default, a guard that cancels a back navigation rewrites the entry it was going to and the history gets out of step |
| the Navigation API | `navigationAdapter()` from `@graftweb/host/bind` | any element | optional; in Safari, do not use it to stop traversals (the back list gets out of step) |

`@graftweb/host/bind` also exports the types (`HostHistoryAdapter`, `HostLocation`, `GraftEntryState`) and `graftStateOf(state)` / `withGraftState(state, graft)` to write an adapter for another router: entries carry Graft's part under `state.graft`, and a replace must keep the other keys.

With the framework components, pass `bind` instead of `route` (giving both is an error):

```tsx
// React, inside <Route path="/products/*" element={<ProductsPage />} />
function ProductsPage() {
  const adapter = useHostHistoryAdapter({ location: useLocation(), navigationType: useNavigationType(), navigate: useNavigate() });
  return <GraftApp appId="com.acme.products" keepAlive bind={{ path: "/products", adapter, hostParams: ["lang"] }} />;
}
```

```html
<!-- Vue: const adapter = useHostHistoryAdapter(useRouter()) -->
<GraftApp app-id="com.acme.products" keep-alive :bind="{ path: '/products', adapter }" />
```

```html
<!-- Without a framework: the History API adapter -->
<graft-app app-id="com.acme.chat" bind-param="chat"></graft-app>
<graft-app app-id="com.acme.products" bind-path="/products" bind-host-params="lang,utm_*"></graft-app>
```

`<graft-app>` takes `bind-path` or `bind-param`, with `bind-host-params` (comma-separated), `bind-param-prefix`, `bind-search`, `bind-hash`, `bind-scope`, `bind-trailing-slash`, `bind-fallback`, `bind-host-navigation` and the boolean `bind-allow-leave` and `bind-title`; or `history="isolated"`. A bound element ignores `route`; changing a `bind-*` attribute binds again (or releases), and setting `element.adapter` binds again with that adapter. A binding that fails (`E_EXISTS`) is a `graft-error` event. In the framework components, `bind` together with `route` or `history` is a `TypeError`.

An adapter for Angular's router, for a route such as `{ path: "products", component: ProductsPage, children: [{ path: "**", component: Empty }] }`:

```ts
import { inject } from "@angular/core";
import { NavigationEnd, NavigationStart, Router } from "@angular/router";
import { graftStateOf, type HostHistoryAdapter, type HostLocation, type HostNavigationKind } from "@graftweb/host/bind";

// app.config.ts: provideRouter(routes, withRouterConfig({ canceledNavigationResolution: "computed" }))
export function angularHistoryAdapter(router = inject(Router)): HostHistoryAdapter {
  const here = (): HostLocation => {
    const loc: HostLocation = { pathname: location.pathname, search: location.search, hash: location.hash };
    const graft = graftStateOf(history.state);
    if (graft) loc.state = graft;
    return loc;
  };
  const fns = new Set<(loc: HostLocation, kind: HostNavigationKind) => void>();
  let kind: HostNavigationKind = "push";
  let first = true;
  const sub = router.events.subscribe((e) => {
    if (e instanceof NavigationStart) {
      kind = e.navigationTrigger === "popstate" ? "traverse" : router.getCurrentNavigation()?.extras.replaceUrl ? "replace" : "push";
    } else if (e instanceof NavigationEnd) {
      if (first) first = false; // the initial navigation is not a change
      else for (const fn of [...fns]) fn(here(), kind);
    }
  });
  return {
    stateful: true,
    current: here,
    // The router keeps its own keys (navigationId, ɵrouterPageId) in history.state next to graft.
    navigate: (url, o) => router.navigateByUrl(url, { replaceUrl: o.replace, state: { graft: o.state } }).then(() => {}),
    listen(fn) {
      fns.add(fn);
      return () => fns.delete(fn);
    },
    go: (delta) => history.go(delta),
    dispose: () => sub.unsubscribe(),
  };
}
```

## What the instance shows

| | Bound |
|---|---|
| `instance.route` | the app's route, from the host URL |
| `instance.navigate(route)` | changes the host URL (one entry, or `{ replace: true }`); the app follows |
| `instance.on("navigate", (route, info) => …)` | `info`: `{ kind: "push" \| "replace" \| "pop", hostUrl }` |
| `binding.hostUrlFor(route)`, `binding.routeFor(url)` | the mapping, for links: `<a href={binding.hostUrlFor("/42")}>` |
| hibernate, resume, reload, version updates, crashes | the binding stays; the app comes back at the route of the current host entry, with its state |

`host.diagnostics().bindings` and the **Bindings** tab of `@graftweb/devtools` show each binding, its host URL and app route, and the last history messages with why any were dropped:

| Diagnostic | |
|---|---|
| `unattended-push` | the app made an entry without the user doing anything (a timer, a redirect): it replaced the current entry instead, since Safari's back button skips such entries |
| `rate-limited` | more than 10 entries a second (bursts of 30): the rest replaced the current entry |
| `go-clamped` | the app's `go(n)` would have left the page's entries |
| `out-of-scope`, `invalid-route`, `too-large` | an app route outside `scope`, not a route, or over the limits (2 KiB a route, 8 KiB a host URL) |
| `state-dropped` | an entry's history state over 1 MiB: the app gets `null` for it |
| `stale-ack`, `late-document`, `slot-mismatch` | reports from a document behind the host (the user went back while the app moved), handled by the host URL winning |
| `history-shim-missing`, `seed-missing` | the app's document has no active history script: `fallback` applies |

## Limits

- An app's history state is kept in the host's entries up to 64 KiB, in the host page's `sessionStorage` up to 1 MiB, and dropped above.
- Without the Navigation API (Safari on iOS 26.0 has none), `location.hash = …` and `location.assign()` in the app make real entries the host can only follow; links, fragment links and GET forms are fine. POST forms always make a real entry.
- Routers on the Navigation API (Angular's `withExperimentalPlatformNavigation`) see back and forward as replacements: their own scroll restoration does not run.
- Scroll positions are restored when the app's router leaves scrolling to the browser (`history.scrollRestoration` `"auto"`).
- Next.js static exports and SvelteKit only act on history entries that carry their own state, and an entry the host made has none. For these two, the history script loads the route as a whole page (no history entry) when the host navigates the app (`instance.navigate`, a host link to a bound URL) and when the user goes back or forward to such an entry, instead of a `popstate`. An app with the SDK can handle these itself with `app.onNavigate(fn, { pop: true })`.
- If the app's HTML has its own `<meta http-equiv="Content-Security-Policy">` that refuses the script, it cannot be inserted: an app with the SDK can `import "@graftweb/app/history"` first in its entry (too late only for routers that change the history while their modules load, such as Solid's); otherwise `fallback` applies.
- A malicious app can still call the browser's own `history.back()` bypassing the script; in Firefox and Safari that moves the user's history (only theirs), and no host can prevent it.
