# {{title}}

A [Graft](https://github.com/graftweb/graft) app (`{{id}}`) with a [Rootstock](https://github.com/graftweb/rootstock) backend. The front end and the backend share the app id.

- `npm run dev`: `rootstock dev server` (the backend on a local Rootstock, redeployed on every change) and Vite. Open `/__graft/dev` for the app inside a simulated host that proxies its backend calls. `rootstock dev` uses ports 8787 and 8788; if they are taken, pass it `--port` and `--host-port` in the `dev` script and change them in `vite.config.ts` too.
- `npm run build`: type-checks both halves, then writes `dist/`, `{{id}}-0.1.0.graft` (the front end a host installs) and `{{id}}-0.1.0.rootstock` (the backend a host deploys).
- `npm test`: the backend's unit tests, in Node.js with in-memory bindings (`@graftweb/rootstock/testing`).

| Path | What |
|---|---|
| `public/graft.json` | the front end's manifest; it uses the host method `rootstock.fetch` |
| `src/main.ts` | the front end: `backend(app).fetch("/notes")` goes through the host, which vouches for the app |
| `graft.dev.ts` | the simulated host: `rootstockProxy` registers `rootstock.fetch` and gets tokens from the local host |
| `server/rootstock.json` | the backend's manifest: its SQL database and scopes |
| `server/src/worker.ts` | the backend: a router, each route with the scope it needs |
| `server/rootstock-env.d.ts` | the worker's `Env`, generated from `rootstock.json` (`npm run types`; `rootstock dev` keeps it up to date) |
| `server/migrations/` | SQL migrations, applied in order; add a new one rather than editing an applied one |
| `server/test/` | unit tests of the worker |

## Tokens

The app never holds a credential. It calls `rootstock.fetch` on its host; the host gets an access token for (the user, the calling app, the target backend) and calls the gateway with it.

- **In development**, `rootstock dev` runs the gateway on port 8787 (tenant `dev`) and a local host on port 8788 that signs a user assertion for a default user (`dev-user`) and exchanges it: `graft.dev.ts` asks it with `POST /token`. `vite.config.ts` proxies both under the dev server's origin (`/__rootstock/` and `/__rootstock-host/`), so the page reaches them on its own origin. Both also answer CORS, so the proxies are a convenience, not a requirement.
- **In production**, the host's backend does that exchange: it checks its session, signs an assertion for the user with `azp` (the calling app) and the target, and posts it to the gateway's `/v1/token`. The scope the app asks for may only narrow the token. See Rootstock's [getting started for hosts](https://github.com/graftweb/rootstock/blob/main/docs/guide/getting-started-host.md).

## Deploying

The two halves are deployed separately, to the same app id.

- **The backend**: `npx rootstock deploy server --url <gateway> --key <admin key>` (or `--tenant` with `--private-key`) builds it from `server/` (the same digest as `npm run build`'s), uploads it, applies the migrations, runs the smoke check and switches over; `npx rootstock deploy {{id}}-0.1.0.rootstock …` deploys the built file instead. A host that manages its apps' backends itself uploads the same file with `admin.putPackage` and `admin.deploy` of `@graftweb/rootstock-host`.
- **The front end**: the host installs `{{id}}-0.1.0.graft` (`host.apps.install` of `@graftweb/host`). Its `rootstock.fetch` must reach the gateway the backend was deployed to.
- **A Rootstock of your own**: `npx rootstock serve` runs one on workerd, and `npx rootstock deploy-cloudflare --url <public URL>` deploys one to Cloudflare (it needs `wrangler`, logged in). See Rootstock's [operations guide](https://github.com/graftweb/rootstock/blob/main/docs/guide/operations.md).

The SDK references for people and AI assistants: `node_modules/@graftweb/app/llms.txt`, and Rootstock's [getting started for apps](https://github.com/graftweb/rootstock/blob/main/docs/guide/getting-started-app.md).
