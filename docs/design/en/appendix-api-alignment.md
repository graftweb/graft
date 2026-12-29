<!-- source: ../appendix-api-alignment.md sha256:9e6ce772d327 -->
> English translation of [appendix-api-alignment.md](../appendix-api-alignment.md). The Chinese version is authoritative; terms follow the [glossary](glossary.md).

# Appendix · API/protocol alignment table

> Back to the [design overview](README.md)

> This appendix is the single final form of the API shapes, protocol fields and error codes across chapters: API shapes are as in 04, protocol semantics as in 02; where a chapter disagrees with this table, this table prevails.

## 1. Method calls

| Item | Final form |
|---|---|
| Dynamic call | `app.call(target, method, ...args)` |
| Target | `"host" \| AppId \| { app: AppId, instance: InstanceId }`; without an instance, the primary instance (connected earliest) is chosen per 02 §5.4 |
| Call with options (dynamic) | `app.with(opts).call(target, method, ...args)` |
| Call with options (contract) | `app.remote(target, C).m.with(opts)(...args)` (returns a function with the same signature; not `.call`, to avoid clashing with Function.prototype.call) |
| CallOptions | `signal, timeoutMs, transfer, waitForProviderMs, retry` |
| Zero-copy mark | `transfer(value, list?)` (exported by `@graftweb/protocol`) + automatic collection with the contract's `Transfer<T>` |
| Handler | `(…args, ctx)`, `ctx = { caller: Source, signal, deadline }` |
| expose options | `allow, check, concurrency, instances: "primary" \| "any", transferResult` |
| Starting on demand by the host | The manifest's `activation / wakeOn` + `policy.onDemand?(appId)`; when not started, `E_TARGET_UNAVAILABLE` (`E_HIBERNATED` when hibernated) |

## 2. Events

| Item | Final form |
|---|---|
| emit options | `{ await, cancelable, timeoutMs, transfer, subscriberTimeoutMs (default 3000), onError: "continue" \| "abort" (default continue) }` |
| Spelling | **cancelable / cancelled** (the error code is still `E_ABORTED`) |
| Result EmitResult | `{ cancelled: false, payload, errors[] } \| { cancelled: true, payload, by: Source, reason?, errors[] }`; `errors: { by: Source, error: GraftError }[]`; fire-and-forget returns `void` |
| Handler | `(payload, ev) => newPayload \| undefined`; when it returns undefined, the (possibly modified in place) payload is used; cancel with `return ev.cancel(reason)` |
| ev fields | `source, name, awaitable, cancelable, signal` (signal: aborts when the event times out/the emitter aborts) |
| Subscription options | `{ from?: "host" \| AppId \| "*" \| Array<"host" \| AppId>, priority? }` |
| on() returns | `Subscription`: call it to unsubscribe, `.subscribed: Promise` (semantics of 02 §6.5), `.onRevoked(fn)` |
| Declaration | `declareEvent(name, { allow, await, cancelable })`; contract `event<P>({ await, cancelable })` |
| Order | priority descending; equal priorities in the global order the host received sub (02 §6.3) |

## 3. Identity and access control

| Item | Final form |
|---|---|
| Source/Caller shape (the same in the SDK and on the wire) | `{ kind: "host" } \| { kind: "app", appId, instanceId }` |
| App methods without allow | Only the host and other instances of the same appId; `allow: "*"` opens them explicitly |
| Awaitable/cancelable events without allow | Only the host can subscribe |
| Fire-and-forget events without allow | Open |
| Host methods without allow | All installed apps |
| The manifest's `exports` and the code's `allow` | Intersected (code cannot widen the manifest) |
| Probing prevention | Production: no permission and non-existence both give `E_NOT_FOUND_METHOD`; `createHost({ debug: true })`: `E_ACCESS_DENIED` + hint |
| Refused subscriptions | Always an explicit `E_ACCESS_DENIED` (through the `subscribed` rejection / `onRevoked`); reason: subscriptions reveal no exploitable capability, and explicit failures help troubleshooting |
| Host policy fields | `policy.defaultMethodAccess / defaultEventAccess / defaultWaitableEventAccess / canCall / canSubscribe / wildcardSource / maxTimeoutMs / sharedStorage / storageQuota / onDemand / maxMessageBytes / enforceCsp` |
| `ctx.caller` / `ev.source` | Both a `Source`; the caller's version is given separately as `ctx.callerVersion` (when kind is "app") |
| Derived appIds (drafts/previews) | Of the form `"<appId>--draft-<n>"`; ordinary appIds may not contain `"--"`; allowlist wildcards (such as `com.acme.*`) do not implicitly match derived ids; a draft's Grant is decided separately (01 §2.4/§3.2); host SDK: `apps.install(src, { draft: true })`, `apps.publish(draftId)` |

## 4. The uniform error code table (`GraftError { code, message, detail?, hint?, name?, stack? (development only), cause? }`)

| Code | Meaning |
|---|---|
| E_NOT_FOUND_METHOD | The method does not exist; in production mode also used for calls without permission |
| E_ACCESS_DENIED | No permission (for calls only in debug mode; for subscriptions always) |
| E_TIMEOUT | Call/event/connection timed out |
| E_ABORTED | Aborted by the caller's signal, or cancelled by the other side |
| E_DISCONNECTED | The peer document disappeared (navigation/close/crash) |
| E_TARGET_UNAVAILABLE | The target app is not running and is not started on demand; on the app side, `connect()` cannot find a host |
| E_HIBERNATED | The target is hibernated and waking is not allowed |
| E_NOT_FOUND_APP | The target appId is not installed |
| E_SERIALIZE | Arguments/return value not cloneable, or schema validation failed (detail.issues) |
| E_REMOTE | The other side's handler threw a plain Error (name/message kept) |
| E_RESERVED | Registering/defining `graft.*` |
| E_EXISTS | A method registered twice under the same name in one instance; a route binding's path prefix or parameter already taken by another instance (07 §4.1) |
| E_INVALID_NAME | A method/event name not matching the regular expression, or too long |
| E_BACKPRESSURE | Local queue/in-flight limit/rate exceeded |
| E_MESSAGE_TOO_LARGE | A single message's estimated cloned size exceeds the host's limit (`policy.maxMessageBytes`, 64 MiB by default; transferred buffers do not count; detail: { size, limit }) |
| E_PROTOCOL | A malformed message (usually not exposed to app code; counted/disconnected) |
| E_PROTOCOL_VERSION | Incompatible protocol version (welcome carries error) |
| E_MANIFEST_INVALID · E_PACKAGE_INVALID | Install/validation |
| E_PACKAGE_MISMATCH | The package installed is not the one expect names (content hash, appId or version differ); nothing written |
| E_RUNTIME_UNREACHABLE | The runtime origin is unreachable/init failed to load |
| E_CRASHED | The instance's ready timed out, or it was lost (`instance.ready` rejects) |
| E_RUNTIME_UNSUPPORTED | The runtime origin is unusable (`detail.reason`: sw-unavailable / storage-blocked …, 01 §9) |
| E_SINGLE_INSTANCE | The manifest has `instances.multiple: false` and the host policy refuses a second instance (the default is returning the existing instance) |
| E_UNSUPPORTED_OPERATION | The instance cannot do this in its mode: hibernate / moveTo of a tab instance; route binding (07) `detail.reason`: `tab`, `not-bindable` (the manifest does not declare `routing.bindable`), `no-history` (the host has no page history) |
| E_STORAGE_* (NOT_FOUND/EXISTS/NOT_DIR/IS_DIR/NOT_EMPTY/INVALID/DENIED/BUSY/CONFLICT/QUOTA/CLOSED/IO/UNSUPPORTED) | Storage, with `detail.errno` giving the POSIX name (defined in 03) |

## 5. Units and naming conventions

- All duration fields are `…Ms`, in milliseconds: `timeoutMs, waitForProviderMs, subscriberTimeoutMs, maxTimeoutMs, readyTimeoutMs, callTimeoutMs`.
- At the SDK layer, instance ids are uniformly `instanceId` (`instance` in target objects); the wire protocol's internal abbreviations (`inst`, `m`, `a`) do not appear in the API.
- Names: `/^[a-z][a-z0-9-]*(\.[a-z][a-z0-9-]*)*$/i`, ≤ 128; `graft.*` is reserved; subscriptions can only wildcard the last segment, `ns.*`. `defineContract` checks at definition time (`E_INVALID_NAME` / `E_RESERVED`).

## 6. The host SDK's loading surface and the manifest

| Item | Final form |
|---|---|
| Install | `apps.install(source, { activate, draft, keepVersions, trust, grant, provenance })`; `apps.validate(source)`; `apps.export(appId, version?)` |
| Switching versions and publishing | `apps.setActiveVersion(appId, version)`; publishing a draft with `apps.publish(draftId)` |
| Uninstall | `apps.uninstall(appId, { deleteStorage, purgeRuntime })` |
| Mount | `host.mount(appId, el, { version, route, params, instanceId, keepAlive, prefetchOnly, … })`; in the background `host.launch(appId, opts)` |
| Instance states | `loading \| booting \| ready \| hibernated \| crashed \| terminated` |
| Instance methods | `reload / navigate / hibernate / resume / moveTo / terminate` |
| Instance events | `on("state" \| "error" \| "navigate" \| "title")` ("error" includes run-time diagnostics) |
| Prewarming | `host.prewarm(appIds?: AppId[])`: pushes packages + activates the SW per app; no generic idle pool |
| Runtime origin | `createHost({ runtime: { origin, originSalt?, provider?: RuntimeProvider, sandbox?, allow? } })`; the RuntimeProvider interface is as in 01 §10 |
| Manifest activation | `"on-open"` (default) or `"on-demand"` (started when called or when an event/method listed in `wakeOn` arrives, subject to `policy.onDemand`) |
| Basic manifest fields | `"$schema": "https://cdn.jsdelivr.net/npm/@graftweb/protocol@0/schema/graft.v1.json"`, `"graft": 1`, `"entry": "/index.html"` (default) |
| Manifest diagnostics | `boolean \| { errors?: boolean, console?: boolean, early?: boolean }`: errors true by default (captured by the SDK), console false by default, early false by default (the SW injects early.js) |
| Manifest update | `"reload" \| "prompt" \| "next-launch"`; running instances receive `graft.lifecycle.update` (01 §8.1) |
| Manifest routing | `{ bindable?: boolean }` (false by default); other keys get the unknown-key warning. scope, search and hash are the host's binding options, not manifest fields (07 §10.1) |
| iframe allow | `permissions.browser` approved by the Grant ∩ `runtime.allow` (the host's upper bound, empty by default) |
| Storage backend | `createHost({ storage: webObjectBackend() \| idbBackend() \| memoryBackend() \| tauriBackend({ root }) })`, detected automatically when omitted (03 §3.4.2) |
| Single instance | `instances.multiple: false` → mounting again returns the existing instance (moveTo when the container differs); the host policy can change it to `E_SINGLE_INSTANCE` |
| Lifecycle events | The host's built-in `graft.lifecycle.suspend / resume / update` (always delivered targeted to the target instance); wrapped by the app SDK as `app.onSuspend` (3 s limit) / `onResume` / `onUpdate` |

## 7. Storage conventions

- The manifest's shared storage field is the top-level `"storage": { "quota", "shared": [{ "name", "access" }] }`, with shared names carrying a namespace (`"<ns>/<name>"`, such as `acme.crm/contacts`).
- `policy.sharedStorage` defaults to `"acl"`; shared domains not declared in the manifest are always refused.
- `useStorageFile` wraps `file.watch()` and does not depend on the event name `graft.fs.change` directly.
- Transfer for storage writes: the standard form is `f.write(transfer(bytes))`; `f.write(bytes, { transfer: true })` is a shorthand specific to the storage API (03 §3.5.1).

## 8. Route binding (07)

| Item | Final form |
|---|---|
| Ways to bind | path binding `bind: { path }` (at most one per page; nested ones conflict too), parameter binding `bind: { param }` (unique per parameter name, several allowed), the instance option `history: "isolated"`; all require the manifest's `routing.bindable` |
| Binding options | shared: `adapter, scope, hash, fallback: "mirror" \| "refuse", allowLeave, title, filter(route), hostNavigation: "pop" \| "reload"`; path bindings also `search: "app" \| "host", hostParams, paramPrefix (default "app."), trailingSlash: "never" \| "always"`; a parameter binding's `hash` can only be `"host"` |
| Binding key | `"path:<normalized path>"` / `"param:<parameter name>"`; an isolated instance is `"isolated:<instanceId>"` in diagnostics |
| Host API | `host.mount(appId, el, { bind \| history: "isolated" })` (returns the instance synchronously; a binding error makes the instance crash); `host.bindings.bind(instance, opts): Promise<Binding>`, `get(key)`, `list()`; `instance.binding`, `instance.historyMode`; `host.diagnostics().bindings` |
| Binding | `mode, key, instanceId, appId, route, hostUrlFor(route), routeFor(url), release()` |
| Adapter | `HostHistoryAdapter { current, navigate(url, { replace, state }), listen(fn), go?, stateful?, dispose? }`; `HostLocation { pathname, search, hash, state? }`; `graft` in the entry state: `GraftEntryState { v: 2, b: { [key]: GraftSlot } }`, `GraftSlot { app, id, route, state?, ref?, scroll?, i }` |
| Adapter functions | `@graftweb/host/bind`: `historyAdapter({ observeHostCalls })`, `navigationAdapter()`, `graftStateOf`, `withGraftState`; the framework packages' `/host`: `useHostHistoryAdapter` (React / Vue / Svelte), `useNextHistoryAdapter` (React) |
| URL mapping | `resolveMapping, bindingKey, mappingsConflict, canonicalRoute, toHostUrl, fromHostUrl, sameRoute` of `@graftweb/host/bind` |
| Window-level message | `{ graft: "history", t }`: app→host `ready / push / replace / go`, host→app `pop / sync`; `isHistoryAppMessage` / `isHistoryHostMessage` |
| Seed | frame name `graft:<appId>\n<JSON>`: `{ v: 1, route, state? \| ref: true, i, length, host, mode: "host" \| "isolated", seq? }`; `encodeFrameName` / `decodeFrameName` |
| Runtime origin | `/__graft/history.js`; BootPolicy `history`; env.json `caps: ["history"]` |
| App SDK | `globalThis.__graftHistory` (`v, mode, bound, index, length, onPop(fn, { traverse }), onChange`); `app.history`, `app.onNavigate(fn, { pop })`, `app.context.binding: { mode: "path" \| "param" \| "isolated" } \| null`; the subpath `@graftweb/app/history` |
| `<graft-app>` attributes | `bind-path \| bind-param, bind-host-params, bind-param-prefix, bind-search, bind-hash, bind-scope, bind-trailing-slash, bind-fallback, bind-host-navigation, bind-allow-leave, bind-title`; `history="isolated"`; `element.adapter` |
| Diagnostic codes | `stale-ack, rate-limited, unattended-push, out-of-scope, filtered, invalid-route, too-large, state-dropped, slot-mismatch, late-document, go-clamped, message-flood, history-shim-missing, seed-missing, host-navigation-failed` (07 §9.8) |
