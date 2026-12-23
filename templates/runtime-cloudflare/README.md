# Graft runtime origin on Cloudflare Workers

A [Graft](https://github.com/webpodjs/graft) runtime origin: the static site of
[@graftweb/runtime](https://www.npmjs.com/package/@graftweb/runtime) and the small Worker that comes with it, serving
https://<key>.<your domain>/ for every app a Graft host loads. Hosts use it as

    createHost({ runtime: { origin: "https://{app}.<your domain>" } });

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/OWNER/REPOSITORY)

(Replace OWNER/REPOSITORY in the link with this repository. The button copies the repository into your GitHub account
and sets up Workers Builds for it.)

## What you need

1. **A domain of its own**, in your Cloudflare account, that is a different site from every host page: for example
   graftrun.example while your app is erp.example.com. A subdomain of your app's domain would share its cookies and be
   the same site, which the runtime origin must not be.
2. **A proxied wildcard DNS record** "*" in that zone (any target, for example AAAA 100::). The Worker route needs it;
   Universal SSL covers *.<domain>.
3. **wrangler.jsonc** edited in the two marked places: the route ("*.<domain>/*" with zone_name) and FRAME_ANCESTORS
   ("*" for a public runtime origin, else your host origins).
4. **Workers Builds settings** (Settings → Builds of the Worker): build command "npm run build", deploy command
   "npx wrangler deploy", and the build variable RUNTIME_HOSTS equal to FRAME_ANCESTORS (written into
   __graft/runtime.json, which the loader checks).

After the button: edit wrangler.jsonc in the new repository (the first build fails until the route names your zone),
commit, and Workers Builds deploys.

## Zone settings

- **Encrypted Client Hello (ECH): turn it off** for this zone (SSL/TLS → Edge Certificates; where the dashboard has no
  switch, the API: PATCH /zones/{zone_id}/settings/ech with {"value": "off"}). With ECH on, browsers that use it send
  Cloudflare's shared outer name instead of your host name; networks that block ECH — some national networks, and
  corporate proxies that inspect TLS — then fail the connection, and every app of every host using this runtime
  origin fails to load there. The runtime origin serves only public files, so ECH protects nothing here.
- **No HTML rewriting**: keep Rocket Loader, Email Address Obfuscation and similar features off. They insert scripts
  into HTML responses, which the loader page's strict Content-Security-Policy refuses.

## Check a deployment

    npm install
    npm run smoke -- <your domain>        # a random <key>.<domain>: status codes and headers of every file

## Develop and deploy by hand

    npm install
    npm run dev                           # wrangler dev; then: npm run smoke -- http://127.0.0.1:8787
    npx wrangler login && npm run deploy

## Upgrade

The site and the Worker come from @graftweb/runtime: raise its version in package.json (and the lock file) and
deploy. Apps keep working across upgrades: the service worker of each app origin updates itself, and the host pushes
packages again when needed.
