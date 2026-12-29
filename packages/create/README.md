# @graftweb/create

```sh
npm create @graftweb my-app                        # Vite + TypeScript
npm create @graftweb my-app -- --template react    # or vue, svelte
npm create @graftweb my-app -- --template react-router  # React Router, Tailwind, bindable routes
npm create @graftweb my-app -- --template vanilla  # no build step
npm create @graftweb my-host -- --template host    # a host page
npm create @graftweb my-app -- --template fullstack  # an app with a Rootstock backend
npm create @graftweb my-app -- --id com.acme.my-app
```

| Template | What |
|---|---|
| `vite-ts` (default) | An app: Vite + TypeScript with `@graftweb/vite-plugin`. `npm run dev` opens the app in a simulated host at `/__graft/dev` (host methods from `graft.dev.ts`); `npm run build` writes the `.graft`. |
| `react`, `vue`, `svelte` | The same app with `@graftweb/react`, `@graftweb/vue` or `@graftweb/svelte` (Svelte 5). |
| `react-router` | A React app with routes: React Router in data mode (`createBrowserRouter`), Tailwind CSS 4, Vite 8. Its manifest says `routing.bindable`, so a host can bind its routes to the host URL ([Route binding](../../docs/guide/route-binding.md)); the router needs no changes for it. Needs Node.js 22.22 or later. |
| `vanilla` | An app: `app/graft.json` + `app/index.html`, the SDK from the runtime origin (`/__graft/sdk/app.js`); `npm run pack` writes the `.graft`. |
| `host` | A host: Vite + TypeScript with `@graftweb/host`, which installs the app in `app/` and mounts it. `graftRuntime()` makes the dev server the runtime origin as well, so `npm run dev` is all it takes. |
| `fullstack` | An app as `vite-ts`, with a [Rootstock](https://github.com/graftweb/rootstock) backend in `server/` (`rootstock.json`, a router, SQL migrations, the generated `Env`, unit tests with `@graftweb/rootstock/testing`, a `tsconfig.json` of its own). `npm run dev` runs `rootstock dev` and Vite: the simulated host registers `rootstock.fetch` with `rootstockProxy` and gets tokens from `rootstock dev`'s local host. `npm run build` type-checks both and writes the `.graft` and the `.rootstock`. Needs Node.js 22.13 or later. |
