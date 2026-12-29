# Route binding: results

The App side suites against the real host and runtime (the graft harness: `createHost`, `host.mount(…, { bind })`,
the runtime origin's service worker injecting `/__graft/history.js`; the test apps carry no SDK). A cell is ✅ and
the number of steps, or ❌ and the steps that failed.

## Environment

| Column | Browser | How |
|---|---|---|
| Chromium 161, Firefox 162, WebKit 27.2 | Playwright 1.66, Linux, headless | `RB_HARNESS=graft npx playwright test -c route-binding/playwright.config.ts` |
| no Nav API | the same, with `window.navigation` hidden in every frame (the path of iOS 26) | `NONAV=1`; the two Navigation API routers are skipped |
| Safari 27.3, Safari own Back | macOS Safari through safaridriver; the host page's `history.back()`, or Safari's own Back (`--ui-back`) | `node route-binding/webdriver.mjs --harness graft` |
| Chrome 159, Chrome own Back | Chrome for Testing 159 through chromedriver | `--driver-cmd chromedriver --capabilities '{"browserName":"chrome"}'` |
| iOS 26 (lite) | Safari in the iOS 26 Simulator through safaridriver | `--script-clicks`: no WebDriver click reaches the page there, so the host makes the entries (`scenarioLite`) |

## Matrix

| App | Chromium 161 | Firefox 162 | WebKit 27.2 | no Nav API C / F / W | Safari 27.3 | Safari, own Back ¹ | Chrome 159 ¹ | Chrome 159, own Back ¹ | iOS 26 (lite) |
|---|---|---|---|---|---|---|---|---|---|
| rr6 | ✅ 20 | ✅ 20 | ✅ 20 | ✅ 20 / ✅ 20 / ✅ 20 | ✅ 20 | – | – | – | – |
| rr7 | ✅ 20 | ✅ 20 | ✅ 20 | ✅ 20 / ✅ 20 / ✅ 20 | ✅ 20 | ✅ 18 ³ | ✅ 18 | ✅ 18 ³ | ✅ 13 |
| rr7-decl | ✅ 17 | ✅ 17 | ✅ 17 | ✅ 17 / ✅ 17 / ✅ 17 | ✅ 17 | – | – | – | – |
| rr8 | ✅ 20 | ✅ 20 | ✅ 20 | ✅ 20 / ✅ 20 / ✅ 20 | ✅ 20 | – | – | – | – |
| rr8-framework | ✅ 20 | ✅ 20 | ✅ 20 | ✅ 20 / ✅ 20 / ✅ 20 | – | – | – | – | – |
| tanstack | ✅ 20 | ✅ 20 | ✅ 20 | ✅ 20 / ✅ 20 / ✅ 20 | ✅ 20 | – | – | – | – |
| vue | ✅ 20 | ✅ 20 | ✅ 20 | ✅ 20 / ✅ 20 / ✅ 20 | ✅ 20 | ✅ 18 ³ | ✅ 18 | ✅ 18 ³ | ✅ 13 |
| vue-hash | ✅ 20 | ✅ 20 | ✅ 20 | ✅ 20 / ✅ 20 / ✅ 20 | ✅ 20 | – | – | – | – |
| solid | ✅ 20 | ✅ 20 | ✅ 20 | ✅ 20 / ✅ 20 / ✅ 20 | ✅ 20 ³ | – | – | – | ✅ 13 |
| preact-iso | ✅ 17 | ✅ 17 | ✅ 17 | ✅ 17 / ✅ 17 / ✅ 17 | ✅ 17 | – | – | – | – |
| preact-iso-navapi | ✅ 17 | ✅ 17 | ✅ 17 | skip / skip / skip | ✅ 17 | – | – | – | – |
| wouter-preact | ✅ 17 | ✅ 17 | ✅ 17 | ✅ 17 / ✅ 17 / ✅ 17 | ✅ 17 | – | – | – | – |
| angular | ✅ 20 | ✅ 20 | ✅ 20 | ✅ 20 / ✅ 20 / ✅ 20 | ✅ 20 | – | – | – | ✅ 13 |
| angular22 | ✅ 20 | ✅ 20 | ✅ 20 | ✅ 20 / ✅ 20 / ✅ 20 | ✅ 20 | – | – | – | – |
| angular22-navapi | ✅ 20 ³ | ✅ 20 ³ | ✅ 20 | skip / skip / skip | ✅ 20 | – | – | – | – |
| hash | ✅ 19 | ✅ 19 | ✅ 19 | ✅ 19 / ✅ 19 ² / ✅ 19 | ✅ 19 | – | ✅ 17 | – | ✅ 14 |
| mpa | ✅ 18 | ✅ 18 | ✅ 18 | ✅ 18 / ✅ 18 / ✅ 18 | ✅ 18 | ✅ 16 | ✅ 16 | ✅ 16 | ✅ 14 |
| sveltekit | ✅ 20 | ✅ 20 | ✅ 20 | ✅ 20 / ✅ 20 / ✅ 20 | ✅ 20 | – | – | – | ✅ 13 |
| next | ✅ 17 | ✅ 17 | ✅ 17 | ✅ 17 / ✅ 17 / ✅ 17 | ✅ 17 | – | – | – | ✅ 13 |
| nuxt | ✅ 20 | ✅ 20 | ✅ 20 | ✅ 20 / ✅ 20 / ✅ 20 | ✅ 20 | – | – | – | – |

¹ A representative subset, run before the scenario gained its last steps (a navigation of the host itself and back;
the multi-page site's GET form), hence fewer steps.
² Known limitation: without the Navigation API, `location.hash =` makes a real entry of the frame, and Firefox's back
from it does not reach the app.
³ Scroll restoration on back is recorded, not required: `angular22-navapi` restores scrolling on Navigation API
traversals only, which it does not see (Chromium, Firefox); Solid in real Safari, a known limitation (design 07 §13); and the runs with the browser's own Back,
which predate the fix of the scroll step (its link was clicked by script, no user input, so that push became a replace
and the back did not return to the long page).

## Feature tests

`features.spec.ts`, 13 tests × Chromium, Firefox, WebKit: 39/39. Query parameter bindings; a path binding and a
parameter binding on one page (one line of host entries, a pop only for the binding whose route changed); host
parameters and the app parameter prefix, both ways; one path binding per page and one binding per parameter
(`E_EXISTS`); `instance.navigate`; hibernate, resume and reload; isolated; `routing.bindable`; an app without the
SDK; CSP: the default policy, a nonce-only policy with `'strict-dynamic'` with and without the host enforcing it on
the frame, and a meta policy that refuses the shim (mirror, then `fallback: "refuse"`).
