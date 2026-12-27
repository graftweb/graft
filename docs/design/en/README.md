<!-- source: ../README.md sha256:4678ddee7aa8 -->
> English translation of [README.md](../README.md). The Chinese version is authoritative; terms follow the [glossary](glossary.md).

# Graft design documents

> Status: **design v1 (confirmed, in development)**.
> Conclusions marked "to be measured" come from the specifications and known implementation behaviour; they are final only once verified in Chromium / Firefox / WebKit during the prototype phase.

## Documents

| File | Contents |
|---|---|
| [README.md](README.md) (this one) | background and goals, overall architecture, key decisions, security model, resources and performance summary, decisions to confirm, implementation roadmap, terms |
| [01-package-loading.md](01-package-loading.md) | app packages and the `graft.json` manifest, runtime origin isolation, iframe configuration, the loader and service worker, versions and caching, browser differences, Tauri |
| [02-communication.md](02-communication.md) | channels and the handshake, the wire protocol, method RPC, events (awaited/cancelable/forwarded on demand), identity and allow lists, streams and backpressure |
| [03-storage.md](03-storage.md) | the storage backend abstraction, private and named shared domains, the object file API, large files and zero copy, concurrency and locks, multiple tabs, quotas, change notifications |
| [04-sdk.md](04-sdk.md) | the complete Host SDK / App SDK API, typed contracts, npm packages, framework bindings, friendliness to AI-generated apps, resource and performance analysis |
| [05-app-links.md](../05-app-links.md) (in Chinese) | reviewed, not implemented: direct App↔App links — brokered by the host, agreed by three parties, scope and revocation, lifecycle, estimated gains |
| [06-lazy-resources.md](../06-lazy-resources.md) (in Chinese) | reviewed, not implemented: lazy resources — manifest fields, the SW pulling on demand through a relay document, thin packages and content sources, offline semantics |
| [07-route-binding.md](../07-route-binding.md) (in Chinese) | confirmed, being implemented: route binding — the host owns history, path and query parameter bindings, the history shim the runtime origin injects, host router adapters, SPAs and multi-page sites |
| [appendix-api-alignment.md](appendix-api-alignment.md) | the authoritative table of API names, error codes and conventions across chapters (it wins when chapters disagree) |
| [glossary.md](glossary.md) | the English terms of these translations |

## 1. Background and goals

Graft is a framework for "web applications that improve themselves in the AI era": a web application (the **host**) can load complete **apps** inside itself — fully independent web applications that run in a sandbox and can use any front-end technology — and Graft provides communication between the host and apps, and storage and sharing of app data.

A typical scenario: an ERP needs a new business process or data screen. The traditional way is to change the code and redeploy; with Graft, the application's AI generates a small app (the application can build it in the browser with WebPod; Graft itself does not depend on it), checks it, previews it and publishes it as an app. To the host an app package is only data, and no application server is needed.

**Goals**

1. **Loading**: the host hands an app package (static files + manifest) directly to a controlled runtime origin; the runtime origin's loader reads the manifest, registers a service worker and goes to the app's start page. Apps need no changes for Graft (they run without the SDK too, only without communication).
2. **Communication**: low-level two-way messaging (with zero-copy transfer of buffers); on top of it two services, **methods** and **events**, with Graft handling connection set-up and all internal logic; calls between apps are forwarded by the host; events can be awaited, can update their payload along a chain, can be cancelled, and are **forwarded on demand**.
3. **Security**: the host is the trusted side, and the caller's identity is always guaranteed by the host; an app can set allow lists of callers/subscribers for each method/event.
4. **Storage**: app data is kept on the host side (OPFS/IndexedDB, with replaceable backends for Tauri and others); an object file/directory API; one private storage domain per app, and named shared storage domains shared by name (subject to ACLs).
5. A Host SDK and an App SDK that **work out of the box**; friendly to AI-generated apps.

**Non-goals (v1)**: apps with their own back end; apps with their own service worker (PWA-style apps need changes); multi-device sync/collaborative merging; full POSIX file semantics; direct calls between apps that bypass the host; memory shared between the host and apps (an app using SharedArrayBuffer itself under a cross-origin isolated host is still supported, see 01 §9.4).

## 2. Overall architecture

```text
┌────────────────────────── host page (host origin, the trusted side) ──────────────────────────┐
│ @graftweb/host                                                                                │
│  ├ AppRegistry ─ package registry/grants ──┐                                                  │
│  ├ RuntimeProvider (web: SW runtime origin / Tauri: protocol handler)                         │
│  ├ ChannelManager (handshake, instance↔channel)                                               │
│  ├ Router (identity, ACL, method forwarding, subscription aggregation, awaited event chains)  │
│  └ StorageService (control plane: authorization) ──► Storage Worker (data plane: FsEngine + StorageBackend) │
│                                        ├ sys:packages (content-addressed package store) ◄──┘  │
│                                        ├ app:<appId>   ├ shared:<name>                        │
│                                        └ OPFS + IndexedDB / IDB / memory / Tauri native       │
└───────┬─────────────────────────────┬─────────────────────────────┬──────────────────────────┘
        │ iframe + MessagePort         │                             │ data plane MessagePort
┌───────▼──────────────────────┐ ┌────▼─────────────────────────┐   │ (the app talks to the Storage Worker directly)
│ https://<key-A>.graftrun.x/   │ │ https://<key-B>.graftrun.x/  │◄──┘
│  loader /__graft/init         │ │  … (one origin per appId)    │
│  SW /__graft/sw.js ─ package cache │ │                         │
│  app documents + @graftweb/app │ │                              │
└───────────────────────────────┘ └──────────────────────────────┘
       runtime origin: wildcard subdomains of a separate site, not the host's; static hosting only, it never sees packages or data
```

**Components**

| Component | Where | Responsibility | Chapter |
|---|---|---|---|
| AppRegistry | host | install/check/upgrade/roll back/uninstall; packages are content-addressed in `sys:packages`; grants (what the host's policy approved of the manifest's requests) | 01 §2, §8; 04 §SDK.3.3 |
| RuntimeProvider | host | the runtime origin and initial iframe URL of an appId; the SW runtime origin on the web, a custom protocol serving files directly in Tauri | 01 §10 |
| Loader + SW | runtime origin | handshake, receiving packages incrementally by have/want, writing them to the runtime origin's Cache Storage, serving files with the version bound per client, SPA routing, response header policy | 01 §5 |
| ChannelManager + Router | host | handshakes started by documents, reconnecting after navigation, identity, allow lists, method forwarding, subscription aggregation and forwarding on demand, awaited event chains | 02 |
| StorageService + Storage Worker | host | control-plane authorization, a direct data plane, the backend abstraction, atomic writes, locks, quotas, watch | 03 |
| @graftweb/app | app | connect/ready, expose/call/remote, on/emit, the storage object API, lifecycle, diagnostics | 04 §SDK.4 |

**The core flows at a glance**

1. **Install**: `host.apps.install(.graft | file map | directory)` → path/manifest checks → SHA-256 of each file → written to `sys:packages` (skipped when present) → a PackageIndex (with the contentHash) → the host's policy decides on the manifest's requests → grant. (01 §2)
2. **Load (cold)**: the host creates an iframe pointing to `https://<key>.<runtime origin>/<route>` → without a SW the catch-all returns the loader → the loader sends `hello(role:"loader")` → the host checks the window and origin and hands over a MessagePort → have/want sends only the missing files (PortStream) → write the cache, switch current, register the SW → `location.reload()` → the SW serves the app document → the App SDK sends `hello(role:"app")` and a new channel is set up. (01 §5.3)
3. **Load (warm/direct)**: with the SW and cache ready and the contentHash matching, the iframe opens the entry directly, with no handshake; otherwise the App SDK reports its contentHash, and the host pushes the difference and reloads. (01 §5.5)
4. **Call**: `app.call("host" | appId, method, ...args)` → the router writes the caller's identity and checks the allow list → forwards to the target instance → results/errors/cancellation travel back hop by hop, transferable objects without copies. (02 §5)
5. **Events**: subscriptions are aggregated in the host, and interest is sent incrementally to each source instance; without subscribers the emitter decides locally not to send; awaited events run in segments by global priority, the payload updated along the chain, and can be cancelled. (02 §6)
6. **Storage**: `app.storage.app()` / `shared(name)` → after `graft.fs.connect` authorizes it, the app gets a data-plane port straight to the Storage Worker → operations on Directory/File value objects → changes are delivered as targeted `graft.fs.change` events. (03)

## 3. Key design decisions

| # | Decision | Main alternatives | Why | Chapter |
|---|---|---|---|---|
| D1 | **One origin per appId** (`{key}.<runtime origin>`, key = 26 base32 characters of SHA-256(appId + salt)), every response with `Origin-Agent-Cluster: ?1` | one origin with path prefixes; sandboxed opaque origins | same-origin sibling iframes can script each other through `parent.frames[i]` and steal MessagePorts to impersonate; opaque origins cannot register a SW | 01 §3.1, 02 §7.1 |
| D2 | **The runtime origin is a separate site from the host, one subdomain per app, not on the PSL for now**; Graft provides a public runtime origin and organizations can self-host; the same site as the host is refused by default | on the PSL (one site per app) | the runtime origin stores no data itself, so being a different site from the host keeps apps from affecting the host's domain; subdomains of one site are still different origins (DOM/storage isolation holds), and sharing a renderer process saves memory. The same-site cookie channel and the shared process are known risks (the runtime origin's server sends no cookies); the PSL is kept as a later hardening | 01 §3.3, 04 §SDK.8.1 |
| D3 | The runtime origin is **static only, with no data**; a catch-all returns the loader page | the SW pulls from the host on demand | the runtime origin's server never sees packages or data; after the SW/caches are cleared (ITP etc.) it heals itself and deep links survive; the SW has no port on its first navigation, so it cannot rely on pulling on demand | 01 §3.4, §5 |
| D4 | Packages are stored and transferred **content-addressed** (PackageIndex + blobs); the distribution format is ZIP (.graft) | tar.gz; a custom container | deduplication across versions and apps; updates transfer only the difference (typically 10–200 KB); ZIP tooling is everywhere, it allows random access, and browsers decompress it natively | 01 §2 |
| D5 | The runtime origin's package cache is **Cache Storage**, with small files (< 64 KiB) packed per version | IndexedDB; one put per file | cache.match in the SW gives a streaming Response directly; cache.put has a large fixed cost (to be measured), and packing makes fewer of them | 01 §5.2 |
| D6 | The SW keeps **clientId → contentHash**, so several versions coexist safely in different tabs; drafts/previews use a derived appId (`<appId>--draft-<n>`, with their own origin, grant and private domain; allow-list wildcards do not match it implicitly) | a version prefix in URLs | app builds usually have `/` as their base, so URLs cannot change; a draft on its own origin does not pollute the published version | 01 §8.2 |
| D7 | **Documents start the handshake**: the host checks `e.source` and `e.origin` and answers with a MessagePort to the exact targetOrigin; identity = the iframe's window + origin, never what a message says | the host starts it | the host cannot know when a new document is ready; the exact targetOrigin keeps a navigation race from handing the port to another document | 02 §3 |
| D8 | Allow lists **secure by default**: app methods without allow can be called only by the host (and instances of the same appId); awaited/cancelable events without allow can be subscribed to only by the host; the manifest's `exports` and the code's `allow` are intersected | open by default | AI-generated apps often do not think about security; an omission fails on the safe side, and the error's hint says how to open it | 02 §7.3, appendix §3 |
| D9 | Awaited events are ordered by **global priority, descending, then subscription order**; the host cuts the chain into consecutive segments of the same instance and delivers them segment by segment | the emitter's local subscribers first | the order does not depend on which side subscribers are on, and is predictable; zero messages when local subscribers suffice | 02 §6.3 |
| D10 | Forwarding on demand: the host aggregates the subscription table and sends interest incrementally to each source instance; **the emitter decides locally** whether to send | filtering in the host | without subscribers not even one cross-process message happens | 02 §6.5 |
| D11 | Streams are all **PortStreams** (a dedicated MessagePort, chunks ≤ 1 MiB transferred, a credit window of 4); forwarding through the host moves the endpoint | native transferable streams | Safari does not support transferable ReadableStreams; once the endpoint moves, large streams do not pass through the host's main thread | 02 §8 |
| D12 | App data is kept on the **host origin**; the runtime origin keeps only package caches that can be rebuilt | apps store on the runtime origin themselves | the runtime origin is a third-party context: partitioned, cleared by ITP, and the host could not back it up or share it | 03 §3.1 |
| D13 | Storage **control plane and data plane are separate**: once authorized, the app talks to the host's Storage Worker port directly | everything through the host's main thread | one hop fewer, and the host's UI is not blocked; the port is the capability | 03 §3.2 |
| D14 | The default web backend = **IndexedDB metadata + OPFS content objects** (≤ 64 KiB inlined into IDB) | an OPFS directory tree mirror | atomic replacement, O(1) directory rename, atomic batches, multiple tabs without a leader tab, avoiding WebKit's small-file billing | 03 §3.4.3 |
| D15 | Named shared domains = **a manifest declaration + the host's policy + the domain's ACL**; shared names have a namespace (`acme.crm/contacts`) | shared by name unconditionally | keeps apps from squatting names or guessing names to snoop | 03 §3.3.2 |
| D16 | **One mental model** in the SDK: the host and apps are both endpoints (expose/call/on/emit); typed contracts with `defineContract`, optional runtime schemas (Standard Schema) | different APIs per side | easy to learn, AI-friendly; contracts cost nothing at runtime | 04 §SDK.1, §5 |
| D17 | Graft **does not depend on WebPod**, and the host **need not** be cross-origin isolated; applications that need WebPod bring it in themselves, only on the pages that need it | a COI host page | COEP would break the cross-origin resources of many existing apps; WebPod is an optional integration on the application's side | 01 §9.4 |

## 4. Security model at a glance

**Trust boundaries**: the host page (the trusted side) | each app's runtime origin (a principal each; instances of the same app are one principal) | the runtime origin's server (hosts only Graft's static files, never sees packages or data).

| Threat | Defence |
|---|---|
| An app impersonates another app / forges the caller | one origin per appId (D1); the host binds identity to the iframe's window + origin and writes it on every forward (D7); the reserved `graft.*` namespace |
| An app calls/subscribes beyond its rights | the host's router checks allow lists authoritatively, and the callee's SDK checks again; secure defaults (D8); in production, no right and nonexistent both answer `E_NOT_FOUND_METHOD`, so nobody can probe |
| An app reads/writes others' data | data is only on the host side; storage ports are bound to an identity and its authorizations; paths are normalized inside the worker and cannot escape the domain's root; shared domain ACLs (D15) |
| An app hijacks the host page | the sandbox forbids `allow-top-navigation*`; a sandboxed frame cannot navigate its sibling frames; `frame-ancestors` limits who embeds |
| An app leaks data to the network | the CSP the SW injects (`connect-src` etc.) is **defence in depth**: the app shares its origin with the SW and could tamper with its own SW/caches; on Chromium the iframe's `csp` attribute (CSP Embedded Enforcement) is a hard limit (on by default, `policy.enforceCsp`), which cannot stop the frame leaking by navigating itself; the fundamental control is that the host gives an app only the data its grant allows |
| Colluding apps bypass allow lists | a known risk: off the PSL, same-site subdomains can write shared cookies as a covert channel; the runtime origin's server sends no cookies; putting it on the PSL later would remove it (D2) |
| An app drags the host down | limits per instance on calls in flight, subscriptions and message rate; a limit on a single message's clone size (64 MiB by default, E_MESSAGE_TOO_LARGE); stream credit windows; storage domain quotas; heartbeat and watchdog; LRU hibernation |
| The runtime origin's code is tampered with | organizations self-host the runtime origin; the public runtime origin is published immutably per version, with reproducible builds |

## 5. Resources and performance summary

Orders of magnitude below (the reasoning is in each chapter); the prototype phase replaces them with measurements from the built-in Performance marks and the benchmark suite.

| Metric | Order | Main cost / optimization | Chapter |
|---|---|---|---|
| Cold start (first load of a version) | about 2 RTT + 150–400 ms, plus the app's own start-up of 50–500 ms | SW install, writing the cache, one reload through the SW; SW registration and package transfer in parallel, small files packed | 01 §12, 04 §SDK.8.2 |
| Warm start (direct) | 0–100 ms + the app's own start-up | only waking the SW; prewarming per app (`prewarm(appIds)`) also saves the push and SW install | 01 §5.5 |
| Incremental update transfer | typically 10–200 KB | content-addressed have/want | 01 §8.1 |
| Host↔app call round trip | 0.1–0.5 ms (cross-process, idle) | long tasks on the host's main thread add up; batching; optional router worker | 02 §9.1 |
| App→host→app call | 0.3–1 ms | two cross-process round trips | 02 §9.1 |
| Structured clone | hundreds of MB/s; a 1 MB JSON-like object about 5–20 ms | large data as transferred ArrayBuffers (zero copy on the JS side) or PortStreams | 02 §9.2 |
| Small file write to storage (≤ 64 KiB) | 1–5 ms; group commits reach thousands per second | IDB transactions; merged requests | 03 §3.11 |
| Large file sequential read/write | 200–800 MB/s; Blob reads without copies | one cross-process copy; media through object URLs directly | 03 §3.11 |
| Memory per app instance | a typical SPA 20–60 MB; apps on subdomains of one site usually share a renderer process (on the PSL one day, another 15–80 MB per app); one SW per active app origin, 5–15 MB | by default ≤ 8 live at once (desktop) / ≤ 3 (mobile), LRU hibernation; lazy loading | 04 §SDK.8.1, §SDK.8.4 |
| SDK size | @graftweb/app ≤ 8 KB, @graftweb/host ≤ 20 KB (min+gzip) | no dependencies, tree-shakable; install/unpacking loaded on demand | 04 §SDK.2 |

**The main resource risks**: the apps' total memory (and the process count, once on the PSL) dominates, kept in check by `maxLiveInstances`, LRU hibernation and activation on demand; Safari has no full site isolation, so an app's endless loop freezes the host with it, and the watchdog cannot run then (04 §SDK.8.4) — limiting where apps come from and putting heavy computation in workers are the only answers; in browsers with process isolation, the watchdog reports stuck apps, and the policy can terminate them.

## 6. Confirmed decisions

1. **Allow lists** are secure by default (D8): app methods without allow can be called only by the host (and instances of the same appId), awaited/cancelable events can be subscribed to only by the host, plain events are open; an app can declare `allow: "*"` to let any other app call or subscribe.
2. **Runtime origin**: Graft provides a public runtime origin; organizations are advised to self-host the same static files.
3. **Sites** (D2): a separate site + one subdomain per app, not on the PSL for now; reconsidered later.
4. **Shared storage domain authorization**: `policy.sharedStorage` is `"acl"` by default; shared domains not declared in the manifest are always refused.
5. **Private data when an app is uninstalled**: kept by default (a 30-day trash), configurable by the host.
6. **Outside v1**: apps' own SWs, pulling lazy resources on demand (designed in 06), direct app↔app channels (designed in 05), function/object proxy parameters, multi-device sync, an importmap the host injects for every app; the protocol keeps extension points.
7. **A hard limit on network access**: outside connections are forbidden by default (only origins the grant approved are allowed); on Chromium the iframe carries a `csp` attribute the browser enforces (`policy.enforceCsp`, can be turned off).
8. **WebPod**: Graft does not depend on WebPod; applications that build apps in the browser bring WebPod in themselves, only on the pages that need it (D17).
9. **Data for AI draft previews**: a draft is a derived appId whose private domain starts empty; the host can explicitly give the draft read-only access to the published version's private domain, or copy a snapshot (04 §SDK.11).
10. **Tauri**: the interfaces are settled in v1, the implementation comes after the web version.

## 7. Implementation roadmap (once the design is confirmed)

In dependency order; each phase ends with a runnable end-to-end demo and e2e tests in three engines.

**Phase 0 · Technical validation** (settles several "to be measured" conclusions)
- SW registration and partitioning in third-party iframes: Chromium (with "Block third-party cookies" and Incognito) / Firefox (with private windows and strict mode) / Safari (with ITP) — decides how far `E_RUNTIME_UNSUPPORTED` reaches and whether a new-tab fallback is needed
- How `FetchEvent.resultingClientId` and worker clients behave in the three engines (D6)
- The cost of Cache Storage writes and the memory behaviour of pack + `Blob.slice` (D5)
- Cross-process postMessage round trips and transfer throughput, the support matrix of transferable streams
- Latency of OPFS SAH / createWritable / IDB in the three engines, and WebKit's quota billing
- Process count and memory of N iframes with subdomains of one site (compared with the PSL mode, as data for a later decision)
- A workable way to give each app its own origin in Tauri (WebView2/Android)

**Phase 1 · Loading and the runtime origin**: `@graftweb/protocol` (message and manifest types, JSON Schema), `@graftweb/runtime` (loader, SW, deployment files), the host's registry and RuntimeProvider, `.graft` import, a minimal host/app handshake; a local development runtime origin.

**Phase 2 · Communication**: channels/router, method RPC (timeouts/cancellation/transfer/errors), events (fire-and-forget, awaited chains, cancellation, forwarding on demand, targeted delivery by filter), allow lists and host policy, PortStream, batching, heartbeat.

**Phase 3 · Storage**: the Storage Worker and the StorageBackend abstraction, WebObjectBackend (IDB+OPFS), IDB/memory fallbacks, private domains and shared domain ACLs, the object API, streams and zero-copy Blobs, locks, quotas, watch, multiple tabs.

**Phase 4 · SDK completion and DX**: lifecycle (hibernate/wake/LRU), typed contracts and optional schemas, React bindings and the Web Component, the `@graftweb/pack` CLI, `@graftweb/vite-plugin` (simulated host), `@graftweb/create` templates, `llms.txt` and `describeForAI`, diagnostics.

**Phase 5 · Integration and extensions**: an ERP demo (with an example of an application bringing in WebPod to build and publish an app), the Tauri RuntimeProvider and storage backend, the benchmark suite and tuning.

## 8. Terms

| Term | Meaning |
|---|---|
| Host | the page that embeds Graft (the trusted side); SDK `@graftweb/host` |
| App | an application that is loaded; SDK `@graftweb/app` |
| App package / .graft | all of an app's static files + the `graft.json` manifest; distributed as ZIP |
| PackageIndex / contentHash | the canonical form after installation: an index of path → content hash; the contentHash identifies one package version |
| Grant | the record of what the host's policy approved of the manifest's requests (permissions, CSP widening, shared storage, exported surface) |
| Runtime origin | the origin dedicated to running apps; one per appId: `https://{key}.<runtime origin>/` |
| Loader | the runtime origin's `/__graft/init` (and catch-all) page: handshake, receiving the package, registering the SW |
| Instance | one running iframe of an app, with an instanceId; instances of the same app share an origin |
| Channel | the MessagePort between the host and an instance's current document; set up again after the document navigates |
| Source | the identity of a caller/emitter: `{kind:"host"}` or `{kind:"app", appId, instanceId}`, written only by the host |
| Storage domain | `app:<appId>` (private), `shared:<name>` (named shared), `host:<name>` (exported by the host), `sys:<name>` (internal to Graft) |
| PortStream | a stream over a dedicated MessagePort, with a credit window |
