# Getting started: host

A host installs app packages and mounts them. This page builds a page that installs an app from a few files and talks to it.

## 1. Install

```sh
npm install @graftweb/host
```

You also need a **runtime origin**: where apps run. Use the public one, `https://{app}.graftrun.top`, or serve `@graftweb/runtime`'s static site yourself — see [The runtime origin](runtime-origin.md). For local development, `npx graft-runtime serve` (from `@graftweb/runtime`) serves one on `http://{app}.localhost:4400`, and `graftRuntime()` of `@graftweb/vite-plugin` makes a Vite dev server one; see [local development](runtime-origin.md#local-development).

`npm create @graftweb my-host -- --template host` starts a Vite host with all of this: `graftRuntime()` as its runtime origin in development, and an app it installs and mounts.

## 2. Create the host

```ts
import { createHost } from "@graftweb/host";

const host = await createHost({
  name: "Acme ERP", // apps see it as app.context.host.name
  // runtime: { origin: "https://{app}.graftrun.top" } is the default: the public runtime origin
});
```

`createHost` opens the host's storage (IndexedDB and OPFS, or memory), the package registry on it, and the router on this page's window. Useful options:

| Option | |
|---|---|
| `runtime.origin` | the runtime origin template; `{app}` gives every app an origin of its own. Default: the public `https://{app}.graftrun.top` |
| `runtime.originSalt` | a fixed random string of your deployment, so origins cannot be predicted from app ids |
| `storage` | `"auto"` (default), `"web-object"`, `"idb"`, `"memory"`, or a backend from `@graftweb/host/storage` |
| `storageWorker` | a `Worker` running `@graftweb/host/storage-worker`; needed for OPFS random access |
| `policy` | defaults for access, timeouts, live instances, shared storage — see [Security model](security.md) |
| `locale`, `theme` | what apps see in `app.context`; change later with `host.setContext()`. `theme.mode` and `locale` also reach the app's documents before they connect, in the iframe's name (no tokens), and set the iframe's `color-scheme` unless `frame.style` has one — see [the app's side](getting-started-app.md#the-hosts-theme-from-the-first-paint). Name `theme.tokens` as shadcn/ui names its CSS variables, without `--`: `background`, `foreground`, `primary`, `primary-foreground`, `muted`, `border`, `ring`, `radius`, … |
| `user`, `timeZone` | optional, also in `app.context`: `user` is `{ id, displayName, avatar? }`, for display only (other fields are dropped; `null` when no one is signed in), `timeZone` an IANA name such as `"Asia/Shanghai"`; change later with `host.setContext()` |
| `debug` | access denials explain themselves; `globalThis.__GRAFT__` is the host |

## 3. Install an app

A package is only data. Install it from a `.graft` file, a map of files, a URL or a directory handle:

```ts
const files = {
  "graft.json": JSON.stringify({ graft: 1, id: "com.acme.hello", name: "Hello", version: "0.1.0" }),
  "index.html": `<!doctype html><meta charset="utf-8"><p id="out">…</p>
<script type="module">
  import { connect } from "/__graft/sdk/app.js";
  const app = await connect();
  document.getElementById("out").textContent = await app.call("host", "erp.greeting", app.context.params.name);
  app.expose("hello.ping", () => "pong");
  app.ready();
</script>`,
};

const report = await host.apps.validate({ files });   // { ok, issues } — the same checks install runs
const installed = await host.apps.install({ files }); // { appId, activeVersion, contentHash, manifest, … }
```

`host.apps` also has `list()`, `get(appId)`, `versions(appId)`, `setActiveVersion(appId, version)` (roll back), `uninstall(appId, { deleteStorage?, purgeRuntime? })`, `export(appId)` (a `.graft` Blob), and drafts (`install(src, { draft: true })`, `publish(draftId)`; see [Apps written by AI](ai-apps.md)).

### From a catalog

The registry lives in each browser, in the host origin's storage, so a host whose packages come from a server installs them in every browser that uses them. Pin what each install must be with `expect`: a package with another content hash (or app id, or version) fails with `E_PACKAGE_MISMATCH` and nothing is written, so a file swapped on the server is not installed. A content hash that is installed already is not downloaded again: the install only makes that version active, as an install would (or does nothing when it is active, or with `activate: false`). `host.apps.has(contentHash)` asks without installing.

```ts
// entries approved on the server: { url, contentHash, appId, version }
for (const e of catalog) {
  await host.apps.install({ url: e.url }, { expect: { contentHash: e.contentHash, appId: e.appId, version: e.version } });
}
```

The content hash is `contentHash` of an installed app, of `packFiles` and `importPackage` in `@graftweb/pack`, and in the output of `graft pack --json`: it covers the manifest and every file, not the archive's bytes, so packing the same files again gives the same hash.

## 4. Offer methods, mount, call

```ts
host.expose("erp.greeting", (name: string, ctx) => {
  // ctx.caller is { kind: "app", appId, instanceId }, written by the host
  return "Hello, " + name;
});

const inst = host.mount("com.acme.hello", document.getElementById("slot")!, { params: { name: "Ada" } });
inst.on("state", (state) => console.log(state));      // loading → booting → ready
console.log(await inst.call("hello.ping"));            // calls wait until the app is ready
```

To give the app's routes host URLs, so that back and forward, reloads and links reach them, bind it: `host.mount("com.acme.products", el, { bind: { path: "/products" } })` or `{ bind: { param: "panel" } }`; see [Route binding](route-binding.md).

Apps cannot navigate the host page themselves; with `policy.onNavigateRequest` they can ask (`app.navigateHost`). Navigate with your router and answer true, or answer false to refuse:

```ts
const host = await createHost({
  policy: {
    onNavigateRequest: ({ to, hostUrl, newTab, replace }, caller) => {
      // hostUrl: the path, or for { app, route } the URL of that app's route binding on this page (else null)
      const url = hostUrl ?? (typeof to === "object" ? catalogUrl(to.app, to.route) : null);
      if (!url) return false;
      if (newTab) window.open(url, "_blank", "noopener");
      else router.navigate(url, { replace });
      return true;
    },
  },
});
```

The request has no deadline, so the handler may ask the user first. Without the policy, apps see no `"navigate-host"` capability, and `app.navigateHost` rejects with `E_UNSUPPORTED_OPERATION` without doing anything else.

A dialog an app draws covers its frame only. Offer yours with the `graftUi` contract, all of it or some methods by name (`host.expose("graft.ui.toast", fn)`), before mounting apps; apps find what you offer in their capabilities and draw their own otherwise. Both are optional. A host that offers neither leaves apps as they were: calls fail at once, and forwarded keys are left alone (see [A host that offers none of it](getting-started-app.md#a-host-that-offers-none-of-it)).

```ts
import { graftUi } from "@graftweb/host";

host.expose(graftUi, {
  toast: (message, opts) => toaster.show(message, opts?.kind),
  confirm: (message, opts) => dialogs.confirm({ message, ...opts }), // no deadline: waits for the user
  prompt: (message, opts) => dialogs.prompt({ message, ...opts }),   // null when cancelled
  shortcut: (keys) => keys === "Mod+K" && commandPalette.open(),      // keys an app forwarded (forwardShortcuts)
});
```

For a widget or a card that is as tall as its content, mount it with `autoHeight`: `host.mount(id, el, { autoHeight: { min: 80, max: 800 } })`. The runtime origin reports the height of the app's `<html>` (or the app calls `app.reportSize(h)`), and the host sets the iframe's height, within `min` and `max`, at most every 50 ms. The container should not have a fixed height then.

`mount` returns at once; the instance loads in the background. `host.launch(appId)` starts one without a container (a background app). An instance has `ready` (a promise), `call`, `remote`, `emit`, `on` (`"state"`, `"error"`, `"navigate"`, `"title"`, `"unresponsive"`, `"responsive"`, or an app event), `navigate(route)`, `setParams(params)`, `reload({ version })`, `hibernate()`, `resume(container?)`, `moveTo(container)` and `terminate()`.

Some browser settings block the runtime origin in frames (Firefox blocking all third-party cookies): the instance then fails with `E_RUNTIME_UNSUPPORTED`. `host.checkRuntime()` finds out before the user opens an app, and `host.openTab(appId)`, from a click, runs an app the host trusts in a tab of its own; see [When the browser blocks the runtime origin](runtime-unsupported.md).

An app whose page stops answering for `policy.watchdog.timeoutMs` (default 10 s) is reported: `inst.on("unresponsive")`, `host.onLifecycle("unresponsive")`, and `inst.on("responsive")` when it answers again. By default the host decides what to do, for example by offering to wait or reload, since a busy app may still finish; `policy: { watchdog: { action: "terminate" } }` terminates it at once. Where an app runs in the host page's process (Safari, Firefox without Fission), an endless loop freezes the host page too, and no watchdog can act: see docs/design/04 §SDK.8.4.

## 5. Events

```ts
host.emit("erp.orderChanged", { id: "42" });           // only sent to apps that subscribed

const r = await host.emit("erp.beforeDelete", { id: "42" }, { await: true, cancelable: true });
if (r.cancelled) alert(r.reason);                        // an app vetoed

host.on("report.generated", (payload, ev) => console.log(ev.source), { from: "*" });
```

## 6. Resources

Each running app is an iframe, often a process of its own. `policy.maxLiveInstances` (8 on desktops, 3 on small devices) bounds how many run: above it, the least recently used background instances hibernate — their app saves a small snapshot (`onSuspend`), the iframe goes, and the next call or `resume()` brings it back. Mark instances that must keep running with `keepAlive`. `host.prewarm(appIds)` pushes packages and starts service workers ahead of time; `host.diagnostics()` shows instances, timings and pending calls.

### Dashboards with many apps

A dashboard of a dozen widgets, each an app, is a dozen iframes: memory and first paint grow with every one of them, and in Safari they share the host page's process. Visible instances never hibernate, so a page that shows more than `maxLiveInstances` at once only gets a warning in the log. What keeps such a page light:

- **Mount when visible, hibernate when not.** An `IntersectionObserver` on each widget's container mounts the instance the first time it scrolls into view and hibernates it once it has been out of view for a while; `resume(container)` brings it back with the snapshot the app saved in `onSuspend`. Until then the container shows a skeleton of the host's own.

  ```ts
  const seen = new IntersectionObserver((entries) => {
    for (const e of entries) {
      const el = e.target as HTMLElement;
      const inst = instances.get(el);
      if (e.isIntersecting) {
        if (!inst) instances.set(el, host.mount(el.dataset.app!, el, { instanceId: el.id }));
        else if (inst.state === "hibernated") void inst.resume(el);
      } else if (inst?.state === "ready") void inst.hibernate();
    }
  }, { rootMargin: "200px" });
  document.querySelectorAll<HTMLElement>("[data-app]").forEach((el) => seen.observe(el));
  ```

- **Raise `maxLiveInstances` to what the page shows at once**, not to the number of widgets; the background ones still hibernate first.
- **One app, several widgets.** When the widgets show the same app's data, one instance per widget with different `params` costs an iframe each; an app that renders several regions itself (a "board" app) costs one.
- **`host.prewarm(appIds)`** while the page is idle, so that the first mount of each app does not fetch its package.

## Debugging

`@graftweb/devtools` is a panel for the host page — instances and their timings, calls in flight, subscriptions, a message log, storage domains and leases, the apps' errors, the capability description. Load it on demand:

```ts
const { mountDevtools } = await import("@graftweb/devtools");
mountDevtools(host); // Ctrl+Shift+G
```

`createHost({ debug: true })` also makes access denials explain themselves and puts the host at `globalThis.__GRAFT__`.

## Try it locally

```sh
git clone https://github.com/graftweb/graft-examples && cd graft-examples
```

and follow its README: it runs the demo host and the ERP example on `http://localhost:<port>` with a runtime origin on `http://{app}.localhost:<port>`. Browsers treat `*.localhost` as secure and as separate sites, so each app gets its own origin.
