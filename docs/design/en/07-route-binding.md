<!-- source: ../07-route-binding.md sha256:ccd62de9f272 -->
> English translation of [07-route-binding.md](../07-route-binding.md). The Chinese version is authoritative; terms follow the [glossary](glossary.md).

# 07 · Route binding

> Back to the [design overview](README.md)

> Status: **design v3.2 (confirmed, being implemented)**. This chapter rests on three sets of measurements: the joint session history and cross-site sandboxed iframes (Chromium / Firefox / WebKit, Chrome, macOS Safari 27.3, the iOS 26.0 simulator), the compatibility of 17 app-side routers/modes with a prototype shim, and adapters for 7 host-side routers. The tests are in §15. Names and error codes are in the appendix.

## 0. Summary of decisions

1. **The host owns the history**. While an app is bound, every route change of the app is one entry of the host document; the iframe never adds entries to the joint session history itself. Measured (§15): the iframe's entries become "dead entries" or are pruned after Graft's reload, hibernation, moves and a host reload, while host push + iframe replace gives "exactly 1 entry per route" in every engine, with a round trip of 0.5–5 ms.
2. **The app only declares whether it can be bound; how it is bound is the host's choice**. The manifest only has `routing.bindable`; the host can bind the app to one of its path prefixes (path binding) or to a query parameter (parameter binding, several per page). In a path binding, an app query parameter with the name of a parameter the host declared gets a prefix (§3).
3. **On the app side, a history shim injected by the runtime origin's SW** (`/__graft/history.js`, first in the HTML's `<head>`, the same way and with the same CSP decision as early.js). It is injected only when the manifest says `routing.bindable` and activated only when the host declares a binding. **Binding does not depend on the app using the SDK**: SPAs without the SDK and multi-page sites (MPA, fully supported, §12) can be bound; the SDK only adds to it (handling pops itself, an explicit API). None of the 17 routers/modes tested needs a per-framework adapter.
4. **The synchronous seed is in the frame name**: before the iframe's document loads, the host writes `{ route, state, i, length, host }` into the iframe's name (`graft:<appId>` followed by the seed), and the shim reads it synchronously before the router initializes.
5. **The channel is a window-level `history` message** (next to hello and diag): the host checks it by e.source + e.origin. The shim uses it before and after the SDK connects and does not move to the Channel (§7.1 gives the reasons). The messages: app→host ready / push / replace / go, host→app pop / sync, with seq/ack, scroll positions and the virtual index/length.
6. **The host URL is the single source of truth**: host URL → app route is a deterministic mapping; what the app reports is only a "request to change the host URL"; on conflict the host wins (seq/ack), and when a late document reports something that does not match the entry, the host sends the pop again.
7. **Host routers plug in through an adapter** (current / navigate / listen / go + the graft slot in the entry), with ways to use it for plain History, react-router, vue-router, Next.js, SvelteKit and Angular; a Navigation API adapter is optional.
8. To change the iframe's route, the host always uses `contentWindow.location.replace()` (0 entries), never sets `iframe.src` (+1 entry); a programmatic push without user interaction becomes a replace (Safari skips such entries on back).

## 1. Goals and non-goals

**Goals**: a mini app can declare that it supports route binding; the host decides whether to bind it, and to one of its path prefixes or to a query parameter (one instance per path prefix and per parameter, several parameter bindings per page); the host URL and the app route are synchronized both ways; the browser's back/forward, a reload and opening a deep link directly all reach the right app route; SPAs, common front-end frameworks and multi-page sites need no changes.

**Non-goals**: several apps sharing paths on one page (the other apps use parameter bindings or isolated, §4.3); stopping a malicious app's native history traversals (§13); a complete emulation of the app's own Navigation API entry semantics (§13); binding in tab mode (the app has its own tab URL already).

## 2. Model

~~~text
┌──────────────── Host page ────────────────┐            ┌──────── iframe (runtime origin, cross-site sandbox) ────────┐
│ Host router (react-router / Next / …)      │            │ first in <head>: /__graft/history.js (shim)                 │
│   ▲ navigate(url, {replace, state:{graft}})│            │   wraps history.pushState/replaceState/go                   │
│   │ listen(loc, kind)                      │            │   virtual history.length, scrolling, navigation rewrites    │
│ HostHistoryAdapter                         │            │   Navigation API fallback / click interception              │
│   ▲                                        │  window    │ the app's router (unchanged)                                │
│ binding core (host.bindings)               │◄─history──►│ App SDK (optional): onNavigate takes over, explicit API     │
│   URL mapping, seq/ack, rate limits, slots, │  messages  │                                                             │
│   seeds                                    │            │                                                             │
│ AppInstance (frame.name = seed)            │            │                                                             │
└────────────────────────────────────────────┘            └─────────────────────────────────────────────────────────────┘
~~~

| Term | Meaning |
|---|---|
| binding | the association of a path prefix (path binding) or a query parameter (parameter binding) of the host page with an app instance; its key is `path:<prefix>` or `param:<name>` |
| path / scope | a path binding's host-side prefix (such as `/products`) / the app-side route prefix that is mapped (`/` by default, a binding option of the host) |
| slot (graft slot) | Graft's part of a host entry's state: `{ v: 2, b: { <binding key>: { app, id, route, state?, ref?, scroll?, i } } }`; one entry can carry slots of several bindings |
| seed | the information about the current entry that the host writes into the frame name, for a new document to read synchronously |
| virtual history | the history the shim shows the app: pushState becomes a local replaceState + a notice to the host, traversals come from the host's pops, length/index come from the host |

Why not "the app owns the history, the host mirrors the URL": in Chromium / WebKit / Safari, the iframe's entries become dead entries (back does nothing) once the iframe is removed, moved (including `moveBefore`) or the host reloads, and Firefox prunes them; Safari's back button skips entries added in the iframe without interaction and leaves the host at once; the host's router does not see these entries. Mirroring is kept only as a fallback (§10.4).

## 3. URL mapping

The host chooses how to bind (§4.2): a **path binding** `bind: { path }` maps the app's routes below one of the host's path prefixes; a **parameter binding** `bind: { param }` encodes the whole app route into one query parameter of the host. Both share the normalization, comparisons and limits (§3.3, §3.5).

### 3.1 Path binding

| Direction | Rule |
|---|---|
| Host → app | the host pathname without path gives rest (`path` or `path/` give `/`); app route = `scope ⊕ rest` + the app's search (§3.2) + hash (when it is the app's) |
| App → host | first normalize in the app's own URL space (`new URL(route, "https://app.invalid")`, resolving `..`, `%2e%2e`, `.`; the origin must not change); a route outside scope is not mapped; host path = `path ⊕ (path − scope)`; the search is merged as in §3.2; after joining, parse again: it must still be below path |
| Root | app `/` ↔ host `path` (`trailingSlash: "never"`, default) or `path/` (`"always"`) |

Example (path `/products`, hostParams `["lang"]`, current host URL `/products?lang=zh`):

| App route | Host URL |
|---|---|
| `/` | `/products?lang=zh` |
| `/42/edit?tab=a#x` | `/products/42/edit?lang=zh&tab=a#x` |
| `/中文/` | `/products/%E4%B8%AD%E6%96%87/?lang=zh` |
| `/a%2Fb` | `/products/a%2Fb?lang=zh` (an encoded slash is not decoded) |
| `/../admin`, `/%2e%2e/admin` | `/products/admin?lang=zh` (joining `path + route` directly would escape the prefix: the URL parser resolves `/products/../admin` to `/admin`) |
| `//evil.com`, a `\` or control characters | refused (as safeRoute does) |
| `/42?lang=en` | `/products/42?lang=zh&app.lang=en` (the name of a host parameter: prefixed, §3.2) |

With a scope other than `/` (scope `/app`): app `/app/42` ↔ host `/products/42`; when the app goes outside scope (such as `/login`), the host URL does not change and a diagnostic is recorded.

### 3.2 Who owns query parameters, and the prefix

In a path binding the search is the app's by default, but the host uses some parameters itself (`lang`, `utm_*`, the parameters of the page's parameter bindings). The host declares them in `hostParams`; an app parameter of the same name is neither dropped nor allowed to overwrite the host's value: it gets a **prefix** and stands next to the host's parameter:

| Direction | Rule |
|---|---|
| App → host | an app parameter name n that matches hostParams, **or that itself starts with paramPrefix**, is written `paramPrefix + n`; the others as they are. The parameters of the current host URL that match hostParams are kept as they are, first; the app's parameters follow in the app's order |
| Host → app | a parameter starting with paramPrefix loses **one layer** of the prefix and goes to the app; a parameter matching hostParams does not go to the app; the others go to the app |

"Prefixing names that already start with the prefix" makes the mapping reversible: an app parameter that happens to be called `app.x` is written `app.app.x` and is `app.x` again back in the app. Example (hostParams `["lang", "utm_*"]`, host at `?lang=zh&utm_source=m`):

| App route | Host URL |
|---|---|
| `/42?lang=en&q=1` | `/products/42?lang=zh&utm_source=m&app.lang=en&q=1` |
| `/42?utm_source=x` | `/products/42?lang=zh&utm_source=m&app.utm_source=x` |
| `/42?app.x=1` | `/products/42?lang=zh&utm_source=m&app.app.x=1` |

The parameter names of the page's parameter bindings (§3.3) join the path binding's hostParams automatically. Parameter names and values are joined in their encoded form, not re-serialized through URLSearchParams (which turns `%20` into `+`).

~~~ts
interface PathBindOptions extends CommonBindOptions {
  /** The host path prefix. */
  path: string;
  /** "app" (default): the search is the app's, except hostParams; "host": the search is the host's, app routes have no search. */
  search?: "app" | "host";
  /** Query parameter names the host uses itself; a trailing "*" ("utm_*"). */
  hostParams?: string[];
  /** The prefix of app parameters that collide with host parameters; default "app.". */
  paramPrefix?: string;
  trailingSlash?: "never" | "always";
}
interface CommonBindOptions {
  adapter?: HostHistoryAdapter;   // default historyAdapter()
  /** The app-side route prefix that is mapped; default "/". */
  scope?: string;
  /** "app": the hash is the app's (default of path bindings); "host": the host keeps its hash (parameter bindings can only be "host"; the app's hash is in the parameter value). */
  hash?: "app" | "host";
  fallback?: "mirror" | "refuse"; // when the shim is not available; default "mirror" (§10.4)
  allowLeave?: boolean;           // whether the app's go can go past the entries of this page's bindings; default false
  title?: boolean;                // mirror the app's title into document.title; default false
  filter?(route: string): boolean;
  /** How the host's own navigations reach the app: "pop" (default) a synthetic popstate; "reload": the frame does location.replace(route) in place (§8.4). */
  hostNavigation?: "pop" | "reload";
}
~~~

### 3.3 Parameter binding

| Direction | Rule |
|---|---|
| App → host | the app route (normalized path + search + hash, without scope) through `encodeURIComponent` is the parameter's value; at the app's root `/` the parameter is **removed**; the host's pathname, other parameters and hash do not change |
| Host → app | a missing or empty parameter = the app's root; otherwise `decodeURIComponent` and normalize as an app route (with the refusals of §3.1); an invalid value is handled as the root, with a diagnostic |

Example (param `panel`, host at `/dash?tab=1#top`):

| App route | Host URL |
|---|---|
| `/` | `/dash?tab=1#top` |
| `/42/edit?tab=a#x` | `/dash?tab=1&panel=%2F42%2Fedit%3Ftab%3Da%23x#top` |

~~~ts
interface ParamBindOptions extends CommonBindOptions {
  /** The host query parameter's name. */
  param: string;
}
type BindOptions = PathBindOptions | ParamBindOptions;
~~~

### 3.4 Encoding and comparison

- The routes the app reports and the host's location are both in the percent-encoded form the URL parser serializes. **Joins only use the encoded form; never decode and encode again** (a parameter binding's value is the encodeURIComponent of the whole route; decoding it gives the route in its encoded form).
- **Comparisons** (echo suppression, loop protection, slot checks, late-document decisions) compare the pathname after `decodePathname` (@graftweb/protocol, the same as the runtime origin's SW: segment by segment, decoded + NFC), the search parameter by parameter, and the hash as is. The URL parser does not unify `%e4` / `%E4` and does not apply NFC. Without this, the host and the app would keep replacing each other over encoding differences.
- The first report after start (`ready`) is always handled as a replace: it absorbs the runtime origin SW's `trailingSlash` / `cleanUrls` redirects.

### 3.5 Limits

| Item | Default | When exceeded |
|---|---|---|
| Route (normalized) | 2 KiB | refused, with a diagnostic |
| Host URL | 8 KiB | refused, with a diagnostic |
| App state per entry (structured clone size, by the router's estimate) | inline 64 KiB; 64 KiB–1 MiB overflows to a sessionStorage side table (§9.4); over 1 MiB dropped (the app gets state null) | see §9.4 |
| State in the seed | 32 KiB | the seed has no state (`ref: true`); the host's sync after the shim's ready brings it (the router sees null when it initializes) |
| Push rate (per binding) | token bucket 10/s, bursts of 30 | pushes over it become replaces |
| Replace coalescing | 100 ms trailing edge | — |
| `go`'s delta | clamped to the entries this page's bindings made in this session that are still in that direction | the rest is dropped (let through with `allowLeave`) |

Browsers limit pushState / replaceState themselves (Safari about 100 per 10 s, Chromium / Firefox about 200 per 10 s), and the shim's replaceState in the iframe counts against the iframe's own quota, so both sides coalesce.

## 4. The binding table and several apps on one page

### 4.1 Uniqueness

- On one page: **at most one path binding**, keyed by the normalized path; a path that equals the active path binding's, or is a prefix/descendant of it (`/products` and `/products/archive`), gets `E_EXISTS`: two nested bindings would both claim one URL, and a pop could not decide whose it is. **Parameter bindings are unique per parameter name**, and there can be several. Path and parameter bindings can coexist. The conflict's detail: `{ key, holder: { appId, instanceId } }`.
- An instance has one binding at a time; a keepAlive instance can be bound to different pages one after the other (release, then bind).
- A binding follows the host page's component: bind on mount, release on unmount (without changing the host URL). A binding can come before the instance is ready: until then, host URL changes only update `instance.route` and the seed.

### 4.2 Registering

~~~ts
// Bind at mount: the initial route comes from the host URL; no route is passed
const inst = host.mount("com.acme.products", el, { bind: { path: "/products", hostParams: ["lang"] } });
const side = host.mount("com.acme.chat", el2, { bind: { param: "chat" } });

// For an existing instance
const binding = await host.bindings.bind(inst, { path: "/products", adapter });
binding.release();
~~~

- The binding core, the URL mapping and the default historyAdapter are in a chunk loaded on demand (`@graftweb/host/bind`); the host core only has the code that plugs them in: they load on the first `mount({ bind })`, `mount({ history: "isolated" })` or `host.bindings.bind`, in parallel with reading the registry.
- `host.mount({ bind })` still returns the instance synchronously; `instance.binding` has a value once the chunk has loaded (the instance waits for it before creating the iframe, so the seed is not affected). A failing binding (`E_EXISTS`, `E_UNSUPPORTED_OPERATION`, a TypeError of the options) does not throw synchronously; the instance becomes crashed: `instance.ready` rejects with the original error code, and framework components go their existing crash path (errorFallback, onCrash, `graft-error`).
- `host.bindings.bind(instance, opts)` returns `Promise<Binding>`; `host.bindings.get(key)` / `list()` list the page's bindings.
- `mount` throws a TypeError when `bind` comes with `route`, or `bind` with `history: "isolated"`.

### 4.3 Several bindings sharing the host's history

- **Entries**: any app's push → the host pushes one entry, changing only that binding's part (a path binding changes the pathname and the app's parameters, a parameter binding only its own parameter); the other bindings' slots in the new entry are copied from the current entry.
- **Slots**: `state.graft = { v: 2, b: { "path:/products": slot, "param:chat": slot } }`; writing one binding's slot keeps the others. A slot's `id` is made when it is written and kept when it is copied to a new entry.
- **Traversals**: after the host commits a traversal, each binding derives its route from the URL; only bindings whose route or slot id changed get a pop, the others stay as they are.
- **go**: the app's `go(delta)` is clamped to the entries all bindings of this page made in this session. The host's history is one line: the app's back may land on another app's previous entry, which is what the browser's back button does too.
- **isolated**: an instance that should not enter the host URL uses `history: "isolated"` (an instance option; bindable is required too): the shim activates and keeps a virtual stack in the iframe (push records an entry, back/go traverse it locally and dispatch a synthetic popstate); the host neither writes the URL nor makes entries, and navigation in the app does not affect the browser's back.
- An instance neither bound nor isolated stays as today: its iframe entries go into the joint history, with the problems of §2.

## 5. App side: the history shim

### 5.1 Injection and activation

- The runtime origin's SW inserts `<script src="/__graft/history.js"></script>` at the start of `<head>` in HTML responses (`text/html`) (`data-mode="mpa"` for multi-page sites, decided by `routes.mode === "static"`), in the same rewrite as early.js and with the same HTML rewriting function; when both are needed, history.js comes first. It is injected only when the manifest says `routing.bindable: true`.
- **A classic synchronous script that runs before any of the app's scripts**: Solid Router calls replaceState while its module is evaluated, vue-router and TanStack read and write state when they create their history, and an SDK imported from npm cannot be sure to come before them.
- **Activation**: the iframe's name carries a binding seed (§6). Without a seed (not bound, an older host, tab mode) the shim returns at once and the app behaves exactly as today (the SDK's watchRoute reports as usual).
- The vite-plugin's development server injects the same script into every HTML response it sends to the app, whichever middleware renders it (Vite's index.html, or a framework's own renderer such as React Router's framework mode); Tauri's protocol handler injects it the same way as the SW.
- The source is in `@graftweb/protocol/history-shim`: `installHistoryShim(window, { mode, seed })`, without side effects; the runtime origin's build turns it into the classic script `/__graft/history.js`, and the App SDK's subpath `@graftweb/app/history` (§5.2) calls the same function. runtime and app both depend only on protocol, the one dependency they share.
- Size target: min+gzip ≤ 5 KB (the prototype is about 350 lines; the implementation keeps protocol's message checks, the origin check, the virtual name, isolated, form interception, the seed in sessionStorage and handing over ack, about 4.4 KB).

### 5.2 The CSP decision and fallbacks

The runtime origin applies the same rules in the SW, the vite-plugin's development server and Tauri's protocol handler (`packages/runtime/src/inject.ts`, `tauri-plugin/src/inject.rs`). They look at the directive that decides `<script src>` (`script-src-elem` → `script-src` → `default-src`):

| Case | What happens |
|---|---|
| it has `'self'` and no `'strict-dynamic'` (the policies Graft generates by default are like this) | the same-origin script is inserted directly |
| otherwise, the list already has a `'nonce-X'` | the tag gets `nonce="X"` and the CSP is not changed; the document is the same every time, with ETag / no-cache as usual |
| otherwise, the iframe is under CSP Embedded Enforcement (`BootPolicy.embedded`: set by the loader when the host's `policy.enforceCsp` applies, 01 §6.3) | nothing is injected: the host gets no `ready`, `fallback` applies, with the diagnostic `history-shim-missing`. Why (measured in Chromium): when the frame has a csp attribute, the document's CSP must subsume it; a response with a nonce the attribute does not have is refused (unless the attribute has a nonce already: Chromium compares nonces as one class), and so is one with an extra hash or without `'strict-dynamic'` |
| otherwise | the SW makes a 128-bit nonce for this response and writes it into that directive of the CSP header and into the injected tag; such a response has no ETag and `Cache-Control: no-store` (a 304 would reuse an old nonce). When adding a nonce would disable an `'unsafe-inline'` that applied (the list has no nonce, hash or `'strict-dynamic'`; a CSP with a nonce ignores `'unsafe-inline'`), nothing is injected |
| the app's HTML has its own `<meta http-equiv="Content-Security-Policy">` that refuses same-origin scripts | nothing is injected. Fallback: an app with the SDK can import the SDK's subpath `@graftweb/app/history` (as the first import of its entry file), which installs the same shim while modules are evaluated — too late for routers that change the history while their module is evaluated (Solid), fine for the others; without the SDK the instance gets no `ready`, and the binding falls back to mirror mode or fails as in §10.4, with the diagnostic `history-shim-missing` |

**The loader page and the csp attribute** (unrelated to the shim, and before it): when the granted script directive has a nonce, a hash or `'strict-dynamic'`, under `enforceCsp` the runtime origin's loader page (`script-src 'self'`) cannot subsume the whole csp attribute, and the first load is refused; removing only the nonce / hash / `'strict-dynamic'` from the attribute does not work either (the loader page passes, the app document is refused). The answer is an attribute in two stages: while loading, the iframe has the attribute without nonce / hash / `'strict-dynamic'`; after `graft.boot.ready`, before the loader page navigates to the app document, it gets the whole attribute (measured: a change of the attribute applies to the next navigation started in the frame); when the SW has the package already (a direct load), the whole attribute is used from the start; when the loader page is refused, the hello timeout starts again with the loading-stage attribute. Isolation is not weakened. Implementation: `loaderCsp(required)` (host/src/runtime/csp.ts) removes nonces, hashes and `'strict-dynamic'` (and `'none'`) from script-src / script-src-elem / default-src and makes sure `'self'` is there, returning null when there are none (apps with the default policy are not affected); a cold start's plan has the loading attribute as `csp` and the whole one as `appCsp`, a direct load has the whole one as `csp` and a `fallback` plan through `/__graft/init`; the loader page's `graft.boot.ready`, before it is answered, makes the instance switch the attribute through `Runtime.onLoaderReady` and `Dom.setCsp(frame, appCsp)`; the hello retry uses `fallback ?? plan`. **The host navigates**: the change of the attribute comes from the host page's process and a navigation the loader page starts comes from the runtime origin's, and Chromium does not order the two, so now and then the navigation arrives first and is refused under the loading-stage attribute (`ERR_BLOCKED_BY_CSP`: the frame stays on an error page, with no hello, until readyTimeoutMs). So the loader page puts the path it goes to next in `graft.boot.ready` (`BootReady.navigate`), and the instance, once it has switched the attribute, navigates the frame there itself with `Dom.navigateFrame(frame, origin + navigate)` (`contentWindow.location.replace`, no history entry) and answers `{ navigated: true }` (`BootReadyAnswer`), so the loader page does not; both come from the same process, so the attribute is there first. An older loader page sends no `navigate`, and the host only switches the attribute as before; an older host answers without `navigated`, and the loader page navigates itself as before.

### 5.3 Mechanisms

| Mechanism | What it does | Why |
|---|---|---|
| push | wraps `history.pushState`: a local replaceState + sends `push { route, state, scroll }` | without the wrapper, iframe entries go into the joint history |
| replace | a local replaceState + sends `replace`; not sent back while applying the host's pop | vue-router and others replace the current entry before a push to save the scroll position |
| pop | on the host's `pop { route, state, scroll, i, length }`: replaceState(state, "", route) → dispatch a synthetic PopStateEvent → a HashChangeEvent when the fragment changed → restore the scroll position when `scrollRestoration === "auto"` | every History router handles it as a real traversal; synthetic events have `isTrusted === false`, and none of the routers tested checks it |
| back / forward / go | sends `go { delta }` instead, several calls in one task merged into one; `go(0)` reloads locally | in Chromium, a sandboxed iframe's native back does not reach the host's entries (silently does nothing); 3 backs in one task take effect 3 times in Chromium, 2 in Firefox, 1 in WebKit/Safari |
| virtual `history.length` | a getter on the instance: `vidx + 1` on push; the host sends the real index and length after every push / ready / pop (`sync`) | Solid Router uses `history.length - 1` as `_depth` and reads it synchronously after pushState |
| scrolling | on push, the position "at the last user input that caused the navigation (≤ 1 s)" goes to the host, which stores it in the entry being left; after a pop, restoring is retried frame by frame (≤ 30 frames, stopped by the user's wheel/touch/keys); only with `scrollRestoration === "auto"` | Solid and others render the new page before pushState; when the router manages scrolling (manual), the shim stays out |
| fragment navigation | with the Navigation API: a `navigate` event (push and hashChange) is preventDefault-ed → handled as a push + a synthetic hashchange + scrollIntoView; without it: clicks on `<a href="#…">` are intercepted in the capture phase | otherwise `location.hash =` and fragment links add 1 entry each |
| same-origin links the router does not handle, `location.assign`, GET forms | with the Navigation API: the `navigate` event is preventDefault-ed and redone with `navigation.navigate(url, { history: "replace" })` or `location.replace`, reported as a push; without it: link clicks and GET forms' `submit` are intercepted after every listener (at the end of the window's bubbling, when not preventDefault-ed) and redone with `location.replace`; only `location.assign` and POST forms cannot be intercepted (§13) | these navigations add 1 entry each; `location.replace` adds 0 |
| Navigation API routers | wraps `navigation.navigate` (push → replace), `NavigationPrecommitController.prototype.redirect` (`history: "push"` → replace), `navigation.back/forward` (handed to the host); a push that follows a traversal counts as a replace; when the router cancels the replace a pop caused (navigateerror), sends `go` to undo the host's traversal | preact-iso navigation-api, Angular `withExperimentalPlatformNavigation` |
| redirect re-entrancy | the shim's own replaceState fires `navigate` events too (Chromium, Firefox); a flag lets them through | measured |
| full-page navigations (MPA, navigations redone with `location.replace`) | before leaving, a "this load comes from a push" mark goes into the iframe's sessionStorage, and the new document reports a push when it starts; a pop to another document does `location.replace` and writes the latest traversal target into sessionStorage, so that a document still loading goes on to it | in Chromium, a postMessage just before unloading is lost; during rapid backs a pop reaches a document that is unloading |
| real entries that slipped through | a trusted popstate / hashchange (the browser traversed an iframe entry itself) → sends `replace { real: true }`, and the host URL follows; without the Navigation API, the difference between the joint `history.length` and the virtual one also detects them | a safety net |
| routers that drive traversals by their state | an entry the host made has no app state (the host's own navigations, `pop { cause: "host" }`, and traversing back to such entries later). When the shim detects Next.js (`__next_f` / `__NEXT_DATA__`) or SvelteKit (`__sveltekit_*` globals), a pop to an entry without app state whose path or query changed does `location.replace`, the same way as a full-page navigation (0 entries; the new document goes on from the seed and ack, the state the router writes for the entry when it initializes is reported as a replace and stored in the slot, so traversing to it later carries state the router knows); other routers get a synthetic popstate as usual. Not for an app with the SDK that takes over with `app.onNavigate` | measured: Next.js 16 (static export) returns from its popstate handler for an entry with null state, and the app does not move; SvelteKit 3 only updates the URL for a state without its history index, and later does not navigate either when going back from such an entry to one it made itself |
| isolated | the seed's mode is `isolated`: a push goes onto the shim's local virtual stack and is reported as a replace (only updating `instance.route`); back / go traverse the virtual stack and dispatch a synthetic popstate, without sending `go` | the host makes no entries |
| pushes without interaction | the push message carries `user`: whether the app's document had trusted user input since the last push / pop (pointerdown, keydown, touchstart, click; the shim records input times for scrolling anyway); the host combines it with its own interaction since the last entry (§9.5) | Safari skips entries made without interaction |

The globals the shim changes: the `History` instance's pushState / replaceState / back / forward / go / length, `navigation.navigate/back/forward`, `NavigationPrecommitController.prototype.redirect`; code that calls `History.prototype.pushState.call(history, …)` directly goes around it (none of the routers tested does).

### 5.4 What the SDK adds (optional)

When the shim activates, it defines a non-writable interface at `globalThis.__graftHistory`:

~~~ts
interface GraftHistoryShim {
  readonly v: 1;
  readonly mode: "host" | "isolated";
  readonly bound: boolean;          // mode === "host"
  readonly index: number;           // the index / length the app sees (updated by the host's sync)
  readonly length: number;
  /**
   * Take over pops: on the host's pop, the shim first does replaceState(state, "", route) (location and history.state
   * match the entry), then calls fn instead of dispatching a synthetic popstate / hashchange; once fn returns (or
   * resolves), the scroll position is restored as usual. With traverse false only pops of cause "host" are taken
   * over; back/forward still dispatch a synthetic popstate. One taker at a time (a later one replaces an earlier one).
   */
  onPop(fn: (e: { route: string; state: unknown; cause: "traverse" | "host" }) => void | Promise<void>, opts?: { traverse?: boolean }): () => void;
  /** index / length changed (push, pop, sync). */
  onChange(fn: () => void): () => void;
}
~~~

When the SDK connects and finds it (`v === 1`):

- it turns off its own watchRoute (the shim reports routes; no duplicates);
- `app.onNavigate(fn, { pop })`: fn's signature is `(route, info: { cause: "navigate" | "host" | "traverse", state? })`; it registers both the lifecycle's navigate and `onPop(…, { traverse: pop })`; with `{ pop: true }` back/forward go to the app too;
- `app.history` (read-only): `{ bound, mode, index, length }`; when not bound, `mode` is null and index / length come from the native history;
- `app.context.binding`: welcome.context's `{ mode: "path" | "param" | "isolated" } | null`.

When not bound, the SDK behaves as before; `useGraftRouteSync` and the like need no changes. The App SDK core's size budget becomes 10.5 KB because of this (04 §SDK.2).

**Ready for an app without the SDK**: once a bound (or isolated) instance gets the shim's `ready`, the host stops the "wait for hello, reload when it does not come" timer; if 1 s after that document's frame load event there is still no app hello (the SDK's `connect()` sends hello while its module is evaluated, before or close to load), the instance becomes ready as "without the SDK" (marked in `instance.timings`, `sdk: false` in diagnostics); calls to its methods wait until their timeout as usual. Apps with the SDK are not affected: when hello comes first, the existing path applies. Instances that are not bound still need the SDK.

## 6. The synchronous seed (frame name)

### 6.1 Format

```text
graft:<appId>                         not bound (as today)
graft:<appId>\n{"v":1,"route":"/42?tab=a","state":…,"i":3,"length":5,"host":"https://erp.example","mode":"host"}
```

- The existing frame name `graft:<appId>` stays the prefix (an appId has no newline); the seed is a JSON text after a newline. Code that only uses the prefix (finding a frame by name, `target="graft:…"`) is not affected.
- Fields: `route` (the app route of the current entry), `state` (the current entry's app state), `ref` (true: the state was too large or not plain JSON and is left out), `i` / `length` (the host entry's index and the joint history's length, for the virtual length), `host` (the host's origin), `mode` (`"host"` bound / `"isolated"`), `seq` (the seq of the last pop the host sent: a new document that never got that pop — the next page of a multi-page site, a document the host swapped in with `location.replace` — acknowledges from it, §7.3), `titles` (true: the host follows the documents' titles; the shim watches `document.title` and reports it in `title` messages, §7.2).
- Encoding and decoding: `encodeFrameName(appId, seed)` / `decodeFrameName(name)` (@graftweb/protocol); a state that is not plain JSON (Date, Map, sparse arrays, non-finite numbers) or over 32 KiB becomes `ref: true` automatically.
- Limit: the whole name ≤ 40 KiB (state ≤ 32 KiB, see §3.5).

### 6.2 Timing

- The host sets the name **before** the iframe is inserted into the document (written by `dom.createFrame` when the iframe is created), so the first document of a new iframe reads the current entry.
- **Changing the name attribute later does not necessarily reach later documents**: by the current HTML standard, the browsing context name is taken from the name attribute only at creation. Measured (Playwright 1.66): when `iframe.name` changes after the iframe has loaded, the browsing context name stays the same in Chromium and WebKit, and later documents (`location.replace`, multi-page navigations, the app's own reload) still read the seed of the creation; only Firefox follows the change. So:
  - the shim keeps the latest seed in the iframe's sessionStorage (updating route, state, i, length and seq on every pop / sync); a new document takes, of the seed in the name and the seed in sessionStorage, the one with the larger `seq` (sessionStorage's when they are equal). The seed in the name is only reliable for the first document of a new iframe.
  - The host still rewrites the whole name whenever the current entry changes (push, replace, pop, sync), for Firefox and for iframes created later; the `sync` after `ready` carries `seq`, and the current entry's state too when the ready route matches the current entry.
- After reading the seed, when `seed.route` equals the current location and `history.state === null`, the shim does replaceState(seed.state), so that the router reads the state it wrote for this entry when it initializes (a reload, a deep link to an older entry). Without the seed, Solid's leave guard fails after a reload; the other routers seed again.
- **The app writing `window.name` itself** (a few libraries use it to carry data across pages) would overwrite the seed. Countermeasures:
  - the shim reads the seed once when the document starts and caches it; after that it only uses the cache and the host's `sync`, never the name;
  - the shim turns `window.name` into a virtual property (ordinary properties on Window are own, configurable accessors of the instance): the app reads and writes a value the shim keeps (in the iframe's sessionStorage across documents), and the browsing context's real name is not changed (measured: in Chromium, Firefox and WebKit, `window.name` is an own, configurable accessor of the instance; after redefining it, the app's writes only change the virtual value, and the next document still reads the seed as it was);
  - the host rewrites the whole name on every update, not relying on the app having left it alone;
  - when the seed still cannot be read (redefining is not possible, and the app changed the name in its previous document), the shim does not activate yet; after every `load` of that iframe the host sends a `sync` with the whole seed, and the shim activates when it gets it. Pushes before that make real iframe entries, caught by the "slipped through" safety net of §5.3; handled as a missing state, with a diagnostic (`seed-missing`).

### 6.3 Security

- The name only has the app's own route and state, the host's index/length and the host's origin: all of it the app can get anyway, and nothing else of the host's.
- Runtime origin pages carry `frame-ancestors <the hosts of runtime.json>`, so only allowed hosts can embed them; under other top-level sites, the runtime origin's SW and caches are partitioned by top-level site and the app is not there at all, so a forged seed gets no app document.
- The shim's messages go to `seed.host`, and it requires it to equal `location.ancestorOrigins[0]` (Chromium and WebKit give the real origin); without ancestorOrigins, or with an entry of `"null"`, it first checks it against the hostOrigins of `/__graft/env.json`, queueing messages until then (as early.js does). Firefox has ancestorOrigins now, but masks its entries as `"null"`, as the standard says, when the iframe has `referrerpolicy="no-referrer"` (Graft's iframes all do), so in Firefox the env.json check applies.
- The app can navigate its own iframe to an outside site and read the name there: what leaks is only its own state, which is the same as the app sending it out.

## 7. Channel and messages

### 7.1 Why window-level messages

- the shim must work before the SDK connects, and many bound apps have no SDK at all;
- one ordered channel: the order of push / replace / go and pop is not disturbed by setting up and reconnecting the Channel (a multi-page site changes documents, and rebuilds the Channel, on every navigation);
- the host checks them like hello and diag (e.source is the instance's iframe window, e.origin its runtime origin), an identity no weaker than a port's;
- the cost: one window-level structured clone per message, on the order of diag's, negligible.

So history messages always stay window-level and never move to the Channel. "There are only two window-level messages, hello and diag" in 02 §3.1 becomes three (hello, diag, history).

### 7.2 The messages

Every message is `{ graft: "history", t, … }`.

| Direction | t | Fields | Meaning |
|---|---|---|---|
| App → host | `ready` | route, state, mode, v, ack? | the document started (the shim is active). The host answers with `sync`; when it does not match the current entry and a pop is waiting for its acknowledgement, the host sends the pop again (§7.4) |
| App → host | `push` | route, state, scroll?, user, arrived?, ack | the app makes an entry (user: whether the app had trusted user input since the last push / pop; arrived: reported by the new document after a full-page navigation, with user as the previous document recorded it) |
| App → host | `replace` | route, state, real?, ack | rewrites the current entry (real: following a slipped-through entry the browser traversed) |
| App → host | `go` | delta, ack | the app asks to traverse (merged) |
| App → host | `title` | title | the document's title (`document.title`) changed, or the document started with one; only when the seed has `titles`. Changes in one task are one message, an empty title is not reported, at most 500 characters. The host takes it as the instance's title (the instance's `title` event; with `bind.title`, the host's `document.title`), so an app without the SDK has a title too; the SDK's `app.setTitle` still works |
| Host → app | `pop` | route, state, scroll?, i, length, seq, cause | the current entry changed: cause `"traverse"` (back/forward) or `"host"` (the host itself navigated to a new URL that changes this binding's route; the host already made the entry) |
| Host → app | `sync` | i, length, state?, seq?, seed? | sends back index/length; the state when the seed did not carry it; the whole seed when the shim could not read one (§6.2) |

### 7.3 seq / ack

- The host adds 1 to seq for every pop it sends; the shim puts `ack` = the last seq it applied in every report; a new document starts from the seed's `seq` (§6.1).
- The host drops pushes / replaces with `ack < seq` (they are based on a position of the app that is out of date: for example, the user pressed back while the app's push was on its way). Once the app applies the new pop, it reports again in agreement with the host's entry, and the system converges on the host URL.
- While a traversal of the host is unfinished (`history.go` sent, no popstate yet), `go`s add up and are sent after the popstate, since engines merge them differently.

### 7.4 The entry wins

- Late documents: after the host sends a pop, a `ready` whose route does not match that pop (during rapid backs in a multi-page site, the previous pop reached a document that was unloading) does **not** overwrite the entry; the host sends the pop again, at most 3 times.
- Slot consistency: when after a traversal the slot's route differs from the route derived from the host URL (the host router failed to cancel a traversal, other host code rewrote history.state, Next.js replaced the state after fetching the page again), the slot is dropped, the app gets it as a missing state, and a diagnostic is recorded.

### 7.5 Checks and rate limits on the host

At most 100 window-level history messages per instance per second (more are dropped, with a diagnostic), each at most 1 MiB (state also as in §3.5); a message with fields of the wrong type is dropped; history messages of instances that are not bound are dropped.

## 8. Sequences

### 8.1 Deep links and reloads

~~~mermaid
sequenceDiagram
  participant H as Host router
  participant B as Binding core
  participant F as iframe (shim + app)
  H->>B: the page component mounts: mount(appId, el, { bind })
  B->>B: adapter.current() → route; slot (still in the entry after a reload) → state
  B->>F: create the iframe: name = graft:<appId>\n{route, state, i, length, host}; src = <origin>/<route> (or /__graft/init?to=)
  F->>F: the shim the SW injected runs first: reads the seed, replaceState(state); then the app's router initializes
  F->>B: history ready { route }
  B->>F: sync { i, length }; the ready route differs from the current one (an SW redirect) → host replace
~~~

### 8.2 Going forward in the app

~~~mermaid
sequenceDiagram
  participant F as App router + shim
  participant B as Binding core
  participant H as Host router
  F->>F: the router does pushState(s, "", "/43") → the shim: native replaceState(s, "", "/43"), virtual length + 1
  F->>B: history push { route: "/43", state: s, scroll, ack }
  B->>B: check, normalize, rate-limit; no user interaction → a replace instead (§9.5); scroll stored in the entry being left
  B->>H: adapter.navigate("/products/43", { replace: false, state: { graft: slot } })
  H-->>B: listen(push, URL = pending) → its own echo, ignored
  B->>F: sync { i, length }; update the frame name
~~~

### 8.3 The browser's back / forward

~~~mermaid
sequenceDiagram
  participant U as User
  participant H as Host router
  participant B as Binding core
  participant F as shim + app router
  U->>H: back (the iframe has no entries of its own; only the host document's entry changes)
  H->>H: the host router handles the traversal; a host guard can cancel it here (no listen callback then)
  H->>B: listen(loc, "traverse") (after the commit)
  B->>B: does the slot's route match the route derived from the URL? No → drop the slot
  B->>F: history pop { route, state, scroll, i, length, seq, cause: "traverse" }
  F->>F: replaceState(state, "", route) → synthetic popstate (+ hashchange) → restore the scroll position
  F-->>B: an app guard cancels (the router rolls back with history.go(-delta)) → the shim turns it into go { delta } → the host traverses back
~~~

### 8.4 Navigations the host starts, and `instance.navigate`

- The host router made a new entry (a host menu link to `/products/7`) → listen(push), URL ≠ pending → the binding sends `pop { cause: "host" }`: the entry exists already; the app only has to change in place, without making another entry. When the SDK registered `onNavigate`, it goes there (the router's push is rewritten to a replace by the shim; the report equals the current entry → nothing to do); otherwise replaceState + a synthetic popstate.
- While bound, `instance.navigate(route, { replace? })` first does `adapter.navigate(hostUrl)` and then takes the path above: the host URL always changes first.
- **Routers that drive traversals by their state** do not follow such a pop: an entry the host made has no app state (none in the slot, null in the synthetic popstate). Measured: Next.js 16 (static export) returns from its popstate handler for an entry with null state, and the app does not move; SvelteKit 3 only updates the URL for a state without its history index, and later does not navigate either when going back from such an entry to one it made itself. The other routers tested and multi-page sites are fine. Two layers handle this: the shim recognizes Next.js and SvelteKit by itself (§5.3), so they work with the default settings; for other routers that depend on their own state likewise, the host has an explicit switch, the binding option `hostNavigation`: `"pop"` (default, as above) or `"reload"` — the host's own navigations (`instance.navigate`, a host link or the host router navigating below the binding) send no pop; the frame does `location.replace(route)` in place instead (§9.6, 0 entries). When the new document starts, the router writes its own state for the entry, which the shim reports as a replace and the host stores in the entry's slot, so traversing to that entry later, and going back from it to one of the router's own, carries state the router knows. The cost: the app loads a whole page on host navigations (fast when the SW has it cached). An app with the SDK can still take over `pop { cause: "host" }` with `app.onNavigate`. Next.js and SvelteKit need no setting (the shim handles them as in §5.3); a host sets `hostNavigation: "reload"` for other apps that do not follow its navigations. The two do not conflict: with `"reload"` the host sends no pop, so the shim's recognition never comes into play; with the default `"pop"`, only routers the shim recognizes, for a pop to an entry without app state whose path or query changed, get the whole-page change; a change of the hash alone still gets a synthetic popstate / hashchange.

### 8.5 Back in the app, multi-page sites, cancellation

- The app calls `history.back()` / `go(-2)` / `navigation.back()` → the shim merges them and sends `go` → the binding clamps the delta → `adapter.go` (default `window.history.go`) → the popstate that follows is handled as in §8.3.
- Multi-page sites: a link click becomes `location.replace` + a sessionStorage mark → the new document sends `push { arrived: true }` → the host pushes; on back, the shim does `location.replace` for a pop to another document, and the host sends the pop again to a late document (§7.4).
- A Navigation API router's guard cancels the replace a pop caused → the shim sends `go` to undo the host's traversal (the same result as a really cancelled traversal).

## 9. Host side

### 9.1 What the binding core does

URL mapping (§3); the binding table (§4); seq/ack, echo suppression, rate limits and coalescing, clamping and adding up go (§7); reading and writing entry slots and checking them; maintaining the seed (§6); storing state and the side table (§9.4); downgrading pushes without interaction (§9.5); changing the route in place (§9.6); diagnostics and devtools events.

### 9.2 Host router adapters

~~~ts
export interface HostHistoryAdapter {
  /** The current host location (encoded) and the graft slot of its entry. */
  current(): HostLocation;
  /** Make an entry or replace the current one; url is a same-origin path (starting with path for a path binding); state must be stored in the entry as is and handed back on traversal. */
  navigate(url: string, opts: { replace: boolean; state?: GraftEntryState }): void | Promise<void>;
  /**
   * Called on every location change. It must come after the host router committed the navigation (the router's after
   * hook): a navigation a host guard cancelled is not reported. The initial navigation is not reported. A kind that
   * cannot be told is "unknown" (handled as a traversal).
   */
  listen(fn: (loc: HostLocation, kind: "traverse" | "push" | "replace" | "unknown") => void): () => void;
  /** Default window.history.go(delta). */
  go?(delta: number): void;
  /** Whether slots can be stored in entries; with false, Graft only uses the side table. */
  readonly stateful?: boolean;
  /** Remove the adapter's listeners and wrappers; called when the page's last binding is released. */
  dispose?(): void;
}
export interface HostLocation { pathname: string; search: string; hash: string; state?: GraftEntryState }
/** Graft's whole part of an entry, stored and returned by the adapter as is, without interpreting it; keyed by binding key ("path:/products", "param:chat"). */
export interface GraftEntryState { v: 2; b: Record<string, GraftSlot> }
export interface GraftSlot { app: string; id: string; route: string; state?: unknown; ref?: string; scroll?: { x: number; y: number }; i: number }
~~~

The adapters are in `@graftweb/host/bind` (a chunk loaded on demand); historyAdapter is one per window (shared by several bindings, wrapping once, dispose counting references); when someone else wrapped the functions again, dispose does not remove their wrapper. `@graftweb/host/bind` also exports `graftStateOf(state)` / `withGraftState(state, graft)`, for adapters of other routers to read and write the `graft` key of an entry while keeping its other keys.

Framework-specific ones are in the `/host` entries of the framework packages; they take the router library's objects or functions, without depending on the library:

| Package | Function |
|---|---|
| `@graftweb/react/host` | `useHostHistoryAdapter({ location, navigationType, navigate, basename? })` (the values of react-router's hooks); `useNextHistoryAdapter({ pathname: usePathname(), searchParams: useSearchParams() })` (Next.js App Router: a module of its own that registers its popstate listener at the module's top level in the capture phase, makes entries with native pushState / replaceState, and puts the slot back after Next fetched the page again) |
| `@graftweb/vue/host` | `useHostHistoryAdapter(router)` (vue-router; wraps push / replace once per router, counting references, disposed when the setup ends) |
| `@graftweb/svelte/host` | `useHostHistoryAdapter({ goto, afterNavigate, page, popFallbackMs? })` (SvelteKit; shallow routing + persistState, a popstate fallback after 100 ms) |

Angular has no binding package: the host guide gives an example adapter on `router.navigateByUrl` and the router's events.

| Host router | Making entries | Listening and telling kinds apart | Slot | Where the Graft component goes | Measured notes |
|---|---|---|---|---|---|
| plain History (the default `historyAdapter()`) | `history.pushState({ graft }, "", url)`; replace merges into the current state | popstate = traverse; wrapping `history.pushState/replaceState` is what shows the host code's own calls (`observeHostCalls`, default true) | `history.state.graft` | anywhere; the server falls back to the host page for `path/**` | passes in the three engines |
| Navigation API (optional `navigationAdapter()`) | `navigation.navigate(url, { state, history })`, intercepted in its own navigate event | `currententrychange.navigationType` | `currentEntry.getState().graft` | as above | passes in the three engines; but in WebKit and real Safari 27.3, after a traverse is preventDefault-ed the next back goes past the target entry (the back/forward list gets out of step): do not use it when the host must stop traversals |
| react-router 7 / 8 | `navigate(url, { replace, state: { graft } })` | reads `useNavigationType()` in a location effect ("POP" = traverse); the first render is not reported | `location.state.graft` | the element of `<Route path="/products/*">` | declarative and data routers pass; when `useBlocker` (data routers only) cancels a back there is no callback, and the history is intact |
| vue-router 4 / 5 | `router.push({ path, query, hash, state: { graft } })` / `replace` | `router.options.history.listen` marks pops, `afterEach` (without failure) calls back; wrapping `router.push/replace` tells the host's own push from replace; the initial navigation before `isReady()` is ignored | `history.state.graft` | the component of `/products/:rest(.*)*` | when `beforeEach` returns false to cancel a back there is no callback, and the history is intact |
| Next.js App Router (16) | **native** `window.history.pushState({ graft }, "", url)`: reaches `usePathname/useSearchParams` synchronously, **0 RSC requests**, keeps the graft key | the popstate listener is registered **at the module's top level, in the capture phase** (Next renders synchronously in its own popstate listener); other changes (`<Link>`, `router.push`) are pushes | `history.state.graft`; on popstate it is read from `event.state` into a cache and written back when the entry lost its slot after Next fetched the page again | **`app/products/layout`** (the page returns null); in `[[...path]]/page`, the host's `<Link>`s remount the page | `useParams()` keeps its old value after a native push: read only `usePathname` / `location`; after a reload, traversing to a native entry makes Next fetch the page again (2 RSC requests) and replace the state; no guard API |
| SvelteKit 3 | shallow routing `goto(url, { shallow: true, replace, state: { graft }, persistState: true })` (3.x deprecates pushState/replaceState; without persistState the slot is lost after a reload) | `afterNavigate` ("popstate" = traverse); not fired when going from a shallow entry back to the entry of the last real navigation, so popstate is a fallback (a traverse is added when the URL is still unreported after 100 ms) | `page.state.graft` | `src/routes/products/+layout.svelte` | `page.url` / `page.params` stay at the last real navigation: read only `location`; `beforeNavigate`'s cancel works in Chromium / WebKit, but **does not restore the URL in Firefox** (caught by the slot check of §7.4) |
| Angular 22 | `router.navigateByUrl(url, { replaceUrl, state: { graft } })` | `NavigationStart.navigationTrigger === "popstate"` = traverse, otherwise `getCurrentNavigation().extras.replaceUrl`; called back on `NavigationEnd` | `history.state.graft` | `{ path: "products", component, children: [{ path: "**", … }] }` | **needs `withRouterConfig({ canceledNavigationResolution: "computed" })`**: with the default "replace", a back a guard cancelled rewrites the target entry with the current URL, the slot is lost, and steps are skipped afterwards |

Example (react-router):

~~~tsx
// <Route path="/products/*" element={<ProductsPage />} />
function ProductsPage() {
  const adapter = useHostHistoryAdapter({ location: useLocation(), navigationType: useNavigationType(), navigate: useNavigate() });
  return <GraftApp appId="com.acme.products" keepAlive bind={{ path: "/products", adapter, hostParams: ["lang"] }} />;
}
~~~

### 9.3 What the host page's server must do

For a path binding, the host's server (or the host's own SPA fallback) answers every `path/**` with the host page; a parameter binding needs nothing more; the wildcard routes of each framework are in the table of §9.2.

### 9.4 Where state is kept

- The slot is inline in the host's entry: an app state ≤ 64 KiB goes into `slot.state` directly. The app's state can be large (the tree state of a Next.js static export), and Next reloads the whole page when it is lost, so it must be kept as is (structured clone, no JSON).
- 64 KiB–1 MiB: into a side table in the host page's sessionStorage, key `graft:bind:<binding key>:<slot id>`, with only `ref` left in the slot; the side table holds ≤ 200 entries per binding, ≤ 4 MiB in all, LRU. sessionStorage only stores strings: the side table keeps state only as far as JSON does not change it; non-JSON values (Date, Map) are diagnosed and stored as JSON.
- Over 1 MiB, or with the side table full: the state is dropped, and the app gets null (Next then reloads the iframe document: 0 entries, slower).
- State in the seed ≤ 32 KiB; larger state comes with the sync after ready.

### 9.5 Pushes without user interaction

Safari's back button skips "entries a script added without user interaction" (in the host and in iframes alike); a click in the iframe counts as interaction with the whole page: after a click in the iframe, the host's pushState 1 s and 6 s later is not skipped. This is closer to "was there user interaction since the last entry" than to "did the page ever have interaction": `navigator.userActivation.hasBeenActive` is sticky, true forever after the page's first interaction, and pushes without interaction after that (timers, guard redirects) still make entries that are skipped. So:

- the shim reports `user` in a push: whether the app's document had trusted user input (`pointerdown`, `keydown`, `touchstart`, `click` with `isTrusted` true) since the last push / pop; a push the new document reports after a full-page navigation has the value the previous document recorded (passed with the sessionStorage mark).
- The host records whether it had trusted user input since its last entry (the same listeners on the host document, including the host's own navigation controls).
- When neither had, the push becomes a replace, with a diagnostic (`unattended-push`).
- `ready` and the first report after start are always replaces (§3.4).
- **Confirmed in real browsers**: the back button of real Chrome (Chromium's history manipulation intervention) does not skip entries the host pushes after input in the iframe, so input in an iframe counts as user interaction in Chromium too; the edge-swipe back on a real iOS device with Safari works as well. Automated backs do not go through this logic: both were checked by pressing the back button and swiping by hand (§13 item 4).

### 9.6 Changing the route in place

- When the iframe must go to another route that the app does not handle (the fallback of an unhandled `instance.navigate`, multi-page sites, mirror mode without an active shim), **always `frame.contentWindow.location.replace(origin + route)`**: callable across origins, 0 entries, the iframe element and the rest of its state are kept, and the new document says hello again (the existing "ready applies a full-page navigation" path). Never set `iframe.src` (+1 entry; Chromium/WebKit/Safari add 1 even for the same URL).
- The existing "reload at the route" of `AppInstance.navigate` (teardown + a new iframe) becomes the above. A reload to switch versions still rebuilds the iframe (it must go through `/__graft/init?to=`), and leaves no broken entries while the host owns the history.

### 9.7 How existing APIs fit

| Existing | Behavior when bound |
|---|---|
| `AppInstance.route` | the app's current route (app space), derived from the host URL, updated by reports |
| `instance.on("navigate", fn)` | kept; the callback gets a second argument `{ kind: "push" \| "replace" \| "pop", hostUrl }` |
| `instance.navigate(route)` | not bound: sends `graft.lifecycle.navigate`; when the app does not handle it, `location.replace` in place (§9.6). Bound: changes the host URL, and the app follows through `pop { cause: "host" }` (with `hostNavigation: "reload"`, the frame does `location.replace` in place, §8.4) |
| new `instance.binding` | the current binding or null (after `mount({ bind })`, it has a value once the binding chunk has loaded, §4.2): `mode` (`"path"` / `"param"`), `key`, `route`, `hostUrlFor(route)`, `routeFor(url)`, `release()`; `instance.historyMode` is `"path" \| "param" \| "isolated" \| null` |
| `<GraftApp>` / `use:graftApp` of React / Vue / Svelte | new `bind` and `history`; `bind` with `route` or `history` is a TypeError. `mount({ bind })` on mount; when the options (their JSON and the adapter's identity) change, `host.bindings.bind` binds again or releases, and a failure goes to onAppError; on unmount, release first, then hibernate or terminate |
| `<graft-app>` | new attributes `bind-path` or `bind-param`, with `bind-host-params` (comma-separated), `bind-param-prefix`, `bind-search`, `bind-hash`, `bind-scope`, `bind-trailing-slash`, `bind-fallback`, `bind-host-navigation` and the boolean `bind-allow-leave` and `bind-title`; `history="isolated"`. historyAdapter by default; setting `element.adapter` binds again with it. A bound element ignores `route`; a change of a `bind-*` attribute binds again or releases; removing the element releases first; a failing binding dispatches `graft-error` |
| hibernate / resume / keepAlive | the binding stays; with the iframe removed there is no iframe entry to break; resume creates the iframe with the route derived from the current host URL and the current entry's seed |
| reload / version updates | rebuilt with the current route and seed; the host entry does not change |
| crashes / autoRestart | as above |
| bfcache | when Safari and Chrome hit the bfcache, the iframe comes back complete and nothing needs doing; on a WebKit miss, child frames are restored to their URL in the history, which in this design is the route the host recorded: no conflict |
| tab mode | not supported: `bind` fails with `E_UNSUPPORTED_OPERATION` |
| Tauri | the same model; the protocol handler injects the shim; the three WebViews' history behavior needs checking |
| the vite-plugin's simulated host | `graft({ devHost: { bind: "/app" } })`: the simulated host is at `/__graft/dev/app/**`, the development server injects the shim, and the log shows every history message. It does not go through `host.mount` but uses `createBindingController({ appId, instanceId, origin, frame, options, … })` of `@graftweb/host/internal`: `frameName()` when creating the iframe, `frameCreated()` after inserting it, `frameLoaded()` on load, and the router's `history` channel events go to `receive(data)` |
| devtools | a "Bindings" tab reading `host.diagnostics().bindings` (§9.8): binding key, instance, host URL ↔ app route, the entries back/forward can reach, the shim's state, a count per diagnostic, the last 100 history messages (newest first, diagnostics highlighted, filterable) |

### 9.8 Diagnostics

`host.diagnostics().bindings` lists the page's bindings and isolated instances:

~~~ts
interface BindingDiagnostics {
  key: string;                  // "path:/products" | "param:panel" | "isolated:<instanceId>"
  mode: "path" | "param" | "isolated";
  appId: string; instanceId: string;
  route: string; hostUrl: string;          // hostUrl is "" when isolated
  shim: "waiting" | "active" | "mirror";   // with fallback "refuse", a timeout releases the binding and it leaves the list
  seq: number;
  entries: { back: number; forward: number };   // the entries go can be clamped to (all bindings of the page)
  counts: Partial<Record<BindingDiag, number>>;
  messages: BindingLogEntry[];  // the last 100
}
interface BindingLogEntry { at: number; dir: "in" | "out" | "host"; t: string; route?: string; seq?: number; ack?: number; delta?: number; diag?: BindingDiag }
~~~

`dir: "host"` is a location change of the host itself (t is traverse / push / replace / unknown). `diag` says the message was dropped or changed (a push turned into a replace has t "push" and diag "unattended-push"):

| BindingDiag | Meaning |
|---|---|
| `stale-ack` | a report whose ack is behind seq, dropped (§7.3) |
| `rate-limited` | over the token bucket: the push became a replace (§3.5) |
| `unattended-push` | a push without user interaction, turned into a replace (§9.5) |
| `out-of-scope` · `filtered` | an app route outside scope / refused by `filter`; the host URL does not change |
| `invalid-route` · `too-large` | not a valid route (including an invalid value of a parameter binding, handled as the root) / over the limits |
| `state-dropped` | state over 1 MiB or the side table full: the app gets null (§9.4) |
| `slot-mismatch` | after a traversal, the slot's route does not match the URL's: the slot is dropped (§7.4) |
| `late-document` | a late document's ready does not match the entry: the pop is sent again (§7.4) |
| `go-clamped` | the app's go went past the entries of this page's bindings and was clamped |
| `message-flood` | more than 100 history messages a second, dropped (§7.5) |
| `history-shim-missing` · `seed-missing` | no ready from the shim: `fallback` applies / a document could not read its seed: a sync with the seed is sent (§6.2) |
| `host-navigation-failed` | the adapter's navigate failed or a host guard refused it: the app is brought back to the host URL |

## 10. Manifest, protocol and compatibility

### 10.1 Manifest

~~~jsonc
{
  "routing": {
    "bindable": true    // supports route binding: the runtime origin injects the history shim (default false)
  }
}
~~~

The app only declares whether it can be bound. Whether it is bound, to a path or a parameter, the scope, who owns the search and the hash, and the parameter prefix are all the host's decisions in `bind` (§3): the same app can be bound differently on different hosts, even on different pages of one host.

Validation (written to `ResolvedManifest.routing`, added to KNOWN): `routing` is an object; `bindable` is a boolean; other keys get warnings by the manifest's rule for unknown keys. It is the top-level `routing` rather than `routes`: `routes` is compiled into the SW's run-time index, while binding is the host's behavior; the SW only needs to know "inject or not", which the boot plan's BootPolicy carries as `history: boolean` (set by the host's loader from `routing.bindable`), with multi-page sites following from `routes.mode === "static"`.

### 10.2 Protocol

| Where | Change |
|---|---|
| window-level messages | new `{ graft: "history", … }` (§7.2); the window-level messages of 02 §3.1 become three: hello, diag, history. The types and shape checks are in @graftweb/protocol: `isHistoryAppMessage` / `isHistoryHostMessage`, `HISTORY_VERSION`, `HISTORY_LIMITS`; the host's router hands history messages that passed the e.source + e.origin check to that instance's binding as the channel event `history`, rate-limited on their own, outside hello / diag's quota |
| frame name | `graft:<appId>` can be followed by a newline and the seed's JSON (§6) |
| runtime origin | a new file `/__graft/history.js`; the SW's HTML rewrite adds the history injection and nonces where needed; env.json adds `caps: ["history"]` (`RUNTIME_CAPS.history`); BootPolicy adds `history: boolean`, set by the host's loader from the manifest's `routing.bindable` |
| welcome.context | `binding: { mode: "path" \| "param" \| "isolated" } \| null` (the SDK decides from it whether to take over) |
| App SDK | detects `globalThis.__graftHistory` and turns off watchRoute when bound; `app.onNavigate(fn, { pop: true })`; `app.history`; the subpath `@graftweb/app/history` (the CSP fallback) |
| `graft.lifecycle.navigate` | as before for instances that are not bound; bound instances do not use it (pops replace it) |

### 10.3 Compatibility

| Runtime origin | Host SDK | Manifest bindable | Result |
|---|---|---|---|
| any | older | any | as today: an older host writes no seed, and the shim does not activate |
| older (no history.js) | newer | true | no ready comes (the host waits half of readyTimeoutMs) → by the `fallback` option: `"mirror"` (default, §10.4) or `"refuse"`; diagnostic `history-shim-missing` |
| newer | newer | false / absent | cannot be bound: `bind` fails with `E_UNSUPPORTED_OPERATION` (`reason: "not-bindable"`; also `"tab"`: tab mode, `"no-history"`: a host without a page history); `history: "isolated"` needs bindable too |
| newer | newer | true, the CSP allows the injection | fully bound, **no SDK needed** |
| newer | newer | true, the CSP refuses the injection | the app has the SDK and imports `@graftweb/app/history`: bound (except routers that change the history while their module is evaluated, such as Solid's); otherwise as the "older runtime origin" row |

### 10.4 Mirror mode (the fallback)

Without the shim: the iframe owns the entries; the host only does a replace for each route report (the SDK's `graft.app.route`), so that the address bar shows the app's route. Kept: deep links, landing in the right place after a reload, copyable URLs. Lost: all the problems of iframe entries in §2. Without the SDK there are not even route reports, and the app cannot be bound.

## 11. Security

| Risk | Countermeasure |
|---|---|
| the app changes the host URL outside path | §3.1: normalize in the app's space first, check the prefix after joining; a parameter binding only changes its own parameter |
| overwriting the host's parameters or hash | app parameters with the names of hostParams get a prefix (§3.2); `hash: "host"` |
| leading the host's router to `javascript:` or an outside URL | adapters only take same-origin paths; never written into innerHTML |
| overlong URLs, oversized state, flooding the history | the limits, token bucket and coalescing of §3.5 |
| the app takes the user away from the host with `go(-n)` | a go through the shim is clamped to the entries of this page's bindings (§3.5). **A malicious app that goes around the shim and calls the native `history.back/go`**: in Firefox / WebKit / Safari it can traverse the host's history and even leave the host (a sandbox without allow-top-navigation does not stop it); Chromium ignores such traversals. The impact is limited to the user's own session history; the host cannot prevent it; documented |
| forged history messages | the e.source + e.origin check, rate limits, field checks (§7.5); messages of instances that are not bound are dropped |
| seed leaks | §6.3 |
| misleading path text | can only appear below path or in the app's own parameter; the `filter(route)` hook can refuse it |

## 12. Multi-page sites (MPA)

Multi-page sites are fully supported, like SPAs: the same ways to bind, the same features (deep links, push/replace, back/forward, back and go in the app, reloads, rapid backs, scroll restoration) and the same test coverage (three engines, real Safari, the iOS simulator). Only the app-side mechanism differs:

- an app with `routes.mode: "static"` gets the shim with `data-mode="mpa"`; the seed activates it at the start of every document.
- same-origin link clicks and GET form submissions become `location.replace` + a sessionStorage mark (intercepted in the `navigate` event with the Navigation API, at the end of the window's bubbling for click and submit without it), and the new document reports `push { arrived: true }` when it starts.
- on back/forward, a pop to another document does `location.replace` and stores the latest target in sessionStorage, so that a document still loading goes on to it; the host sends the pop again to a late document (§7.4).
- every navigation and every back loads a whole page (fast when the runtime origin's SW has it cached); the scroll position goes into the host entry with the push and is restored after the new document loads.
- `target="_blank"`, downloads and cross-origin links are left alone; POST forms and `location.assign` without the Navigation API keep their native behavior (§13).

## 13. Known limitations

1. **Traversal semantics of Navigation API routers**: they see a replace, not a traverse. Scroll restoration of Angular 22's `withExperimentalPlatformNavigation` fails (it is tied to traverse); `navigation.entries()` / `currentEntry.index` / `canGoBack` only reflect the iframe's single entry; the state in `navigation.currentEntry.getState()` is not kept by the host (lost after a reload).
2. **Without the Navigation API** (Safari on iOS 26.0 has none; Safari 27.3, Chromium and Firefox have it): `location.hash =` and `location.assign` cannot be intercepted (links and GET forms can), make real iframe entries, and the host URL can only follow them as a safety net; back after `location.hash =` fails in Firefox / WebKit. Clicks on fragment links can be intercepted and are not affected.
3. **POST forms**: the request body cannot be replayed with `location.replace`; they always keep their native behavior (+1 entry).
4. **Chromium's real back button** (the history manipulation intervention): automated backs do not go through it; checked by hand in real Chrome, entries the host pushes after input in the iframe are not skipped. The edge-swipe back on a real iOS device with Safari was checked by hand too, and works.
5. **A malicious app's native traversals**: see §11.
6. **Scroll restoration is approximate**: the position at the last user input; the current position for keyboard and programmatic navigations; nothing when the router manages scrolling. In real Safari (27.3) an app on Solid Router does not get its scroll position back after back (it does in Chromium, Firefox and Playwright's WebKit; the shim setting the position again for two seconds after the back does not help).
7. **Host router guards**: Angular's default configuration breaks the history (needs `"computed"`); SvelteKit's cancelling of back is unreliable in Firefox; Next.js App Router has no guards; do not use the Navigation API adapter to stop traversals in WebKit.
8. **A CSP meta policy** that refuses the injection leaves only mirror mode for apps without the SDK.
9. **Code that calls `History.prototype.pushState.call(history, …)` directly** goes around the shim (none of the routers tested does).
10. **Deciding about pushes without interaction** (§9.5) rests on automated measurements, confirmed with real Chrome's back button and the swipe back on a real iOS device with Safari; the rule is an approximation: too strict a rule turns entries users expect into replaces, too loose a rule makes entries that are skipped.
11. **The runtime origin's SW loses the package after the instance is ready** (the browser evicts it, the runtime origin updates) — handled: the iframe has the whole csp attribute by then (§5.2), so a full-page navigation of the app itself (a reload, the next page of a multi-page site, the host's `location.replace`) gets the runtime origin's loader page, which Chromium refuses. So on every frame load the instance looks whether a document announced itself for that load (the SDK's hello, the shim's `ready` or `push { arrived }`; one that arrives after the load counts too): when the instance was ready, the iframe has the two-stage attribute (`enforceCsp` and a script policy with a nonce, a hash or `'strict-dynamic'`), and the load had no announcement, the iframe is rebuilt through the loader page after a third of readyTimeoutMs (the boot plan skips the direct load), keeping the binding and its seed. For an app with the SDK, its document must also have dropped its channel before that load. What can trigger it wrongly: such an app opening a non-HTML document (a PDF, an image, a failed download's page) or `about:blank` in its own frame is rebuilt — without the SDK at once, with the SDK once the old document has disconnected. Apps with the default policy are not affected.
12. **Routers that drive traversals by their state** (Next.js, SvelteKit, §5.3): without the SDK, the host's own navigations and traversals to entries the host made load a whole page of the app (fast when the runtime origin's SW has it cached) instead of changing in place. The detection goes by these two frameworks' globals; other routers that depend on their own state likewise are not covered: for them a host can set `hostNavigation: "reload"` (§8.4). An app with the SDK can handle them itself with `app.onNavigate(fn, { pop: true })`.

## 14. Implementation steps

1. Protocol and manifest: the type, validation, Schema and documentation of `routing.bindable`; the types and check functions of the window-level `history` message; encoding/decoding the frame name seed (with its limits); env.json's caps.
2. Pure URL mapping functions (`@graftweb/host/bind`): canonicalRoute / toHostUrl / fromHostUrl / sameRoute for both bindings, with hostParams and the prefix rule, and JSON test vectors as for the runtime origin's routes.
3. Runtime origin: `/__graft/history.js` (from the prototype shim); the SW's HTML rewrite unifying the early and history injections, nonces where needed; the same injection in Tauri's protocol handler and the vite-plugin; `history` in BootPolicy.
4. Host binding core: the binding table and uniqueness (one path binding + several parameter bindings), slots of several bindings, isolated, maintaining the seed (dom.createFrame writes the name, updated when the entry changes), handling history messages (seq/ack, echo suppression, rate limits and coalescing, clamping and adding up go, the entry wins, slot checks), inline state and the side table, downgrading pushes without interaction, the mirror fallback; `host.mount({ bind })`, `host.bindings`, `instance.binding`.
5. Changing the route in place: `AppInstance.navigate`'s fallback becomes `contentWindow.location.replace`.
6. Host adapters: historyAdapter (observeHostCalls), navigationAdapter (optional); `useHostHistoryAdapter` and the `bind` prop for React / Vue / Svelte; `<graft-app>` attributes; examples and documented requirements for Next / SvelteKit / Angular (where the layout goes, persistState, canceledNavigationResolution).
7. App SDK: detecting the shim, turning off watchRoute, `onNavigate(fn, { pop: true })`, `app.history`, the `@graftweb/app/history` subpath.
8. The devtools tab, `host.diagnostics().bindings`, binding in the vite-plugin's simulated host.
9. Documentation: names and error codes in the appendix, a "route binding" section in the host guide, the manifest guide, examples for each framework.

## 15. Test plan

The three sets of experiments the design rests on run in `packages/e2e` against the real implementation (a real host + a real runtime origin and the history.js its SW injects):

| Suite | Covers |
|---|---|
| joint session history (Playwright's three engines + Safari and the iOS simulator through safaridriver + chromedriver) | which navigations add entries, how iframe entries break, sandboxes and traversals, bfcache, Safari skipping entries without interaction; kept as a regression test of browser behavior (run again when engines update); the assertions about the host changing routes and cold starts making 0 entries target the real host |
| app-side router compatibility (17 routers/modes, MPA included) | deep links, push/replace, back/forward, back and go(-2) in the app, reloads, leave guards, rapid backs, scrolling, location.hash; without the Navigation API, and with each mechanism removed in turn, as tests of the fallback paths |
| host router adapters (7 ways) | slots kept, kinds told apart, no remounts, Next's RSC and deep links, host guards |

Also: the URL mapping test vectors (`packages/host/test/bind-url-vectors.json`, unit tests, with parameter bindings and the reversibility of the prefix; other implementations can read the same file); entries and traversals with one path binding and several parameter bindings on a page; end-to-end seq/ack races (back while a push is on its way), rate limits and coalescing, clamping go, slot mismatches, sending pops again to late documents, the state side table and its limits; isolated; the three CSP cases (including whether, in Chromium, a response CSP with a nonce is judged to subsume an iframe's `csp` attribute); the compatibility matrix with older runtime origins / hosts; seeds after resuming from hibernation and after version updates; a round on Tauri; a representative subset on real Safari and the iOS simulator (one round with and one without the Navigation API); real Chrome's back button and the swipe back on a real iOS device with Safari (by hand, confirmed).
