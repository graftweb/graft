# @graftweb/host

The host SDK: install app packages, run them in sandboxed iframes on a runtime origin, route methods and events, store the apps' data.

```ts
import { createHost } from "@graftweb/host";

const host = await createHost({ name: "Acme ERP" });   // apps run on the public runtime origin, https://{app}.graftrun.top
await host.apps.install({ files: { "graft.json": manifest, "index.html": html } });
host.expose("erp.getOrder", (id: string, ctx) => db.get(id));
const inst = host.mount("com.acme.report", document.getElementById("slot")!, { params: { orderId: "42" } });
await inst.ready;
host.emit("erp.orderChanged", { id: "42" });
```

- `@graftweb/host/element`: `defineGraftElement(host)` registers `<graft-app app-id="…">`.
- `@graftweb/host/storage`: the storage backends (`memoryBackend()`, `idbBackend()`, `webObjectBackend()`, `idbTreeBackend()`, `detectBackend()`, `TreeBackend`). Not needed for `createHost({ storage: "auto" })`; the engine loads on first storage use.
- `@graftweb/host/storage-worker`: the storage engine as a worker (`createHost({ storageWorker })`).
- `llms.txt` in this package is the host API and its rules in one page, for AI assistants (`@graftweb/host/llms.txt`, with Vite `import text from "@graftweb/host/llms.txt?raw"`). Error codes: [docs/guide/errors.md](../../docs/guide/errors.md).
- Guide: [getting started](../../docs/guide/getting-started-host.md), [security model](../../docs/guide/security.md), [the runtime origin](../../docs/guide/runtime-origin.md).
