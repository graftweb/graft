# Getting started: app

An app is a static web app with a `graft.json`. It runs in an iframe on the runtime origin and talks to its host with `@graftweb/app`.

## Without a build step

Two files:

```json
{ "$schema": "https://cdn.jsdelivr.net/npm/@graftweb/protocol@0/schema/graft.v1.json", "graft": 1, "id": "com.acme.todo", "name": "Todo", "version": "0.1.0" }
```

```html
<!doctype html>
<meta charset="utf-8">
<title>Todo</title>
<ul id="list"></ul>
<script type="module">
  import { connect } from "/__graft/sdk/app.js";   // served by the runtime origin

  const app = await connect({ fallback: "standalone" });
  const file = (await app.storage.app()).file("todos.json");
  const todos = (await file.exists()) ? await file.readJSON() : [];

  app.expose("todo.count", () => todos.length);
  app.on("erp.orderChanged", (p) => console.log("order", p.id), { from: "host" });
  app.ready();                                     // after methods and subscriptions
</script>
```

Pack it with `npx -p @graftweb/pack graft pack . -o todo.graft`, check it with `npx -p @graftweb/pack graft check .`, or give the host the files directly (`host.apps.install({ files })`). `npm create @graftweb my-app -- --template vanilla` creates this layout. To run it, mount it in a host: the `host` template (`npm create @graftweb my-host -- --template host`) installs whatever is in its `app/` directory, and its dev server is the runtime origin that serves `/__graft/sdk/app.js`.

## With Vite

```sh
npm create @graftweb my-app        # Vite + TypeScript + @graftweb/vite-plugin; --template react, vue or svelte with the bindings
                                    # --template react-router: React Router, Tailwind CSS, routes a host can bind
                                    # --template fullstack: with a Rootstock backend in server/
cd my-app && npm install
npm run dev                         # the app in a simulated host at /__graft/dev
npm run build                       # dist/ and <id>-<version>.graft
```

Or add it to a project:

```ts
// vite.config.ts
import { defineConfig } from "vite";
import graft from "@graftweb/vite-plugin";
export default defineConfig({ plugins: [graft()], build: { target: "es2022" } });
```

```ts
// src/main.ts
import { connect } from "@graftweb/app";
const app = await connect({ fallback: "standalone" });
```

In development the plugin's simulated host offers the methods of `graft.dev.ts` and lets you call the app's methods and emit events. Serve the app at the root of its origin (`base: "/"`).

The simulated host's panel changes the host's context as `host.setContext()` would: a light or dark theme with its tokens, the locale and the params. Opened on `http://localhost:<port>/__graft/dev`, the simulated host runs the app on an origin of its own, `http://{app}.localhost:<port>` (the same dev server), with what a host gives it: the CSP of its `graft.json` (`connect-src` and the rest), the iframe's `sandbox` and `allow` for its permissions, and Graft's headers. A request the app's CSP does not allow, or an API the sandbox withholds, fails in development as it will under a host, and the app's `localStorage` and IndexedDB are its own, not the dev host page's. Not simulated: the service worker that serves the package in production, `Cross-Origin-Embedder-Policy`, and the manifest's `headers` rules. Opened by another name (a LAN address such as `http://192.168.1.5:5173`, which has no subdomains), the app runs on the dev host's origin; so does `graft({ dev: { appOrigin: "same" } })`.

## What an app has

| | |
|---|---|
| `app.context` | `appId`, `instanceId`, `version`, `params` (from the host's mount), `route`, `host: { name, origin, capabilities }`, `locale`, `theme`, and if the host gives them `user: { id, displayName, avatar? }` (for display, not proof of who is signed in) and `timeZone`; `app.onContext(fn)` for changes |
| `app.expose / call / remote / with` | methods — see [Methods and events](methods-and-events.md) |
| `app.on / emit / declareEvent / once` | events |
| `app.storage` | files in the host's storage — see [Storage](storage.md) |
| `app.ready()` | tell the host calls may come in |
| `app.onSuspend / onResume / setSnapshot` | hibernation: save a small snapshot (≤ 64 KB of JSON) within 3 s; get it back on resume |
| `app.onUpdate(({ version }) => false)` | a new version is installed; return false to keep running this one for now |
| `app.onNavigate(route => …)` | the host asks for a route; change it in place (router adapters use this) |
| `app.setTitle / reportRoute / reportSize / exit` | tell the host (`reportSize(h)`: the height, for a host that sizes the frame to it; the runtime origin reports `<html>`'s by itself) |
| `app.navigateHost(to, { newTab?, replace? })` | ask the host to go to one of its pages (`"/crm/customers/42"`) or to another app (`{ app: "com.acme.crm", route: "/customers/42" }`) — see below |

### Links out of the app

An app's frame cannot navigate the host page: `<a target="_top">` and `top.location = …` fail. Ask the host instead, where it offers it:

```ts
customerLink.addEventListener("click", (e) => {
  if (!app.context.host.capabilities.includes("navigate-host")) return; // the link as it is, or a view of your own
  e.preventDefault();
  void app.navigateHost({ app: "com.acme.crm", route: "/customers/42" }, { newTab: e.metaKey || e.ctrlKey });
});
```

The host decides, and may ask the user first; a refusal rejects with `E_ACCESS_DENIED`, a host that does not navigate for apps with `E_UNSUPPORTED_OPERATION`.

### The host's toasts, dialogs and shortcuts

A dialog drawn in the app covers its frame only. Where the host offers its own (the `graft.ui` contract), use them; otherwise draw yours:

```ts
import { forwardShortcuts, hostUi } from "@graftweb/app/ui";

const ui = hostUi(app);
const ok = ui.has("confirm") ? await ui.confirm("Delete the order?", { destructive: true }) : window.confirm("Delete the order?");
if (ui.has("toast")) void ui.toast("Order deleted", { kind: "success" });

// Keys the app does not handle reach the host's shortcuts (its command palette, say).
forwardShortcuts(app, ["Mod+K"]);
```

`Mod` is ⌘ on Apple platforms and Ctrl elsewhere. A key that a handler of the app prevented is not forwarded.

### A host that offers none of it

A host chooses whether to offer navigation and the `graft.ui` contract. Where it does not, the app behaves as it would without these calls:

- `app.navigateHost` rejects with `E_UNSUPPORTED_OPERATION` right away, and nothing else happens: the host page stays where it is. `context.host.capabilities` has no `"navigate-host"`.
- `hostUi(app).has(name)` is false for each method the host does not offer. A call to one rejects with `E_NOT_FOUND_METHOD` right away; `confirm` and `prompt` do not wait for anything.
- `forwardShortcuts` leaves every key alone. It does not call `preventDefault`, does not stop the event and calls nothing on the host, so the app's own handlers and the browser see the keys as before.
- The main entry, `@graftweb/app`, never loads `@graftweb/app/ui`. An app that does not import it is not affected by it.

`has()` and `capabilities` say what the host offered when the app connected, so check them rather than catching errors.

## The host's theme from the first paint

An app's documents know the host's theme and language before they connect: the runtime origin sets them on `<html>` before anything paints, and keeps them in step afterwards.

```css
:root { color-scheme: light dark; }            /* optional: the frame's color-scheme already follows the host */
:root[data-graft-theme="dark"] { --bg: #111; --fg: #eee; }
:root[data-graft-theme="light"] { --bg: #fff; --fg: #222; }
```

`data-graft-theme` is `"light"` or `"dark"` (`theme.mode` from the host), `data-graft-locale` the host's `locale`, and the document's `color-scheme` follows the theme unless the app's CSS sets its own, so `light-dark()` and the browser's own form controls and scrollbars match too. Apps whose CSP accepts scripts only by nonce or with `'strict-dynamic'` do not get the early theme: read `app.context.theme` after `connect()` instead. Theme tokens come only with `app.context.theme`, after `connect()`: write them as CSS variables of the app's.

```ts
const root = document.documentElement;
const tokens = (theme?: { tokens?: Record<string, string> }) => {
  for (const [k, v] of Object.entries(theme?.tokens ?? {})) root.style.setProperty("--" + k, v);
};
tokens(app.context.theme);
app.onContext((c) => tokens(c.theme));
```

Hosts are encouraged to name tokens as shadcn/ui names its CSS variables (`background`, `foreground`, `primary`, `primary-foreground`, `muted`, `border`, `ring`, `radius`, …), so an app built with shadcn/ui or a Tailwind theme of those names takes them as they are.

## Outside a host

`connect({ fallback: "standalone" })` runs the app on its own (its dev server, a preview): its own methods and events work locally, host methods fail with `E_NOT_FOUND_METHOD`. Without the option, `connect()` rejects with `E_TARGET_UNAVAILABLE`.

## Rules worth knowing

1. Register methods and subscriptions first, then `app.ready()`.
2. Keep data in `app.storage`: the app's own origin (localStorage, IndexedDB) is a cache the browser may clear, and the host cannot back it up or share it.
3. Name methods and events `namespace.name`; `graft.*` is reserved.
4. Values must be structured-cloneable. Transfer large buffers (`transfer(buf)`).
5. Treat every argument of an exposed method as untrusted input.

Uncaught errors (and, if the manifest asks, `console.error`) reach the host as `instance.on("error")`.
