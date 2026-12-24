# Apps written by AI

Graft is built for hosts whose assistant writes apps: a user of an ERP asks for a new screen, the assistant generates a small app, checks it, previews it and, once the user agrees, publishes it — without a deployment. Everything happens in the browser.

## 1. Tell the assistant what exists

```ts
import llmsTxt from "@graftweb/app/llms.txt?raw";                     // Vite; elsewhere, read node_modules/@graftweb/app/llms.txt

const prompt = [
  llmsTxt,                                                               // @graftweb/app ships llms.txt: the SDK in one page
  host.describeForAI({ forApp: "com.acme.overdue-board" }),             // what that app could call and subscribe to
].join("\n\n");
```

`llms.txt` is the app SDK's API and its rules in one page. `host.describeForAI()` is Markdown of the host's methods and events (with their schemas), other apps' methods that this app is allowed to call, and published contracts with their TypeScript source (`host.contracts.publish(contract, { source })`). `host.describe()` is the same as data; a running app gets its own with `app.call("host", "graft.describe")`.

## 2. Generate the smallest thing that works

A manifest and one HTML file are a complete app; the SDK comes from the runtime origin, so there is nothing to install or build:

```json
{ "graft": 1, "id": "com.acme.overdue-board", "name": "Overdue invoices", "version": "0.1.0", "uses": { "methods": ["erp.listInvoices"] } }
```

```html
<script type="module">
  import { connect } from "/__graft/sdk/app.js";
  const app = await connect();
  const rows = await app.call("host", "erp.listInvoices", { overdue: true });
  document.body.textContent = rows.map((r) => r.customer + ": " + r.total).join("\n");
  app.ready();
</script>
```

For larger apps the assistant can build with Vite — inside the browser, for example in a WebPod (a Linux container in the page) that the host application brings itself — and hand over `dist/`.

## 3. Check, preview, fix

```ts
const files = { "graft.json": manifest, "index.html": html };   // or read from a build directory

const report = await host.apps.validate({ files });
if (!report.ok) return askToFix(report.issues);        // [{ severity, path, code, message, hint }]

const draft = await host.apps.install({ files }, { draft: true });   // "com.acme.overdue-board--draft-1"
const preview = host.mount(draft.appId, previewElement);
preview.on("error", (e) => askToFix([e]));             // uncaught errors from the app, with stacks
await preview.ready;
```

A draft has an id of its own (`<id>--draft-<n>`), so it gets its own origin, its own grant (allow lists for `com.acme.*` do not match it) and an empty storage domain: previewing never touches the published app or its data. Installing the same draft again replaces its content; only changed files are sent.

Errors are `GraftError`s with stable codes and a `hint` written to be acted on, such as how to open a method to other apps or which manifest field to fix. Feed them back as they are.

## 4. Publish

```ts
await host.apps.publish(draft.appId);                 // the draft's content becomes the next version of com.acme.overdue-board
```

Running instances of the app are told (`onUpdate`) and reloaded or not according to the manifest's `update`. `host.apps.setActiveVersion(appId, version)` rolls back; `keepVersions` decides how many are kept. Installs record where a package came from (`provenance`).

## What keeps this safe

The generated app runs in its own origin and sandbox, can call only what the host and other apps open to it, sees only its own storage and the shared domains it declared and was granted, and cannot pretend to be another app — see [Security model](security.md). The host still decides what to grant at install, and should show the user what the manifest asks for (`uses`, `storage.shared`, `permissions`).
