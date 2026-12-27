# Route binding: results

The App side suites against the real host and runtime (the graft harness: `createHost`, `host.mount(…, { bind })`,
the runtime origin's service worker injecting `/__graft/history.js`; the test apps carry no SDK). A cell is ✅ and
the number of steps, or ❌ and the steps that failed. Scroll restoration is recorded but not required (`info`).

## Environment

| Column | Browser | How |
|---|---|---|
| Chromium 161, Firefox 162, WebKit 27.2 | Playwright 1.66, Linux, headless | `RB_HARNESS=graft npx playwright test -c route-binding/playwright.config.ts` |
| no Nav API | the same, with `window.navigation` hidden in every frame (the path of iOS 26) | `NONAV=1`; the two Navigation API routers are skipped |
| Safari 27.3, Safari own Back | macOS Safari through safaridriver; the host page's `history.back()`, or Safari's own Back (`--ui-back`) | `node route-binding/webdriver.mjs --harness graft` |
| Chrome 159, Chrome own Back | Chrome for Testing 159 through chromedriver | `--driver-cmd chromedriver --capabilities '{"browserName":"chrome"}'` |
| iOS 26 (lite) | Safari in the iOS 26 Simulator through safaridriver | `--script-clicks`: no WebDriver click reaches the page there, so the host makes the entries (`scenarioLite`) |

The Playwright columns ran the current scenario, which ends with a navigation of the host itself and a back
(`host navigation`, two more steps) and, for the multi-page site, a GET form. The Safari and the first Chrome runs
predate both and an earlier scroll step: there the link at the bottom of the long page was clicked by script, which
is no user input, so that push became a replace (by design) and the plain hash router's later
`location.hash = (push)` found one entry fewer. "Chrome 159, new scenario" is the fixed scenario.

## Matrix

| App | Chromium 161 | Firefox 162 | WebKit 27.2 | no Nav API C / F / W | Safari 27.3 | Safari, own Back | Chrome 159 | Chrome 159, new scenario | Chrome 159, own Back | iOS 26 (lite) |
|---|---|---|---|---|---|---|---|---|---|---|
| rr6 | ✅ 20 | ✅ 20 | ✅ 20 | ✅ 20 / ✅ 20 / ✅ 20 | ✅ 18 | – | – | – | – | – |
| rr7 | ✅ 20 | ✅ 20 | ✅ 20 | ✅ 20 / ✅ 20 / ✅ 20 | ✅ 18 | ✅ 18 | ✅ 18 | ✅ 18 | ✅ 18 | ✅ 13 |
| rr7-decl | ✅ 17 | ✅ 17 | ✅ 17 | ✅ 17 / ✅ 17 / ✅ 17 | ✅ 15 | – | – | – | – | – |
| rr8 | ✅ 20 | ✅ 20 | ✅ 20 | ✅ 20 / ✅ 20 / ✅ 20 | ✅ 18 | – | – | – | – | – |
| tanstack | ✅ 20 | ✅ 20 | ✅ 20 | ✅ 20 / ✅ 20 / ✅ 20 | ✅ 18 | – | – | – | – | – |
| vue | ✅ 20 | ✅ 20 | ✅ 20 | ✅ 20 / ✅ 20 / ✅ 20 | ✅ 18 | ✅ 18 | ✅ 18 | ✅ 18 | ✅ 18 | ✅ 13 |
| vue-hash | ✅ 20 | ✅ 20 | ✅ 20 | ✅ 20 / ✅ 20 / ✅ 20 | ✅ 18 | – | – | – | – | – |
| solid | ✅ 20 | ✅ 20 | ✅ 20 | ✅ 20 / ✅ 20 / ✅ 20 | ✅ 18 | – | ✅ 18 | – | – | ✅ 13 |
| preact-iso | ✅ 17 | ✅ 17 | ✅ 17 | ✅ 17 / ✅ 17 / ✅ 17 | ✅ 15 | – | – | – | – | – |
| preact-iso-navapi | ✅ 17 | ✅ 17 | ✅ 17 | skip / skip / skip | ✅ 15 | – | – | – | – | – |
| wouter-preact | ✅ 17 | ✅ 17 | ✅ 17 | ✅ 17 / ✅ 17 / ✅ 17 | ✅ 15 | – | – | – | – | – |
| angular | ✅ 20 | ✅ 20 | ✅ 20 | ✅ 20 / ✅ 20 / ✅ 20 | ✅ 18 | – | ✅ 18 | – | – | ✅ 13 |
| angular22 | ✅ 20 | ✅ 20 | ✅ 20 | ✅ 20 / ✅ 20 / ✅ 20 | ✅ 18 | – | – | – | – | – |
| angular22-navapi | ✅ 20 | ✅ 20 | ✅ 20 | skip / skip / skip | ✅ 18 | – | – | – | – | – |
| hash | ✅ 19 | ✅ 19 | ✅ 19 | ✅ 19 / ✅ 19 ² / ✅ 19 | ❌ location.hash = (push) | – | ❌ location.hash = (push) | ✅ 17 | – | ✅ 14 |
| mpa | ✅ 18 | ✅ 18 | ✅ 18 | ✅ 18 / ✅ 18 / ✅ 18 | ✅ 16 | ✅ 16 | ✅ 16 | ✅ 16 | ✅ 16 | ✅ 14 |
| sveltekit | ✅ 20 | ✅ 20 | ✅ 20 | ✅ 20 / ✅ 20 / ✅ 20 | ✅ 18 | – | ✅ 18 | – | – | ✅ 13 |
| next | ✅ 17 | ✅ 17 | ✅ 17 | ✅ 17 / ✅ 17 / ✅ 17 | ✅ 15 | – | ✅ 15 | – | – | ✅ 13 |
| nuxt | ✅ 20 | ✅ 20 | ✅ 20 | ✅ 20 / ✅ 20 / ✅ 20 | ✅ 18 | – | – | – | – | – |

² Known limitation: without the Navigation API, `location.hash =` makes a real entry of the frame, and Firefox's back
from it does not reach the app.

## Feature tests

`features.spec.ts`, 13 tests × Chromium, Firefox, WebKit: 39/39. Query parameter bindings; a path binding and a
parameter binding on one page (one line of host entries, a pop only for the binding whose route changed); host
parameters and the app parameter prefix, both ways; one path binding per page and one binding per parameter
(`E_EXISTS`); `instance.navigate`; hibernate, resume and reload; isolated; `routing.bindable`; an app without the
SDK; CSP: the default policy, a nonce-only policy with `'strict-dynamic'` with and without the host enforcing it on
the frame, and a meta policy that refuses the shim (mirror, then `fallback: "refuse"`).

## Recorded, not failed

- Scroll restoration: `angular22-navapi` does not restore the scroll position on back in Chromium and Firefox (the
  router restores scrolling on Navigation API traversals only, which it does not see).
- Scroll restoration in the Safari and first Chrome runs reads 0: the scroll step's push was a replace there (see
  above); with the new scenario it is restored in Chrome.
