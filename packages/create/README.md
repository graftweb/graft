# @graftweb/create

```sh
npm create @graftweb my-app                        # Vite + TypeScript
npm create @graftweb my-app -- --template react    # or vue, svelte
npm create @graftweb my-app -- --template vanilla  # no build step
npm create @graftweb my-host -- --template host    # a host page
npm create @graftweb my-app -- --id com.acme.my-app
```

| Template | What |
|---|---|
| `vite-ts` (default) | An app: Vite + TypeScript with `@graftweb/vite-plugin`. `npm run dev` opens the app in a simulated host at `/__graft/dev` (host methods from `graft.dev.ts`); `npm run build` writes the `.graft`. |
| `react`, `vue`, `svelte` | The same app with `@graftweb/react`, `@graftweb/vue` or `@graftweb/svelte` (Svelte 5). |
| `vanilla` | An app: `app/graft.json` + `app/index.html`, the SDK from the runtime origin (`/__graft/sdk/app.js`); `npm run pack` writes the `.graft`. |
| `host` | A host: Vite + TypeScript with `@graftweb/host`, which installs the app in `app/` and mounts it. `graftRuntime()` makes the dev server the runtime origin as well, so `npm run dev` is all it takes. |
