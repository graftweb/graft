# @graftweb/vite-plugin

```ts
// vite.config.ts
import { defineConfig } from "vite";
import graft from "@graftweb/vite-plugin";

export default defineConfig({ plugins: [graft()] });
```

- **graft.json**: read from `public/graft.json` (or the project root); without one, generated from `package.json` (`id` from the package name, `version`). `graft({ manifest })` overrides fields. It is validated as a host would (docs/design/01 §2.4).
- **`vite build`** writes `graft.json` into the output and a `<id>-<version>.graft` next to it (`graft({ out })` to change, `out: false` for none).
- **`vite` (dev)** serves a simulated host at **`/__graft/dev`**: the app runs in an iframe of it, connected through a real Graft router. Host methods come from `graft.dev.ts` (or `.js`) in the project root; the page logs every message and lets you call the app's methods and emit host events. `/__graft/sdk/app.js` and `/__graft/env.json` are served as the runtime origin would.

```ts
// graft.dev.ts: what the simulated host offers
export default {
  methods: {
    "demo.listOrders": (query: { overdue?: boolean }) => [{ id: "1", customer: "Acme", total: 120 }],
  },
  context: { params: { greeting: "hello" }, locale: "en" },
};
```
