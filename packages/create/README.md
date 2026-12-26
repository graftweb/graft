# @graftweb/create

```sh
npm create @graftweb my-app                        # Vite + TypeScript
npm create @graftweb my-app -- --template react    # or vue, svelte
npm create @graftweb my-app -- --template vanilla  # no build step
npm create @graftweb my-host -- --template host    # a host page
npm create @graftweb my-app -- --template fullstack  # an app with a Rootstock backend
npm create @graftweb my-app -- --id com.acme.my-app
```

| Template | What |
|---|---|
| `vite-ts` (default) | An app: Vite + TypeScript with `@graftweb/vite-plugin`. `npm run dev` opens the app in a simulated host at `/__graft/dev` (host methods from `graft.dev.ts`); `npm run build` writes the `.graft`. |
| `react`, `vue`, `svelte` | The same app with `@graftweb/react`, `@graftweb/vue` or `@graftweb/svelte` (Svelte 5). |
| `vanilla` | An app: `app/graft.json` + `app/index.html`, the SDK from the runtime origin (`/__graft/sdk/app.js`); `npm run pack` writes the `.graft`. |
| `host` | A host: Vite + TypeScript with `@graftweb/host`, which installs the app in `app/` and mounts it. `graftRuntime()` makes the dev server the runtime origin as well, so `npm run dev` is all it takes. |
| `fullstack` | An app as `vite-ts`, with a [Rootstock](https://github.com/graftweb/rootstock) backend in `server/` (`rootstock.json`, a router, SQL migrations, the generated `Env`, unit tests with `@graftweb/rootstock/testing`, a `tsconfig.json` of its own). `npm run dev` runs `rootstock dev` and Vite: the simulated host registers `rootstock.fetch` with `rootstockProxy` and gets tokens from `rootstock dev`'s local host. `npm run build` type-checks both and writes the `.graft` and the `.rootstock`. Needs Node.js 22.13 or later and the Rootstock 0.2.0 packages (before they are on npm, `npm install` fails with `ETARGET`). |
