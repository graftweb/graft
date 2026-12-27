# @graftweb/app

The SDK of a Graft app: connect to the host, expose and call methods, events, storage, lifecycle.

```ts
import { connect } from "@graftweb/app";          // without a build step: "/__graft/sdk/app.js"

const app = await connect({ fallback: "standalone" });
app.expose("todo.count", () => todos.length);
app.on("erp.orderChanged", (p) => refresh(p.id), { from: "host" });
const order = await app.call("host", "erp.getOrder", "42");
const notes = (await app.storage.app()).file("notes.md");
await notes.writeText("# hello");
app.ready();
```

- Guide: [getting started](../../docs/guide/getting-started-app.md), [methods and events](../../docs/guide/methods-and-events.md), [storage](../../docs/guide/storage.md).
- `llms.txt` in this package is the whole API in one page, for AI assistants (`@graftweb/app/llms.txt`, with Vite `import text from "@graftweb/app/llms.txt?raw"`).
- `@graftweb/app/storage` (the storage client) and the standalone stand-in are loaded on first use; the core is ≤ 10.5 KB gzip (`npm run size`).
- `import "@graftweb/app/history"`, first in the entry module, installs the route binding history shim from the app's own code, for documents whose `<meta>` CSP refuses the script the runtime injects; otherwise it is not needed.
