# Binding core end-to-end tests

The host side of route binding against the real host SDK and the real runtime origin, in Chromium, Firefox and
WebKit: what the binding does with the app's reports and the host's history, rather than how each router behaves
(that is `../apps.spec.ts`).

| Path | What |
|---|---|
| `server.mjs` | Host on `localhost:5400`, runtime on `<key>.localhost:5400`. Every path under `/c/` is the host page. An app id ending in `.old` is served as by a runtime older than route binding (no `/__graft/history.js`) |
| `host.ts` | The host page: its mounts come from `localStorage["core-options"]` (`{ policy?, mounts: [{ app, id?, version?, sdk?, bind?, history?, route?, keepAlive? }] }`), so the host URL stays the bound one; `window.core` exposes the host and its instances |
| `apps/probe/` | A single-page app the tests drive: `probe.push/replace/go` (no user input), and a click on `#push` or a key press, which push `probe.next` with real input |
| `apps/mpa/` | A multi-page site of three pages linked to each other |
| `core.spec.ts` | The scenarios: seq/ack race, push rate, merged replaces, unattended pushes, go clamping (one binding and across bindings), slot mismatch, the sessionStorage side table across a reload, mirror and refuse with an old runtime, an unbound frame, hibernation, a version update, isolated, a path binding with two parameter bindings, a multi-page app |

## Run

From `packages/e2e`, after `npm run build` at the root:

```sh
npx playwright test -c route-binding/core/playwright.config.ts
npx playwright test -c route-binding/core/playwright.config.ts --project=webkit -g "isolated"
```
