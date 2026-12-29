<!-- source: ../04-sdk.md sha256:22ebc46e6cf6 -->
> English translation of [04-sdk.md](../04-sdk.md). The Chinese version is authoritative; terms follow the [glossary](glossary.md).

# 04 · SDK API and resource/performance analysis

> Back to the [design overview](README.md)

> This chapter covers the full API surface of the Host SDK and the App SDK, TypeScript typed contracts, the npm packages and their size budgets, framework bindings, how friendly Graft is to AI-generated apps, and a resource and performance analysis.
> The internals of loading and the runtime origin (01), the wire protocol (02) and the storage backends (03) belong to their chapters; this chapter ties them together from the API's point of view, and §SDK.9 sums up what it depends on in each.

## SDK.1 Design principles

1. **Works out of the box, with no configuration**: `createHost({ runtimeOrigin })` + `host.mount(appId, el)` runs an app; on the app side one line, `await connect()`, connects. The defaults cover 90% of cases (the storage backend is detected, OPFS → IndexedDB → memory; default timeouts; default sandbox attributes).
2. **One mental model on both sides**: the host and apps are both **endpoints**, each with `expose / call / on / emit`; the host only has a registry, instance management and the storage backend on top. Calling another app and calling the host use the same API, with `"host"` or an appId as the target.
3. **Types are the contract**: methods and events are defined once as TS types and shared by the host and apps (`@graftweb/protocol` provides only the utility types; users define their contract packages); runtime schemas are optional, with no dependency such as zod forced on anyone.
4. **Secure by default**: the caller's identity comes only from the host (an app cannot state its own); a method without an allow list can be called by the host only (the recommendation of §SDK.4.3); the SDK offers no direct connection that bypasses the host, unless the host turns one on explicitly and binds the identities when it is set up (§SDK.8.5).
5. **No framework, no runtime dependencies, tree-shakable**: the core packages are pure ESM without dependencies; framework bindings are separate thin packages.
6. **AI-friendly**: conventional API names, few overloads, error messages that say how to fix the problem; a JSON Schema for the manifest; a minimal template that needs no build step (§SDK.7).

## SDK.2 npm packages and size budgets

| Package | Contents | Runs in | Size budget (min+gzip) |
|---|---|---|---|
| `@graftweb/protocol` | wire protocol message types and encoding, error codes, contract utility types (`defineContract`, `Transfer<T>`), manifest types and JSON Schema | shared by both sides | ≤ 3 KB (mostly types; the JSON Schema has its own entry, `@graftweb/protocol/manifest.schema.json`) |
| `@graftweb/app` | App SDK core: `connect`, the endpoint (methods/events), lifecycle hooks; the storage API is in the sub-entry `@graftweb/app/storage` (chapter 03's Directory/File/FileHandle/streams/batch/lock/watch), loaded on the first use of `app.storage.*`; the standalone fallback is loaded on demand too | app iframe | core ≤ 10.5 KB; `/storage` ≤ 6 KB |
| `@graftweb/app-fs` (optional) | a `fs.promises` subset adapter, an SQLite-wasm VFS (03 §3.5.3) | app iframe | ≤ 4 KB |
| `@graftweb/host` | Host SDK: `createHost`, the registry, instance management, routing/forwarding, ACL, the storage service; the storage engine and package parsing/ZIP are loaded on first use | host page | core ≤ 48 KB; storage engine chunk ≤ 20 KB; install/ZIP chunk ≤ 9 KB |
| `@graftweb/host/storage` | the built-in backends `webObjectBackend()` (IDB metadata + OPFS contents, the default) / `idbBackend()` / `idbTreeBackend()` / `memoryBackend()`, `detectBackend()`, and `TreeBackend`, the base class of custom backends (03 §3.4); not needed when only a backend name (`"auto"` etc.) is passed. `@graftweb/host/storage-worker` is the Storage Worker entry (the engine inside a worker) | host (page or worker) | counted in the storage engine chunk |
| `@graftweb/host-tauri` | `tauriBackend({ root })` and `ProtocolRuntimeProvider` (01 §10.2) | host (Tauri) | — |
| `@graftweb/runtime` | the runtime origin's static files: the `/__graft/init` loader page (fixed path) + the versioned script `/__graft/init-<ver>.js`, `/__graft/sw.js`, `/__graft/sdk/app.js` (an ESM build of the App SDK, for apps without a build step) (01 §3.4) | runtime origin | init script ≤ 10 KB; sw ≤ 12 KB |
| `@graftweb/react` | host side `<GraftHost> <GraftApp>` and app side hooks such as `useGraft` (two entries, `@graftweb/react/host` and `@graftweb/react/app`) | both sides | ≤ 2 KB each |
| `@graftweb/vue` · `@graftweb/svelte` (later) | the same | both sides | ≤ 2 KB each |
| `@graftweb/pack` | the packing/checking library (the same code as the host's import check at install) + the `graft` CLI (`graft pack / check`, `--json` prints structured issues); pure JS, runs in the browser, Node and WebPod; Node helpers in `@graftweb/pack/node` | build time | not in the runtime |
| `@graftweb/vite-plugin` | app development: generates/checks `graft.json`, runs the app with a simulated host in dev, produces a `.graft` package after `build` | build time | — |
| `@graftweb/create` | template scaffolding (`npm create @graftweb`) (vanilla without a build step / vite-ts; framework templates later) | build time | — |

Reasons and notes:
- The App SDK goes into **every** app's package and is parsed and run in every instance, so its budget is the tightest. Request/response-only libraries like Comlink (about 1.1 KB) and Penpal (about 3–5 KB) are the floor; Graft's endpoint also has awaited event chains, Subscriptions with forwarding on demand, streams and port collection, and reconnecting across navigations, so the core budget is ≤ 10.5 KB (the route binding history shim detection and onNavigate takeover take about 0.2 KB; streams, the standalone fallback, diagnostics and route tracking are on-demand chunks); chapter 03's storage API (handles, streams, batch, lock, watch) is in a sub-entry loaded on demand (≤ 6 KB), so apps that do not use storage do not pay for it.
- The app core is about 9.7 KB now, about 300 B under the budget: the endpoint (`rpc/endpoint`, about 11 KB min) already loads streams, awaited event chains and standalone on demand; what is left is the calling/exposing/subscribing and error serialization every app needs, with no big piece left to split off. New features that go into the core should load on demand (for example, contract Standard Schema validation loads only when a method has `~standard`); only when one really does not fit is the budget reconsidered, rather than squeezing existing features.
- How it is measured: `npm run size` (`scripts/size.mjs`) — esbuild bundling, minification and code splitting, gzip -9. The app entry is `export { connect, defineContract, transfer } from "@graftweb/app"`, the host entry `export { createHost } from "@graftweb/host"`; "core" is the entry chunk plus the chunks it imports statically, the other rows are chunks loaded on first use (app: storage, standalone; host: storage engine, install/ZIP). `--check` fails over budget, and runs in CI.
- The Host SDK is loaded once per host, so its budget is wider than the app's, but the original 20 KB did not count the router and the host's storage service. Measured at 0.2 the core is about 44 KB; with manifest validation out of it, about 43 KB, made of (min): the router about 31 KB (method/event routing, ACL, forwarding, awaited event chains, streams), the host facade and instances about 17 KB, the protocol about 16 KB, the host's storage service with its Directory/File views about 27 KB, the runtime provider about 8 KB, the registry about 6 KB. The budget is 48 KB. Since 0.5 the host's own storage views (Directory/File and the storage session, about 14 KB min, 4 KB gzip) load on the host's first storage use, and the core is about 44 KB. On demand: the storage engine and backends (FsEngine, TreeBackend, IDB/OPFS, about 17 KB) load on the first storage access, and only inside the worker when a Storage Worker is used; package parsing, manifest validation and ZIP (`@graftweb/pack` and `@graftweb/protocol/manifest`, about 8.2 KB, budget 9 KB) load when a package is installed and on storage export/import; unzipping uses the native `DecompressionStream("deflate-raw")` (Chrome 103+/Firefox 113+/Safari 16.4+, 01 §2.1), with no JS inflate bundled; `@graftweb/devtools` (about 4 KB) is a package of its own that the host does not reference.
- A bundler caveat: esbuild's code splitting assigns files by static reachability, so a module re-exported by an index the core uses lands in the core chunk even when unused (Rollup/Vite tree-shake before chunking and are not affected). So the backends are exported from `@graftweb/host/storage` only, and the host does not reach the service through the storage index internally; manifest validation (`validateManifest`, `manifestSchema`) is exported from `@graftweb/protocol/manifest` only, and the protocol entry keeps its constants and types (re-exported by the entry, it landed in the core under esbuild, about 3 KB gzip).
- Later splits (to shrink the host core): (1) the storage service's domain management/sharing/quotas load on first storage use; (2) the router's awaited event chains and stream forwarding load on demand (as the app side's `awaited`/`streams` chunks do).
- The `/__graft/init` page must have a fixed path (the catch-all and `init?to=` both point to it); what is versioned is the script it references, `/__graft/init-<ver>.js`, which can be cached for long (`Cache-Control: immutable`); `sw.js` has a fixed path (a service worker's identity and update checks go by its script URL; its scope comes from `Service-Worker-Allowed`), and pulls in the versioned implementation with `importScripts` (01 §3.4).
- **The App SDK is provided in two ways**: (a) bundled into the app at build time (the app pins the version); (b) the runtime origin serves `/__graft/sdk/app.js`, and the app uses `<script type="module">import { connect } from "/__graft/sdk/app.js"` (the first choice without a build step, and for small AI-generated apps). The wire protocol carries a version range and negotiates capabilities (the hello's `v:[min,max]` + `caps` of 02 §3.1), so the two can coexist.

## SDK.3 Host SDK

### SDK.3.1 Creating a host

```ts
import { createHost } from "@graftweb/host";
import { webObjectBackend } from "@graftweb/host/storage";

const host = await createHost({
  runtime: {
    origin: "https://{app}.run.example.com",   // the runtime origin; omitted, the public runtime origin https://{app}.graftrun.top (DEFAULT_RUNTIME_ORIGIN, which runs the latest runtime and agrees with hosts through the handshake's protocol version range; self-host to pin a version); {app} becomes the key of 01 §3.2 (a salted hash of the appId)
    // or origin: "https://run.example.com"  single-origin path mode: only for development where every app is trusted (01 §3.3 option D), never in production
    originSalt: "…",                         // optional: {app} becomes the key from the salted hash of the appId (01 §3.2), so the raw appId is not exposed
    provider: undefined,                     // optional RuntimeProvider (01 §10): SwRuntimeProvider by default; ProtocolRuntimeProvider for Tauri; DevRuntimeProvider for development
    sandbox: "allow-scripts allow-same-origin allow-forms allow-popups allow-modals allow-downloads", // the default, can be narrowed
    allow: "",                               // the host's upper bound for the iframe's allow; the actual allow = the manifest's permissions.browser approved by the grant ∩ this bound (01 §4). Empty by default: sensitive features (such as clipboard-read) must be requested in the manifest + granted
  },
  storage: webObjectBackend(),      // omitted: detected, webObject(OPFS) → idb → memory (03 §3.4.2); Tauri: tauriBackend({ root })
  // the registry and packages live in host.storage.system("packages") (01 §8, 03 §3.3.4), with the storage backend; memoryBackend() for tests
  policy: {
    defaultMethodAccess: "host-only", // app methods without allow: callable by the host only (the recommended default)
    maxLiveInstances: 8,              // above it, hibernate by LRU (§SDK.8.4)
    callTimeoutMs: 30_000,
    readyTimeoutMs: 15_000,           // a frame whose document says nothing for a third of it (no hello from the loader or the app) is loaded again, once, within the same time limit (while a deployment of the runtime origin spreads, a page and the script it names can come from different versions)
    watchdog: { timeoutMs: 10_000, action: "report" }, // the watchdog (§SDK.8.4): no answer to a ping within timeoutMs = unresponsive (0 turns it off); action "terminate" also terminates
    tabMode: "off",                   // which apps host.openTab may open: "off" (default) | appId[] | "all"; an app in a tab has no sandbox (01 §10.4)
    onNavigateRequest: undefined,     // (req, caller) => boolean | Promise<boolean>: an app asks the host to navigate (§SDK.4.4); the host navigates and answers true, or false to refuse; omitted: not offered
    decideGrant: undefined,           // (manifest, previous) => Grant | Promise<Grant>: at every install or publish of a version, what to grant of what the manifest asks for (01 §2.4); may ask a server or the user; previous is the grant until then (undefined at the first install); the install's grant option overrides fields of the result; omitted: everything asked for (requestedGrant)
    sharedStorage: "acl",             // shared storage domain authorization (03): "declared" | "acl" (default) | (req) => boolean | "r" | "rw" | Promise<…>; anything not declared in the manifest's storage.shared is always refused
    storageQuota: { app: 100 * 2 ** 20, shared: 500 * 2 ** 20 }, // default quota per domain (03 §3.9); precedence: host policy > the manifest's storage.quota > this default
  },
  debug: false,                     // development mode: ACL denials answer E_ACCESS_DENIED + hint; production always E_NOT_FOUND_METHOD (no probing)
  logger: console,                  // or { debug, info, warn, error }
});
```

`createHost` returns `Promise<GraftHost>`: it has to open the registry and detect the storage backend. Whether the runtime origin can run apps in this browser is checked separately, by `host.checkRuntime()` (§SDK.3.2).

### SDK.3.2 The GraftHost interface

```ts
interface GraftHost extends Endpoint<"host"> {
  readonly apps: AppRegistry;          // install/query/uninstall
  readonly instances: ReadonlyMap<InstanceId, AppInstance>;
  readonly storage: HostStorage;       // the host accesses any storage domain directly (the trusted side)

  /** Start an app and mount it in a container; the instance can be listened to before it is ready */
  mount(appId: AppId, container: HTMLElement, opts?: MountOptions): AppInstance;
  /** Start without mounting (background apps, such as scheduled jobs or service apps); the iframe goes into a hidden container the host manages */
  launch(appId: AppId, opts?: LaunchOptions): AppInstance;
  /** Tab mode (01 §10.4): call synchronously in the user's click; only for apps policy.tabMode allows. The instance's mode is "tab", with no frame */
  openTab(appId: AppId, opts?: LaunchOptions & { guard?: boolean }): AppInstance;
  /** Preflight: a hidden probe iframe registers the service worker, opens a cache and reports; once per host page. { frame: "ok" } or { frame: reason, code, message } */
  checkRuntime(): Promise<RuntimeCheck>;
  /** Prewarm per app: push the packages of these apps and activate their runtime origins' service workers (one origin per app, so no generic idle pool; 01 §11). No argument = a few recently used apps */
  prewarm(appIds?: AppId[]): Promise<void>;

  /** Global events: installed / uninstalled / updated / instance(created|ready|crashed|exited|hibernated) / unresponsive / responsive (the watchdog, §SDK.8.4) */
  onLifecycle<K extends keyof HostLifecycleEvents>(type: K, fn: (e: HostLifecycleEvents[K]) => void): Unsubscribe;
  diagnostics(): HostDiagnostics;      // a snapshot of instances, channels, subscriptions, pending calls, storage usage
  dispose(): Promise<void>;
}

interface MountOptions extends LaunchOptions {
  /** The iframe's className / style / title (accessibility); fills the container by default */
  frame?: { className?: string; style?: Record<string, string>; title?: string };
  /** The iframe's height follows the app document's, within [min, max] (1 and 100000 CSS pixels by default); read at mount */
  autoHeight?: boolean | { min?: number; max?: number };
  /** Shown during the first load (none by default; the React binding has a fallback prop) */
  placeholder?: HTMLElement;
}

interface LaunchOptions {
  instanceId?: string;           // given: reusable (returns the instance with that id if it exists); random by default
                                 // with the manifest's instances.multiple: false, another mount/launch returns the existing instance (moveTo if the container differs); a host policy can make it throw E_SINGLE_INSTANCE instead
  prefetchOnly?: boolean;        // only push the package to the runtime origin and activate the service worker, no visible instance (prefetch, 01)
  version?: string;              // the registry's active version by default
  route?: string;                // initial route, e.g. "/orders/42" (the manifest decides how an SPA maps it, 01)
  params?: Record<string, JsonValue>; // launch parameters, app.context.params on the app side
  keepAlive?: boolean;           // not hibernated by LRU
  signal?: AbortSignal;          // aborting the start = terminate
}
```

**Content height (autoHeight)**: dashboard widgets and embedded cards take the height of their content. The host adds `"size":true` to the ctx of the frame name; the runtime origin's context.js (01 §3.5) then watches `<html>` with a ResizeObserver and, at most once a frame and when the height (rounded up) changed, reports it with a window-level message `postMessage({graft:"size", height}, parent origin)` (the parent's origin from location.ancestorOrigins, or else the runtime's hostOrigins, 02 §3.1). An app can also report it itself with `app.reportSize(h)` (over the Channel, `graft.app.size`); from then on context.js reports nothing, for layouts whose height is not that of `<html>`. The host takes reports only from the instance's window and origin, clamps them to [min, max] and limits the rate (the iframe's `height` changes at most once every 50 ms; the last report in between applies when the interval is over); the new iframe of a resumed instance keeps the last height. min is at least 1: browsers do not render an iframe with no area, and its document could not report growing again. An app's own `html, body { height: 100% }` makes the height grow only (the document's height follows the iframe's). Apps that do not get context.js (01 §3.5) can only use `app.reportSize`. React `<GraftApp autoHeight>`, Vue `:auto-height`, Svelte `autoHeight`, `<graft-app auto-height auto-height-min auto-height-max>`.

### SDK.3.3 The app registry

```ts
interface AppRegistry {
  /** Install or update. source: .graft package bytes / a file map / a URL (the host fetches it itself; Graft needs no server but allows one) */
  install(source: PackageSource, opts?: InstallOptions): Promise<InstalledApp>;
  list(): Promise<InstalledApp[]>;
  get(appId: AppId): Promise<InstalledApp | undefined>;
  uninstall(appId: AppId, opts?: { deleteStorage?: boolean; purgeRuntime?: boolean }): Promise<void>; // keeps the app:<id> storage domain by default; purgeRuntime clears the runtime origin's caches (01)
  export(appId: AppId, version?: string): Promise<Blob>;          // pack again as .graft (distribution/backup)
  setActiveVersion(appId: AppId, version: string): Promise<void>; // roll back
  publish(draftId: AppId, opts?: { deleteDraft?: boolean }): Promise<InstalledApp>; // the draft's contents become the new active version of the base appId (no bytes copied again); deletes the draft by default
  versions(appId: AppId): Promise<InstalledVersion[]>;
  /** Whether a package with this content hash is installed (any version of any app), for syncing with a server's catalog */
  has(contentHash: string): Promise<boolean>;
  /** The current grant (a copy) */
  grant(appId: AppId): Promise<Grant>;
  /** Replace the grant without reinstalling (to withdraw something, for example). Frames made afterwards use it; a running instance keeps the CSP, sandbox and allow of its frame until the frame is made again (reload, resume after hibernation, next launch); reload: "running" reloads the app's running instances now. Default "next-launch" */
  setGrant(appId: AppId, grant: Grant, opts?: { reload?: "running" | "next-launch" }): Promise<void>;
  /** Check without installing: a structured list of issues (for AI repair loops) */
  validate(source: PackageSource): Promise<ValidationResult>;
}

type PackageSource =
  | ArrayBuffer | Uint8Array | Blob                     // .graft (zip) bytes
  | { files: Record<string, string | Uint8Array | Blob> } // a file map (what AI/WebPod produce directly, no packing)
  | { url: string }
  | { directory: FileSystemDirectoryHandle };           // install from an OPFS/WebPod workspace directory

interface InstallOptions {
  activate?: boolean;     // true by default: the installed version becomes active; false for "pre-release/canary"
  draft?: boolean;        // install as a draft: the derived appId "<appId>--draft-<n>" (its own origin, grant and private domain, 01 §3.2); installing the same draft again replaces its contents
  keepVersions?: number;  // how many old versions to keep, 3 by default
  trust?: TrustLevel;     // "untrusted" (default) | "trusted"; affects the default sandbox and what may be requested
  grant?: Partial<Grant>; // approve what the manifest requests (uses/storage.shared/exports) in advance; overrides those fields of policy.decideGrant's result (01)
  provenance?: PackageProvenance; // where it came from (such as "ai-generated" + a session id), for auditing (01 PackageIndex)
  expect?: { contentHash: string; appId?: string; version?: string }; // the package this install must be: otherwise E_PACKAGE_MISMATCH, nothing written; when the contentHash is installed already the source is not read (no download), and the version only becomes active as activate says
}

interface InstalledApp {
  appId: AppId; name: string; activeVersion: string;
  manifest: GraftManifest;     // the parsed graft.json (01 defines the schema)
  contentHash: string;         // the package's content hash (01), for caching and deciding whether an instance can be reused
  installedAt: number; size: number;
}
```

Note: the registry holds **package data** (in the host's storage, a 03 backend or a dedicated IDB store), and installing does not touch the network; delivering the package to the runtime origin is 01's job at load time. Installing does: unpack → check the manifest (JSON Schema + semantic checks, such as the entry file existing and method names being valid) → compute the hash → write the registry → fire `installed / updated`; instances running the old version get `graft.lifecycle.update` (`app.onUpdate` on the app side), and whether and when they reload is decided by the manifest's `update` (`"reload" | "prompt" | "next-launch"`) and the host's policy (01 §8.1).

### SDK.3.4 Instances (AppInstance) and their lifecycle

```ts
type InstanceState =
  | "loading"     // the iframe exists; the init page loads, the package is transferred, the service worker registered (01)
  | "booting"     // redirected to the app's start page, waiting for the app to call connect()/ready()
  | "ready"       // handshake done, the app declared itself ready, it can be called
  | "hibernated"  // the iframe is gone; the instance record and a snapshot are kept, resume() brings it back (§SDK.8.4)
  | "crashed"     // not ready in time, channel lost, renderer crashed (iframe unreachable)
  | "terminated"; // ended on purpose, final

interface AppInstance {
  readonly id: InstanceId; readonly appId: AppId; readonly version: string;
  readonly state: InstanceState;
  readonly frame: HTMLIFrameElement | null;  // null when hibernated/terminated; always null in tab mode
  readonly mode: "frame" | "tab";            // "tab": a tab host.openTab opened; it cannot hibernate/moveTo (E_UNSUPPORTED_OPERATION)
  readonly ready: Promise<void>;             // resolves on ready; rejects (GraftError) on crashed/terminated

  /** A remote proxy targeting the instance (calls the methods the app exposes), typed by the contract */
  remote<C extends Contract>(contract?: C): RemoteOf<C>;
  call(method: string, ...args: unknown[]): Promise<unknown>;     // dynamic call
  emit(event: string, payload?: unknown, opts?: EmitOptions): Promise<EmitResult> | void;
  on(event: string, fn: Handler): Unsubscribe;                    // only events this instance emits

  on(type: "state", fn: (s: InstanceState, prev: InstanceState) => void): Unsubscribe;
  on(type: "error", fn: (e: AppRuntimeError) => void): Unsubscribe;   // the app's uncaught errors, console.error (optionally forwarded, §SDK.7.5)
  on(type: "navigate", fn: (route: string) => void): Unsubscribe;     // the app's route changed (SPA; can sync the host's address bar)
  on(type: "title", fn: (title: string) => void): Unsubscribe;
  on(type: "unresponsive" | "responsive", fn: (e: { silentMs: number }) => void): Unsubscribe; // the watchdog (§SDK.8.4)
  readonly unresponsive: boolean;              // the watchdog found it stuck and it has not recovered

  navigate(route: string): Promise<void>;      // ask the app to change route (if the app does not handle it, a full-page navigation by the manifest's SPA rules)
  reload(opts?: { version?: string }): Promise<void>;  // reload with the same instance id, optionally another version
  hibernate(): Promise<void>;
  resume(container?: HTMLElement): Promise<void>;
  /** Move to another container. Note: moving an iframe in the DOM reloads it (browser behaviour); the SDK hibernates and
   *  resumes when needed, or moves it in place where moveBefore() (Chrome 133+'s state-preserving move) is supported */
  moveTo(container: HTMLElement): Promise<void>;
  /** Replace MountOptions.frame: the current iframe gets it at once, and so do iframes made for the instance later (reload, resume after hibernation); without a color-scheme in style, the theme's stays (§SDK.4.1) */
  setFrameAttributes(attrs: { className?: string; style?: Record<string, string>; title?: string }): void;
  readonly frameAttributes: { className?: string; style?: Record<string, string>; title?: string };
  terminate(reason?: string): Promise<void>;  // in tab mode also closes the tab; the user closing the tab terminates the instance (reason "closed")
  focus(): void;                               // focus the tab (tab mode) or the iframe
}
```

State transitions:

```
loading ──(01 load done, redirect)──▶ booting ──(app connect+ready)──▶ ready
   │                                    │                               │  ▲
   └──── timeout/error ───────────────▶ crashed ◀── channel lost/heartbeat failed ──┘  │
ready ──hibernate()/LRU──▶ hibernated ──resume()/called (wake on demand)──▶ loading
any non-final state ──terminate()──▶ terminated
```

Key behaviour:
- **Calls before ready are queued**: a `call` to a loading/booting instance does not fail but waits for ready (within `callTimeoutMs`), so `host.mount(...).remote().foo()` can be written directly.
- **Wake on demand**: a call or event to a hibernated instance triggers `resume` (if the app's manifest declares `wakeOn` or the host's policy allows it; otherwise `GraftError("E_HIBERNATED")`).
- **Crash detection**: an unusual iframe `load` event + the `ready` timeout; a stuck app is reported by the watchdog (§SDK.8.4, the heartbeat of 02 §3.3), which does not change the state. A crashed instance is not restarted automatically (to avoid loops); `on("state")` decides; the React binding has `autoRestart={n}`.
- **Exit**: an app can call `app.exit()` to ask to end; on the `exited` lifecycle event the host terminates it by default.

### SDK.3.5 The host as an endpoint: methods, events, storage

```ts
// A host method (the app calls app.call("host", "erp.getOrder", id))
host.expose("erp.getOrder", async (id: string, ctx) => {
  ctx.caller;          // Source: { kind: "app", appId, instanceId } | { kind: "host" } — written by the host, the app cannot forge it
  ctx.callerVersion;   // the calling app's version (when kind is "app"), for version-dependent compatibility
  ctx.signal;          // aborted when the caller cancels or times out
  return db.orders.get(id);
}, { allow: ["com.acme.*", "com.acme.report"] }); // allow list (wildcards only as a trailing *); omitted = every installed app

// A method that waits for the user (a consent dialog, a file picker): interactive calls have no deadline, only cancellation ends them (02 §5.2)
host.expose("erp.perm.request", (scope: string, ctx) => showConsentDialog(scope, ctx.signal), { interactive: true });

// A group at once (with a contract, see §SDK.5)
host.expose(ErpContract, { getOrder, listOrders }, { allow: "*" });

// The host sends an event to apps (forwarded on demand: only subscribed instances get it)
host.emit("erp.orderChanged", { id: "42" });
// An awaited, cancelable event: goes through the subscribers in a chain, returns the final payload or cancelled
const r = await host.emit("erp.beforeDelete", { id: "42" }, { await: true, cancelable: true });
if (r.cancelled) showToast(r.reason);

// The host subscribes to any app's events (with where they came from)
host.on("report.generated", (payload, ctx) => { ctx.source.appId; });

// Storage (the host is the trusted side and can access any domain)
const dir = await host.storage.domain("app:com.acme.report").root();
const shared = await host.storage.domain("shared:acme.erp/invoices").root();
await host.storage.usage(); // usage per domain, together with navigator.storage.estimate()
```

### SDK.3.6 Errors and diagnostics

Every error the SDK throws is a `GraftError` (defined by `@graftweb/protocol`, serializable across channels):

```ts
class GraftError extends Error {
  code: GraftErrorCode;      // a stable string that AI and programs can branch on
  detail?: JsonValue;        // structured context
  hint?: string;             // one sentence on how to fix it (for developers and AI)
}
type GraftErrorCode =
  // communication (02 semantics)
  | "E_NOT_FOUND_METHOD" | "E_ACCESS_DENIED" | "E_TIMEOUT" | "E_ABORTED" | "E_DISCONNECTED"
  | "E_TARGET_UNAVAILABLE" | "E_HIBERNATED" | "E_SERIALIZE" | "E_REMOTE" | "E_RESERVED" | "E_EXISTS"
  | "E_INVALID_NAME" | "E_BACKPRESSURE" | "E_MESSAGE_TOO_LARGE" | "E_PROTOCOL" | "E_PROTOCOL_VERSION"
  // registry/loading/instances (local to the host)
  | "E_NOT_FOUND_APP" | "E_MANIFEST_INVALID" | "E_PACKAGE_INVALID" | "E_PACKAGE_MISMATCH" | "E_RUNTIME_UNREACHABLE" | "E_CRASHED"
  | "E_RUNTIME_UNSUPPORTED"   // the runtime origin cannot run apps here: detail.reason = "storage-blocked" | "sw-unavailable" | "opener-blocked" | "popup-blocked" | … (01 §9.1, §10.4)
  | "E_SINGLE_INSTANCE"       // the manifest's instances.multiple: false, and the host's policy refuses a second instance
  | "E_UNSUPPORTED_OPERATION" // the instance's mode does not support the operation: hibernate/moveTo in tab mode
  // storage (03; detail.errno has the POSIX name)
  | "E_STORAGE_NOT_FOUND" | "E_STORAGE_EXISTS" | "E_STORAGE_NOT_DIR" | "E_STORAGE_IS_DIR" | "E_STORAGE_NOT_EMPTY"
  | "E_STORAGE_INVALID" | "E_STORAGE_DENIED" | "E_STORAGE_BUSY" | "E_STORAGE_CONFLICT" | "E_STORAGE_QUOTA"
  | "E_STORAGE_CLOSED" | "E_STORAGE_IO" | "E_STORAGE_UNSUPPORTED";
// the full table and meanings are in appendix §4; E_REMOTE: a plain error the other side's handler threw (name/message kept, the stack only in development mode)
```

No probing: in production, a call the caller may not make and a method that does not exist both answer `E_NOT_FOUND_METHOD`; with `createHost({ debug: true })` the answer is `E_ACCESS_DENIED` with a hint, for example "Method 'erp.getOrder' allows ['com.acme.*']; caller is 'org.other.app'. Add the caller to 'allow' when exposing.".

Diagnostics: `host.diagnostics()` returns a snapshot (instances and states, pending calls per channel and the age of the oldest, subscriptions, messages and bytes per second, storage usage per domain); `createHost({ debug: true })` turns on wire tracing (`logger.debug` prints a summary of every message) and exposes the host as `globalThis.__GRAFT__` for DevTools. A DevTools extension panel can come later, not in the first release.

## SDK.4 App SDK

### SDK.4.1 Connecting and the context

```ts
import { connect } from "@graftweb/app";   // or "/__graft/sdk/app.js"

const app = await connect({ timeoutMs: 10_000 }); // the handshake with the host (02); opened outside Graft: see below
app.context;
// {
//   appId: "com.acme.report", instanceId: "i_8f3...", version: "1.2.0",
//   params: { orderId: "42" },        // LaunchOptions.params
//   route: "/orders/42",
//   host: { name: "Acme ERP", sdkVersion: "1.0.0", capabilities: ["storage", "events.await", "transfer"] },
//   locale: "zh-CN", theme: { mode: "dark", tokens?: {...} }   // optional, from the host; a "context" event when they change
//   user?: { id: "u_42", displayName: "Ada", avatar?: "https://…" }, timeZone?: "Asia/Shanghai"   // the same; the host decides whether to give them
// }

// Register methods/subscriptions first, then declare ready: the host lets queued calls through only after ready, so there is no race
app.expose("report.render", async (orderId: string, ctx) => renderTo(orderId), { allow: ["host"] });
app.ready();
```

- `user` and `timeZone` (optional): the host gives them in `createHost({ user, timeZone })` or `host.setContext()`. `user` is for display only: the host passes on only `id`, `displayName` and `avatar` (a URL) and drops every other field (tokens, email and the like); it is not a credential, and an app that must know who the user is calls a host method. `setContext({ user: null })` means no one is signed in. `timeZone` is an IANA name; the host checks it with `Intl.DateTimeFormat` and `setContext` throws a RangeError for one that is not. Apps so need not know the platform's own user API.
- `connect()` is **idempotent**: every call returns the same object (several libraries/components can all call it).
- **Running outside Graft** (opening the app's dev server directly): `connect()` throws `E_TARGET_UNAVAILABLE` after the timeout; `connect({ fallback: "standalone" })` returns a local simulated host instead (unimplemented methods fail, storage uses the current origin's OPFS/memory), for development and AI previews. The dev mode of `@graftweb/vite-plugin` provides a complete simulated host (§SDK.7.4).
- **The theme and language before connect**: the host writes `theme.mode` and `locale` in the frame name of the app's iframe (`"graft:<appId>\n{...,"ctx":{"theme":"dark","locale":"zh-CN"}}"`, the same JSON as the history seed of 07; no tokens and nothing else of the host's: the app can read the frame name; a locale must have the shape of a BCP 47 tag and at most 35 characters, or it is left out; when the frame name's length limit leaves no room the whole ctx is left out), and sets a `color-scheme` style on the iframe (unless MountOptions.frame.style has a `color-scheme`). The runtime origin's `/__graft/context.js` (01 §3.5) uses it to set `<html data-graft-theme="dark" data-graft-locale="zh-CN">` and a `color-scheme` of no specificity before the first paint, so the app's CSS can use `:root[data-graft-theme="dark"]` or `light-dark()` without a flash of the wrong theme. `host.setContext()` updates the iframe's `color-scheme` at once and rewrites the frame name (for later documents to read); a connected app gets a context event and the SDK updates the attributes on `<html>`. Apps whose policy only accepts nonces or uses `'strict-dynamic'` do not get context.js (01 §3.5) and have no theme before connect; the iframe's `color-scheme` still applies.
- **Naming theme tokens**: the keys and values of `theme.tokens` are for the host and its apps to agree on; Graft does not check them. The names of shadcn/ui's CSS variables (without `--`) are recommended: background, foreground, card, card-foreground, popover, popover-foreground, primary, primary-foreground, secondary, secondary-foreground, muted, muted-foreground, accent, accent-foreground, destructive, border, input, ring, radius, with CSS values (colors, lengths). An app writes them as CSS variables of its own (`--primary` and so on), so apps that use shadcn/ui, or Tailwind theme variables of the same names, need no mapping; when the host gives only some of them, the app's own defaults stay for the rest.
- **Reconnecting after a full-page navigation**: a full-page navigation inside the app (not an SPA) drops the channel; when the new page calls `connect()` again, the SDK resumes the session of the same instanceId (01/02 hand over the port again), and the host's subscription table is rebuilt for the new page.

### SDK.4.2 The GraftApp interface

```ts
interface GraftApp extends Endpoint<AppId> {
  readonly context: AppContext;

  // —— methods ——
  expose(name: string, fn: MethodImpl, opts?: ExposeOptions): Unsubscribe;
  expose<C extends Contract>(contract: C, impl: ImplOf<C>, opts?: ExposeOptions): Unsubscribe;
  // ExposeOptions.context: "last" (default, fn(...args, ctx)) | "first" (fn(ctx, ...args); a contract's implementation is typed ImplOf<C, "first">); the same on the host and in apps (§SDK.5.2)
  call(target: Target, method: string, ...args: unknown[]): Promise<unknown>;
  remote<C extends Contract>(target: Target, contract?: C): RemoteOf<C>;
  /** A view with call options: app.with({ timeoutMs, signal }).call(target, method, ...args) */
  with(opts: CallOptions): Pick<GraftApp, "call" | "remote" | "emit">;
  requestPort(opts: { purpose: string }): Promise<MessagePort>;  // an extra port (a Worker/SW talking to the host directly, 02 §3.4)

  // —— events ——
  on(event: string, fn: Handler, opts?: { from?: "host" | AppId | "*" | Array<"host" | AppId>; priority?: number }): Subscription;
  once(event: string, opts?): Promise<unknown>;
  emit(event: string, payload?: unknown, opts?: EmitOptions): Promise<EmitResult> | void;
  declareEvent(name: string, opts: { allow?: AccessList; await?: boolean; cancelable?: boolean }): void;
  onState(fn: (s: "connecting" | "ready" | "disconnected") => void): Unsubscribe;

  // —— storage (the entry to 03's object API) ——
  readonly storage: {                          // full semantics in 03 §3.5
    app(): Promise<Directory>;                 // the root of the private domain app:<appId>
    shared(name: string): Promise<Directory>;  // shared:<name>; must be declared in the manifest and authorized by policy.sharedStorage, otherwise E_STORAGE_DENIED
    batch(fn: (b: BatchBuilder) => void, opts?: { signal?: AbortSignal; timeoutMs?: number }): Promise<NodeInfo[]>; // atomic batch commit
    lock<T>(name: string, fn: () => Promise<T>, opts?: { mode?: "exclusive" | "shared"; signal?: AbortSignal; timeoutMs?: number }): Promise<T>;
    estimate(): Promise<{ domainUsage: number; domainQuota: number; originUsage: number; originQuota: number; persisted: boolean }>;
    readonly persistent: boolean;              // false when the backend fell back to memory
  };

  // —— lifecycle ——
  ready(): void;
  onSuspend(fn: () => void | Promise<void>): Unsubscribe;   // about to hibernate: save state (within 3 s); wraps the host event graft.lifecycle.suspend
  onUpdate(fn: (e: { version: string }) => void | false): Unsubscribe; // a new version was installed (graft.lifecycle.update, awaited and cancelable: return false to postpone the reload)
  onResume(fn: (snapshot?: JsonValue) => void): Unsubscribe;   // graft.lifecycle.resume
  setSnapshot(data: JsonValue): void;           // a small state (≤ 64 KB) the host keeps while hibernated and hands back on resume
  setTitle(title: string): void;                // the host can show it as a tab/window title
  reportRoute(route: string): void;             // an SPA route change (router adapters call it automatically)
  reportSize(height: number): void;             // the document's height, for autoHeight (§SDK.3.2); the runtime origin's own reports stop
  navigateHost(to: string | { app: AppId; route?: string }, opts?: { newTab?: boolean; replace?: boolean }): Promise<void>; // ask the host to navigate (§SDK.4.4)
  exit(): void;
}

type Target = "host" | AppId | { app: AppId; instance: InstanceId };   // without an instance, the primary instance is chosen by 02 §5.4
interface CallOptions { signal?: AbortSignal; timeoutMs?: number; transfer?: Transferable[]; waitForProviderMs?: number; retry?: number }
interface EmitOptions {
  await?: boolean; cancelable?: boolean; timeoutMs?: number; transfer?: Transferable[];
  subscriberTimeoutMs?: number;            // timeout per subscriber, 3000 by default (02 §6.3)
  onError?: "continue" | "abort";          // a subscriber fails/times out: continue by default
}
type Source = { kind: "host" } | { kind: "app"; appId: AppId; instanceId: InstanceId };  // the same shape as on the wire
type EmitResult<P = unknown> =
  | { cancelled: false; payload: P; errors: { by: Source; error: GraftError }[] }
  | { cancelled: true; payload: P; by: Source; reason?: string; errors: { by: Source; error: GraftError }[] };
/** What on() returns: call it to unsubscribe; subscribed resolves once the host registered the subscription and the relevant sources got the interest (02 §6.5) */
type Subscription = Unsubscribe & { subscribed: Promise<void>; onRevoked(fn: (e: GraftError) => void): void };
type AccessList = "*" | "host" | Array<"host" | AppId | string /* trailing wildcard "com.acme.*" */>;
```

The event handler's signature (subscribers update the payload / cancel in awaited events):

```ts
app.on("erp.beforeDelete", (payload, ev) => {
  ev.source;               // { kind: "host" } | { kind: "app", appId, instanceId } — guaranteed by the host
  ev.awaitable; ev.cancelable; ev.signal;   // signal: aborted when the event times out or the emitter aborts
  // a return value other than undefined is the new payload; otherwise the (possibly modified in place) payload is used
  if (payload.id === "locked") return ev.cancel("the record is locked");   // later subscribers do not get it
  return { ...payload, checkedBy: app.context.appId };          // the return value is the next subscriber's payload (undefined = unchanged)
});
```

### SDK.4.3 Access control defaults (secure by default)

| What | Without `allow` | Why |
|---|---|---|
| Methods the host exposes | every installed app may call | the host offers a service on purpose, usually to all apps; sensitive methods should be narrowed explicitly |
| Methods an app exposes | **the host only** (and other instances of the same appId); the app can allow any other app with `allow: "*"`, or list appIds / trailing wildcards | AI-generated apps often do not think about security; by default other apps cannot call, so an omission fails on the safe side, and the error's hint says how to open it |
| Events an app declares/emits | subscribers: the host + every app (**plain** events); **awaited/cancelable** events: the host only | an awaited event lets subscribers rewrite the payload or cancel, which amounts to "can affect the emitter", so it is narrowed by default |
| Shared storage domains | must be declared in the manifest's top-level `storage.shared`; then `policy.sharedStorage` decides (default `"acl"`: per-domain ACL) | details in 03 |

They can also be declared in the manifest (`exports.methods / exports.events` of `graft.json`, schema by 01); the manifest's declaration and the `allow` of `expose` in code are **intersected** — the manifest is the static permission surface the host can review at install and show to the user, and code cannot widen it.

### SDK.4.4 Asking the host to navigate

An app's iframe has no `allow-top-navigation` (01 §4): `<a target="_top">` and `top.location = …` fail. To go to another page of the host or to another app, the app calls `app.navigateHost(to, { newTab?, replace? })`, and the host decides and navigates:

- `to`: a path of the host page (a same-origin path starting with `/`, with a query and hash if needed; not starting with `//`, no backslashes or control characters), or `{ app, route? }` (route `/` by default).
- On the host: `policy.onNavigateRequest(req, caller)`, with `req` `{ to, hostUrl, newTab, replace }`. For a path, `hostUrl` is the path; for `{ app, route }`, when the page has a route binding of that app (07), `hostUrl = binding.hostUrlFor(route)`, otherwise null and the host maps it with its own routes (or mounts the app). The host navigates with its own router (an SPA's `router.navigate(hostUrl, { replace })`, `window.open(hostUrl, "_blank", "noopener")`) and answers true, or answers false to refuse. Graft does not change the location itself: only the host knows its router. `caller` is the app instance that asks (a Source).
- The request has no deadline (as interactive methods, §SDK.3.5): the host may ask the user first (unsaved changes, say). On the app's side: true resolves; false rejects with `E_ACCESS_DENIED`; an answer that is not a boolean refuses and is logged as an error; an invalid `to` rejects with `E_SERIALIZE` without asking the host.
- Off by default: without `onNavigateRequest`, the welcome's capabilities have no `"navigate-host"` (`app.context.host.capabilities`), `graft.describe` and `describeForAI` do not list it, and calls reject with `E_UNSUPPORTED_OPERATION`; earlier hosts answer `E_NOT_FOUND_METHOD`. An app checks the capabilities first, and falls back to its own way (showing the link, say) without it.
- On the wire it is the built-in method `graft.app.navigate(to, opts)` of the reserved namespace (02 §4). The history script does not turn clicks on `target="_top"` links into such requests yet.

### SDK.4.5 Host-level UI (graft.ui)

An app's dialogs and toasts cover its own iframe only, and while the focus is in the iframe the host's global shortcuts (⌘K) get no keys. The standard contract `graftUi` (`@graftweb/protocol`, exported by the host and app packages too) defines UI a host may offer:

```ts
graft.ui.toast(message, { kind?: "info" | "success" | "warning" | "error", durationMs? }): void
graft.ui.confirm(message, { title?, confirmLabel?, cancelLabel?, destructive? }): boolean      // interactive
graft.ui.prompt(message, { title?, defaultValue?, placeholder?, confirmLabel?, cancelLabel? }): string | null  // interactive; null when cancelled
graft.ui.shortcut(keys): void   // a key combination the app did not handle, such as "Mod+K"
```

- The host implements what it offers: `host.expose(graftUi, { toast, confirm, prompt, shortcut })`, or some of them by name (`host.expose("graft.ui.toast", fn)`). Only the host can expose `graft.ui.*` (apps get `E_RESERVED`). confirm and prompt are marked interactive in the contract (`method({ interactive: true })`, §SDK.5.1): no call deadline, they wait for the user.
- Discovery: the `graft.ui.*` methods the host exposes are named in the welcome's capabilities (`app.context.host.capabilities`, such as `"graft.ui.confirm"`) and in `graft.describe` / `describeForAI` (the only `graft.*` methods listed there). Capabilities are set when a document connects: the host exposes them before mounting apps.
- On the app's side (`@graftweb/app/ui`, a module of its own, not in the app core): `hostUi(app)` gives typed `toast / confirm / prompt / shortcut` and `has(name)`; when `has` is false the app draws its own (calling what the host does not offer rejects with `E_NOT_FOUND_METHOD`).
- Forwarding shortcuts: `forwardShortcuts(app, ["Mod+K", "Escape"])` listens to keydown on the window (bubbling, so the app's own handlers come first): a listed combination that was not `preventDefault`-ed, not part of an IME composition, while the host offers `graft.ui.shortcut`, has its default prevented and goes to the host as listed. `Mod` is Meta on Apple platforms and Ctrl elsewhere; the order of modifiers does not matter (`normalizeShortcut`), and letters and digits match the physical key (e.code). The app decides the list; the host gets only what it lists.

## SDK.5 Typed contracts

The goal: define methods and events in one place, so that the host implementing them and an app calling them (or the other way round) both get full type checking and completion; runtime validation is optional.

### SDK.5.1 Definition

```ts
// contracts/erp.ts — a plain TS module; it can be an npm package of its own (@acme/erp-contract), or be copied into an app
import { defineContract, method, event, transfer } from "@graftweb/protocol";

export const Erp = defineContract("erp", {
  methods: {
    getOrder: method<(id: string) => Order>(),
    exportCsv: method<(query: OrderQuery) => Transfer<ArrayBuffer>>(),  // the result is declared as a zero-copy transfer
    importCsv: method<(data: Transfer<ArrayBuffer>) => { rows: number }>(),
  },
  events: {
    orderChanged: event<{ id: string }>(),
    beforeDelete: event<{ id: string; reason?: string }>({ await: true, cancelable: true }),
  },
});
```

- `method({ interactive: true })`: the method waits for the user (a confirmation, a file picker); implemented by the host it is interactive (no call deadline, §SDK.3.5).
- At runtime the object `defineContract(namespace, spec)` returns carries only **names and flags** (the method names, the events' awaitable/cancelable, optional schemas); the types are carried by generics, so it costs almost nothing in size.
- A method's full name = `namespace.method` (`erp.getOrder`), fully interchangeable with the string API without contracts.
- Name checks (as in 02 §4.4): a full name must match `/^[a-z][a-z0-9-]*(\.[a-z][a-z0-9-]*)*$/i` (camelCase is valid) and be ≤ 128 characters, otherwise `defineContract` throws `E_INVALID_NAME`; a namespace that is `graft` or starts with `graft.` throws `E_RESERVED` (except the host's built-in contracts). Subscription patterns allow a wildcard only as the last segment, `ns.*`.
- `Transfer<T>` is a type marker: when the contract declares a parameter/result as a transfer, the SDK puts its ArrayBuffers/MessagePorts/ReadableStreams in the transfer list automatically (02 owns the wire semantics). In the dynamic API, wrapping a value with `transfer(buf)` does the same.

### SDK.5.2 Use

```ts
// the host implements
host.expose(Erp, {
  async getOrder(id, ctx) { return db.get(id); },
  async exportCsv(q) { const buf = await build(q); return transfer(buf); },
  async importCsv(data) { return { rows: parse(data) } },
}, { allow: ["com.acme.*"] });

// the app calls
const erp = app.remote("host", Erp);
const order = await erp.getOrder("42");           // type: Order
erp.getOrder(42);                                  // ✗ compile error
app.on(Erp.events.beforeDelete, (p, ev) => ...);  // p's type is inferred; ev.cancel is available (because it is cancelable)
await app.emit(Erp.events.orderChanged, { id: "1" });
```

**Where ctx comes**: an implementation gets `(...args, ctx)` by default (`ImplOf<C>`). A caller that leaves optional arguments out sends fewer of them, and ctx moves to an optional parameter's place, against its type; `expose(name | contract, fn, { context: "first" })` gives ctx as the first parameter (`ImplOf<C, "first">`), whatever the caller sends. When a contract method declares `args` schemas, the SDK first gives the arguments up to the schemas' number (as undefined), checks them, then adds ctx, so ctx is where the type puts it in either position; arguments beyond the schemas' number are still passed to the implementation as they are (before ctx). Without schemas the number of parameters is not known at run time and nothing changes; methods with optional parameters should use `context: "first"`.

`RemoteOf<C>` maps each method to `(...args) => Promise<Awaited<R>>`, and gives every method `.with({ signal, timeoutMs })` to pass call options without cluttering the parameters: `erp.getOrder.with({ signal, timeoutMs: 5000 })("42")` (`.with()` returns a function with the same signature; not `.call`, which would clash with Function.prototype.call). The dynamic call has the same shape: `app.with({ signal }).call("host", "erp.getOrder", "42")`. The options are always `CallOptions`: `signal / timeoutMs / transfer / waitForProviderMs / retry` (semantics in 02 §5.2).

### SDK.5.3 Optional runtime schemas

```ts
import * as v from "valibot";            // or zod / arktype: any library implementing Standard Schema (standardschema.dev)
export const Erp = defineContract("erp", {
  methods: { getOrder: method({ args: [v.string()], returns: OrderSchema }) },  // the types are inferred from the schema
});
```

- The interface is **Standard Schema** (implemented by zod 3.24+, valibot 1.0, arktype); Graft depends on no schema library.
- Where it validates: the **callee** validates the arguments when it exposes with a contract (a defence against untrusted apps), and the implementation gets the schema's output (which may be transformed); the **caller** validates the result when it calls through a contract, `remote(target, Contract)` (only when the contract declares `returns`; a `call` without a contract does not validate). A failure is `E_SERIALIZE` with `detail.issues` `[{ at: "args[i]" | "result", message, path? }]`; async validation is supported too. Each side defends itself against the other; methods the host exposes to untrusted apps should really have schemas.
- Size: the App SDK's validation code is a separate chunk loaded on demand (`@graftweb/protocol/standard-schema`); apps whose contracts have no schemas never load it.
- Schemas can also be exported as JSON Schema (where the library supports it), to generate API descriptions for AI (§SDK.7.2).

### SDK.5.4 Sharing types across apps

Apps share no build (AI generates each, and each is published on its own). The approach:
1. A contract is a plain TS source file. The host can "publish a contract" in its registry (`host.contracts.publish(Erp)` keeps its `.d.ts` text and JSON Schema), and AI generating a new app gets it from the host and puts it in the project (such as `graft add-contract erp`, anywhere the `@graftweb/pack` CLI runs).
2. Runtime introspection: `app.call("host", "graft.describe")` returns a `CapabilityDescription` (`@graftweb/protocol`): the host methods the caller may call, the host events it may subscribe to, the methods it may call and the declared events it may subscribe to in other running apps, and the published contracts (`host.contracts.publish(Erp, { source })`). Only what the caller may access is listed; allow lists appear only in the host's description; `graft.*` is not listed (the SDK's documentation covers it), but for the `graft.ui.*` methods the host offers (§SDK.4.5). Descriptions and JSON Schemas come from `expose(name, fn, { description, schema: { params, returns } })`, `declareEvent(name, { description, schema: { payload } })`, `host.defineEvent` or a contract's `method({ description, jsonSchema })`. This is how AI discovers capabilities at runtime, and it can generate documentation; `createRouter({ describe: false })` turns it off.

## SDK.6 Framework bindings

### SDK.6.1 React (host side)

```tsx
import { GraftHostProvider, GraftApp, useGraftHost, useInstance } from "@graftweb/react/host";

<GraftHostProvider options={{ runtime: { origin: "https://{app}.run.example.com" } }} fallback={<Spinner/>}>
  <GraftApp
    appId="com.acme.report"
    params={{ orderId }}            // on change: a "context" event by default, not a reload
    route={route} onRouteChange={setRoute}
    keepAlive                        // hibernate rather than terminate when the component unmounts (fast to come back after a route change)
    fallback={<Skeleton/>} errorFallback={(err, retry) => <Err onRetry={retry}/>}
    onReady={inst => ...}
    style={{ height: 600 }}          // the root element's className/style
    frame={{ className: "rounded-lg", style: { colorScheme: "dark" } }}   // the iframe's own class/style; a change updates the current frame
  />
</GraftHostProvider>
```

- `<GraftApp>` debounces StrictMode's double mount (a mount→unmount→mount within one effect cycle reuses the instance), so it does not start twice.
- Unmounting: `terminate` by default; with `keepAlive`, `hibernate`, and resume on the next mount by `instanceId` (default = appId + the component's key).
- `useInstance(appId | instanceId)` returns the instance and its `state`; `useHostMethod(name, fn, opts?)` and `useHostEvent(name, fn, opts?)` register host methods and subscriptions for the component's lifetime (always calling the latest fn).
- A `params` change reaches the app through `instance.setParams()` as a `graft.context` event; a controlled `route` change calls `instance.navigate()`; `errorFallback(error, retry)` is shown when the instance crashes, and `autoRestart={n}` restarts it n times first. A change of `frame` (and `title`) applies to the current iframe through `instance.setFrameAttributes()`, and stays when hibernation and resume make the iframe again; Vue's `frame` prop, the `frame` parameter of Svelte's `graftApp`, and the `frame-class`/`frame-style` attributes of `<graft-app>` do the same.

### SDK.6.2 React (app side)

```tsx
import { GraftProvider, useGraft, useRemote, useGraftEvent, useStorageFile } from "@graftweb/react/app";

<GraftProvider fallback={<Loading/>} standalone="mock">  {/* renders its children only after connect, and calls app.ready() itself */}
  <Page/>
</GraftProvider>

function Page() {
  const app = useGraft();
  const erp = useRemote("host", Erp);
  useGraftEvent(Erp.events.orderChanged, p => refetch(p.id));
  const [text, save] = useStorageFile("app", "notes.md");   // read/write + change subscription (wraps 03's file.watch())
}
```

Route adapters: `useGraftRouteSync(location, navigate)` (two-way: it reports the router's location, and the host's `instance.navigate()` calls `navigate`) depends on no particular router library; with react-router write `useGraftRouteSync(loc.pathname + loc.search + loc.hash, useNavigate())`, and similarly for vue-router. Without an adapter the SDK reports routes itself by listening to `popstate` and wrapping `history.pushState` (can be turned off).

### SDK.6.3 Other frameworks

Vue (`@graftweb/vue`: the `<GraftHostProvider>`/`<GraftApp>` components and composables such as `provideGraftHost`/`useHostMethod`; on the app side `<GraftProvider>`, `useGraft`/`useRemote`/`useGraftEvent`/`useStorageFile`, and `useGraftRouteSync(router)` for vue-router), Svelte (`@graftweb/svelte`: plain modules, compatible with Svelte 4/5 — on the host side the `use:graftApp` action and the `instanceOf`/`instanceState` stores, on the app side `setGraft`/`getGraft`/`graftContext(app)`, the `storageFile` store, `onGraftEvent`/`graftMethod`/`graftRouteSync`, which clean up with the component when called during its initialization), and a Web Component `<graft-app app-id="...">` (host side, no framework, for embedding in any page). The Web Component is in `@graftweb/host/element`: `defineGraftElement(host, name = "graft-app")` registers the element; attributes `app-id`, `instance-id`, `route`, `version`, `keep-alive`, `params` (JSON), where a `route`/`params` change is a `navigate`/`setParams`; moving the element in the document keeps the instance, removing it terminates the instance (hibernates with `keep-alive`); events `graft-state`, `graft-navigate`, `graft-error`; `element.instance` is the `AppInstance`.

## SDK.7 Friendliness to AI-generated apps

The scenario: the AI assistant inside an ERP is asked for "a dashboard of overdue receivables per customer", and generates and publishes an app in the browser. To make this path succeed often and iterate well:

### SDK.7.1 A minimal template (no build step)

```
my-app/
  graft.json
  index.html
```

```json
{
  "$schema": "https://cdn.jsdelivr.net/npm/@graftweb/protocol@0/schema/graft.v1.json",
  "graft": 1,
  "id": "com.acme.overdue-board",
  "name": "Overdue receivables",
  "version": "0.1.0",
  "entry": "/index.html",
  "uses": { "methods": ["erp.listInvoices"] },
  "storage": { "shared": [{ "name": "acme.erp/invoices", "access": "r" }] }
}
```

```html
<!doctype html><meta charset="utf-8"><title>Overdue receivables</title>
<div id="root">Loading…</div>
<script type="module">
  import { connect } from "/__graft/sdk/app.js";
  const app = await connect();
  const rows = await app.call("host", "erp.listInvoices", { overdue: true });
  document.getElementById("root").textContent = JSON.stringify(rows);
  app.ready();
</script>
```

- Manifest fields (01's final schema decides) are as few as possible, with defaults; `$schema` points to the public JSON Schema, so AI and editors can both check and complete.
- The runtime origin serves `/__graft/sdk/app.js`, which apps without a build step import directly — the most reliable path for AI-generated "small apps": no dependencies to install, no build to fail. A third-party library goes into the package with the app (such as `vendor/preact.mjs`, imported by a relative path), or into an importmap in the app's own HTML. (An importmap the host injects for every app is an open question for v2, see §SDK.11.)
- There is a template with a build too: `npm create @graftweb my-app -- --template vite-ts` (framework templates later); `npm create @graftweb` works in WebPod (node-fast + hostExec, the build runs in the browser).

### SDK.7.2 Context for AI

- `@graftweb/app` ships `llms.txt` (an API cheat sheet and 10 rules: expose before ready, use app.storage for files rather than localStorage, namespace method names, and so on) and its complete `.d.ts`.
- The host can generate a description of "what this host offers" at runtime: `host.describeForAI({ forApp?: appId })` prints Markdown (`describeToMarkdown(host.describe({ forApp }))`: the host methods that may be called, with their signatures/JSON Schemas and how to call them, the events that may be subscribed to and how, the methods other apps expose and allow calling, the sources of published contracts). The ERP's AI assistant puts it in its prompt, with no documentation written by hand. The shared storage domains available are not listed yet (later).

### SDK.7.3 An integration example: building and publishing in the browser with WebPod

Graft does not depend on WebPod, and the host need not be cross-origin isolated. Below is the flow for **an application using Graft** that brings in WebPod itself (only on the pages that build, such as an AI workbench); Graft takes part only in `validate / install / mount / publish`.

```mermaid
sequenceDiagram
  participant AI as The application's AI
  participant Pod as WebPod (in the browser)
  participant H as Graft host
  participant R as Runtime origin iframe
  AI->>Pod: write /workspace/app/* (pod.fs)
  AI->>Pod: pod.spawn("npm",["run","build"]) (skipped for the template without a build)
  Pod-->>AI: exit code + output
  AI->>H: host.apps.validate({ directory | files })
  H-->>AI: ValidationResult (structured issues, with hints)
  AI->>H: host.apps.install(files, { draft: true })  // a draft: the derived appId "<appId>--draft-<n>", with its own origin and grant (01 §3.2)
  AI->>H: host.mount(draftId, previewEl)
  H->>R: load (01)
  R-->>H: error / console / unhandledrejection (SDK.7.5)
  H-->>AI: runtime diagnostics → repair loop (install the same draft again, pushed incrementally)
  AI->>H: host.apps.publish(draftId)  // once the user agrees: the contents become the appId's new active version (content-addressed, nothing copied again), the draft is deleted
```

- A draft gets a derived appId rather than being "an inactive version of the same appId", because v1 cannot run two versions of one app at once (01 §8.2), and the published version may be in use while the draft is previewed. Allow-list wildcards do not match derived ids implicitly (`com.acme.*` does not match `com.acme.x--draft-1`), and the grant is decided separately; the draft's private domain `app:<appId>--draft-<n>` starts empty (previewing with real data: see §SDK.11). When no parallel preview is needed (for example, the app is not in use), `install(source, { activate: false })` and then `reload({ version })` works too.
- `@graftweb/pack` is a pure JS library: it can be called on the host page directly (not in the pod), or run as a CLI in the pod; it takes a file map or a directory, and returns the `.graft` bytes and a `ValidationResult`.
- Installation takes `{ directory: FileSystemDirectoryHandle }` and `{ files }`: files of the pod's workspace, read through `pod.fs`, are installed directly, with no zip in between (zip is only for export/distribution).
- If the application wants AI to read and write an app's data in the pod (debugging, migration scripts, test data), its own code can sync or mount it with `host.storage.domain(id)` (the host is the trusted side) and the pod's file API; Graft has no WebPod-specific package.
- Versions: AI bumps `0.1.N` with every iteration; `keepVersions` keeps rollbacks possible; inactive versions can be previewed without affecting users of the active one.

### SDK.7.4 Development and preview

The dev mode of `@graftweb/vite-plugin` puts a "simulated host" page (`/__graft/dev`) on the app's dev server, which loads the app itself in an iframe and provides host method stubs (generated from contracts, answering with the schema's example data or implemented in `graft.dev.ts`), in-memory storage and an event panel, and a panel that changes the host's context (light or dark theme and tokens, locale, params: as `host.setContext()` does, it rewrites the iframe's `color-scheme` and frame name and sends the app a context event). Run `vite dev` in WebPod and preview it through `pod.net.expose` to see that page.

Opened as `localhost`, the simulated host puts the app on an origin of its own, `http://{app}.localhost:<port>` (the same dev server; `{app}` is the origin key of 01 §3.2): the iframe's `sandbox`/`allow` and the CSP (with `frame-ancestors`) follow the grant the manifest asks for, with the security response headers of 01 §5.4, so that cross-origin behaviour, CSP and storage partitioning match production; the service worker, COEP and the manifest's `headers` rules are not simulated. Opened under any other name (a LAN address, a `pod.net.expose` domain), there is no subdomain to use, and the app shares the simulated host's origin; so does `graft({ dev: { appOrigin: "same" } })`.

### SDK.7.5 Runtime diagnostics sent back

The manifest's `diagnostics: boolean | { errors?: boolean; console?: boolean; early?: boolean }` (as in 01 §2.4 and the appendix): `errors` (default true) — the App SDK catches `error` and `unhandledrejection`; `console` (default false) — it catches `console.error/warn`; `early` (default false) — the service worker injects `early.js`, which catches errors before connect and reports them in a window-level `diag` message (01 §5.4, 02 §3.1). `diagnostics: false` turns everything off, `true` means all defaults. They reach the host throttled (≤ 20 per second, ≤ 4 KB each) as `instance.on("error")`. This is the key input of AI's "generate–run–fix" loop.

## SDK.8 Resource and performance analysis

The numbers below are orders of magnitude, estimated from the public process model documentation of Chromium/Firefox and common measurements (marked "est."); the implementation must calibrate them with the benchmarks of §SDK.8.7.

### SDK.8.1 Process model and memory

| Browser | Processes of cross-site iframes | What it means for Graft |
|---|---|---|
| Chrome/Edge desktop | Site Isolation: processes per **site** (scheme + eTLD+1); a cross-site iframe is an OOPIF in a renderer process of its own. Several iframes of the same site (even on different subdomains) usually share one process (adjusted by process limits and memory pressure) | the runtime origin is a different site from the host ⇒ apps are not in the host's process (good isolation of crashes and jank). In the default deployment (a separate site + one subdomain per app, `*.run.example.com`, not on the PSL) the apps are one site and usually **share one** renderer process; if the runtime origin were put on the Public Suffix List one day, each subdomain would be a site of its own ⇒ **one process per app** |
| Chrome Android | isolates only some sites (ones logged into, ones declaring COOP), and falls back to sharing when memory is low | on mobile, app iframes may often be in the host's process; security cannot rely on process isolation (it relies on the same-origin policy itself; process isolation is defence in depth) |
| Firefox (Fission) | processes per site, like Chrome | the same |
| Safari | iframes usually share the top-level page's WebContent process (no full site isolation) | no process cost, but an app's endless loop freezes the host with it, and the watchdog cannot run then (§SDK.8.4) |

Memory, orders of magnitude (desktop Chrome, est.):

| Item | Order | Notes |
|---|---|---|
| Base cost of a new renderer process | 15–40 MB | V8 isolate, Blink's base structures; another iframe in the same process adds only its document (about 2–10 MB for an empty page) |
| Minimal app (vanilla + App SDK) | 3–8 MB JS heap + DOM | |
| Typical React/Vue SPA app | 20–60 MB | framework + components + data |
| Heavy app (charts of large data, editors) | 100 MB+ | |
| Runtime origin service worker | one SW thread/process per runtime origin, about 5–15 MB; the browser ends it after about 30 s idle | one origin per app ⇒ one SW per active app |
| The Host SDK itself | < 1 MB | registry index, subscription table; package data does not stay in memory (it is in storage) |

Estimate: 10 typical apps running at once, in the default deployment (apps on one site, sharing a process), take about 15–40 MB + 10×(20–60) MB ≈ 250–650 MB (plus one SW per active app); with the runtime origin on the PSL (one site per app), add 10×(15–40) MB of processes ⇒ about 400–1000 MB. **Conclusions**:
- The recommended default is `maxLiveInstances = 8` (desktop) / `3` (mobile, adjusted automatically when `navigator.deviceMemory ≤ 4`), with the rest hibernated.
- Runtime origin isolation (01 §3.3): **by default** a runtime origin on a site separate from the host, one subdomain per app, **not on the PSL**. The runtime origin usually stores no data (app data is on the host side, 03), so being a different site from the host is enough to keep apps from affecting the host's domain; the apps are on different origins, so the same-origin policy isolates their DOM, storage and SWs. A side benefit is that apps share a renderer process, which saves memory.
- Known risks (kept on record): ① a same-site cookie channel — an app can set a cookie with `Domain=run.example.com` that other apps read, usable as a covert channel between apps or for cookie tossing; the runtime origin's server neither sends nor reads cookies, and Graft does not rely on cookies, so the impact is limited to apps misusing them themselves. ② a shared process — apps in one process could in theory use Spectre-like side channels on each other. A possible hardening for later: put the runtime origin on the PSL (each app a site and a process of its own), at the cost of more processes and memory (see the estimate above), still kept in check by LRU hibernation and `maxLiveInstances` (§SDK.8.4).

### SDK.8.2 Start-up latency, phase by phase

Cold start (first load of a version, no SW registered; est., desktop, the runtime origin's static files in the HTTP cache):

| Phase | Cold | Warm · direct (hint matches, 01 §5.5) | Warm · through init (hint differs / version switch) | Notes |
|---|---|---|---|---|
| 1 create the iframe and navigate | to `/__graft/init`: 20–100 ms (first network access + new process 30–80 ms) | straight to `<origin>/<route>`: new process 30–80 ms | to `init?to=`: 5–20 ms (304) + process | creating a new renderer process is the main cost |
| 2 loader handshake | < 2 ms | none | < 5 ms (two round trips) | postMessage + MessageChannel |
| 3 package transfer to the runtime origin | a 1 MB package: written to the runtime origin's cache in 5–30 ms (ArrayBuffer transfer is O(1)) | 0 | only what is missing (have/want) | content-addressed, the same hash is skipped |
| 4 SW register + install + activate | 50–300 ms | 0 (20–100 ms to wake a reclaimed SW) | 0 | one of the largest fixed costs of a cold start |
| 5 the app's start page and resources through the SW | 1–5 ms per request; start page + 10 resources ≈ 10–40 ms | the same | the same (one more replace navigation) | |
| 6 the app parses and runs up to `connect`+`ready` | 50–500 ms (depends on the framework) | the same (V8's code cache can cut 20–40%) | the same | |
| **Total** | **about 0.2–1 s** | **about 0.1–0.6 s** | **about 0.12–0.65 s** | |

What can be optimized:
1. **Direct warm start** (adopted in 01 §5.5): when the host's recorded contentHash hint matches, the iframe goes straight to `src=<origin>/<route>`, with no fragment or injection; caches that were cleared heal themselves through the catch-all loader, and a version mismatch is found from the contentHash the App SDK's hello carries, which leads to an incremental push through `init?to=`. It saves the init page and one navigation.
2. **Prewarming per app** (`host.prewarm(appIds?)`): one origin per app, and the SW and caches belong to that origin, so there can be no generic idle iframe pool across apps; instead, when idle (`requestIdleCallback`), push the packages and activate the SWs of the apps "likely to be opened next" (recently used, visible in a menu), keeping a hidden iframe with `prefetchOnly` when needed. Opening then skips phases 3 and 4 (push and SW install), and phase 1 as well when the hidden iframe was kept.
3. **Transfers deduplicated by contentHash**: the init page first reports the hashes it already has, and the host sends only the missing files (an incremental update sends only the changed files).
4. **Prewarming per app**: the manifest's `preload` (meaning as in 01 §2.4) makes the host push the package and activate the SW of that app when idle, the same mechanism as `host.prewarm(appIds)`. (Reading ahead into the SW's memory is of doubtful benefit, since the SW is reclaimed after about 30 s, and is not done.)
5. **The App SDK inlined**: the template without a build step takes `/__graft/sdk/app.js` from the runtime origin (cached long; all apps share the HTTP cache and V8's code cache — in the shared-site mode).
6. **Queue calls before ready** rather than having callers poll (§SDK.3.4).

### SDK.8.3 Message round-trip costs

| Case | Estimate | Basis/notes |
|---|---|---|
| One empty call round trip host↔app (same process) | 0.05–0.2 ms | postMessage goes through the task queue, queued twice |
| Round trip host↔app (cross-process OOPIF) | 0.1–1 ms | an IPC hop; with a busy main thread, the other side's event loop delay dominates (usually the main term) |
| App→host→app forwarding | about 2× the above + the host's handling (ACL check < 0.01 ms) | a busy host main thread magnifies the latency |
| Structured clone | about 200 MB/s–1 GB/s (depends on the shape; many small objects are slower than a large ArrayBuffer) | a 10 KB JSON-like object ≈ 0.05–0.2 ms |
| Transferring an ArrayBuffer | O(1), independent of size | the sender's buffer is detached |
| SharedArrayBuffer | needs both sides cross-origin isolated; cannot be shared across agent clusters | generally unavailable, not a default path (02) |

Conclusions and optimizations:
- More than enough for interactive calls (a few per frame at most); **high-frequency** cases (such as syncing a cursor every frame, batches of small events) need:
  - **Batching**: messages sent within one microtask are merged into one frame (02's wire protocol has batch frames); the SDK flushes them in `queueMicrotask`.
  - **Forwarding on demand** (a settled requirement): nothing is sent without subscribers; the host aggregates the subscription table and announces it incrementally to each side, so the emitter knows locally whether to send at all — which also saves a cross-process hop.
  - **An event throttling option**: `app.emit(name, p, { coalesce: "latest" })` sends only the last one within a frame.
- Large data: method parameters/results with ArrayBuffers > 64 KB should be declared Transfer; > 8 MB or of unknown length, use ReadableStream (02/03 define streaming across channels, with backpressure).
- **The host's main thread is the forwarding bottleneck**: when the host page itself is heavy (a big ERP table), forwarding latency between apps is set by the host's long tasks. A possible optimization: put Graft's router in a **SharedWorker/dedicated Worker** of the host (MessagePorts can be transferred to a worker), so forwarding no longer passes through the host's main thread, which handles only the methods it exposes itself. Recommended as an option, `createHost({ router: "worker" })`, not the default (more complexity, and starting a worker costs about 20–50 ms).

### SDK.8.4 Lazy loading, hibernation and reclaiming

| Level | What | Cost to come back | Memory |
|---|---|---|---|
| Active (visible) | runs normally | — | all |
| Background (hidden) | the container is not visible (`display:none` or out of the viewport); browsers render and run timers less often in invisible iframes | 0 | all |
| Hibernated | the `onSuspend` callback (≤ 3 s) → collect `setSnapshot` → remove the iframe; the host keeps the instance record, route, snapshot and subscription declarations | warm start 0.1–0.6 s + the app's own restore | ≈ 0 (snapshot ≤ 64 KB) |
| Terminated | the instance record is cleared | cold/warm start | 0 |

Policy:
- **Lazy loading**: `mount` can delay the start while the container is outside the viewport (`lazy: "visible"`, IntersectionObserver). The manifest's `activation`: `"on-open"` (default, started by mount/launch) | `"on-demand"` (the host may also start it when one of its methods is called or an event/method listed in `wakeOn` arrives, subject to `policy.onDemand`).
- **LRU hibernation**: above `maxLiveInstances`, hibernate the instance "invisible for the longest and not keepAlive".
- **Memory pressure signals**: `performance.measureUserAgentSpecificMemory()` requires the host to be cross-origin isolated (Chromium), and the recommended default deployment does not make the host COI (README D17), so it is usually **unavailable**; the instance limit and `deviceMemory` are what is relied on, with it used for reclaiming by memory in COI deployments. When `document.visibilitychange` stays hidden for N minutes (10 by default), hibernate every background instance that is not keepAlive.
- **Subscriptions while hibernated**: the host keeps a hibernated instance's subscription declarations; plain events sent to a hibernated instance are **dropped** by default (they do not wake it), while events listed in the manifest's `wakeOn: ["erp.orderChanged"]` wake it and are delivered once it is ready. Method calls follow the waking rules of §SDK.3.4.
- **The watchdog**: when the app's main document does not answer a ping within `policy.watchdog.timeoutMs` (10 s by default, 0 turns it off), it is judged stuck: the instance's `unresponsive` is true, and `inst.on("unresponsive", { silentMs })` and `host.onLifecycle("unresponsive", { instance, silentMs, terminated })` fire; when it sends any message again, `responsive` fires. The instance's state does not change (still ready, etc.): being stuck is a flag, not a lifecycle state.
  - `policy.watchdog.action`: `"report"` (default) only reports and leaves the decision to the host (for example, offering "wait / reload" as browsers do); `"terminate"` also calls `terminate("unresponsive")`, removing the iframe, and pending calls fail with E_TARGET_UNAVAILABLE. The default only reports because busy is not the same as an endless loop (parsing a large file, long tasks on a slow device, stopping at a breakpoint during development), terminating loses the app's unsaved state for good, and other apps in the same process stop answering too, so automatic termination would hit them as well.
  - When the host's own timers are clearly late (the tab frozen or throttled, the computer asleep), it only pings again without judging, so that the host's own pause is not blamed on the app.
  - **Limit: the watchdog can do nothing when the app and the host share a process.** In Safari (no full site isolation), Firefox without Fission, and Chromium on Android under memory pressure, a cross-site iframe may share a process and main thread with the host page: the app's endless loop freezes the host page too, the host's timers do not run, the watchdog cannot judge, and terminate cannot run either. After the app's busy loop ends, the host only sees its own timers late and reports no unresponsive. The e2e (packages/e2e/tests/watchdog.spec.ts) observes exactly this in Playwright's WebKit and Firefox; in Chromium the app is in another process, and after the endlessly looping app is terminated the host and other apps work as usual. For such browsers, what can be done is to limit where apps come from (run only trusted apps) and have apps put heavy computation in workers.

### SDK.8.5 Direct connections for calls between apps (optional)

The requirements say calls between apps are forwarded by the host, with identities guaranteed by the host. Two apps that talk a lot can get a **direct MessageChannel** set up by the host: the host checks both sides' ACLs, creates the channel, gives one end to each app, and says on delivery "the peer of this port is X" (the identity is bound by the host when it is set up and cannot be faked later, since the port connects only those two). The cost: the host no longer sees every message (auditing and revoking dynamically require the host to close the channel); allow lists are checked only once, when it is set up. Recommendation: not in the first release, with an extension point kept in the wire protocol (02); turn it on when measurements show forwarding to be the bottleneck, and only for `trusted` apps or pairs the host approved explicitly. The complete design is in [05](../05-app-links.md) (in Chinese; reviewed, not implemented).

### SDK.8.6 Storage performance

- Every file operation costs at least one host round trip (0.1–1 ms) + the backend's time (OPFS sync access handles in a worker < 0.1 ms per small read/write; an IndexedDB transaction 1–5 ms). Listing large directories uses pagination/async iterators, rather than cloning tens of thousands of entries at once.
- Large files are read and written as streams in chunks (1 MB chunks suggested), transferring ArrayBuffers to avoid copies; on the host side writes use OPFS's `createWritable` or sync access handles (in a worker).
- Quota: all apps' data falls under the **host origin's** quota (an inevitable result of "storage on the host side", and an advantage: one persistence grant, `navigator.storage.persist()`, covers every app); the Host SDK provides usage per domain and per-domain quotas (03 §3.9). WebKit bills OPFS files by block, so small files may take far more than their logical size; 03's backend inlines files ≤ 64 KiB into IndexedDB and prefers `createWritable` for writes (03 §3.9).

### SDK.8.7 Benchmarks to build (implementation phase)

Implemented as `packages/e2e/bench/` (`npm run bench`), results in §SDK.8.8; worker routing is not covered yet.


1. The time of each phase of cold/warm starts (Performance marks: `graft:frame-created`, `init-loaded`, `package-ready`, `sw-active`, `app-connected`, `app-ready`), built into the SDK and exposed as `instance.timings`.
2. Process count and memory for N=1/5/10/20 typical apps (shared site vs one site per app; Chrome/Firefox/Safari).
3. Call round trips p50/p99: host↔app, app↔app (main-thread routing vs worker routing), with the host's main thread idle and busy.
4. The total latency of an event chain (an awaited event, k subscribers across m apps).
5. Storage throughput: 1 KB×10k small files, 100 MB large files read and written, OPFS vs IDB.

### SDK.8.8 Measurements

Environment: Playwright 1.49 headless browsers (Chromium 131, Firefox 132, WebKit 18.2), Linux x86-64; host page on `localhost`, runtime origin `<key>.localhost` (one site per app; memory is also measured with `<key>.run.localhost`, all apps in the one site `run.localhost`), the real `createHost` + App SDK, a minimal app. Command `npm run bench` (`packages/e2e/bench/`, results in `bench/results/*.json|md`). On pages that are not cross-origin isolated, Firefox and WebKit coarsen `performance.now()` to 1 ms, so their 0 in the tables means < 1 ms.

Start-up (milliseconds to `instance.ready`, median of 3; the phases of `instance.timings` in brackets):

| Case | Chromium | Firefox | WebKit |
|---|---|---|---|
| Cold (first: init page, push, SW install) | 94 (loaderConnected 32, appConnected 90) | 121 (30, 117) | 149 (40, 126) |
| A second instance of the same app (SW active, package cached) | 29 | 43 | 78 |
| Opened again after terminate (warm) | 39 | 46 | 69 |

Real Safari 27.3 (macOS, Apple Silicon, through safaridriver, 01 §13.1; the storage engine on the page / in the Worker, once each): cold 38 / 39 (loaderConnected 12 / 14), second instance 10 / 8, warm 8 / 8.

Memory and process count: the sum of the PSS of all browser processes (MiB, the increment per app in brackets), the process count after the semicolon; a minimal app. "One site per app" is the case of runtime origins on the PSL (01 §3.3 scheme B), "same site" the default deployment (scheme A):

| Apps | Chromium one site per app | Chromium same site | Firefox one site per app | Firefox same site | WebKit one site per app | WebKit same site |
|---|---|---|---|---|---|---|
| 0 (the host page only) | 176; 7 | 203; 7 | 422; 6 | 439; 6 | 671; 6 | 902; 8 |
| 1 | 206 (30); 9 | 227 (24); 9 | 432 (9); 6 | 437 (—); 6 | 692 (21); 6 | 918 (16); 8 |
| 5 | 286 (22); 17 | 284 (16); 13 | 460 (8); 6 | 456 (3); 6 | 722 (10); 6 | 937 (7); 8 |
| 10 | 388 (21); 27 | 359 (16); 18 | 495 (7); 6 | 490 (5); 6 | 759 (9); 6 | 768 (—); 6 |
| 20 | 575 (20); 47 | 491 (14); 28 | 510 (4); 6 | 506 (3); 6 | 835 (8); 6 | 837 (—); 6 |

(The baselines of Firefox and WebKit differ by up to 200 MiB between two measurements; an increment within the noise is shown as "—".)

Conclusions:

- A minimal app's cold start is about 0.1–0.15 s, below the lower end of §SDK.8.2's estimate (0.2 s): the app's own parsing and running (50–500 ms) in the estimate is almost 0 for a minimal app; a real app's total latency depends mostly on its own code. Warm starts and second instances take 30–80 ms.
- The site granularity makes a difference only on Chromium. With one site per app it takes about 20 MiB and about 2 processes per app (20 apps: 575 MiB, 47 processes); with the same site the apps share renderer processes, about 14–16 MiB and about 1 process per app (20 apps: 491 MiB, 28 processes), about 30% less memory per app, but the process count still grows with the number of apps and does not fall to Firefox's order. So putting the runtime origin on the PSL (scheme B) costs Chromium about 85 MiB and 19 processes more for 20 apps, in the direction of §SDK.8.1's estimate but smaller.
- Playwright's Firefox and WebKit builds do not add processes with the number of apps or the site granularity (always 6–8), about 3–10 MiB per app; the site granularity has no effect on them.
- 20 minimal apps stay within 0.5–0.85 GiB in all three engines; each real app adds its own 20–60 MiB (§SDK.8.1), and the defaults `maxLiveInstances = 8` (desktop) / `3` (mobile) stay.

## SDK.9 Interfaces this chapter depends on

| Chapter | Interfaces this chapter relies on |
|---|---|
| 01 loading/runtime origin | see 01 §14's table: the `{app}` placeholder (replaced by the key of 01 §3.2), file maps + contentHash and incremental transfer, manifest fields (exports / uses / activation / wakeOn / diagnostics / preload / top-level storage), early.js catching early errors (01 §5.4), direct loads (01 §5.5), `/__graft/sdk/app.js` (01 §3.4) |
| 02 communication | (1) the wire protocol has a version and capability negotiation (`capabilities`); (2) batch frames; (3) heartbeat ping/pong; (4) calls carry timeouts/cancellation; (5) the host aggregates the subscription table and sends it incrementally, so senders decide locally whether to send; (6) errors serialize in the `GraftError` shape (code/message/detail/hint); (7) a message type reserved for "the host sets up a direct channel between apps"; (8) after a full-page navigation the session resumes with the same instanceId |
| 03 storage | (1) the app side's entries are `app.storage.app()` and `app.storage.shared(name)`, returning `Directory` objects; (2) the host side has `host.storage.domain(id).root()` and `usage()`; (3) the storage backend interface is injected by `createHost({ storage })`, and the SDK detects OPFS→IDB→memory by default; (4) shared domains must be declared in the manifest's top-level `storage.shared`, and are authorized through `policy.sharedStorage` (default `"acl"`); (5) file watching reuses the 02 event `graft.fs.change`, and the React binding's `useStorageFile` wraps `file.watch()`; (6) storage error codes are all `E_STORAGE_*` (appendix §4) |

## SDK.10 Problems and risks to consider

1. **Too large an API surface**: the Host SDK does a lot and can bloat. Answer: the six core concepts `createHost / apps / mount / expose / emit / on` go on the documentation's first page, the rest is advanced; entries are split for size.
2. **App SDK and host versions out of step**: old AI-generated apps live for a long time. Answer: wire protocol version negotiation + support for at least the previous major version; `/__graft/sdk/app.js` is upgraded with the host (apps without a build step get the new SDK automatically), and SDKs bundled into apps go through negotiation.
3. **Moving an iframe reloads it**: moving an iframe in the DOM reloads it (standard behaviour). Answer: `moveTo` prefers `Element.moveBefore()` (Chromium 133+, keeps state), otherwise hibernates and resumes, and the documentation says so; the React binding avoids moving iframes when parents re-render (stable keys).
4. **Double starts under StrictMode / HMR**: the bindings debounce and reuse instances.
5. **The ready race**: an app gets calls before it is ready; the answer is to queue them and let them through afterwards, and `GraftProvider` calls ready after the first render commits.
6. **State lost to hibernation**: the app does not implement `onSuspend`. Answer: the currently visible instance is keepAlive by default; LRU applies only to invisible instances; the snapshot API is simple; the manifest can declare `hibernate: false` (subject to the host's policy).
7. **Resources on mobile**: low process/memory limits, and the system may reclaim background iframes. Answer: lower `maxLiveInstances` by `deviceMemory`; treat "the iframe was reclaimed" as a kind of crashed that can recover automatically.
8. **Error patterns of AI-generated code**: using localStorage directly (stored on the runtime origin, not on the host side, and partitioned), forgetting ready, method name clashes, calls failing for lack of a declared allow. Answer: the `llms.txt` rules, static checks in `validate` (such as a warning when localStorage is used), clear error hints.
9. **Hard to debug**: call chains across iframes are hard to trace. Answer: calls carry a traceId, `debug` mode prints call chains across sides; `diagnostics()` snapshots.

## SDK.11 Open questions (with recommendations)

| # | Question | Recommendation |
|---|---|---|
| 1 | Runtime origin isolation (affects process count and prewarming) | settled: a separate site + one subdomain per app, not on the PSL (§SDK.8.1); the PSL is a possible hardening for later |
| 2 | Default visibility of app methods without allow | the host only (§SDK.4.3) |
| 3 | How call options are passed: `.with({signal})` or a trailing argument | settled: `.with()` (remote methods and `app.with()` have the same shape) |
| 4 | Worker routing (forwarding off the host's main thread) in the first release? | reserved in the wire protocol and API; the first release routes on the main thread; decide after benchmarks |
| 5 | Direct channels between apps in the first release? | no; an extension point is reserved |
| 6 | Runtime schema standard | Standard Schema, no dependencies |
| 7 | Package scope | settled: `@graftweb/*` (`@graft` and `@graftjs` are not available on npm); the scaffolding is `@graftweb/create` (`npm create @graftweb`) |
| 8 | Plain events while hibernated: drop or buffer? | drop; only the manifest's `wakeOn` wakes and delivers |
| 9 | Default way to get the App SDK | the template without a build step uses `/__graft/sdk/app.js` from the runtime origin; apps with a build bundle it |
| 10 | Framework bindings in the first release | React (both sides) + Web Component (host); Vue/Svelte later |
| 11 | An importmap the host injects for every app (common libraries shared by apps without a build step) | not in v1 (an importmap must be inline in the document, so only the SW rewriting HTML could inject it, and its hash would have to be added to the CSP); evaluated for v2 as an optional SW injection, the same mechanism as 01 §5.4's early.js injection |
| 12 | How to preview a draft with real data (its private domain starts empty) | recommended: the host may copy a snapshot of the published version's private domain into the draft's (`host.storage` export/import), or the grant gives the draft read-only access to the published version's private domain; an empty domain by default, so a draft cannot change production data by mistake |
