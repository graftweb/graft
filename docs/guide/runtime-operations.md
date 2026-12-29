# Operating a runtime origin

How to run a runtime origin in production: what to check before hosts depend on it, how to deploy and roll back, what
to watch, and what to do when something goes wrong. [The runtime origin](runtime-origin.md) covers setting one up.
On Cloudflare, [graftweb/graftrun](https://github.com/graftweb/graftrun) automates most of this page; its README is
the reference for its workflows.

Every app of every host that uses a runtime origin loads from it. When it is down, misconfigured or flagged by a
browser, no app opens: instances crash with `E_RUNTIME_UNREACHABLE` (the loader page failed), or with `E_CRASHED`
after `policy.readyTimeoutMs` when no page loads at all (the host loads a silent frame again once, after a third of it), or the browser shows a warning in place of the app. Apps' data is not there:
Graft storage lives in the host's origin, and the runtime origin holds only the packages the host pushed into each
app origin's cache (pushed again when missing) and whatever an app keeps in its own origin.

## Before hosts depend on it

- **A domain of its own**, a different site from every host, with wildcard DNS and a wildcard certificate for
  `*.<domain>`. Renew the certificate automatically: an expired one breaks every app at once.
- **The host list in two places, kept equal**: `/__graft/runtime.json` `hosts` (the loader checks it) and the loader
  page's `frame-ancestors` (the browser checks it). On Cloudflare they are `RUNTIME_HOSTS` at build time and
  `FRAME_ANCESTORS` in `wrangler.jsonc`. List your host origins rather than `*`, so that no other page can use your
  domain or its reputation. Adding a host means changing both and deploying, unless a subdomain wildcard such as
  `https://*.example.com` already covers it. Both places read it the same way: every subdomain at any depth, not
  `example.com` itself, and only the scheme and port written. Hosts on subdomains of one site share the
  storage partition of the frames they embed, so give them different `originSalt`s when their apps must not share
  origins.
- **A fixed `originSalt`** in every host (`createHost({ runtime: { origin, originSalt } })`), recorded with the rest
  of the configuration. Changing it gives every app a new origin: hosts push the packages again, but whatever apps kept
  in their own origin (and their service worker registrations) stays behind on the old names.
- **Nothing between the browser and the files that rewrites them**: no HTML injection by a CDN or proxy (analytics,
  Rocket Loader, email obfuscation) and no header changes. On Cloudflare, see graftrun's "Zone settings" (Encrypted
  Client Hello off as well).
- **The headers of `packages/runtime/deploy/headers.mjs`** on every response. With nginx, start from
  `deploy/nginx.conf.example` (nginx drops a server's `add_header` in a location that has its own, so the example
  repeats them in every location).
- **Check it** before pointing hosts at it:

```sh
node packages/runtime/deploy/cloudflare/smoke.mjs <domain>     # a random <key>.<domain>: status codes and headers of every file
(cd packages/e2e && GRAFT_E2E_RUNTIME='https://{app}.<domain>' npx playwright test loading)
```

The smoke test works on any deployment, not only Cloudflare. The end-to-end suites need a runtime origin that lets
`http://localhost:4400` embed apps: list it while you test, or test a staging deployment that does.

## Deploying and upgrading

The site is versioned with `@graftweb/runtime` (each release also attaches it as `graft-runtime-site-X.Y.Z.tgz`). Hosts
and the runtime agree on a protocol version range in the handshake. A host outside the runtime's range gets
`E_PROTOCOL_VERSION`, so read the release notes before upgrading the runtime ahead of your hosts, or the other way.

- **On Cloudflare with graftrun's workflow**, a deployment goes through its deploy gate. The new Worker version is
  staged at 0% of the traffic, tested on the real network (checks, smoke test, loading and full end-to-end suites),
  then promoted and tested again, and rolled back to the version that served before if any step fails or the run is
  cancelled. See "The deploy gate" in graftrun's README. Workers Builds and `wrangler deploy` by hand deploy without
  it.
- **Every release's site carries the hashed files of the release before it** (its `init-<hash>.js` and `sdk/chunks/*`,
  listed under `previous` in `site.json`). Pages loaded from that release, and apps that imported its SDK, can then still
  load what they ask for from the new version, during the deployment and after it. That matters on Cloudflare
  Workers, where each version serves only its own assets. Upgrading across several releases at once leaves only the
  last one covered.
- **On a static server**, upload the new files before replacing the ones that name them. `init-<hash>.js` and
  `sdk/chunks/*` are content-hashed and cached for a year, so add them first. Then replace `init.html`,
  `__graft/sw.js`, `early.js`, `history.js`, `context.js`, `sdk/app.js` and `runtime.json` (all `no-cache`). Keep the previous hashed files
  for a while: pages that loaded the old loader may still ask for them.
- **After a deployment**, run the smoke test again. With graftrun, `node scripts/check.mjs <domain> --runtime X.Y.Z`
  also checks `/__graft/version`, the scripts on the loader page, ECH and the certificate.

Each app origin's service worker updates itself after a deployment, and the host pushes a package again when its
origin's cache does not have it, so apps need nothing from their users across upgrades.

**Rolling back**: deploy the previous version. On Cloudflare that is the previous Worker version
(`npx wrangler rollback`, or `wrangler versions deploy <version-id>@100%`). On a static server, put the previous
release's files back; its hashed files are still there if you kept them. Rolling back past a protocol change gives
the hosts that need the newer one `E_PROTOCOL_VERSION`.

## Monitoring

Watch the runtime origin from outside, as a browser sees it:

- **Availability and headers**: the smoke test on a schedule (it picks a new random `<key>` each run, so it tests
  the wildcard). graftrun's `monitor.yml` runs it and `check.mjs` every hour and opens an issue when they fail.
- **Certificate expiry**: graftrun's `check.mjs` fails when the certificate of `<key>.<domain>` expires in 14 days or
  less (`--min-days`).
- **Reputation**: whether Google Safe Browsing flags the domain (below).
- **From the hosts**: instances crashing with `E_RUNTIME_UNREACHABLE` (or `E_CRASHED` without the app's own errors)
  across users and apps points at the runtime origin, not at one app; `host.checkRuntime()` returns
  `frame: "unreachable"` when its probe frame does not load. `host.checkRuntime()` tells which browsers cannot run apps at all
  (`E_RUNTIME_UNSUPPORTED`, see [When the browser blocks it](runtime-unsupported.md)), which is not an outage.

## Safe Browsing and reputation

Chrome, Firefox and Safari use Google Safe Browsing. They show a full-page warning instead of every app on a flagged
domain, and the warning covers the whole runtime origin, not one app.

- **Check**: graftrun's `node scripts/reputation.mjs <domain>` reads the domain's status from Google's Transparency
  Report, and with a `SAFE_BROWSING_API_KEY` also asks the Lookup API. It works for any domain. Run it on a schedule:
  graftrun's monitor does, and opens an issue when the domain is flagged.
- **Find the cause**: the report names URLs on `<key>.<domain>`. The key is derived from the app id and the salt:
  `originKey(appId, originSalt)` of `@graftweb/host` for each installed app (`host.apps.list()`) tells which app it
  is. With `hosts` set to `*`, it may be no app of yours: any page can embed content on your domain. That is a
  reason to list your hosts.
- **Fix, then ask for a review**: remove or fix the app (uninstall it in the hosts), then request a review in Google
  Search Console (Security issues; the domain must be verified there). If Microsoft SmartScreen or Cloudflare flagged
  the domain, ask them for a review too.

## When something goes wrong

| What you see | Likely cause | What to do |
|---|---|---|
| No app loads anywhere: `E_RUNTIME_UNREACHABLE` or `E_CRASHED`, `checkRuntime()` says `unreachable` | the runtime origin is down, DNS or the wildcard record is gone, the certificate expired | run the smoke test; fix DNS, renew the certificate; roll back if it started with a deployment |
| Apps stopped loading right after a deployment | a broken build, missing files, wrong headers | roll back first, then compare the smoke test of both versions |
| Every app fails in one host only | that host's origin is missing from `runtime.json` or `frame-ancestors`, or its `runtime.origin` / `originSalt` changed | list it in both and deploy; restore the host's configuration |
| `E_PROTOCOL_VERSION` | hosts and runtime too far apart | upgrade the older side, or roll the runtime back |
| The loader page refuses scripts (CSP errors in the console) | a CDN or proxy injects scripts into HTML | turn that feature off; `check.mjs` names the script |
| Fails on some networks only | Encrypted Client Hello blocked there (Cloudflare) | turn ECH off for the zone |
| A browser warning in place of apps | Safe Browsing flagged the domain | find the app or page, remove it, request a review |
| Apps fail in some browsers only, `E_RUNTIME_UNSUPPORTED` | the browser blocks third-party storage or service workers | not an outage: see [When the browser blocks it](runtime-unsupported.md) |
