<!-- source: ../01-package-loading.md sha256:90ef8df44973 -->
> English translation of [01-package-loading.md](../01-package-loading.md). The Chinese version is authoritative; terms follow the [glossary](glossary.md).

# 01 · App packages, loading and the runtime origin

> Back to the [design overview](README.md)

> This chapter defines app packages and the graft.json manifest, how the runtime origin isolates apps, the iframe's sandbox / Permissions Policy / CSP / COOP / COEP configuration, the full sequence of the init loader and the service worker (SW), SPA routing, version updates and caching, multiple instances and uninstalling, browser differences, and Tauri. Communication details (channels, PortStream, methods/events) are in 02; storage backends in 03; the SDK's surface and overall performance in 04. Section 14 lists this chapter's interfaces with the others.
>
> Conclusions marked "to be measured" come from the specifications and known implementation behaviour; they must be verified with e2e tests in Chromium / Firefox / WebKit during the prototype phase before they are final.

## 1. Goals and constraints

- **A package is only data to the host**: the host needs no application server. Packages come from builds in the browser (for example with WebPod, brought in by the application itself), file uploads, URL downloads or another app's "publish" method; the host stores and forwards them as bytes.
- **An app is a complete web application with any stack**: multiple files, the root path, client-side routing, workers, WASM, dynamic import all work as usual, with no changes needed (an app runs without the SDK too, only without communication).
- **Isolation**: apps are isolated from each other and from the host; the caller's identity is guaranteed by the host (02 relies on this chapter's "one origin per appId").
- **No data on the runtime origin's server**: the runtime origin's server hosts only a few static files of Graft, and never sees package contents or app data — the host hands packages to runtime origin documents directly in the browser.
- **Self-healing**: everything on the runtime origin (SW, caches) is a disposable cache. After Safari's ITP clears it, the user clears site data, or the SW is unregistered, the next request has the host rebuild it automatically, and deep links survive.

## 2. App packages

### 2.1 Three forms

| Form | Use | Notes |
|---|---|---|
| **Distribution format .graft** | passing files around, downloads, uploads, the parameter of "publish" methods | a standard ZIP (each file stored or deflated), with graft.json at the root |
| **Directory form** | builds in the browser, development mounts | Map<path, Blob \| ArrayBuffer>, imported directly without packing or compression |
| **Canonical form (after install)** | the host's internal storage, transfer to the runtime origin | content-addressed: PackageIndex (path → hash) + blobs (hash → bytes), in the host storage's system domain sys:packages (03's ContentStore) |

**Why ZIP for distribution**: the tooling is everywhere (any language/CI can produce it, users can unpack it to inspect); each file is compressed separately and the central directory allows random access; browsers can decompress it with the native DecompressionStream("deflate-raw") (Chrome 103+ / Firefox 113+ / Safari 16.4+), without a JS inflate library. Alternatives:

- tar.gz: compressed as a whole stream, no random access, no taking a single file, and tar parsing would have to be written for the browser. Rejected.
- A custom binary container (index + concatenated blobs): fastest to parse and sliceable, but general tools cannot open it, so it is hard to debug. Not a distribution format; the idea is used for the runtime origin's small-file packs (5.2).
- The directory form only: most convenient when AI builds in the browser, but awkward to pass around as one file. Kept as one of the import paths.

**Import** (.graft or a directory) is one flow: normalize and check paths → SHA-256 of each file (SubtleCrypto) → write to the ContentStore (skipped when present: deduplication across versions and apps comes for free) → produce the PackageIndex → check and compile graft.json → write the package registry. From then on the host works only with the canonical form; the original ZIP is not kept by default, and exporting packs the canonical form again.

### 2.2 Import checks

- Paths: POSIX paths starting with /; Unicode NFC normalized; .., ., empty segments, backslashes, NUL and control characters are refused; the /__graft/ prefix is refused (reserved by the runtime origin); case-sensitive, but two paths differing only in case give a warning (they would clash when unpacked on Windows/macOS).
- Default limits (configurable by the host): ≤ 20 000 files, ≤ 256 MiB per file, ≤ 512 MiB per package, graft.json ≤ 256 KiB. ZIP bomb protection: a precheck of the sizes the central directory declares, and decompression stops once the running count exceeds a limit.
- Symbolic links, encrypted entries and multi-volume archives in the ZIP are refused.
- MIME types are decided once at import from the extension and written into the index (a built-in table + the manifest's headers override it), so the SW never guesses; unknown extensions get application/octet-stream, and every response has X-Content-Type-Options: nosniff.

### 2.3 PackageIndex (the canonical form)

~~~ts
type Hash = string;                      // SHA-256, 64 lowercase hex digits (the same as the storage layer's ContentStore keys)

interface PackageIndex {
  format: 1;
  appId: string;                         // from graft.json, confirmed by the host at install
  version: string;                       // semver
  contentHash: Hash;                     // = sha256(canonicalJSON({ format, appId, version, manifest, files }))
  manifest: GraftManifest;               // checked, defaults filled in, route rules compiled
  files: Record<string, FileEntry>;      // key: normalized path, such as "/assets/index-3f2a.js"
  createdAt: string;                     // ISO time
  provenance?: { via: "upload" | "url" | "build" | "app"; ref?: string; by?: Source }; // where it came from, for auditing; by is the Source of appendix §3. The field name avoids Source.kind to prevent confusion
  signature?: PackageSignature;          // optional, see 2.5
}

interface FileEntry {
  h: Hash;          // content hash
  s: number;        // bytes
  t: string;        // Content-Type, such as "text/javascript; charset=utf-8"
}
~~~

Size: an index of 1 000 files is about 100–130 KB of JSON (about 110 bytes per entry), parsed by the SW in < 2 ms. The contentHash is 04's InstalledApp.contentHash, used to tell whether the version on the runtime origin is the one the host expects. It covers only the contents (format, appId, version, manifest, files), not createdAt, provenance and signature: installing the same files again gives the same contentHash, so the direct-load hint (5.5) is not invalidated by a reinstall. canonicalJSON is JSON with the keys of every object sorted and no whitespace.

### 2.4 The graft.json manifest

The manifest says "how the host and the runtime origin treat this app", not what the app does. Everything but graft, id and version can be omitted (AI-friendly: a minimal manifest is 3 lines).

~~~jsonc
{
  "$schema": "https://cdn.jsdelivr.net/npm/@graftweb/protocol@0/schema/graft.v1.json",
  "graft": 1,                                   // manifest format version
  "id": "com.acme.erp.purchase-approval",       // appId: [a-z0-9.-], 3–128 characters, a reverse domain name or slug; must not contain "--" (reserved for derived appIds, see 3.2)
  "version": "1.4.0",                           // semver
  "name": "Purchase approval", "description": "…", "icon": "/icon.svg",

  "entry": "/index.html",                       // "/index.html" by default
  "routes": {
    "mode": "spa",                              // "spa" | "static"; "spa" by default when there is a /index.html
    "fallback": "/index.html",                  // spa: returned (status 200) for navigation requests that match no file
    "exclude": ["/assets/**"],                  // these paths 404 directly when they match nothing, with no fallback
    "cleanUrls": true,                          // /about -> /about.html
    "trailingSlash": "auto",                    // "auto" | "always" | "never"
    "notFound": "/404.html",
    "rewrites": [{ "source": "/docs/:rest*", "destination": "/docs/index.html" }]
  },
  "headers": [                                  // extra response headers (only allow-listed headers take effect, see 5.4)
    { "source": "/**/*.wasm", "headers": { "Content-Type": "application/wasm" } }
  ],
  "csp": { "connect-src": ["https://api.acme.com"], "img-src": ["data:", "blob:"] }, // CSP directives it asks to widen; the host intersects them

  "permissions": {                              // browser capabilities it asks for; once approved, they go into the iframe's allow / sandbox
    "browser": ["clipboard-write", "fullscreen"],   // Permissions Policy feature names
    "popups": true, "downloads": true, "forms": true, "modals": true
  },
  "storage": {                                  // semantics in 03
    "shared": [{ "name": "acme.crm/contacts", "access": "rw" }],   // names are "<namespace>/<name>" (03); access: "r" | "rw"
    "quota": "200MB"
  },
  "exports": { "methods": ["approval.submit"], "events": ["approval.changed"] }, // a static ACL declaration, intersected with the allow in code (02/04)
  "uses": { "methods": ["crm.customer.get"], "events": ["erp.order.created"] },  // what it depends on, for hints at install and activation on demand (04)
  "activation": "on-open",                      // "on-open" (default: started by mount/launch) | "on-demand" (started by the host when called, or when an event in wakeOn happens)
  "wakeOn": ["erp.order.created", "approval.submit"], // event or method names that may wake an instance that is not running/hibernated
  "preload": false,                             // the host prewarms this app when idle (only pushes the package and activates the SW, no navigation, see 11)
  "diagnostics": { "errors": true, "console": false, "early": false }, // or true/false; errors: caught by the SDK (default true); console: forward console.error/warn (default false); early: the SW injects early.js (default false, see 5.4)

  "instances": { "multiple": true },            // false: only one instance per host page; opening it again focuses it
  "isolation": "app",                           // "app" (default: instances of the same app share an origin) | "instance" (one origin per instance, see 7.2)
  "update": "prompt",                           // "reload" | "prompt" | "next-launch"
  "requires": { "graft": "^1.0.0", "crossOriginIsolated": false }, // true: needs SharedArrayBuffer; the host must be cross-origin isolated
  "extensions": { "com.acme.portal": { "menu": "Reports" } } // platform metadata, by namespace (a platform's name or reverse domain name); kept as given, not read by Graft
}
~~~

Principles:

- **Safe default for method access**: when a method an app exposes has no allow, only the host and other instances with the same appId can call it; the app can write allow: "*" explicitly in code to let any other app call it. If the manifest declares exports, they are intersected with the allow in code, and code cannot widen the manifest (02 §7.3, appendix §3).
- **The manifest is a request, not a grant**. permissions, csp, storage.shared, exports and the like are decided by the host's policy (with the user's confirmation when needed), and the result is written into the install record, the Grant; later loads look only at the Grant. If an upgrade requests more, the host must decide again.
- headers allows only allowlisted headers (Content-Type, Cache-Control, Content-Language, Link, etc.). Security-related headers (CSP, COEP, CORP, Permissions-Policy, Set-Cookie…) are always decided by Graft; the manifest cannot override them.
- Route rules are compiled at install time into a compact structure written into PackageIndex.manifest; the SW does no glob compilation.
- Path patterns (routes.exclude, the sources of rewrites and headers) compile to regular expressions. Wildcards that overlap backtrack polynomially on a long path that does not match, so a malicious package could use them to hang the install (header rules are matched against every file, on the host's thread). They are therefore bounded: each is ≤ 256 characters, with at most 2 wildcards in one segment and 3 in all, of which at most 2 cross segments (`**`, `:name*`, `:name+`); each list has ≤ 64 rules. validateManifest and importPackage (on the compiled rules) both check them, and a pattern over the limits fails with `pattern-limit`.
- Unknown fields are kept and reported as warnings (not errors), for forward compatibility and tolerance of AI-generated manifests.
- A platform built on Graft (an app store, a portal, a business suite) that needs metadata of its own in the manifest uses `extensions`: the keys are namespaces (the platform's name or a reverse domain name, lowercase), the values are kept as given in ResolvedManifest.extensions, are not reported as unknown, are not read by Graft and count in the contentHash; each platform checks its own namespace. A namespace that is not of that form is an error (`extension-name`).

### 2.5 Integrity and signatures

- **Integrity**: content addressing is integrity in itself. The ContentStore of 03 verifies hashes on put, so objects in the store are always intact; the host does not recompute them when transferring to the runtime origin; the runtime origin may spot-check when writing its cache (off by default, on for debugging). Reason: the runtime origin trusts the host, and verifying everything again only costs CPU (est. 3–10 ms for 3 MB) with no security benefit.
- **Signatures** (optional; v1 only fixes the format): the publisher signs the contentHash with Ed25519 (WebCrypto Ed25519: Chrome 137+, Firefox 129+, Safari 17+), for an "app store" or distribution across organizations. A host policy can require "only accept packages signed by certain public keys". Packages generated by AI within this host have their source recorded by the host (the provenance field) and need no signature.

## 3. Runtime origin

### 3.1 Why there must be "one origin per app"

- Without allow-same-origin in sandbox, the document is an opaque origin: it cannot register a SW or use Cache Storage / IndexedDB, and a multi-file app cannot run at all. So the iframe must have allow-same-origin, and isolation can only come from "different origins".
- When several apps share one origin (the path prefix scheme), sibling iframes can script each other directly through parent.frames[i]: read and write the DOM, take the MessagePort held by the other's SDK to impersonate it, read and write the other's caches and storage, unregister the other's SW. This directly breaks the premise that "the caller's identity is guaranteed by the host". Hence **same origin = the same security principal**, and origins and appIds correspond one to one.
- Multiple instances of the same app share an origin (sharing the SW and package cache); instances are not a security boundary (see 7.2).

### 3.2 Naming origins

~~~
Runtime origin template: https://{app}.graftrun.example/   (configured as runtime.origin in the host SDK, passed through by 04)
{app} = key = first 26 characters of base32lower( SHA-256("graft-origin-v1\0" + appId + "\0" + originSalt) )
~~~

- 26 base32 characters = 130 bits; fits a DNS label (≤ 63 characters) and contains only [a-z2-7]; the dots, capitals and @ of an appId never reach the host name.
- originSalt: a fixed random string of the host deployment (empty by default). When a public runtime origin is shared by several host deployments, apps of the same name land on different origins. Storage partitioning already separates hosts; the salt makes host names impossible to derive from appIds, and avoids collisions between deployments where storage is not partitioned (such as tab mode).
- The origin does not depend on the version: an upgrade keeps the origin (preserving the little in-origin state an app may use, and browser permissions already granted).
- Derived appIds: AI drafts/previews use the derived appId "<appId>--draft-<n>" (n a decimal sequence number; ordinary appIds may not contain "--", so a derived id never collides with any released appId and still satisfies the character rules of 2.4). A derived id lands on its own origin and does not pollute the released version's SW and caches; it does not inherit the released version's Grant (the host decides the draft's Grant separately, usually narrower); wildcards in allowlists (such as "com.acme.*") do not implicitly match derived ids, so for a draft to call a method it must be listed explicitly or granted by the draft's Grant (the same holds for name/allow matching in 02).
- With isolation: "instance", the key's input gets the instance's stable id appended (see 7.2).

### 3.3 Runtime origins and sites

| Scheme | Isolation | Operations | Verdict |
|---|---|---|---|
| A. A separate site + one subdomain per app, **not on the PSL** | A different site from the host: apps cannot reach cookies or storage of the host's domain, and do not cause the host's SameSite cookies to be sent with the app's requests. Between apps, same-site cross-origin: DOM, storage and SW are isolated by the same-origin policy | Wildcard DNS + wildcard certificate | **Default** (both the public runtime origin and self-hosting) |
| B. Same as A, with the runtime origin on the PSL | On top of A: each app is its own site, cookies are invisible to each other, and site isolation gives each app its own renderer process | Plus a PSL submission (weeks) | An optional future hardening |
| C. A subdomain of the host (*.apps.erp.example, same site as the host) | App and host are same-site: the host's SameSite=Lax/Strict cookies are sent with the app's requests to the host backend — the app can call the host backend's API as the user; the app can read cookies with Domain=erp.example | Same as A | Not allowed by default. Usable only when the host backend does not use cookie authentication (or uses only host-only cookies and the API checks Origin); the benefit is that it is not a third-party context and is not affected by "block third-party cookies/storage" (see 9.1) |
| D. A single origin + path prefixes | No isolation (3.1) | Simplest | Rejected; kept only for a development mode where "all apps are trusted" |

**Why the default without the PSL is enough**: the runtime origin itself stores no app data (data lives on the host side, see 03), only rebuildable package caches; it is a different site from the host, so it cannot affect the host's domain. DOM, storage and identity isolation between apps comes from "different origins" and does not depend on the PSL. Known risks of staying off the PSL (6.4):

- **Same-site cookie channel**: app A can write a cookie with Domain=<runtime origin> that app B can read (Chrome still allows third-party cookies by default), so two colluding apps have a covert channel around the host's allowlists. A single malicious app gains nothing from it; the runtime origin's server sets no cookies.
- **Shared renderer processes**: same-site apps may be put into the same renderer process by the browser (saves memory, but weakens process isolation against Spectre-style side channels). Every response carries Origin-Agent-Cluster: ?1, and high-resolution timers (SharedArrayBuffer) are available only under cross-origin isolation, see 6.4.

Deployments that need stronger isolation can switch to B: apart from the PSL submission on the operations side, nothing changes in Graft.

**Public runtime origin**: the Graft project provides a public runtime origin (such as graftrun.dev) that any host can use, the same way WebPod's public preview domain webpodsandbox.top works. Third-party iframes have their SW and storage partitioned by top-level site, so one host can touch nothing in another host's partition; the runtime origin's server cannot see packages or data either. But the runtime origin's code (init.js, sw.js) determines the app's execution environment: a tampered init.js could steal the packages it handles and the data the app sees. The public runtime origin is published immutably per version, with reproducible builds; enterprise deployments are advised to self-host the same static files (3.5).

### 3.4 Paths on the runtime origin

| Path | Content | Provided by |
|---|---|---|
| /__graft/init | The loader page (HTML, about 1 KB) | The runtime origin's server |
| /__graft/init-<ver>.js | The loader script (about 8–12 KB min), immutable file name, long-lived cache | The runtime origin's server |
| /__graft/sw.js | The Service Worker (about 10–15 KB min), Cache-Control: no-cache | The runtime origin's server |
| /__graft/runtime.json | { "hosts": ["https://erp.example"] }: the allowed host origins ("*" = any; "https://*.example.com" = every subdomain of the domain, at any depth, not example.com itself, with the same scheme and port: written and meant as in CSP frame-ancestors) | The runtime origin's server |
| /__graft/sdk/app.js | The ESM build of @graftweb/app (for apps without a build step to import directly) | The runtime origin's server, long-lived cache per version directory |
| /__graft/early.js | The early error capture script (diagnostics.early) | The runtime origin's server |
| /__graft/context.js | The early theme and language: reads the context in the frame name and sets <html> (04 §SDK.4.1); with autoHeight, reports the document's height (04 §SDK.3.2) | The runtime origin's server |
| /__graft/env.json | A virtual resource: hostOrigins, appId, version, contentHash, runtimeVersion | Generated by the SW (used by the app SDK to check welcome, 02) |
| Any other path | The app's files | The SW (from the package cache); without the SW, the server's catch-all returns the loader page |

**The catch-all returning the loader page is the basis of self-healing and "direct load"**: the host can always point the iframe straight at https://<key>.run/<route>. When the SW and cache are ready, the page comes out directly; when the SW or cache has been cleared (ITP, the user clearing data, the app unregistering its own SW, Shift+reload bypassing the SW), the request falls through to the server and gets the loader page; the loader handshakes with the host, fills the cache, registers the SW, then location.reload() — the original URL (pathname+search+hash) is unchanged and deep links survive. Before reloading, the loader first asks the SW whether it can read the index it has just written (the SW's answer to the current message); when it cannot, the loader deletes both caches, writes everything again and asks once more, and if it still cannot, reports E_RUNTIME_UNSUPPORTED (cache-unreadable) instead of reloading again and again. This is for WebKit: after a SW registration is unregistered and its last client has gone, caches that existed before (graft-v1-meta / graft-v1-blobs) can never again be reached by a newly registered SW in that browser profile — whatever is written, the SW cannot read it, and reloading the host or opening a new tab changes nothing; caches created after deleting them work normally. Measured in Playwright WebKit (Linux); on real Safari 27.3 the case of only the SW unregistered, caches kept, self-heals as well (13.1).

### 3.5 Configuring the runtime origin's server

Plain static hosting is enough (Cloudflare Pages / Netlify / Nginx / S3+CDN):

- Wildcard DNS and a wildcard certificate *.graftrun.example.
- All responses: Cross-Origin-Resource-Policy: cross-origin; Origin-Agent-Cluster: ?1; X-Content-Type-Options: nosniff; Referrer-Policy: no-referrer; no cookies at all.
- The loader page (/__graft/init and the catch-all): Content-Security-Policy: default-src 'none'; script-src 'self'; connect-src 'self'; frame-ancestors <hosts of runtime.json>; Cross-Origin-Embedder-Policy: require-corp (the loader loads only same-origin resources, so with COEP both COI and non-COI hosts can embed it); Cache-Control: no-cache, no-transform (no-transform keeps CDNs from rewriting the loader page: Cloudflare does not inject Web Analytics and similar scripts into such responses, scripts that the loader page's CSP would reject anyway).
- /__graft/sw.js: Service-Worker-Allowed: / (so that a script outside the root directory can register the root scope). Where the hosting platform cannot set response headers, put it at /graft-sw.js instead (reserving one more root path name).
- Fallback (catch-all): any path without a matching file returns the loader page (200). Cloudflare Pages and Workers static assets use index.html at the site root (both return it for unmatched paths); Netlify uses a rewrite in netlify.toml (existing files take precedence); do not write a /* rewrite in _redirects on Cloudflare Pages — Pages applies redirects before looking for files, and would hide every file.
- The Graft build produces this whole directory (including _headers, index.html, netlify.toml and an nginx.conf example), and every deployment's response headers come from the same table, packages/runtime/deploy/headers.mjs; the dev server plugin provides a local runtime origin (9.3).
- A release's site also carries the previous release's own hashed files (init-<hash>.js and sdk/chunks/*, previous in site.json; packages/runtime/previous.json pins its version and integrity): during a deployment and after it, the files that old loader pages and old app SDKs ask for still exist on the new version. Each version on Cloudflare Workers serves only its own static assets, so without this they would get 404.
- The public runtime origin graftrun.top is deployed on Cloudflare Workers: static assets + a tiny Worker (mapping the catch-all and setting response headers, packages/runtime/deploy/cloudflare), with a proxied wildcard DNS record and a *.graftrun.top route.

frame-ancestors is sent twice: by the static server on the loader page, and by the SW on every app HTML response (taken from env.hostOrigins).

## 4. iframe configuration

The iframe the host SDK creates (defaults; the Grant adds or removes):

~~~html
<iframe
  src="https://<key>.graftrun.example/<route>"       <!-- direct load; or /__graft/init?to=<route>, see 5.5 -->
  sandbox="allow-scripts allow-same-origin allow-forms allow-modals allow-popups allow-downloads"
  allow="clipboard-write; fullscreen"                <!-- = permissions.browser approved by the Grant ∩ host policy -->
  referrerpolicy="no-referrer"
  name="graft:<instanceId>"
></iframe>
~~~

- **sandbox**: a cross-origin frame with allow-scripts + allow-same-origin cannot remove its own sandbox the way a same-origin frame can, so it is safe. The sandbox is still useful: it forbids allow-top-navigation* (the app cannot navigate the host page away); a frame with sandbox flags cannot navigate sibling frames (preventing app A from navigating app B's iframe to a phishing page); forms/modals/popups/downloads are added or removed by the Grant. allow-popups-to-escape-sandbox is optional (so that external links the app opens are normal pages).
- **Do not use credentialless iframes**: their storage is ephemeral (destroyed with the top-level document), so the SW and package cache cannot persist.
- **App pages in popup windows do not work**: a new window is a top-level context of the runtime origin, in a different storage partition, with no SW and no package cache, and only gets the loader's "open it from its host" notice. The SDK provides host.openWindow(path), with which the host opens another host page in a new tab to carry it (04).
- **allow (Permissions Policy)**: only features approved by the Grant are delegated; for strong permissions such as camera and microphone the browser still prompts the user, and the prompt shows the host's origin. When the host is COI and requires.crossOriginIsolated is set, cross-origin-isolated is added.
- **Document CSP**: written by the SW into every HTML response (5.4). On Chromium the iframe also carries the csp attribute, as a hard constraint the app cannot tamper with (6.3, `policy.enforceCsp`, on by default).
- name is only for identification while debugging; identity binding does not depend on name.

## 5. Loading flow

### 5.1 Roles

- **Host SDK (@graftweb/host)**: the package registry, Grants, the sending side of package transfer, the instanceId→appId binding, iframe management.
- **Loader (/__graft/init)**: a one-off page inside the runtime origin: registers the SW, handshakes with the host (role:"loader"), receives missing blobs and writes them into the cache, switches the current version, then navigates or reloads.
- **SW (/__graft/sw.js)**: answers all of the app's same-origin requests from the package cache according to "the version bound to that client", implementing routing and the header policy.
- **App page**: an ordinary web application; when using @graftweb/app it handshakes by itself (role:"app", 02).

### 5.2 Storage layout inside the runtime origin (one per partition, per app origin)

| Storage | Name / key | Content |
|---|---|---|
| Cache Storage graft-v1-blobs | /__graft/blob/<hash> | Files ≥ 64 KiB: content-addressed individually, deduplicated across versions |
| Cache Storage graft-v1-blobs | /__graft/pack/<contentHash>/<n> | Small files < 64 KiB concatenated per version into packs (each ≤ 8 MiB), written with one cache.put; the index records (pack, offset, size) |
| Cache Storage graft-v1-meta | /__graft/meta/current | The current version: { contentHash } |
| Cache Storage graft-v1-meta | /__graft/meta/pkg/<contentHash> | The run index of each kept version (a trimmed PackageIndex + pack locations + the header policy derived from the Grant + env) |
| Cache Storage graft-v1-meta | /__graft/meta/pending/<contentHash> | A version the loader is writing, with its file hashes; kept by collection (valid for 2 minutes), to avoid racing concurrent writes |
| IndexedDB graft-v1 | clients table | clientId → contentHash bindings (survive SW restarts, see 8.2) |

- **Cache Storage rather than IndexedDB for bytes**: in the SW, cache.match() directly yields a streamable Response whose body never enters the JS heap; wrapping it with new Response(cached.body, { headers }) costs almost nothing.
- **Packing small files**: the fixed cost of each cache.put is about 0.8 ms on Chromium and Firefox (measured in 13.1: writing 300 files of 1 KB takes about 240 ms sequentially, about 75–90 ms in parallel, and 2–5 ms concatenated into one pack). With small files in packs, the SW serves them with (await cached.blob()).slice(offset, offset + size); the pack's Blob handle is cached by key in the SW's memory, and slice does not read the whole thing. Large files are stored individually for deduplication across versions. Not deduplicating small files across versions costs little: in a typical package small files total a few hundred KB.
- **Collection**: the SW collects only after the loader has switched versions (not on activate: activate may happen while the loader is in the middle of writing). A version bound to a client is collected only after that client is gone; a client just bound by a navigation does not show up in clients.matchAll before its document runs, so new bindings get a 60-second grace period.
- All of this lives in the app's own origin, and app code can read and write it (see 6.3).

### 5.3 Cold start sequence (no SW, no cache)

~~~mermaid
sequenceDiagram
  participant H as Host page (@graftweb/host)
  participant F as iframe document (loader page)
  participant S as SW (/__graft/sw.js)
  participant N as Runtime origin server
  H->>H: host.mount(appId, el, {route}): look up registry/Grant, allocate instanceId, compute the runtime origin (state loading)
  H->>F: create the iframe, src=<origin>/<path>
  F->>N: GET /<path> (no SW) → the catch-all returns the loader page, which loads init-<ver>.js
  par in parallel
    F->>N: register("/__graft/sw.js",{scope:"/"}) and install
  and
    F->>N: GET /__graft/runtime.json
  end
  F->>H: parent.postMessage(hello(role:"loader", v:[1,1], sdk, caps), "*") (fields as in 02 §3.1)
  H->>H: check e.source===that iframe.contentWindow && e.origin===that instance's runtime origin
  H->>F: e.source.postMessage(welcome, {targetOrigin:e.origin, transfer:[port]}) (02 Channel)
  F->>F: check and accept welcome only once runtime.json has arrived: e.source===parent && e.origin∈runtime.json.hosts (a welcome arriving first is held, not handled first)
  F->>H: graft.boot.begin {runtime, op:"load", sw:"installing", have:[]}
  H-->>F: BootPlan {appId, version, contentHash, entry, routes, headers, files, policy(CSP/COEP/CORP), env}
  F->>F: compare with the cache and compute what is missing: large files by hash, small files by pack
  F->>H: graft.boot.blobs [hash…] (≤128 per batch, ≤16 MiB; only files of this package)
  H-->>F: Blob[] (structured-cloned Blob handles; the bytes pass through neither side's JS heap)
  F->>F: large files: cache.put(new Response(blob)); small files: concatenated into packs (≤8 MiB), then put
  F->>F: write meta/pkg/<hash>, atomically replace meta/current
  S-->>S: install→skipWaiting; activate→clients.claim
  F->>F: await navigator.serviceWorker.ready
  F->>S: postMessage {type:"current", contentHash} (refreshes the SW's in-memory index)
  F->>H: graft.boot.ready {contentHash}
  F->>F: location.reload() (same URL, answered by the SW this time; state → booting)
  Note over F,S: navigation request → the SW binds resultingClientId to current → returns the app document by the route rules
  Note over F,H: the app document says hello(role:"app") again with @graftweb/app and sets up a new Channel; after connect()+ready() the state → ready; the host takes the iframe's load event as the old Channel closing
~~~

Key points:

- **The handshake is initiated by the document** (as in 02): the host sends the port only after receiving hello, and with an exact targetOrigin, so that an iframe navigating mid-way does not hand the port to another document.
- **SW registration runs in parallel with the handshake and the transfer**: the critical path of a cold start is max(SW ready, package written).
- **Version switches are atomic**: all blobs/packs are written first, then the run index, and meta/current is replaced last. A failure midway (tab closed, quota exceeded) leaves no "half version"; blobs already written are reused next time.
- The loader's explicit entry /__graft/init?to=<route> (used when the host decides the package must be pushed first, see 5.5) ends with location.replace(to), so the loader does not stay in the iframe's history; in the catch-all case it reloads the original URL.

### 5.4 Request handling in the SW

The SW handles only GET/HEAD of its own origin; for cross-origin requests it does not call respondWith and leaves them to the browser (subject to the document's CSP).

~~~
fetch(event):
  not this origin                         → not intercepted
  /__graft/env.json                       → generated from the env of the version bound to that client
  other paths under /__graft/             → not intercepted (init, sw.js, runtime.json, sdk, early.js go to the network/HTTP cache)
  not GET/HEAD                            → 405 (apps have no backend; v2 may add a "virtual API", see 11)
  ver = version selection:
     navigation requests or worker scripts (with resultingClientId) → current, and record resultingClientId → current
     others: clients[event.clientId] ?? current
  idx = run index(ver) (in memory; after the SW was reclaimed, read lazily from meta, about 1–3 ms)
  no idx                                  → navigation: fetch the loader page from the server (self-healing); subresources: 503
  route resolution (in order):
   1. exact hit files[path]
   2. cleanUrls: path + ".html"; ending in / → path + "index.html"
   3. trailingSlash: 301 per the configuration when the directory has an index.html
   4. rewrites (first match)
   5. navigation request and routes.mode==="spa" and not in exclude → fallback, status 200
   6. the notFound file (status 404) or a plain-text 404
  response = new Response(body, { status, headers: header policy(entry, idx) })
  Range → sliced by hand, returning 206 with Content-Range (cache.match does not handle Range; Safari media elements require 206)
  HEAD  → the same headers, no body
~~~

**Header policy** (written by the SW; the manifest cannot override it):

- All responses: Content-Type (t in the index), Content-Length, ETag: "<hash>", Cache-Control: no-cache, X-Content-Type-Options: nosniff, Origin-Agent-Cluster: ?1; when the host is COI, Cross-Origin-Resource-Policy: cross-origin.
- HTML documents additionally: Content-Security-Policy = the host baseline ∩ the relaxations approved by the Grant, with frame-ancestors <hostOrigins>, base-uri 'self' and form-action 'self' enforced; when the host is COI, Cross-Origin-Embedder-Policy (9.4); Permissions-Policy matching the iframe's allow.
- Allowlisted headers from the manifest's headers are appended after these.

**Early error capture** (diagnostics.early, false by default): the SW inserts <script src="/__graft/early.js"></script> at the start of <head> in HTML responses. It is a same-origin external script, so a CSP with script-src 'self' lets it through without a hash; only when the app's policy accepts nonces only, or uses 'strict-dynamic' ('self' is ignored), is extra handling needed — then the SW adds to the inserted tag the nonce from that document's CSP (the SW can read the CSP it writes itself when generating the HTML response), and when that is impossible it skips the injection and says so in the diagnostics. early.js buffers error / unhandledrejection / resource load failures / console.error before connect, and sends them to the host as window-level messages postMessage({graft:"diag",...}, hostOrigin) (02 §3.1: the only window-level messages are hello and diag; the host accepts diag only from a known instance's window + origin, as diagnostics only, without setting up a Channel); after the app SDK connects, it takes over and sends what was buffered. diagnostics.errors / console are captured by the app SDK after connect (04 §SDK.7.5), without rewriting HTML. early is off by default; apart from context.js below and the history.js of 07 there is no general HTML-rewriting fallback (and v1 does no importMap injection either).

**Early theme and language** (always on): the SW inserts <script src="/__graft/context.js"></script> at the start of <head> in every HTML response, before history.js and early.js, and the loader page /__graft/init refers to it as well. It reads the context the host wrote in the frame name (only theme.mode, and a locale of BCP 47 shape and at most 35 characters, 04 §SDK.4.1) and, before the first paint, sets data-graft-theme and data-graft-locale on <html> and the color scheme, as a :where(:root){color-scheme:…} rule of no specificity (the app's own color-scheme still wins); after connect and on every context event the app SDK calls globalThis.__graftContext.apply(context) to keep it in step. It is inserted in the same rewrite as early and history, with the same CSP rules, but for one thing: when it is the only script to insert and the document's CSP would need a nonce for it, it is **not inserted** (no nonce of its own, and the response does not become no-store). Apps whose policy only accepts nonces or uses 'strict-dynamic' therefore get no early theme; the SDK supplies it after connect. The ETag gets a -c suffix, so a cached copy without it is not reused. When the ctx of the frame name has "size":true (MountOptions.autoHeight), context.js also watches the height of <html> with a ResizeObserver and sends it to the parent as a window-level message {graft:"size", height} when it changes (04 §SDK.3.2).

Implementation: early.js is about 1.3 KB, buffers at most 200 entries and merges them into one diag message every 200 ms; the target origin is location.ancestorOrigins[0] (which must be among the hostOrigins of env.json) or the only hostOrigin; it stops after 30 seconds, or when the app SDK calls globalThis.__graftEarly.stop() (which returns the entries not yet sent). When rewriting HTML, the SW reads bytes rather than Blob.text(): WebKit's worker scripts cannot read slices of Blobs from the Cache (NotFoundError), while returning them as response bodies works fine.

**SW lifecycle**: sw.js is Graft runtime code, independent of the app's version; it calls skipWaiting on install, and on activate calls clients.claim and migrates or discards caches of old formats (cache names carry the format version, graft-v1-*; caches can be rebuilt, so discarding is fine). navigationPreload is disabled (the network is never needed). The browser checks sw.js for updates on navigation (at most every 24 hours), so runtime upgrades take effect naturally.

### 5.5 Warm start and "direct load"

The host records "the contentHash already delivered to a runtime origin within this partition" (stored in the host's origin; only a hint for optimization, never relied on for correctness).

- **Hint matches (common)**: the iframe goes straight to src=<origin>/<route>. SW and cache ready → the page comes out directly, with no handshake; when the SW has been reclaimed, waking it takes about 20–100 ms.
- **Hint mismatched or unknown** (including switching versions with reload({ version })): the iframe goes to src=<origin>/__graft/init?to=<route>: the loader handshakes, have/want transfers only what is missing, then replaces to route.
- **Hint matches but reality differs** (cache cleared → the catch-all loader self-heals; another tab upgraded current → the app page may be another version): apps using the app SDK carry the contentHash (from env.json) in hello, and when the host finds it differs from what it expects, it pushes the difference through init?to= and reloads that instance. Apps that do not use the SDK give no such report, so the host loads them directly only when the hint matches, and always goes through init on the first load after an upgrade.

Extra cost of a warm start: direct load about 0–100 ms (only waking the SW); through init about 1 RTT (loader page 304) + two postMessage round trips (< 5 ms) + one navigation through the SW.

### 5.6 Transfer and flow control

- Between the loader and the host, the Channel of 02 is reused (role:"loader"). Files come back in batches as Blobs (graft.boot.blobs, ≤ 128 per batch, ≤ 16 MiB): structured-cloning a Blob across documents passes a handle, so an OPFS-backed File in the host's storage is never read into either side's JS heap, and cache.put(new Response(blob)) is streamed to disk by the browser directly. The loader's memory use is therefore independent of the package size. PortStream is used where chunk-by-chunk pushing is needed (lazy resources in v2).
- A chunked stream of a large file is wired directly into a ReadableStream handed to cache.put(key, new Response(stream)); the loader's memory is about "credit window × chunk" (4 MiB by default), independent of the package size.
- Sending order: entry HTML → JS/CSS → the rest → media. v2 may keep pushing large media in the background after ready (lazy resources).
- Neither transfer nor cache is compressed: an in-memory copy on the same machine is much faster than compression; a response synthesized by the SW cannot rely on Content-Encoding for the browser to decode it, so compressed storage would mean a DecompressionStream in the SW on every request, which is not worth it.

### 5.7 Failures and degradation

The loader reports structured errors to the host; the host SDK raises them as the instance's error event and shows a host-styled error layer over the iframe (the loader page itself shows no UI, to avoid inconsistent styles and forgery):

Error codes are in appendix §4 (GraftError, with detail.reason giving the finer reason):

| code (detail.reason) | Cause | Handling |
|---|---|---|
| E_RUNTIME_UNSUPPORTED (sw-unavailable / storage-blocked / private-mode / cache-unreadable) | The browser lacks support, third-party storage is blocked, private mode (9.1); the SW still cannot read the package after the cache was rebuilt (3.4) | The host shows a notice; optionally tab mode (10.4); no HTML-rewriting fallback |
| E_STORAGE_QUOTA (runtime-cache) | Not enough quota in the runtime origin's partition | First GC old versions without clients and retry once; if it still fails, report it |
| E_RUNTIME_UNREACHABLE (host-rejected) | The host origin is not in runtime.json | Report it, pointing at the runtime origin's deployment configuration |
| E_PROTOCOL_VERSION (runtime-incompatible) | requires.graft does not match the runtime origin's runtime version | The host switches to another runtime version directory (the runtime origin can host one directory per major version) |
| E_RUNTIME_UNREACHABLE (timeout) | No hello within 10 s (runtime origin unreachable, refused by frame-ancestors) | Report it; can be retried |

## 6. Isolation and security analysis

### 6.1 Identity

- Identity = "the iframe window the host created" + "that app's runtime origin". The host determines instanceId→appId at mount (from its own registry), the runtime origin is derived from the appId, and identity fields in messages are never trusted (as in 02).
- After an app navigates away from the runtime origin (if the Grant allows opening external links inside the iframe), the new document's origin does not match, and the host sends it no port.

### 6.2 What an app can and cannot do

- Can: do anything within its own origin, including reading and writing its own package cache, unregistering its own SW, and using localStorage / IndexedDB. These affect only itself (and other instances of the same app).
- Cannot: access the host's DOM, storage or cookies (cross-site); access other apps' documents or storage (cross-origin; also cross-site when on the PSL); navigate the host's top level or sibling iframes (sandbox); impersonate other apps (the host binds by window + origin).
- An app's real data lives on the host side (03), and the app can only get the parts the Grant allows, through the Channel.

### 6.3 CSP is defence in depth, not a boundary

The CSP the SW adds to app documents (for example connect-src limiting outbound connections) stops most unintentional or simple exfiltration. But the app is same-origin with the SW and the package cache: a malicious app can rewrite the run index in graft-v1-meta (relaxing the CSP of the next load), or unregister the SW. This can only hurt its own origin, but it means the network allowlist in the manifest is only best-effort in general-purpose browsers. Therefore:

- Graft forbids outbound connections by default (baseline connect-src 'self', relaxed only for origins approved by the Grant). On Chromium, the host also writes the app's fetch directives (default-src, connect-src, script-src, etc., i.e. the document CSP after the Grant minus base-uri, form-action and frame-ancestors) into the iframe's csp attribute (CSP Embedded Enforcement, `policy.enforceCsp`, true by default). The browser loads a document in that frame only if the document's own CSP is at least as strict (subsumes it): the CSP the SW writes for app documents is the same, and the loader page's CSP (default-src 'none') is stricter, so the runtime origin needs no Allow-CSP-From and no change; a document whose CSP the app relaxed by rewriting the run index is refused — the app cannot tamper with it. base-uri and form-action are not covered by the default-src fallback, and the loader page's CSP does not have them, so putting them into the requirement would make the loader page fail; hence they are not required (the SW still writes them). The e2e suite has a contrasting case: when off, an app that relaxed its CSP can connect out; when on, Chromium refuses to load the relaxed document.
- A self-built runtime origin whose loader page or other documents have a CSP looser than Graft's will be refused on Chromium; make its CSP at least as strict, or set `enforceCsp: false`.
- Firefox / Safari lack this mechanism and ignore the csp attribute; there it is only defence in depth.
- No CSP can stop the frame itself from navigating (or an allowed popup) to a URL carrying data: the navigation target can answer Allow-CSP-From itself. So the hard constraint limits requests within the document, not navigations.
- The fundamental control over exfiltration is on the data side: the host hands an app only the data its Grant allows.

### 6.4 Risk list

| Risk | Impact | Mitigation |
|---|---|---|
| Runtime origin not on the PSL (default): same-site cookie covert channel | Two colluding apps exchange data around the allowlists; a single app gains nothing from it | Known risk, documented; the runtime origin's server sets no cookies; switch to scheme B of 3.3 (on the PSL) when needed |
| Runtime origin same-site with the host (scheme C) | Apps call the host backend with the user's cookies | Forbidden by default; allowed only when the host backend has no cookie authentication |
| Code of the public runtime origin tampered with | init.js / sw.js steal packages and data the app sees | Enterprises self-host; the public runtime origin is published immutably per version, with reproducible CI builds |
| Instances of the same app scripting each other | Instance A can call instance B's SDK | The same principal, not considered a vulnerability; isolation:"instance" when needed |
| Spectre-style side channels | In the default deployment, same-site apps may share a process and could in theory read each other's memory | Known risk, documented; Origin-Agent-Cluster leads browsers to separate agent clusters by origin; high-resolution timers (SAB) are available only under cross-origin isolation; switch to scheme B (a separate site and process per app) when needed |
| Clickjacking / other sites embedding the runtime origin | — | frame-ancestors restricted to hosts; other sites are in different partitions and see no packages |

## 7. Multiple instances

### 7.1 Default (isolation: "app")

- Multiple instances of the same app share the runtime origin: sharing the SW, the package cache (stored once), in-origin storage and BroadcastChannel. Each instance has its own iframe, instanceId and Channel.
- Instances can run different versions (the SW binds versions per client, 8.2), but by default the host keeps instances of the same app within one host page on the same version (handling them together on upgrade).
- With instances.multiple: false, mount/launch returns the same AppInstance for an existing instance (the host can move it into a new container with moveTo), or reports E_SINGLE_INSTANCE when the host policy demands it.

### 7.2 isolation: "instance"

The origin key gets the instance's stable id appended (such as a "document ID"), so every instance has its own origin, invisible to the others; suitable for "one app opening several sets of mutually untrusted tenant data". The cost: every instance has its own package cache and SW, possibly its own process, and cold starts happen more often. Not used by default.

### 7.3 Hibernation and reclamation (04 §SDK.8.4)

Every live iframe has the overhead of a renderer process (12). hibernate() of 04 (and the LRU of maxLiveInstances) removes the iframe and keeps the AppInstance record and the last route; resume() rebuilds it by direct load at the last route (5.5, usually a warm start). The last route is reported by @graftweb/app when history changes (instance.on("navigate")); apps not using the SDK return to their entry. Before removal, the host sends a targeted, awaitable, non-cancelable graft.lifecycle.suspend (02; the app cannot veto hibernation, only save its state within the time limit; the app SDK wraps it as app.onSuspend, with a 3 s limit), and after resuming it sends graft.lifecycle.resume (app.onResume).

## 8. Versions, updates and caching

### 8.1 The host is the single source of truth

- The host-side package registry: appId → installed versions, current version, Grant. Install, upgrade, rollback and uninstall change only the registry; the runtime origin's caches are its projection.
- When a new version arrives (published by AI, imported by the user), running instances are handled per manifest.update or the host policy:
  - reload: the host sends the app's instances the awaitable, cancelable event graft.lifecycle.update (02); unless cancelled, it calls instance.reload({ version }) one by one, through init?to=<current route>, with have/want transferring only the changed files.
  - prompt: the host UI prompts the user.
  - next-launch: running instances are left alone; the next mount uses the new version.
- **Incremental updates** are a direct benefit of content addressing: a small change in a typical Vite build changes only the entry HTML, one or two hashed chunks and the manifest, so the transfer drops from the whole package to a few dozen KB (small-file packs are rebuilt per version, but their total is small to begin with).

### 8.2 Multiple versions side by side

Several host tabs in the same browser share the same runtime origin partition, and so share the SW and current. If tab 1 upgrades the app to v2 and a v1 instance still running in tab 2 then lazily loads an old chunk, it must still get v1's file.

- The SW maintains clientId → contentHash: navigation requests and worker script requests take FetchEvent.resultingClientId and bind it to the current of that moment; after that, the client's subresources find their version by event.clientId. Bindings are persisted to IndexedDB (surviving SW restarts), with a copy cached in memory.
- An old version's run index and blobs are kept until no client uses them: GC takes the set of live clients with clients.matchAll({ includeUncontrolled: true }), deletes records bound to clients that no longer exist, then deletes versions with no bindings that are not current, and finally deletes blobs/packs not referenced by any kept version. GC runs after the loader switches versions and on SW activate.
- When resultingClientId is empty (unsupported, or a special request) or the client is not registered, current is used. Support for resultingClientId and worker clients in the three engines must be measured; on engines without it, this degrades to "lazy loads of an old instance may get the new version", and the host can broadcast graft:app-updated through a BroadcastChannel (of the host origin) so that other tabs reload old instances soon, per policy.
- Navigations always bind current: one full-page navigation upgrades an old instance naturally.
- v1 does not support "pinning several versions of the same app at once" (for example two instances deliberately running different versions for long); drafts/previews that need to run in parallel use derived appIds (3.2), on their own origins.

### 8.3 Uninstall and cleanup

- Uninstalling an app: the host deletes it from the registry, and the package store calls ContentStore.delete (03) on blobs no longer referenced by any installed version.
- On the runtime origin's side: the host cannot delete the runtime origin's caches across origins, so it creates a hidden iframe loading /__graft/init?op=purge; after the handshake the loader deletes the graft-v1-* caches, deletes each of indexedDB.databases(), clears localStorage/sessionStorage, empties the OPFS root directory, unregisters the SW, and reports completion. When the app was never loaded in this partition, this is a no-op.
- Only the current partition (the current top-level site) can be cleaned; partitions of other embedding sites have nothing to do with this host anyway.

## 9. Browser differences

### 9.1 Storage partitioning and third-party contexts

Within the host page, the runtime origin is a third-party context. All three engines partition its SW, Cache Storage and IndexedDB by top-level site (Chromium 115+ storage partitioning, Firefox dFPI, Safari's long-standing partitioning), which is exactly the security basis of "a public runtime origin usable by any host" (WebPod's public preview domain relies on the same mechanism). Measurements in 13.1.

| Situation | Impact | Response |
|---|---|---|
| Safari ITP: script-writable storage cleared after a period without user interaction | Package cache lost | Nothing to do: the catch-all self-heals, and the next load is a cold start |
| Safari's quota in third-party contexts is 1/10 of first-party (measured on Safari 27.3, 13.1) | Writing a large package may hit E_STORAGE_QUOTA | GC old versions promptly; large media through v2 lazy resources; report with a notice |
| Chromium "block third-party cookies" or incognito mode | Blocks only cookies; partitioned storage and SW work as usual | Nothing to do |
| Firefox blocking all third-party cookies (cookieBehavior=1) | Storage and SW registration in third-party contexts throw SecurityError | The loader reports E_RUNTIME_UNSUPPORTED (storage-blocked); the host pre-checks with host.checkRuntime() and offers tab mode (10.4) to apps policy.tabMode allows |
| Firefox private windows | Firefox 132 has no SW; Firefox 162 has | Without a SW it reports sw-unavailable; tab mode has none either, so the only option is to ask the user to switch to a normal window |
| Firefox strict mode | Works | Nothing to do |
| Safari "Block all cookies" | Even the host page's own (first-party) storage is refused: localStorage and navigator.storage throw SecurityError, and createHost fails. In a runtime origin iframe the first load (registering the SW, writing the caches) still succeeds, but after the SW is unregistered the loader reports storage-blocked on reload | Graft cannot run, and a new tab does not help; createHost reports E_RUNTIME_UNSUPPORTED (storage-blocked, detail.where "host"), and the host asks the user to turn the setting off (Safari Settings → Privacy) |
| Brave, etc. | Third-party storage further restricted (to be measured) | Same as Firefox cookieBehavior=1 |

User guide: docs/guide/runtime-unsupported.md.

### 9.2 Service Worker details

- Range: handled by the SW itself (5.4); Safari media elements require 206 and a correct Content-Range from SW responses.
- Idle reclamation: Chromium terminates after about 30 s idle; the in-memory index and client bindings are reloaded lazily from Cache/IDB on wake-up.
- Same-origin child iframes within an app are also controlled by the SW; the app's Dedicated/Shared Worker scripts and their subrequests also go through the SW; module workers, importScripts and WASM (streaming compilation works as long as the type is application/wasm) work normally.
- An app's own SW: only same-origin scripts can be registered, and same-origin script requests bypass the existing SW on registration/update and can only come from the Graft server, so v1 does not support apps bringing their own SW (PWA-style apps need adapting). v2 may consider importScripts of an "app SW extension" script from the package inside the Graft SW.

### 9.3 Development environment

- Chromium, Firefox and Safari (measured on 27.3) resolve any *.localhost to the loopback address, so http://<key>.localhost:5174 can serve as a local runtime origin (*.localhost is a secure context, so SW works). For browsers that do not resolve *.localhost (older Safari): for development, add entries to /etc/hosts, or use a domain with a wildcard to 127.0.0.1 plus local HTTPS.
- The dev server plugin (Vite, 04) provides a local runtime origin: a single port, with the key told apart by the Host header, and static files and fallback rules identical to production.

### 9.4 COOP/COEP and cross-origin isolation

Graft does not require the host to be cross-origin isolated, nor does it depend on WebPod. But an application using Graft may bring components needing SharedArrayBuffer into some pages (for example WebPod, to build apps in the browser), and those pages must then be cross-origin isolated (COOP: same-origin + COEP). A cross-origin isolated page can only embed frames that carry COEP and are embeddable (CORP: cross-origin), so when the host page's crossOriginIsolated is true:

- all responses of the runtime origin (including app responses synthesized by the SW) carry CORP: cross-origin;
- app documents must carry COEP. require-corp requires every cross-origin resource the app references (CDN images, fonts, scripts) to have CORP/CORS, which breaks many existing apps; credentialless (Chromium 96+, Firefox 119+, not Safari) allows cross-origin resources without credentials and is far more compatible. The SW chooses by engine capability: credentialless where supported, otherwise require-corp; the manifest lint warns about "cross-origin resources referenced without declared CORP";
- for apps with requires.crossOriginIsolated true, the iframe gets allow="cross-origin-isolated".

**Host pages that carry apps are advised not to be cross-origin isolated**; put components that need isolation elsewhere:

- In a cross-origin iframe, with only that iframe isolated: Document-Isolation-Policy in Chromium 137+ lets a single document get isolation within a non-isolated parent page (taking WebPod as the example, its executionOrigin puts the pod into a cross-origin iframe, and that frame uses DIP); the host stays an ordinary page, and apps are not dragged in by COEP.
- In browsers without DIP, put the features that need isolation (such as an "AI build studio") in a separate cross-origin isolated tab, and when a build is done, hand the package to the ordinary host page for installation through the host origin's storage or a BroadcastChannel.

Conclusion: cross-origin isolation is an optional capability of the host, not a prerequisite of Graft; the host SDK chooses the header policy automatically by crossOriginIsolated.

### 9.5 Mobile

Browsers on iOS/iPadOS are all WebKit, with the same rules as Safari. Mobile devices have tighter memory, so hosts should lower the limit of instances alive at once (7.3, 12).

## 10. Deployment forms (RuntimeProvider)

The host SDK abstracts the runtime origin through RuntimeProvider: it gives the origin for an appId, the iframe's initial URL, and whether packages must be pushed. Three implementations are built in:

### 10.1 Web (default): SwRuntimeProvider

Runtime origin = wildcard subdomains on a separate site (3.3), public or self-hosted, with files served by the SW.

### 10.2 Tauri: ProtocolRuntimeProvider

WebViews: WebView2 (Chromium) on Windows, WKWebView on macOS/iOS, WebKitGTK on Linux, the system WebView on Android.

- **Recommended: a custom protocol serving files directly (no SW)**. The Rust side reads blobs from the package storage (the Tauri backend of 03) and applies the same routing and header policy as the SW. No package pushing, no SW or loader needed; the iframe is created directly with the entry URL, for the fastest cold start.
  - One origin per app requires the URL's authority to differ per app: on macOS/Linux the origin of graft-run://<key>/… varies with key.
  - On Windows (WebView2) and Android, Tauri maps custom protocols to http(s)://<scheme>.localhost/…, with a fixed authority that cannot tell apps apart. A workable approach: register a WebResourceRequested filter for http(s)://*.graft.localhost/* at the wry layer and dispatch by subdomain (Tauri's own mapping is exactly such an interception; extending it to wildcard subdomains needs testing). Alternative: a local loopback HTTP server with one port per app (each port of http://127.0.0.1:<port> is a different origin; other processes on the machine must be kept out, with random ports + a random path token per launch, or by checking Host/Origin).
  - The routing engine thus has two implementations, TS (SW) and Rust (protocol handler), kept consistent by the same set of JSON test vectors.
- Alternative: SW mode. Supported by WebView2; SW in WKWebView has restrictions (iOS needs App-Bound Domains configured to enable it), to be tested.
- Communication is unchanged: postMessage + MessagePort (02).

#### 10.2.1 Verification results and plan

**Implementation**: @graftweb/host-tauri (packages/host-tauri) and its Rust plugin tauri-plugin-graft. tauriRuntime() is a RuntimeProvider with pushesPackages false: before mounting, it copies the files of the package still missing into the plugin's package store (<app data>/graft/packages) by content hash, then binds graft://<key> to that version (routes, header rules, the CSP derived from the Grant, env.json); there is no loader or SW, and prefetch means copying and binding. Package files are thus stored twice, in the host's registry and in the plugin's package store (deduplicated by hash; typical packages are small), in exchange for decoupling the protocol handler from the host's storage format. tauriBackend() is a tree backend of "IndexedDB metadata + native file contents" (the TreeBackend of 03, with contents in <app data>/graft/objects). The /__graft/sdk/ used by build-less apps is bundled by the host application with its frontend assets, and the protocol handler serves it from the application's resources. examples/tauri uses them to run the full createHost flow: two apps ready through the Router, an app calling another app through the host, storage kept across restarts, large file contents landing in the on-disk object directory, all passing on Linux.

**Linux (verified)**: the initial proof of concept was a minimal Tauri 2 application (tauri 2.13, wry 0.58, WebKitGTK 2.52, Ubuntu 24.04, run under xvfb): the custom protocol graft:// serves the packages of two apps from memory, and the main page (tauri://localhost) embeds graft://appa/ and graft://appb/deep/link with the same sandbox as on the web. All checks passed:

| Check | Result |
|---|---|
| One origin per app | location.origin is graft://appa and graft://appb respectively, neither opaque |
| Message source | MessageEvent.origin received by the main page matches the app's origin, so the Router's "window + origin" identity check works |
| MessagePort | A port handed over with the app's exact origin as targetOrigin works (the way welcome does it) |
| Storage isolation | The two apps' localStorage are invisible to each other |
| Cross access | An app accessing a sibling frame's document throws SecurityError |
| Routing | SPA deep links fall back to index.html; missing files 404 |

The protocol handler cannot tell "whether this is a navigation request", so it treats Accept containing text/html as a navigation (the SPA fallback applies only to navigations). The Rust-side routing (packages/host-tauri/tauri-plugin/src/routes.rs) runs the same set of vectors as the SW: packages/protocol/test/route-vectors.json and its compiled form route-vectors.compiled.json (protocol's tests ensure the latter matches the TS compilation result).

**macOS and iOS (verified)**: custom schemes of WKWebView are registered with setURLSchemeHandler, with the origin likewise scheme + host, the same as on Linux. The tauri example of graft-examples (tauri/run.sh) passes all checks on a real macOS machine (arm64) and on GitHub Actions' macos-15 runner; in the iOS 26.0 Simulator it passes all checks on every launch, with apps at graft://<key> and the host storage (the counter) kept across launches. On an app's pages its own localStorage and IndexedDB work, but only for one launch: on macOS and iOS every launch starts empty (the example's appIndexedDB is always 1; on Android it goes up run after run). This is not about custom schemes but WebKit's storage policy for cross-site iframes: the same probe on http pages in Safari on iOS gives the same result (a third-party iframe's localStorage and IndexedDB are empty after Safari quits, Cache Storage and OPFS are kept; first parties keep everything, see 13.1). WKWebView has no public setting that changes it, and an app's iframe cannot become a first party; apps keep their data in host storage anyway (03 §3.1), which is unaffected, and an app that relied on its origin's localStorage/IndexedDB would lose its data at every launch. iOS apps cannot exit on their own: when the example closes its window after the report, tao panics; that is the way out, not a failure.

**Windows (WebView2, verified) and Android (verified in the emulator)**: on these two platforms Tauri maps custom protocols to http(s)://<scheme>.localhost/… (wry's custom_protocol_workaround). The interception wry registers is in fact a prefix: WebView2's WebResourceRequested filter is `http(s)://graft.*`, and on Android shouldInterceptRequest checks whether the URL starts with `http(s)://graft.`; on a match it turns that prefix back into `graft://` and hands the request to the protocol handler. So Tauri/wry need no change: apps live at **http(s)://graft.<key>.localhost/**, requests reach the plugin as graft://<key>.localhost/…, and the plugin strips `.localhost` to get the key. Each key is an origin of its own (and a site of its own: the subdomains of `*.localhost` are different sites from each other, and Chromium treats them as secure contexts), isomorphic with the web version's `*.localhost` development runtime origin. tauriRuntime picks the form of the origins by platform (`origins: "scheme" | "localhost"`, the latter by default on Windows/Android; https when the host page is https, that is Tauri's useHttpsScheme).

The acceptance criteria are the same as in the table above. Windows: the tauri example of graft-examples (tauri/run.sh) ran twice on GitHub Actions' windows-2025 runner (WebView2) and passed all checks, with apps at origins http://graft.<key>.localhost. Android: the same example passes all checks on two runs in the Android 15 emulator (arm64, system WebView 124), with apps at origins http://graft.<key>.localhost; the steps are in that example's README. It needs a plugin that accepts a JSON byte array: Android WebView cannot read request bodies, so Tauri uses postMessage IPC there and a `Uint8Array` argument reaches the Rust side as a JSON array of numbers (`InvokeBody::Json`); the 0.2.0 plugin, which takes only `InvokeBody::Raw`, refused to write packages and objects ("expected raw bytes"), and every app crashed on start. A number array is about 3–4 times the raw bytes, so large packages install more slowly on Android; base64 is an option if that matters. The fallbacks below are kept in reserve; if something does not hold on Android WebView, fall back in order:

1. A local loopback HTTP server: one port per app (http://127.0.0.1:<port>), random ports, responses only to requests carrying a random token from launch time, or checking Host and Origin, so that other processes on the machine cannot read packages.
2. SW mode on Windows (WebView2 supports SW in third-party iframes), with a remote or local HTTPS runtime origin.

**Release**: the plugin is published to crates.io as the crate `tauri-plugin-graft`, at the same version as the npm packages (set by the release flow's version.mjs as well, published by .github/workflows/crate.yml).

### 10.3 Development runtime origin and an example of application-side integration

- DevRuntimeProvider: a runtime origin for local development (9.3), with static files and fallback rules identical to production.
- Graft itself does not depend on WebPod and provides no WebPod-related package. The following is an example of **application-side** integration: the application brings WebPod into the pages that need it, so that AI builds apps in the browser.
  - The build output is in the pod's /workspace/dist; the application reads it out through pod.fs as { files } → host.apps.validate() → host.apps.install({ files }, { activate: false }) as a pre-release → preview → publish with setActiveVersion (the flow of 04 §SDK.7.3; drafts can also use derived appIds, 3.2). Content addressing means repeated publishing writes only the changed files.
  - Development mount: the application binds an app to a pod directory; file changes → incremental install as a temporary version (activate: false) → have/want push → instance.reload({ version }). When HMR is needed, use WebPod's preview directly (pod.net.expose), and package it as a Graft app at publishing time.
  - If the page carrying WebPod needs cross-origin isolation, see 9.4.

### 10.4 Tab mode (degradation, optional)

When storage in third-party contexts is refused (9.1), the host can open the runtime origin top-level in a new tab (a first-party context, where SW and storage work) and complete the same handshake through window.opener (the 02 Channel is unchanged; the loader, early.js and the app SDK use opener when there is no parent).

- Pre-check: `host.checkRuntime()` creates a hidden iframe loading /__graft/init?op=probe (an origin on the runtime origin that belongs to no app); the loader registers the SW, opens the Cache, then reports ready { probe: true } or error, without pushing packages or navigating; the probe's Channel cannot call graft.boot.begin/blobs. The result is cached per host page: `{ frame: "ok" }` or `{ frame: reason, code, message }`. A new tab cannot be pre-checked (it needs a user gesture).
- Opening: `host.openTab(appId, opts)` returns an AppInstance (mode "tab", with no frame). It must be called synchronously within a user gesture: it first takes the tab with window.open("about:blank") (otherwise the popup blocker stops it, reported as E_RUNTIME_UNSUPPORTED/popup-blocked), and once it has the plan, location.replace to the runtime origin; the WindowProxy is unchanged across navigations, router.attach uses it directly without listening to load, and document changes are told by hello/bye.
- Lifecycle: w.closed is checked every second, and when the user closes the tab the instance is terminated (reason "closed"); terminate() closes the tab; inst.focus() switches to the tab; hibernate/moveTo throw E_UNSUPPORTED_OPERATION; it does not count towards maxLiveInstances. Opening a single-instance app again focuses its existing tab.
- Admission: `policy.tabMode: "off" | appId[] | "all"`, "off" by default, decided by the host alone (a manifest declaring itself trustworthy would be no constraint at all). An app in a tab has no iframe sandbox: it can navigate the host page away with opener.location = … (reverse tabnabbing), and is not bound by the granted sandbox tokens and allow list (CSP is still sent by the SW). `openTab(appId, { guard: true })` registers beforeunload on the host page while the tab is open, so that an unexpected navigation at least pops up "Leave this page?". The fundamental fix is to null opener after the handshake and have later documents get their port relayed through the runtime origin's SW, which needs a protocol change and is left for later.
- Storage is not partitioned by host: the top-level runtime origin is in the first-party partition, so all hosts using the same runtime origin in the same browser share its SW and caches; data the app itself stores on the runtime origin is also seen by the same app of other hosts. Tab mode is best combined with your own originSalt or a self-hosted runtime origin.
- COOP: if the host is COOP: same-origin (such as a cross-origin isolated host), opener is severed. openTab checks first (crossOriginIsolated, or a HEAD of this page reading Cross-Origin-Opener-Policy), and if so closes the tab and reports E_RUNTIME_UNSUPPORTED/opener-blocked; same-origin-allow-popups works.
- Users can see and bookmark the runtime origin's URL; opened directly, the loader shows "open it from its host".

## 11. Summary of optimizations

1. **Content addressing + have/want**: deduplication on the host side across versions and apps; updates transfer only the difference; a lost runtime origin cache can be rebuilt cheaply.
2. **Direct load**: the host records the delivered contentHash, and warm starts skip the loader (5.5); the catch-all keeps it correct when the hint is wrong.
3. **Small-file packs**: hundreds of cache.put calls merged into a few (5.2).
4. **Parallelism**: SW registration overlaps package transfer; blobs are streamed to disk, and the loader's memory is constant.
5. **Prewarming** (manifest.preload / host.prewarm): when idle, create hidden init?op=prefetch iframes for frequently used apps, which only push the package and activate the SW without navigating, so that a later mount loads directly. Note that prewarming is **per app**: the runtime origin has one origin per app and the SW and caches belong to that origin, so one generic pool of idle iframes cannot serve any app (04's prewarm is advised to accept a list of appIds).
6. **Sending order**: entry first, media last; v2 supports pushing lazy resources in the background or having the SW pull on demand (handing the SW an additional port through 02's channel.requestPort).
7. **Compact run index**: route rules compiled at install; a cold SW wake-up parses only one JSON.
8. **Tauri protocol handler**: served natively, with no package pushing and no SW.
9. **v2 virtual API routes**: routes.api: "/api/**" turns same-origin fetches into host method calls, making it easy to port existing frontends that "assume a backend" into apps.

## 12. Resource and performance analysis

Order-of-magnitude estimates. Basis: under Chromium's site isolation every cross-site iframe has its own renderer process (OOPIF), the output size of typical Vite SPAs, and common throughput of SubtleCrypto and Cache Storage. To be replaced by e2e measurements during the prototype phase.

| Item | Magnitude | Notes |
|---|---|---|
| Typical package | 0.3–3 MB uncompressed, 50–300 files | React/Vue SPA; up to 5–10 MB with large fonts/images |
| Hashing on import | about 3–10 ms for 3 MB | SubtleCrypto SHA-256 |
| Extra cost of a cold start | about 2 RTT + 150–400 ms | Loader page and script, SW download and install, cache writes (about 20–100 ms with small files packed), the reload's navigation through the SW |
| Warm start (through init) | about 1 RTT + 30–150 ms | Loader page 304, two postMessage round trips (< 5 ms), SW wake-up |
| Warm start (direct load) | 0–100 ms | SW wake-up only |
| Incremental update transfer | typically 10–200 KB | Only the changed blobs + new packs |
| SW memory | 5–15 MB per active app origin | Reclaimed after about 30 s idle |
| SW per-request cost | < 1 ms (in-memory index hit) | cache.match + Response wrapping, streamed body |
| Runtime origin disk | package size × (1 + old versions still with clients), per partition, per app origin | Old versions without clients GC'd promptly |
| Per-instance process cost | about 20–80 MB of base renderer process memory per cross-site iframe + the app itself | By default (not on the PSL) same-site apps may share a process; on the PSL each app is its own site and may take a process each |
| Host-side storage | Deduplicated bytes of each installed version + indexes | 03 sys:packages |

Suggested defaults: ≤ 8 (desktop) / ≤ 3 (mobile) instances alive at once in one host page, with the excess hibernated by LRU (7.3).

## 13. Decision record and items to verify

Decided:

1. **Public runtime origin**: the Graft project provides a public runtime origin; enterprise deployments are advised to self-host the same static files (3.3, 3.5).
2. **Site scheme**: by default a separate site + one subdomain per app, not on the PSL (scheme A of 3.3); the PSL is an optional future hardening (scheme B), with the same-site cookie channel and shared processes documented as known risks (6.4).
3. **Apps bringing their own Service Worker**: not supported in v1; v2 considers supporting it as "SW extension scripts" (9.2).
4. **Lazy resources / pulling on demand**: v1 pushes everything (typical packages are small); added in v2, for large media and development mounts (11); designed in [06](../06-lazy-resources.md) (in Chinese; reviewed, not implemented).
5. **CSP hard constraint**: the iframe's csp attribute is enabled by default on Chromium (`policy.enforceCsp`, can be turned off); other browsers get defence in depth (6.3).
6. **Permission approval UI**: the SDK provides an unstyled default implementation + policy callbacks (04).
7. **WebPod**: Graft does not depend on WebPod; the flow with it is only an example of application-side integration (10.3); the host is not required to be cross-origin isolated (9.4).

To verify technically:

1. **Cross-engine behavior of resultingClientId**: verified, see 13.1.
2. **SW in third-party iframes**: works in all three engines with default settings; Chromium's "block third-party cookies" and Firefox's restricted cases are verified, see 13.1; Safari 27.3's default settings and "Block all cookies" are verified on a real device, and the same two settings on iOS/iPadOS 26 in the Simulator, see 13.1; ITP's clearing cannot be observed across days (WebDriver sessions keep no website data), so only the state it leaves is simulated (13.1, 03 §3.9); a new tab opened by a real tap on iOS is not verified yet.
3. **Cost of Cache Storage writes**: measured, see 13.1; the memory behavior of pack + Blob.slice in each engine is not yet measured.
4. **One origin per app on Tauri**: verified on Linux, macOS and Windows, and on iOS and Android in their simulator and emulator (10.2.1); not tested on devices.

### 13.1 Measurements

Environment: Chromium 131, Firefox 132 and WebKit 18.2 bundled with Playwright 1.49 (Linux, headless), the host at http://localhost, the runtime origin at http://<key>.localhost (each key is a separate site: a third-party context, and a secure context). The cases are in packages/e2e/tests: loading.spec.ts for functionality, measure.spec.ts for measurements (run when GRAFT_MEASURE=1). Local loopback, no network round trips; latencies reflect only the overhead inside the browser.

**Functionality** (loading.spec.ts, all passing in the three engines): cold start through the loader to a deep link; direct load; SPA fallback, cleanUrls, directory redirects, 404 page; Range (206/416); self-healing in place after the cache and SW were cleared; the same self-healing when only the SW was unregistered and the cache remains (on WebKit the cache must be rebuilt, see 3.4); an old instance still getting the old version's files after a new version became current; two apps on different origins, unable to access each other; prefetch.

**resultingClientId**: all three engines give resultingClientId on the FetchEvent of an iframe navigation, and it equals the clientId of the subresource requests that document then makes, so 8.2's per-client version binding holds exactly in all three engines, with no need for the degraded scheme. Found during implementation: a client just bound by a navigation is not in the results of clients.matchAll before the document runs, so collection must give new bindings a grace period (5.2).

**SW in third-party iframes** (Chromium's "block third-party cookies", Firefox's cookieBehavior=1 and private browsing are covered by third-party.spec.ts on Playwright 1.66: Chromium 161, Firefox 162; the rest are results of the same probes on Playwright 1.49, identical with the runtime origin at *.localhost and at *.graftrun.top):

| Situation | Third-party cookies | Storage / SW | Tab mode |
|---|---|---|---|
| Chromium default (storage partitioning on) | Available | Available (partitioned) | Available |
| Chromium "block third-party cookies" (profile preference block_third_party_cookies, full Chromium) | Blocked | Available (partitioned) | Available |
| Firefox default, strict mode (cookieBehavior=5) | Available by default / blocked in strict | Available | Available |
| Firefox blocking all third-party cookies (cookieBehavior=1) | Blocked | Unavailable: SecurityError, E_RUNTIME_UNSUPPORTED (storage-blocked) | Available |
| Firefox private browsing (browser.privatebrowsing.autostart) | Available | Available in Firefox 162; in Firefox 132, and with dom.serviceWorkers.privateBrowsing.enabled off, there is no navigator.serviceWorker (sw-unavailable) | Same as storage |
| WebKit default | Blocked | Available | Available |

Playwright adds --disable-features=ThirdPartyStoragePartitioning to Chromium by default, so the same runtime origin under different top-level sites reads the other's storage, unlike real Chrome. The e2e chromium project uses a --disable-features list without it instead (Chromium takes the last such argument), so that partitioning takes effect; all cases pass as usual with partitioning. The headless shell (chromium-headless-shell) does not read the profile's cookie preferences, so the cases blocking third-party cookies use full Chromium (channel "chromium").

**Latency and cache cost** (measure.spec.ts, in ms):

| Item | Chromium | Firefox | WebKit |
|---|---|---|---|
| Cold start of a small app (mount until the app script runs, including SW registration and install) | 147 | 219 | 189 |
| Direct load of the same app (SW ready) | 23 | 29 | 39 |
| Cold start of an app with 300 files of 1 KB (new origin, including pack writes) | 134 | 141 | 151 |
| 300 sequential cache.put (1 KB) | 239 | 243 | 38 |
| 300 parallel cache.put | 87 | 73 | 5 |
| 300 files concatenated into one pack and written | 2.4 | 5 | 3 |
| 300 sequential cache.match + text() | 111 | 170 | 37 |
| 300 sequential slices read from one pack | 106 | 18 | 211 |
| The page fetching 300 small files through the SW in parallel | 125 | 311 | 113 |

Conclusions:

- On Chromium and Firefox each cache.put costs about 0.8 ms, so packing small files clearly benefits cold starts (writing 300 files drops from about 240 ms to 2–5 ms); on WebKit put is cheap, and packing does it no harm.
- Reads: WebKit is slower reading sequential slices from one pack (about 0.7 ms each), but with the page requesting in parallel it is on par with reading individual files (113 ms for 300); Firefox is slowest fetching 300 files in parallel through the SW (311 ms), mostly due to the SW's request dispatch rather than packs, a fixed cost of the browser.
- Direct load is 100–180 ms faster than going through the loader, so the direct load hint of 5.5 is worth keeping.

**Public runtime origin** (https://{app}.graftrun.top, Cloudflare Workers): with GRAFT_E2E_RUNTIME pointing the e2e at it (the host still at http://localhost), the loading, full and examples suites all pass in the three engines (except Firefox's storage fixme). The same measurement cases over a real network (through the test environment's egress gateway, with about 0.3–0.6 s to the first byte from graftrun.top; every app is a new host name and needs its own TLS connection):

| Item | Chromium | Firefox | WebKit |
|---|---|---|---|
| Cold start of a small app | 899 | 466 | 924 |
| Direct load of the same app | 22 | 32 | 23 |
| Cold start of an app with 300 files | 877 | 893 | 375 |

Cold starts are dominated by round trips to the runtime origin (loader page, loader script, sw.js, runtime.json, all requests on a new host name); package transfer and cache writes are only a small part of it; direct load does not touch the network and is the same as on local loopback. So 5.5's direct load hint and 11's per-app prewarming pay off even more on the public runtime origin.

**Real Safari** (packages/e2e/safari/run.mjs, driving real Safari through safaridriver's W3C WebDriver, no dependencies; steps in the README next to it): Safari 27.3, macOS 27.3, Apple Silicon; the host at http://localhost, the runtime origin at http://<key>.localhost, local loopback. With default settings all 25 checks pass:

- Environment: *.localhost resolves to loopback and is a secure context (9.3). WebDriver sessions keep no website data between them (every run is a cold start, and ITP's clearing across days cannot be observed here), but OPFS is available within a session. persisted() is false; there is no navigator.deviceMemory.
- Quota (navigator.storage.estimate): host page 78643 MiB; an app's iframe (third party) 7864 MiB, exactly 1/10 of first-party; the same app in a new tab (first party) 78643 MiB.
- Third-party iframe: cookies blocked; localStorage, Cache Storage and SW available (partitioned); host.checkRuntime() gives { frame: "ok" }; host.openTab works, and cookies work in the tab.
- Loading: cold start through the loader to a deep link 229 ms, direct 23 ms (measured from the runner, including WebDriver round trips); both self-healing cases (caches and SW cleared, only the SW unregistered) recover in place, back at the same route in about 50 ms; versions, origin isolation, SPA fallback, 404 and Range behave as in the other engines. Startup benchmarks in 04 §SDK.8.8, storage and SQLite in 03 §3.11 and §3.5.3.

Under "Block all cookies" (Safari Settings → Privacy) the first thing affected is the host page itself: its first-party localStorage throws SecurityError ("The operation is insecure"), navigator.storage.estimate() throws TypeError, and createHost fails, so the host does not start (measured as the browser's own SecurityError; createHost now reports it as E_RUNTIME_UNSUPPORTED, storage-blocked, where "host"). The runtime origin itself still works in an iframe (with the test host page that has only the loader and the router, no createHost): cold start (registering the SW and writing the caches for the first time), direct, routing, versions and origin isolation pass and the page is controlled, only estimate() in the iframe throws TypeError; but after the SW is unregistered, the loader fails on reload and reports E_RUNTIME_UNSUPPORTED (storage-blocked, "The operation is insecure"), and the iframe stays on the loader page. A new tab could not be measured (the host does not start); the setting applies to first parties as well, so all a host can do is ask the user to turn it off (9.1).

**iOS / iPadOS Safari (Simulator)**: the same script drives Safari in the iOS Simulator through safaridriver (`safari:useSimulator`; steps in packages/e2e/safari/README.md): Xcode 27.2, the iOS 26.0 runtime (Safari 26.0), iPhone 17 Pro and iPad Pro 13-inch (M4), on an Apple Silicon Mac; the Simulator shares the Mac's network, the host and the runtime origin as above, local loopback. Latencies only reflect the browser's cost inside the Simulator, not a device.

- With default settings 24 of 25 pass (the same on iPhone and iPad): environment, loading (cold start, direct start, SPA fallback, 404, Range, both kinds of self-healing, versions, origin isolation), storage (IndexedDB on the page, OPFS in the Worker, that is WebObjectBackend, two tabs), SQLite (with crash injection), the benchmarks, checkRuntime and an app in a frame. A cold start through the loader to a deep link takes 439 ms (iPad 844 ms, WebDriver round trips included), a direct start 18 ms (iPad 69 ms), self-healing 27–29 ms (iPad 246–376 ms) back to the same route.
- Quota and third parties: the host page gets 39322 MiB and an app's third-party iframe 3932 MiB, again 1/10; in the iframe cookies are blocked, localStorage, Cache Storage and the SW work; `persisted()` is false and there is no `navigator.deviceMemory`; *.localhost resolves and is a secure context. Across Safari restarts (without WebDriver: opened with `simctl openurl`, Safari terminated and opened again, 5 times): the first-party page keeps its localStorage, IndexedDB, Cache Storage and OPFS; a third-party iframe keeps Cache Storage and OPFS, but its localStorage and IndexedDB are empty every time (WebKit keeps those two for a session only in cross-site iframes). The runtime origin's package cache (Cache Storage) and SW are unaffected; data an app keeps in its origin's localStorage/IndexedDB is gone once Safari quits (03 §3.1). Safari on iPadOS reports a desktop UA (Macintosh) by default; sqlite's `defaultMaxBytes()` counts it as a tablet by `maxTouchPoints` (03 §3.5.3).
- The one that fails is the new tab: without the Simulator app running, safaridriver's clicks (element clicks and pointer actions) never reach the page; a click synthesized by a script has no user activation, `window.open` returns null and `host.openTab` fails at once with `E_RUNTIME_UNSUPPORTED` (`popup-blocked`), which is the expected path. A tab opened by a real tap has to be checked by hand on a device or in the Simulator app.
- The iOS 18.6 runtime: Xcode 27's safaridriver opens a session and then answers no such window to every command, so it cannot drive it. A self-driving page instead (opened with `simctl openurl`, results POSTed back to the Mac) runs the storage Worker set on iPhone 16 Pro and iPad mini (A17 Pro): cold start 234 / 322 ms, 3000 × 1 KiB writes 2757 / 431 per second, 100 MiB streamed write / read 576 / 1104 · 481 / 519 MB/s, 10,000 SQLite rows and crash injection with 4 terminated instances pass (the iPad mini's small-file writes are clearly low in that one run, most likely the Simulator's load; take it as indicative only).
- "Block All Cookies" (iOS: Settings → Apps → Safari; in the Simulator a managed setting, `safariAcceptCookies` = 0): as on macOS, the host page's localStorage throws SecurityError and IndexedDB refuses to open; `createHost` fails with `E_RUNTIME_UNSUPPORTED`, `detail` `{ where: "host", reason: "storage-blocked" }` and the browser's SecurityError as `cause`, with `storage: "memory"` too (the first time this error was measured in Safari). On the test host page with only the loader, the runtime origin's cold start, direct start and routing work, and after the SW is unregistered the loader reports `storage-blocked` on reload, as on macOS.
- ITP, simulated (run.mjs's itp group; the three engines have an e2e test too): the page deletes its own IndexedDB, OPFS, caches and SW, then `createHost` again: with localStorage kept, `host.storage.on("lost")` reports the loss; with localStorage deleted too (as Safari's 7-day cap does) the mark goes with the data and nothing is reported (03 §3.9).

**Known issue**: the Linux WebKit bundled with Playwright 1.49 occasionally crashes its renderer process in the examples scenario (apps using host storage) (the page's crash event, the whole page dead, not an error path of Graft): once in one 8-round loop, then not reproduced in 24 rounds of examples and 48 rounds of the full stack cases; never seen in Chromium or Firefox. The e2e retries the webkit project once to tell crashes from failures. The safaridriver suite on real Safari 27.3 (including apps reading and writing host storage, SQLite and crash injection) saw no crash, but it does not include the examples scenario.

## 14. Interface assumptions about other chapters

- **02 Communication**: the document initiates hello (role: "loader" | "app"); the host checks e.source + e.origin and answers with a port at an exact targetOrigin; Channel and PortStream (chunk ≤ 1 MiB, transfer, credit window 4); the loader uses the reserved method group graft.boot.* (begin / blobs / ready / error, open only to Channels with role:"loader"); lifecycle events graft.lifecycle.suspend (awaitable, non-cancelable) / resume (fire-and-forget) / update (awaitable, cancelable), always delivered to the target instance (host.emit's { to }); v2's channel.requestPort is for handing an additional port to the SW. The app SDK checks welcome: e.source===window.parent (window.opener in tab mode) and e.origin ∈ hostOrigins of env.json, and when the browser gives location.ancestorOrigins[0] (and it is not the masked "null"), also e.origin === ancestorOrigins[0] (as in 02 §3.1); the app's hello carries the contentHash from env.json (5.5).
- **03 Storage**: host.storage.system("packages") → ContentStore: put(data, {sha256?}) → {sha256, size, existed}, get(sha256) → Blob, has(keys[]) → boolean[], delete(keys[]), getJSON / setJSON(key) to store package indexes and the registry; reference counting and GC are maintained by the package store (8.3 of this chapter). The semantics of the manifest's top-level storage field belong to 03, with access "r" | "rw". No app data is kept in the runtime origin. The Tauri backend must let the Rust protocol handler read blobs directly.
- **04 SDK**: the shape of the API is as in 04; this chapter's internal steps correspond to it as follows:

| 04 API | In this chapter |
|---|---|
| createHost({ runtime: { origin: "https://{app}.run…", sandbox, allow, provider? } }) | {app} is replaced by the key of 3.2 (not the raw appId); provider is the RuntimeProvider below, SW mode by default; the single-origin path mode is only for development where "all apps are trusted" (scheme D of 3.3) |
| apps.install(source, { activate, keepVersions, trust }) / validate(source) | The import flow of 2.1 (validate → hash → ContentStore → PackageIndex → registry); failures are E_PACKAGE_INVALID / E_MANIFEST_INVALID, and validate returns the same list of problems |
| apps.setActiveVersion / versions / uninstall | 8.1 registry; 8.3 cleanup (optionally a runtime origin purge on uninstall) |
| InstalledApp.contentHash | PackageIndex.contentHash (2.3) |
| host.mount(appId, el, { route, version, instanceId, keepAlive }) / launch | 5.3 cold start, 5.5 warm start and direct load; route is this chapter's initial route |
| States loading → booting → ready | loading: iframe created, loader handshaking/pushing packages/registering the SW; booting: navigated to the app page, waiting for connect()+ready(); ready |
| crashed | The load errors of 5.7 (E_RUNTIME_UNREACHABLE, E_RUNTIME_UNSUPPORTED, E_STORAGE_QUOTA, E_PROTOCOL_VERSION) and the ready timeout |
| hibernate() / resume() / terminate() | 7.3; terminate removes the iframe (the runtime origin's caches are kept) |
| reload({ version }) / navigate(route) | 5.5 (through init?to= when the version differs); navigate needs the app SDK, otherwise a full-page navigation to route |
| on("navigate") / on("error") | Last route reporting (7.3); early error capture (5.4) is merged into on("error") through the SDK after connect |
| prewarm() | Per-app prewarming (item 5 of 11) |
| Lifecycle events | graft.lifecycle.suspend / resume / update (02's reserved namespace), wrapped by the app SDK as app.onSuspend (3 s) / onResume |
| Manifest fields | exports / uses / activation ("on-open" \| "on-demand") / wakeOn / diagnostics / preload / top-level storage (2.4) |
| Runtime origin SDK | /__graft/sdk/app.js (3.4) |

RuntimeProvider (passed through createHost({ runtime: { provider } }), 04 §SDK.3.1):

~~~ts
interface RuntimeProvider {
  /** The runtime origin of this app (and of the instance key with isolation:"instance") */
  originFor(appId: string, instanceKey?: string): string;
  /** The iframe's initial URL: direct load <origin><route>, or <origin>/__graft/init?to=<route> */
  initialUrl(origin: string, route: string, needsPush: boolean): string;
  /** true in SW mode (packages must be pushed to the loader); false in Tauri protocol mode */
  readonly pushesPackages: boolean;
}
// Built in: swRuntime({ origin, originSalt }), tauriProtocolRuntime({ scheme }), devRuntime({ port })
~~~

New error codes used in this chapter: E_RUNTIME_UNSUPPORTED (detail.reason: "sw-unavailable" | "storage-blocked" | "private-mode" | "cache-unreadable"), E_SINGLE_INSTANCE (both are listed in the appendix's code table).
