# Examples

Hosts and apps that exercise the SDKs end to end (docs/design/04 §SDK.7). They are also the end-to-end tests' scenarios (`packages/e2e/tests/examples.spec.ts`, `erp.spec.ts`).

| Path | What |
|---|---|
| `host/` | A demo host page: installs the two apps below, mounts them, exposes host methods, emits a plain and a cancelable event, hibernates and resumes instances, shows diagnostics. Plain ES modules, no build. |
| `apps/vanilla-notes/` | The minimal app: `graft.json` + `index.html`, the SDK from the runtime origin (`/__graft/sdk/app.js`), no build. Calls a host method, keeps notes in its private storage domain, saves a snapshot on suspend. |
| `tauri/` | Graft apps in a Tauri 2 application: a custom protocol serves the packages, one origin per app, no service worker (docs/design/01 §10.2.1). See its README. |
| `apps/vite-orders/` | A built app (Vite + TypeScript): a typed contract shared with the host, a method other apps may call (`allow: "*"`), a cancelable event, route reporting. |
| `erp/` | An ERP-style host: orders it owns, a shared storage domain of invoices, a cancelable `erp.beforeDelete`, and an "assistant" that generates an app in the page, packs and checks it with `@graftweb/pack`, previews it as a draft (granting the draft read access to the invoices) and publishes it. `host.describeForAI()` shows what an assistant would be told. |
| `check/` | A browser check: probes what Graft relies on (IndexedDB, OPFS and sync access handles, Web Locks, BroadcastChannel, the service worker and Cache Storage on the runtime origin) and runs a probe app through a host (install, mount, warm mount, round trip, transfer, a 16 MiB stream, app storage). Shows a table; "Copy JSON" copies the report. `packages/e2e/tests/check.spec.ts` runs it in every browser. |

## Run

```sh
npm install && npm run build                         # the packages, and the runtime origin's site
(cd examples/apps/vite-orders && npm install && npm run build)
PORT=8788 node packages/e2e/server.mjs               # host pages on localhost, the runtime origin on {app}.localhost
```

Open http://localhost:8788/examples/host/ or http://localhost:8788/examples/erp/. Browsers resolve `*.localhost` to the loopback address, treat it as a secure context and every `<key>.localhost` as a site of its own, so each app gets an origin of its own. The pages map the packages' `dist/` with an import map, so they run from the repository without a bundler. The ERP page takes another runtime origin with `?runtime=https://{app}.graftrun.example`.
(The check page, too: http://localhost:8788/examples/check/.)

## Demo site

`node examples/build-site.mjs --out _site` lays out the example hosts, the check page and the packages' `dist/` they import as a static site, with the runtime origin set to `https://{app}.graftrun.top` (`--runtime` for another). `.github/workflows/pages.yml` builds it and deploys it to GitHub Pages on every push to `main`. The runtime origin must list the site's origin (`https://webpodjs.github.io`) among the hosts in its `__graft/runtime.json` (and its `frame-ancestors`), or it refuses to load apps for it.

`GRAFT_E2E_BASE=https://webpodjs.github.io/graft/ npx playwright test` (in `packages/e2e`) runs the check, host and ERP scenarios against the deployed site and the public runtime origin instead of the local server.
