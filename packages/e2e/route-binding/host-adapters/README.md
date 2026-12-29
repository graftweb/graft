# Host router adapters

One host page per host router, each binding the real test app twice through that router's adapter: the app
`com.e2e.ha.products` to the host path `/products` (`hostParams: ["lang"]`), and `com.e2e.ha.panel` to the query
parameter `?panel=`. The pages create a real host (`createHost`), install the app from `graft.mjs`, and bind it with
the adapters the packages ship; the real runtime origin serves the app, and its service worker injects the history
shim. `bound.spec.mjs` drives the apps in their frames and the browser and checks, after every step, the host URL, the
route each app shows, the host's history length, and that the bound frames were not created again.

| Directory | Host router | Adapter | Port |
|---|---|---|---|
| plain | none: History API; Navigation API (`sessionStorage.adapter = "navigation"`) | `historyAdapter()`, `navigationAdapter()` | 5101 |
| react-router | react-router 7, declarative (`/decl`) and data router (`/data`, with `useBlocker`); react-router 8's data router (`/data8`, the same page) | `useHostHistoryAdapter` (@graftweb/react) | 5102 |
| vue-router | vue-router 4 (`beforeEach` guard) | `useHostHistoryAdapter` (@graftweb/vue) | 5104 |
| next | Next.js App Router (the bound app in `app/products/layout`) | `useNextHistoryAdapter` (@graftweb/react) | 5105 |
| sveltekit | SvelteKit (`beforeNavigate` guard) | `useHostHistoryAdapter` (@graftweb/svelte) with `use:graftApp` | 5106 |
| angular | Angular Router (`canDeactivate` guard, `canceledNavigationResolution: "computed"`) | `angular/src/app/adapter.ts` (an example) with `<graft-app>` | 5107 |

| File | What |
|---|---|
| `app/` | The bound test app: no router and no SDK; links push with `history.pushState`, `#replace`, `#back`, `#where` shows the route |
| `graft.mjs` | The real runtime origin on `http://<key>.localhost:5110` for the pages' origins, and the app's package on `http://localhost:5110/rb/pkg/<name>/` |
| `shared/rb.js` | What the pages share: `startHost()` (the host, the app installed twice) and `window.__rb` for the tests |
| `shared/alias.mjs` | The Graft packages resolved to the repository's sources, for the pages' bundlers (Angular uses the built packages) |
| `targets.mjs` | The pages under test, with their guards and the steps a browser is known to fail |
| `scenario.mjs` | The scenario, step for step, for any driver: deep link; app push ×2; the panel's push; back ×2; forward; the app's own back; forward; app replace; a host link; back; reload; back and forward after it; with a guard, a back it blocks, then one it lets go. Next.js: no server request after the apps' navigations |
| `bound.spec.mjs` | The scenario in Playwright's three engines |
| `webdriver.mjs` | The scenario through a W3C WebDriver, no dependencies: real Safari (safaridriver), Safari in an iOS Simulator, real Chrome (chromedriver) |

## Run

From `packages/e2e`, after `npm run build` at the repository root (the runtime's site, and the built packages Angular
uses):

```sh
node route-binding/host-adapters/build.mjs                                   # once: install and build the framework pages
npx playwright test -c route-binding/host-adapters/playwright.config.ts      # starts graft.mjs and the page servers
TARGETS=next,sveltekit SERVERS=next,sveltekit npx playwright test -c route-binding/host-adapters/playwright.config.ts
node route-binding/host-adapters/summary.mjs [target]                        # the steps of results/*.json
node route-binding/host-adapters/webdriver.mjs                               # real Safari (setup: ../../safari/README.md)
node route-binding/host-adapters/webdriver.mjs --label ios-26 --capabilities '{"browserName":"safari","platformName":"iOS","safari:useSimulator":true,"safari:deviceUDID":"<udid>"}'
node route-binding/host-adapters/webdriver.mjs --label chrome --driver-cmd "$(which chromedriver)" --capabilities '{"browserName":"chrome"}'
```

In WebDriver runs the browser's back and forward are the host page's `history.back()` / `history.forward()` unless
`--ui-back` (WebDriver Back and Forward: the browser's own button). Each host page salts its runtime origins with its
own host, since the pages share one site and a WebDriver session shares one browser profile.

Results: RESULTS.md.
