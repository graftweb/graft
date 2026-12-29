# @graftweb/vite-plugin

```ts
// vite.config.ts
import { defineConfig } from "vite";
import graft from "@graftweb/vite-plugin";

export default defineConfig({ plugins: [graft()] });
```

- **graft.json**: read from `public/graft.json` (or the project root); without one, generated from `package.json` (`id` from the package name, `version`). `graft({ manifest })` overrides fields. It is validated as a host would (docs/design/01 §2.4).
- **`vite build`** writes `graft.json` into the output and a `<id>-<version>.graft` next to it (`graft({ out })` to change, `out: false` for none). In an app build of Vite's Environment API (`vite build --app`, or a framework's builder), the output is the `client` environment's, and the package is made once the whole app is built (Vite 7+: after every plugin's `buildApp`), so the documents a framework writes last are in it.
- **Frameworks with their own build and dev server**, such as React Router's framework mode (`ssr: false`): `plugins: [reactRouter(), graft()]`, with `graft()` after the framework's plugins. `react-router build` packs `build/client` after React Router writes its `index.html`. In development, the runtime's scripts (`/__graft/history.js` for a bindable app) are inserted into every HTML document the dev server sends to the app, whichever middleware renders it, as the runtime origin's service worker does.
- **`vite` (dev)** serves a simulated host at **`/__graft/dev`**: the app runs in an iframe of it, connected through a real Graft router. Host methods come from `graft.dev.ts` (or `.js`) in the project root; the page logs every message and lets you call the app's methods, emit host events, and change the host's context (light or dark theme and its tokens, locale, params) as `host.setContext()` does. `/__graft/sdk/app.js` and `/__graft/env.json` are served as the runtime origin would.
- **The app's origin in development**: opened on `localhost`, the simulated host runs the app on `http://{app}.localhost:<port>` (`{app}` is the app's origin key, as a host computes it), with the CSP of its manifest, the iframe `sandbox`/`allow` of its permissions and Graft's headers (`X-Content-Type-Options`, `Origin-Agent-Cluster`, `Referrer-Policy`, `Cross-Origin-Resource-Policy`): cross-origin calls, CSP violations and storage are as under a host. The service worker, COEP and the manifest's `headers` rules are not simulated. `graft({ dev: { appOrigin: "same" } })`, or opening the dev host by another name (a LAN address), runs the app on the dev host's origin instead.
- **Route binding in development**: `graft({ dev: { bind: "/app" } })` binds the app's routes to the simulated host's URL as a host page would (docs/design/07): the simulated host is at `/__graft/dev/app/**`, with the app's route after it, so back / forward, reload and deep links behave as under a bound host; `{ param: "panel" }` carries the route in `?panel=` instead, and the other bind options (`hostParams`, `search`, `hash`, `scope`, …) may be given. The manifest must say `"routing": { "bindable": true }`. The log shows every history message, and the reason when the binding dropped or changed one.

```ts
// graft.dev.ts: what the simulated host offers
export default {
  methods: {
    "demo.listOrders": (query: { overdue?: boolean }) => [{ id: "1", customer: "Acme", total: 120 }],
  },
  context: { params: { greeting: "hello" }, locale: "en" },
};
```

## Hosts: `graftRuntime()`

In a host's Vite project, `graftRuntime()` makes the dev server a runtime origin as well: requests for `*.localhost` get `@graftweb/runtime`'s site (loader page, service worker, SDK, with the headers of a deployment), every other request is the host's. `virtual:graft/runtime` gives the origin to pass to `createHost`; add `"@graftweb/vite-plugin/client"` to `compilerOptions.types` for its types.

```ts
// vite.config.ts
import { graftRuntime } from "@graftweb/vite-plugin";
export default { plugins: [graftRuntime()] }; // graftRuntime({ hosts: ["http://localhost:5173"] }) to restrict who may embed apps

// the host
import { createHost } from "@graftweb/host";
import { runtimeOrigin } from "virtual:graft/runtime"; // "http://{app}.localhost:<port>" in development; undefined after build
const host = await createHost({ runtime: { origin: runtimeOrigin } }); // after build: the default, or your own
```

Without Vite, `npx graft-runtime serve` of `@graftweb/runtime` is the same runtime origin on a port of its own.
