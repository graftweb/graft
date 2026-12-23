# Examples

A host page and two apps that exercise the SDKs end to end (docs/design/04 §SDK.7):

| Path | What |
|---|---|
| `host/` | A host page: installs the apps, mounts them, exposes host methods, emits events, hibernates and resumes instances, shows diagnostics. Plain ES modules, no build. |
| `apps/vanilla-notes/` | The minimal app: `graft.json` + `index.html`, the SDK from the runtime origin (`/__graft/sdk/app.js`), no build. Calls a host method, keeps notes in its private storage domain, saves a snapshot on suspend. |
| `tauri/` | Graft apps in a Tauri 2 application: a custom protocol serves the packages, one origin per app, no service worker (docs/design/01 §10.2.1). See its README. |
| `apps/vite-orders/` | A built app (Vite + TypeScript): a typed contract shared with the host, a method other apps may call (`allow: "*"`), a cancelable event, route reporting. |

## Run

```sh
npm install && npm run build                    # the packages
(cd examples/apps/vite-orders && npm install && npm run build)
# serve the runtime origin locally on http://{app}.localhost:8788 (see packages/runtime)
npx http-server -p 8080 .                       # serve the repository root
```

Open http://localhost:8080/examples/host/. The host page maps the packages with an import map, so it runs from the repository without a bundler.

These examples are the scenarios of the end-to-end tests: each button of the host page is a step a test drives.
