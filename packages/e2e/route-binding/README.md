# Route binding end-to-end tests

The route binding scenarios in Chromium, Firefox and WebKit (Playwright), and in real Safari, Safari in the iOS
Simulator and real Chrome (W3C WebDriver). A host page binds an app's routes to its own URL; the test drives the app
and the browser and checks, after every step, the route the app shows, the host URL, and the host's history length.

| Path | What |
|---|---|
| `apps/` | The test apps: one app per router or mode, the same pages and controls in each (`#to-a`, `#to-b`, `#back`, `#replace-b`, `#to-guard`, `#to-long`, `#where`). `vite/` builds most of them from `src/<app>`; `ng22/`, `sveltekit/`, `next/`, `nuxt/` and `rr8-framework/` (React Router 8 in Framework mode, `ssr: false`) build their own. The apps carry no shim and no SDK: the harness injects the history shim, as the runtime's service worker does |
| `apps.json` | Every app: its build group, its output directory, and what the scenario tests (`guard`: a guard that blocks leaving; `hash`: a hash router; `mpa`: a multi-page site; `assignHash`: `location.hash =`; `form`: a GET form; `navapi`: the router needs the Navigation API, so NONAV runs skip it) |
| `build.mjs` | Installs and builds the test apps |
| `scenario.mjs` | The scenario, step for step, for any driver and any harness |
| `apps.spec.ts` | The scenario for every built app in Playwright |
| `webdriver.mjs` | The scenario through a W3C WebDriver (safaridriver, chromedriver), no dependencies |
| `matrix.mjs` | The compatibility matrix from `results/*.jsonl` |
| `RESULTS.md` | The results so far: three engines, without the Navigation API, real Safari, Chrome and the iOS Simulator |
| `graft/` | The graft harness: the real host SDK (`host.ts`: `createHost`, `host.apps.install`, `host.mount(…, { bind: { path: "/h/<app>" } })`) and the real runtime origin with its service worker, served by `server.mjs` (host on `localhost:5300`, runtime on `<key>.localhost:5300`). Each test app is packaged with a bindable manifest and no SDK, as built; `{"sdk":true}` has every HTML file of it connect through the runtime's App SDK too. `features.ts` (under `/f/...`) is a host page `features.spec.ts` drives, with the probe app `probe/` on the bare History API |
| `features.spec.ts` | Binding features on the real host and runtime: parameter bindings, a path and parameter bindings on one page, host parameters and the app parameter prefix, uniqueness, `instance.navigate`, hibernate / resume / reload, isolated, `routing.bindable`, an app without the SDK, CSP; React Router 8 (`rr8`, `rr8-framework`) bound and isolated: deep link, back and forward, reload, hibernate and resume |
| `lab/` | The lab harness: a mock host (`host.html`) and the prototype shim (`shim.js`) the design started from, served by `server.mjs` (host on `localhost:5100`, every app on its own `127.0.0.1` port, so cross-site) |
| `host-adapters/` | Host router pages (History API, Navigation API, react-router, vue-router, Next.js, SvelteKit, Angular) driven as a bound app would drive them; see its README |

The scenario: deep link; push, push; browser back, back, forward; in-app back; forward; replace; reload; back and
forward after the reload; a guard that blocks the browser's back, then lets it go; two backs in a row; an in-app
`history.go(-2)`; scroll restoration on back (recorded, not required); for the plain hash router, `location.hash =`; for the multi-page site, a GET form; with the graft harness, a
navigation of the host itself (`instance.navigate`) and back.

Where no click reaches the page (Safari in the iOS Simulator without Simulator.app) every push of the app would
become a replace (no user input). `scenarioLite` (`webdriver.mjs --script-clicks`, `RB_LITE=1` in Playwright) lets
the host make the entries and checks that the app's own navigations keep the host URL in step without adding any.
`RB_SCRIPT_CLICK=1` makes the Playwright driver click the scroll step's link by script, as WebDriver must.

## Run

From `packages/e2e` (`npx` runs in the package directory, so the config path is relative to it):

```sh
node route-binding/build.mjs                                           # once: every test app (or: build.mjs rr7,vue,mpa)
npx playwright test -c route-binding/playwright.config.ts              # lab harness, three engines
RB_HARNESS=graft npx playwright test -c route-binding/playwright.config.ts   # real host and runtime (npm run build first)
RB_HARNESS=graft RB_OPTIONS='{"sdk":true}' npx playwright test -c route-binding/playwright.config.ts
RB_APPS=vue,solid npx playwright test -c route-binding/playwright.config.ts --project=webkit
NONAV=1 npx playwright test -c route-binding/playwright.config.ts      # as without the Navigation API (iOS 26)
ABLATE=noseed npx playwright test -c route-binding/playwright.config.ts  # lab: one shim mechanism off (noseed, nolength, nogo); observes only
node route-binding/webdriver.mjs                                       # real Safari (setup: ../safari/README.md)
node route-binding/webdriver.mjs --harness graft --label safari-graft
node route-binding/webdriver.mjs --harness graft --script-clicks --label ios-26-lite --capabilities '{"browserName":"safari","platformName":"iOS","safari:useSimulator":true,"safari:deviceUDID":"<udid>"}'
node route-binding/webdriver.mjs --label chrome --driver-cmd "$(which chromedriver)" --capabilities '{"browserName":"chrome"}'
node route-binding/matrix.mjs > route-binding/results/matrix.md
```

Results: `results/<label>-<browser>.jsonl` (Playwright) and `results/<label>.jsonl` (WebDriver), one line per app
with every step's `{ step, ok, got, host, len, want }`.

In WebDriver runs the browser's back and forward are the host page's `history.back()` / `history.forward()` by
default: safaridriver's Back waits for a page load, and a traversal that loads nothing can leave the session stuck.
`--ui-back` uses WebDriver Back and Forward instead, which is the browser's own button (Safari's skips entries added
without user interaction).
