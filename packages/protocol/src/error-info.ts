import type { GraftErrorCode } from "./errors.js";

/**
 * What an error code means, who raises it and what to do about it: docs/guide/errors.md is generated from it
 * (scripts/docs.mjs), and tools can show it. The texts are Markdown (inline code only).
 */
export interface ErrorInfo {
  area: "communication" | "apps" | "storage";
  /** When the error happens; the first sentence is its summary. */
  meaning: string;
  /** Who raises it: the host's router, the app SDK, the runtime origin, the storage engine... */
  thrownBy: string;
  /** What the code that gets it should do. */
  handle: string;
  /** The fields of GraftError.detail, when it has any. */
  detail?: string;
}

/** Every error code, documented. A code without an entry does not compile. */
export const ERROR_INFO: Record<GraftErrorCode, ErrorInfo> = {
  // Communication
  E_NOT_FOUND_METHOD: {
    area: "communication",
    meaning: "The target exposes no method of that name. Outside debug mode it also answers a call the caller may not make, so that apps cannot probe which methods exist.",
    thrownBy: "The host's router, for calls it forwards; the SDK of the called side; the SDK when a contract implementation lacks a method.",
    handle: "Check the method name and the target. With `createHost({ debug: true })` a call that is not allowed fails with `E_ACCESS_DENIED` and a hint instead. To open a method to other apps, give it an `allow` list and list it in the manifest's `exports`.",
  },
  E_ACCESS_DENIED: {
    area: "communication",
    meaning: "The caller may not do this: a call that is not allowed (reported so in debug mode only), a subscription to events it may not receive (always), or a message only loaders or the host may send.",
    thrownBy: "The host's router (allow lists, the manifest's `exports`, `policy.canCall` and `policy.canSubscribe`); the SDK of the called side.",
    handle: "Read the hint: it names the allow list or manifest field to change. Do not retry; the answer does not change until the grant does.",
  },
  E_TIMEOUT: {
    area: "communication",
    meaning: "No answer in time: a call (`policy.callTimeoutMs`, 30 s by default, at most `policy.maxTimeoutMs`), a subscriber of an awaited event (3 s each by default), an instance that did not become ready while a call waited for it, or a storage operation.",
    thrownBy: "The SDK of the waiting side and the host's router.",
    handle: "Raise `timeoutMs` for slow operations, or have them report progress through events or streams. Retry only idempotent calls: the other side may still finish the work.",
  },
  E_ABORTED: {
    area: "communication",
    meaning: "The operation was cancelled: the caller's `AbortSignal` fired, the caller's document went away, a subscriber cancelled an event (or tried to cancel one that is not cancelable), or the other side cancelled a stream.",
    thrownBy: "The SDK and the host's router; streams on either side.",
    handle: "Usually expected: stop quietly. When an event was cancelled, the result of `emit` says by whom and why.",
  },
  E_DISCONNECTED: {
    area: "communication",
    meaning: "The other side's document is gone (it navigated, was closed, hibernated or crashed) while a call, subscription or stream was open.",
    thrownBy: "The SDK and the host's router.",
    handle: "Expect it for any call to an app: the instance may come back (on demand, or on resume) and a retry may succeed. For idempotent methods, the `retry` call option retries on it.",
  },
  E_TARGET_UNAVAILABLE: {
    area: "communication",
    meaning: "The target is not running and is not started for the call (`policy.onDemand`, the manifest's `activation`), the instance was terminated, or the host was disposed. In an app, also: `connect()` found no Graft host around it.",
    thrownBy: "The host's router and instances; `connect()` of the app SDK.",
    handle: "Start the target (`host.launch`, `host.mount`) or let the host start it on demand. An app opened outside its host can `connect({ fallback: \"standalone\" })` to run with a local stand-in.",
  },
  E_HIBERNATED: {
    area: "communication",
    meaning: "The target is hibernated and may not be woken for this call. Reserved: this version reports that case as `E_TARGET_UNAVAILABLE`.",
    thrownBy: "The host's router (reserved).",
    handle: "Resume the instance, or let the host wake it on demand.",
  },
  E_NOT_FOUND_APP: {
    area: "communication",
    meaning: "No app with that id is installed, it has no such version, or an id given as a draft is not one.",
    thrownBy: "The host's registry, router and runtime.",
    handle: "Install the app first (`host.apps.install`), or check the id and version (`host.apps.list()`, `host.apps.versions(appId)`).",
  },
  E_SERIALIZE: {
    area: "communication",
    meaning: "A value cannot be sent, or does not match its contract: structured clone refused it (functions, DOM nodes, class instances with behavior), a value failed the contract's Standard Schema (`method({ args, returns })`), or a built-in Graft method got arguments of the wrong form.",
    thrownBy: "The sending side, when it posts the message; for schemas, the side that exposes the contract (arguments) and the side that calls through `remote(target, Contract)` (the result).",
    handle: "Send plain data: objects, arrays, strings, numbers, dates, maps, sets, Blobs and ArrayBuffers. For a schema failure, `detail.issues` says which value failed and why; fix the caller (arguments) or the implementation (result).",
    detail: "`issues`, for a schema failure: `[{ at: \"args[0]\" | \"result\", message, path? }]`.",
  },
  E_REMOTE: {
    area: "communication",
    meaning: "The handler on the other side threw an error that is not a `GraftError`. Its message is kept, and its name is in `remoteName`.",
    thrownBy: "The SDK of the called side, for whatever its handler threw.",
    handle: "Treat it as the other side's failure; its stack comes along only when the host runs in debug mode. To give callers a code to act on, throw a `GraftError`.",
  },
  E_RESERVED: {
    area: "communication",
    meaning: "A method, event or contract namespace is in `graft.*`, which Graft keeps for itself.",
    thrownBy: "`defineContract`, `expose`, `on`, `emit` and `declareEvent`, on either side.",
    handle: "Use a namespace of your own, such as `erp.*` or the app's name.",
  },
  E_EXISTS: {
    area: "communication",
    meaning: "The same instance (or the host) exposes a method it already exposes, or an instance id is already in use. Route binding: another binding on the page already claims the path (the same, or one nested in it) or the query parameter.",
    thrownBy: "`expose` of the app SDK and of the host; the host's router; `host.mount({ bind })` and `host.bindings.bind`.",
    handle: "Expose each method once; call the function `expose` returned before exposing the method again. For a binding, release the other one first (`instance.binding.release()`) or bind to another path or parameter.",
    detail: "Route binding: `key` (`\"path:/products\"`, `\"param:panel\"`) and `holder` (`{ appId, instanceId }`) of the binding that claims it.",
  },
  E_INVALID_NAME: {
    area: "communication",
    meaning: "A method or event name, an event pattern or a subscription source does not have the required form: dot-separated parts of letters, digits and `-`, at most 128 characters, a trailing `.*` only in patterns. Also a contract member that is not a `method()` or an `event()`.",
    thrownBy: "`defineContract`, `expose`, `on`, `emit` and the host's router.",
    handle: "Fix the name: it is a programming error, not one to retry.",
  },
  E_BACKPRESSURE: {
    area: "communication",
    meaning: "An instance went over a limit: too many calls in flight, too many subscriptions (1000 by default) or too many messages per second.",
    thrownBy: "The host's router, per instance; the SDK, for its own queues.",
    handle: "Send less at once: batch, wait for answers before sending more, or move bulk data to a stream.",
  },
  E_MESSAGE_TOO_LARGE: {
    area: "communication",
    meaning: "A message an app sent is over the host's size limit (`policy.maxMessageBytes`, 64 MiB by default), by its estimated clone size; buffers sent with `transfer()` and Blobs do not count. A call, subscription or awaited event fails with it, and so does the call or event that a too large result or answer was for; a fire-and-forget event over the limit is dropped.",
    thrownBy: "The host's router, for every message from an app document.",
    handle: "Send large data with `transfer()` (the buffer moves instead of being copied) or as a stream, or in smaller pieces.",
    detail: "`size`: the estimated size in bytes; `limit`: the limit.",
  },
  E_PROTOCOL: {
    area: "communication",
    meaning: "A malformed message, such as an error without a code or a welcome without a port. Code rarely sees it: the router counts protocol violations and may disconnect the sender.",
    thrownBy: "The SDK and the host's router.",
    handle: "Usually a bug, or packages of different releases: use `@graftweb/*` packages of one release, and report it if it persists.",
  },
  E_PROTOCOL_VERSION: {
    area: "communication",
    meaning: "The host and the document speak protocol versions with no overlap, so the host refused the connection.",
    thrownBy: "The host's router, in its answer to the document's hello.",
    handle: "Upgrade the side that is behind: the app's SDK, the host's packages, or the runtime origin (the public one runs the latest release; a self-hosted one runs what you deployed).",
  },

  // Apps: registry, loading, instances
  E_MANIFEST_INVALID: {
    area: "apps",
    meaning: "The package's `graft.json` is missing or not valid.",
    thrownBy: "`host.apps.install` and `host.apps.validate`.",
    handle: "Fix what `detail.issues` names (each issue has a path, a message and often a hint). `graft check` and `host.apps.validate` check a package before it is installed.",
    detail: "`issues`: `[{ severity, path, code, message, hint? }]`.",
  },
  E_PACKAGE_INVALID: {
    area: "apps",
    meaning: "The package is not valid beyond its manifest (a file the manifest names is missing, a path is not allowed, the archive is malformed), or a stored package lost a file.",
    thrownBy: "`host.apps.install` and `host.apps.validate`; the host's registry, when it reads a stored package.",
    handle: "Fix what `detail.issues` names and install again. For a stored package that lost files, install it again.",
    detail: "`issues`: `[{ severity, path, code, message, hint? }]`, at install.",
  },
  E_PACKAGE_MISMATCH: {
    area: "apps",
    meaning: "The package to install is not the one the install expected (`install(source, { expect })`): its content hash, app id or version differs. Nothing was installed.",
    thrownBy: "`host.apps.install`.",
    handle: "The source served another package than the one approved (it changed, or was tampered with): do not retry blindly. Fetch the catalog again, or report it.",
    detail: "`expected`: what the install asked for; `actual`: `{ contentHash, appId, version }` of the package.",
  },
  E_RUNTIME_UNREACHABLE: {
    area: "apps",
    meaning: "The runtime origin could not load the app: its loader page did not load or failed, so the instance never booted.",
    thrownBy: "The runtime origin's loader, which reports to the host; the host's instance.",
    handle: "Check `runtime.origin` (a template with `{app}`), that the runtime origin is up and serves every subdomain, and that its `runtime.json` and `frame-ancestors` list the host's origin. `instance.reload()` tries again.",
    detail: "`reason`: what failed (`\"loader\"`).",
  },
  E_RUNTIME_UNSUPPORTED: {
    area: "apps",
    meaning: "This browser cannot run apps here: third-party storage blocked in the runtime origin's frame (Firefox blocking all third-party cookies), storage blocked for the host page itself (Safari blocking all cookies: `createHost` fails), no service worker (Firefox private windows), or, for `host.openTab`, no way to reach the tab. With Tauri: a runtime provider this platform does not support.",
    thrownBy: "The runtime origin's loader, which reports to the host; `createHost`; `host.openTab`; `@graftweb/host-tauri`.",
    handle: "`host.checkRuntime()` tells before the user opens an app. Tell the user what `detail.reason` means: with `\"storage-blocked\"` offer to open the app in a tab of its own (`host.openTab`, from a click), except from `createHost` (`where: \"host\"`), where nothing runs and the user has to allow the site storage; with `\"sw-unavailable\"` ask for a normal window. See docs/guide/runtime-unsupported.md.",
    detail: "`reason`: `\"storage-blocked\"`, `\"sw-unavailable\"`, `\"sw-not-controlling\"`, `\"cache-unreadable\"`, `\"opener-blocked\"` (the host page's Cross-Origin-Opener-Policy cuts a tab off) or `\"popup-blocked\"` (`host.openTab` outside a click); from `createHost`, `where: \"host\"` as well.",
  },
  E_CRASHED: {
    area: "apps",
    meaning: "The instance did not become ready in time (`policy.readyTimeoutMs`, 15 s by default: the app never called `app.ready()`), or it crashed. Calls to a crashed instance fail with it too.",
    thrownBy: "The host's instance: `instance.ready` rejects, and its `error` event says why.",
    handle: "Have the app call `app.ready()` once its methods are exposed, and look at the instance's `error` events (uncaught errors with their stacks). `instance.reload()` starts it again.",
  },
  E_SINGLE_INSTANCE: {
    area: "apps",
    meaning: "The manifest says `instances.multiple: false`, an instance runs, and `policy.singleInstance` is `\"reject\"` (by default the host returns the running instance instead).",
    thrownBy: "`host.mount` and `host.launch`.",
    handle: "Use the running instance (`host.instances`), or terminate it first.",
  },
  E_UNSUPPORTED_OPERATION: {
    area: "apps",
    meaning: "The instance cannot do this in the mode it runs in: an app in a tab of its own (`host.openTab`) has no frame to hibernate or move, nor a history to bind. Route binding also needs an app whose manifest says `routing.bindable`.",
    thrownBy: "The host's instance: `hibernate()` and `moveTo()` of a tab instance; `host.mount({ bind })`, `host.mount({ history: \"isolated\" })` and `host.bindings.bind`.",
    handle: "Check `instance.mode` first. To end a tab instance, call `terminate()`, which closes its tab. To bind an app, its manifest needs `\"routing\": { \"bindable\": true }`.",
    detail: "`reason`: `\"tab\"`, `\"not-bindable\"` or `\"no-history\"` (a host without a page history) for route binding.",
  },

  // Storage
  E_STORAGE_NOT_FOUND: {
    area: "storage",
    meaning: "No file or directory at that path, or no such domain.",
    thrownBy: "The host's storage engine, through `app.storage` and `host.storage`.",
    handle: "Check `exists()` first, or catch it and create the file.",
    detail: "`errno`: `\"ENOENT\"`; `path`, `domain`.",
  },
  E_STORAGE_EXISTS: {
    area: "storage",
    meaning: "Something is already at the path, for an operation that must create it.",
    thrownBy: "The host's storage engine.",
    handle: "Pick another name, or allow overwriting.",
    detail: "`errno`: `\"EEXIST\"`; `path`, `domain`.",
  },
  E_STORAGE_NOT_DIR: {
    area: "storage",
    meaning: "A part of the path is a file where a directory is needed.",
    thrownBy: "The host's storage engine.",
    handle: "Fix the path.",
    detail: "`errno`: `\"ENOTDIR\"`; `path`, `domain`.",
  },
  E_STORAGE_IS_DIR: {
    area: "storage",
    meaning: "The path is a directory, for an operation on files.",
    thrownBy: "The host's storage engine.",
    handle: "Fix the path, or use the directory's methods.",
    detail: "`errno`: `\"EISDIR\"`; `path`, `domain`.",
  },
  E_STORAGE_NOT_EMPTY: {
    area: "storage",
    meaning: "A directory that is not empty would be deleted or replaced.",
    thrownBy: "The host's storage engine.",
    handle: "Delete it with `{ recursive: true }`, or empty it first.",
    detail: "`errno`: `\"ENOTEMPTY\"`; `path`, `domain`.",
  },
  E_STORAGE_INVALID: {
    area: "storage",
    meaning: "A bad path (`..` out of the domain, too long, characters that are not allowed) or bad arguments, such as moving a directory into itself.",
    thrownBy: "The app SDK and the host's storage engine, which normalize every path.",
    handle: "Fix the path or the arguments: it is a programming error, not one to retry.",
    detail: "`errno`: `\"EINVAL\"`; `path`, `domain`.",
  },
  E_STORAGE_DENIED: {
    area: "storage",
    meaning: "No access to the domain or path: a shared domain the manifest does not declare or the host did not grant, a write with a read-only grant or handle, or a loan the host refused.",
    thrownBy: "The host's storage service and engine (grants, ACLs, `policy.sharedStorage`).",
    handle: "Declare the shared domain in `graft.json` (`storage.shared`) and have the host grant it; read the hint.",
    detail: "`errno`: `\"EACCES\"`; `domain`, `path`.",
  },
  E_STORAGE_BUSY: {
    area: "storage",
    meaning: "The node is in use, or a limit was hit: the file is open for writing elsewhere (one writer at a time), it changed while it was being opened, or too many handles, streams, locks or requests are open at once.",
    thrownBy: "The host's storage engine; `@graftweb/sqlite`, for a database another tab has open.",
    handle: "Retry later, close handles and streams you no longer need, or open the file read-only.",
    detail: "`errno`: `\"EBUSY\"`; `path`, `domain`.",
  },
  E_STORAGE_CONFLICT: {
    area: "storage",
    meaning: "A write with `ifMatch` found another etag: the file changed since it was read (optimistic concurrency).",
    thrownBy: "The host's storage engine.",
    handle: "Read the file again, merge, and write with the new etag.",
    detail: "`errno`: `\"ECONFLICT\"`; `path`, `domain`.",
  },
  E_STORAGE_QUOTA: {
    area: "storage",
    meaning: "Over a quota: the domain's (`policy.storageQuota`, or what the manifest asked and the host granted) or the browser's for the host's origin.",
    thrownBy: "The host's storage engine; `@graftweb/sqlite`, when a database would grow past `maxBytes`.",
    handle: "Delete data, or ask for a larger quota in the manifest. `app.storage.estimate()` shows use and quota.",
    detail: "`errno`: `\"ENOSPC\"`; `reason`: `\"domain-quota\"` or `\"origin-quota\"`.",
  },
  E_STORAGE_CLOSED: {
    area: "storage",
    meaning: "The file handle or the storage session is closed, for example after the instance hibernated or the host closed its storage.",
    thrownBy: "The app SDK's storage client and the host's storage engine.",
    handle: "Open the file again; the next operation starts a new session.",
    detail: "`errno`: `\"EBADF\"`.",
  },
  E_STORAGE_IO: {
    area: "storage",
    meaning: "The browser's storage (IndexedDB, OPFS) failed underneath, or, with Tauri, the native side.",
    thrownBy: "The host's storage backends.",
    handle: "Retry once. If it persists, the browser's storage may be damaged or cleared (`host.storage.on(\"lost\")`).",
    detail: "`errno`: `\"EIO\"`; `cause`: the name of the underlying error.",
  },
  E_STORAGE_UNSUPPORTED: {
    area: "storage",
    meaning: "Not possible with this backend or build: random access without the storage worker, moving a directory across domains, an app SDK build without storage, a database larger than the `maxBytes` of `@graftweb/sqlite`.",
    thrownBy: "The host's storage engine; the app SDK; `@graftweb/sqlite`.",
    handle: "Do what the message suggests (such as `createHost({ storageWorker })`), or reach the same end another way.",
    detail: "`errno`: `\"ENOTSUP\"`.",
  },
};
