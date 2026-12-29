# The runtime origin

Apps run on a runtime origin: a static site, separate from the host's site, served on every subdomain of one name (`*.graftrun.example`). The host's `runtime.origin` is its template:

```ts
createHost({ runtime: { origin: "https://{app}.graftrun.example", originSalt: "<a fixed random string>" } });
```

`{app}` becomes a 26-character key derived from the app id (and the salt), so every app has an origin of its own and host names reveal nothing. The site has a loader page, a service worker and the app SDK (`/__graft/sdk/app.js`); the host pushes each app's package into that origin's cache the first time, and the service worker serves the app from it.

## The public runtime origin

The public runtime origin is **`https://{app}.graftrun.top`**, on Cloudflare's edge ([graftweb/graftrun](https://github.com/graftweb/graftrun) deploys it), and the default of `createHost` (`DEFAULT_RUNTIME_ORIGIN`): a host that sets no `runtime.origin` uses it. It runs the latest runtime; hosts and the runtime agree through the handshake's protocol version range, and a host too old or too new for it gets `E_PROTOCOL_VERSION`. To pin a runtime version, self-host.

Browsers partition the storage and service workers of embedded frames by the embedding site, so hosts sharing it do not see each other's apps; set an `originSalt` of your own so your apps' host names differ from other deployments'. Self-host when you need your own domain, a fixed list of host origins in `frame-ancestors`, or a runtime version of your choosing.

## Self-hosting

Build the site:

```sh
npm run build -w @graftweb/runtime      # writes packages/runtime/dist/site/
```

It is plain files: `_headers` (Netlify, Cloudflare Pages), an `index.html` at the root that Cloudflare Pages serves for every unknown path, `netlify.toml` with the same rewrite for Netlify, and `nginx.conf.example`; the response headers of every deployment come from one table, `packages/runtime/deploy/headers.mjs`; from npm, `siteDir()` of `@graftweb/runtime/node` is where they are, and each release has them as `graft-runtime-site-X.Y.Z.tgz`. You need:

1. **A domain of its own**, a different site from every host (not a subdomain of the host's domain): for example `graftrun.example` while the host is `erp.example.com`.
2. **Wildcard DNS and a wildcard certificate** for `*.graftrun.example`.
3. **The same files on every subdomain**, with the headers of `_headers`: `Cross-Origin-Resource-Policy: cross-origin`, `Origin-Agent-Cluster: ?1`, `nosniff`, no referrer and no cookies everywhere; on the loader page (every path that is not a file) a strict CSP and `Cross-Origin-Embedder-Policy: require-corp`; `Service-Worker-Allowed: /` on `/__graft/sw.js`.
4. **Every unknown path answers with the loader page** (status 200). On Cloudflare Pages do not add a `_redirects` rule for it: Pages applies redirects before its files, so a `/*` rewrite would hide them; the root `index.html` does it.
5. **`/__graft/runtime.json`** lists the host origins allowed to embed apps (`{ "hosts": ["https://erp.example.com"] }`; `"https://*.example.com"` for every subdomain of a domain; `"*"` for a public runtime origin), and the loader page's `frame-ancestors` says the same.

To run it in production (checks before going live, deploying and rolling back, monitoring, Safe Browsing, what to do in an incident), see [Operating a runtime origin](runtime-operations.md).

### On Cloudflare Workers

For a repository of its own (Workers Builds, a "Deploy to Cloudflare" button), start from [graftweb/graftrun](https://github.com/graftweb/graftrun), the repository of the public runtime origin: it depends on `@graftweb/runtime` for the site and the Worker, so upgrading is a version bump; its README lists the zone settings (wildcard DNS record, ECH off, no HTML rewriting).

From this repository, the same Worker runs on the site you built: `packages/runtime/deploy/cloudflare/` is a Worker with static assets. The Worker maps every path outside `/__graft/` to the loader page and sets the headers itself; the assets are `dist/site`.

1. In the Cloudflare dashboard: the zone of your domain, and a **proxied wildcard DNS record** `*` (any target, for example `AAAA 100::`), which the Worker route needs. Universal SSL covers `*.<domain>`.
2. In `wrangler.jsonc`: the route `*.<domain>/*` with its `zone_name`, and `vars.FRAME_ANCESTORS` (`*` for a public runtime origin, else your host origins separated by spaces, such as `https://erp.example.com https://*.erp.example.com`; keep `__graft/runtime.json` in step).
3. Deploy, then check it:

```sh
npm run build
npx wrangler@4 deploy --config packages/runtime/deploy/cloudflare/wrangler.jsonc
node packages/runtime/deploy/cloudflare/smoke.mjs <domain>                 # a random <key>.<domain>: status codes and headers
(cd packages/e2e && GRAFT_E2E_RUNTIME='https://{app}.<domain>' npx playwright test loading)   # the loading suite against it
```

`npx wrangler@4 dev --config …` runs the same Worker locally (then `smoke.mjs http://127.0.0.1:8787` and `GRAFT_E2E_RUNTIME='http://{app}.localhost:8787'`).

## Local development

Browsers resolve `*.localhost` to the loopback address, treat it as a secure context and every `<key>.localhost` as a site of its own, so a runtime origin runs locally on `http://{app}.localhost:<port>` without DNS or certificates. Two ways, both serving `@graftweb/runtime`'s site with the headers and routing of the Cloudflare Worker:

```sh
npm install -D @graftweb/runtime
npx graft-runtime serve                    # http://{app}.localhost:4400; --port, --host-origin <origin> to restrict
```

with `runtime: { origin: "http://{app}.localhost:4400" }` in the host's development configuration. Or, when the host is a Vite project, its dev server is the runtime origin too:

```ts
// vite.config.ts
import { graftRuntime } from "@graftweb/vite-plugin";
export default { plugins: [graftRuntime()] };

// the host (types: "@graftweb/vite-plugin/client")
import { runtimeOrigin } from "virtual:graft/runtime"; // "http://{app}.localhost:<dev port>" in development, undefined after build
const host = await createHost({ runtime: { origin: runtimeOrigin } });
```

By default both let any host origin embed apps, as the public runtime origin does; `--host-origin` (`graftRuntime({ hosts })`) restricts them. In Node, `createRuntimeHandler({ hosts })` of `@graftweb/runtime/node` is the same handler, for a server of your own. For an app alone, `graft()` of `@graftweb/vite-plugin` serves the app with a simulated host.

## Browsers

The runtime origin is a third-party frame. Chromium, Firefox and Safari give it service workers and storage partitioned by the host's site, also with third-party cookies blocked in Chrome. Where the browser refuses (Firefox blocking all third-party cookies, older Firefox private windows), the instance fails with `E_RUNTIME_UNSUPPORTED` and `detail.reason` says why. `host.checkRuntime()` finds out before the user opens an app, and `host.openTab` can run trusted apps in a tab of their own instead: see [When the browser blocks the runtime origin](runtime-unsupported.md). A tab is a first party, so its storage is shared by every host using the same runtime origin; for tab mode, set an `originSalt` of your own or self-host.

## Tauri

In a Tauri app the runtime origin can be a custom protocol instead of a web site (`runtime.provider`); the design describes it in [01 §10.2](../design/en/01-package-loading.md).
