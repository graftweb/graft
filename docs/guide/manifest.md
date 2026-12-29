# graft.json

The manifest says how the host and the runtime origin treat an app; it says nothing about the app's logic. Only `graft`, `id` and `version` are required. The JSON Schema is `https://cdn.jsdelivr.net/npm/@graftweb/protocol@0/schema/graft.v1.json` (exported as `manifestSchema` by `@graftweb/protocol`, and shipped in it as `schema/graft.v1.json`, which jsDelivr serves at that URL); put it in `$schema` and editors complete and check the fields. The former URL, `https://graft.dev/schema/graft.v1.json`, is still accepted with a warning: that domain is not Graft's, so replace it.

A manifest **asks**; the host **decides**. Permissions, CSP additions, shared storage and exports are granted (or not) at install, and only the grant counts afterwards.

By default an app is granted everything its manifest asks for. A host decides otherwise with `policy.decideGrant`, called at every install of a version with the manifest and the grant until then; it may be async, to ask a server or the user, and a rejection fails the install. `host.apps.grant(appId)` reads a grant and `host.apps.setGrant(appId, grant)` replaces it without reinstalling: frames made afterwards use it, and `{ reload: "running" }` reloads the app's running instances so that they do at once.

```ts
import { createHost, requestedGrant } from "@graftweb/host";

const host = await createHost({
  policy: {
    decideGrant: async (manifest, previous) => {
      const asked = requestedGrant(manifest);
      const allowed = await tenantPolicy(manifest.id); // the host's own rules
      return { ...asked, browser: asked.browser.filter((f) => allowed.features.includes(f)) };
    },
  },
});

const g = await host.apps.grant("com.acme.crm");
await host.apps.setGrant("com.acme.crm", { ...g, browser: g.browser.filter((f) => f !== "camera") }, { reload: "running" });
```

```json
{
  "$schema": "https://cdn.jsdelivr.net/npm/@graftweb/protocol@0/schema/graft.v1.json",
  "graft": 1,
  "id": "com.acme.erp.purchase-approval",
  "version": "1.4.0",
  "name": "Purchase approval",
  "entry": "/index.html",
  "routes": { "mode": "spa", "fallback": "/index.html", "exclude": ["/assets/**"] },
  "permissions": { "browser": ["clipboard-write"] },
  "storage": { "shared": [{ "name": "acme.crm/contacts", "access": "r" }], "quota": "200MB" },
  "exports": { "methods": ["approval.submit"], "events": ["approval.changed"] },
  "uses": { "methods": ["crm.customer.get"], "events": ["erp.order.created"] },
  "update": "prompt"
}
```

## Identity

| Field | | Default |
|---|---|---|
| `graft` | manifest format version: `1` | required |
| `id` | the app id: a–z, 0–9, `.`, `-`, 3–128 characters, a reverse domain name or a slug; no `--` (drafts are `<id>--draft-<n>`) | required |
| `version` | semantic version | required |
| `name`, `description`, `icon` | shown by hosts; `icon` is a path in the package | `name` = id |

## Serving

| Field | | Default |
|---|---|---|
| `entry` | the first page | `/index.html` |
| `routes.mode` | `"spa"`: navigations that match no file get `fallback` (status 200); `"static"`: they get `notFound` | `"spa"` with an `/index.html` |
| `routes.fallback` | the SPA's page | `/index.html` |
| `routes.exclude` | globs that 404 instead of falling back (`/assets/**`) | none |
| `routes.cleanUrls` | `/about` serves `/about.html` | `true` |
| `routes.trailingSlash` | `"auto"`, `"always"`, `"never"` | `"auto"` |
| `routes.notFound` | the 404 page | none |
| `routes.rewrites` | `[{ "source": "/docs/:rest*", "destination": "/docs/index.html" }]` | none |
| `headers` | extra response headers by path, only harmless ones (`Content-Type`, `Cache-Control`, `Content-Language`, `Link`, …); security headers are Graft's | none |
| `csp` | CSP directives to relax, such as `{ "connect-src": ["https://api.acme.com"] }`; the host intersects them with its policy | none |

The app is served at the root of its origin, so absolute paths (`/assets/app.js`) work.

Path patterns (`routes.exclude`, rewrite sources, header sources) become regular expressions, so they are bounded: each is at most 256 characters, with at most 2 wildcards in one segment, 3 in all, and 2 that cross segments (`**`, `:name*`, `:name+`). Each list has at most 64 rules. A pattern over these limits fails validation with `pattern-limit`. Write several simple patterns instead of one complex one.

## Capabilities

| Field | | Default |
|---|---|---|
| `permissions.browser` | Permissions Policy features for the iframe's `allow` (`clipboard-write`, `fullscreen`, `camera`, …) | none |
| `permissions.popups / downloads / forms / modals` | the iframe's sandbox tokens | `true` |
| `storage.shared` | shared domains the app wants: `{ "name": "<namespace>/<name>", "access": "r" \| "rw" }`; undeclared ones are always refused | none |
| `storage.quota` | the quota asked for the app's own domain (`"200MB"` or bytes); the host decides: it is granted up to the host's `policy.storageQuota.maxRequest`, by default the app quota | the host's default (100 MiB) |
| `exports` | methods and events the app offers; intersected with the code's `allow` — code cannot widen it | none |
| `uses` | methods and events the app calls or listens to (patterns like `crm.*`); hosts show them at install | none |
| `requires.crossOriginIsolated` | the app needs `SharedArrayBuffer`; the host must be cross-origin isolated | `false` |
| `requires.graft` | a semver range of Graft | none |

## Lifecycle

| Field | | Default |
|---|---|---|
| `activation` | `"on-open"`: starts when mounted; `"on-demand"`: the host may also start it when one of its methods is called or a `wakeOn` event comes | `"on-open"` |
| `wakeOn` | event or method names that start or wake the app | none |
| `preload` | the host may push the package and start its service worker while idle | `false` |
| `update` | when a new version is installed: `"reload"` running instances (unless the app defers in `onUpdate`), `"prompt"` (tell the app, it decides), `"next-launch"` | `"prompt"` |
| `instances.multiple` | `false`: one instance per host page; mounting again returns it | `true` |
| `isolation` | `"app"`: instances share an origin; `"instance"`: an origin per instance | `"app"` |
| `diagnostics` | `true`, `false`, or `{ errors, console, early }`: report uncaught errors (default on), `console.error/warn` (off), errors before `connect()` (off; the service worker injects a small script) | `{ errors: true }` |

## Routing

| Field | | Default |
|---|---|---|
| `routing.bindable` | a host may bind the app's routes to its own URL: the service worker inserts the history script into the app's HTML documents, single-page and multi-page alike. How, and whether, the app is bound is the host's choice; see [Route binding](route-binding.md) | `false` |

Other fields under `routing` are reported as unknown. `scope`, `search` and `hash` are not manifest fields: the host sets them when it binds the app.

## Extensions

A platform built on Graft (an app store, a portal, a business suite) often needs metadata of its own in its apps' manifests: a widget's size, shortcuts, a menu entry. `extensions` holds it, by namespace, without warnings:

```json
"extensions": {
  "bizsnap": { "widget": { "w": 2, "h": 1 } },
  "com.acme.portal": { "menu": "Reports" }
}
```

A namespace is the platform's name or a reverse domain name, lowercase (`bizsnap`, `com.acme.portal`). Graft keeps the values as given (`manifest.extensions`) and does not read them; they are part of the package's content hash. The platform checks its own namespace. Other fields Graft does not know are still kept and reported as warnings.

## Checking

`host.apps.validate(source)`, `checkPackage(files)` from `@graftweb/pack` and `graft check <dir>` run the same checks as install. Each issue has a `severity`, a `path` (such as `routes.fallback`), a `code`, a `message` and usually a `hint`. Unknown fields are kept and reported as warnings.
