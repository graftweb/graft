# {{title}}

A [Graft](https://github.com/graftweb/graft) app (`{{id}}`): React, React Router (data mode), Tailwind CSS.

- `npm run dev`: open `/__graft/dev` for the app inside a simulated host (host methods in `graft.dev.ts`).
- `npm run build`: `dist/` and `{{id}}-0.1.0.graft`, the package a host installs.
- `graft.json` (in `public/`) is the manifest. `routing.bindable` lets a host bind the app's routes to its own URL: `host.mount("{{id}}", el, { bind: { path: "/notes" } })` makes `/items/1` the host's `/notes/items/1`, with back, forward, reloads and links. The router needs no changes for it.
- Routes are in `src/main.tsx`, the layout around them in `src/Layout.tsx`.

The SDK reference for people and AI assistants: `node_modules/@graftweb/app/llms.txt`.
