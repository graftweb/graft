# @graftweb/runtime

The runtime origin's static site: the loader page, the service worker that serves app packages from the host-filled cache, `/__graft/early.js`, `/__graft/history.js`, `/__graft/context.js`, and the app SDK at `/__graft/sdk/app.js`.

```sh
npm run build -w @graftweb/runtime     # dist/site/: the files, _headers, index.html (catch-all), netlify.toml, nginx.conf.example
```

In Node, `import { siteDir } from "@graftweb/runtime/node"` gives the site's absolute path; `@graftweb/runtime/site/*` are its files. `createRuntimeHandler({ hosts })` serves the site as the Cloudflare Worker does, for a Node server; `npx graft-runtime serve [--port 4400] [--host-origin <origin>]...` is one, a runtime origin for local development on `http://{app}.localhost:<port>`.

Serve `dist/site/` on every subdomain of a domain of its own (wildcard DNS and certificate), with the headers of `_headers`, every unknown path answered by the loader page, and `__graft/runtime.json` listing the host origins. The headers of every deployment come from `deploy/headers.mjs`; `deploy/cloudflare/` deploys the site on Cloudflare Workers (the public runtime origin, `https://{app}.graftrun.top`), with `smoke.mjs` to check a deployment. See [the runtime origin](../../docs/guide/runtime-origin.md).
