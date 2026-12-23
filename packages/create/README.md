# @graftweb/create

```sh
npm create @graftweb my-app                      # Vite + TypeScript
npm create @graftweb my-app -- --template vanilla  # no build step
npm create @graftweb my-app -- --id com.acme.my-app
```

| Template | What |
|---|---|
| `vite-ts` (default) | Vite + TypeScript with `@graftweb/vite-plugin`: `npm run dev` opens the app in a simulated host at `/__graft/dev` (host methods from `graft.dev.ts`); `npm run build` writes the `.graft`. |
| `vanilla` | `app/graft.json` + `app/index.html`, the SDK from the runtime origin (`/__graft/sdk/app.js`); `npm run pack` writes the `.graft`. |
