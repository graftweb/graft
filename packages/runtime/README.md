# @graftweb/runtime

The runtime origin's static site: the loader page, the service worker that serves app packages from the host-filled cache, `/__graft/early.js`, and the app SDK at `/__graft/sdk/app.js`.

```sh
npm run build -w @graftweb/runtime     # dist/site/: the files, _headers, index.html (catch-all), netlify.toml, nginx.conf.example
```

In Node, `import { siteDir } from "@graftweb/runtime/node"` gives the site's absolute path; `@graftweb/runtime/site/*` are its files.

Serve `dist/site/` on every subdomain of a domain of its own (wildcard DNS and certificate), with the headers of `_headers`, every unknown path answered by the loader page, and `__graft/runtime.json` listing the host origins. The headers of every deployment come from `deploy/headers.mjs`; `deploy/cloudflare/` deploys the site on Cloudflare Workers (the public runtime origin, `https://{app}.graftrun.top`), with `smoke.mjs` to check a deployment. See [the runtime origin](../../docs/guide/runtime-origin.md).
