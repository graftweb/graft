<!-- source: ../02-communication.md sha256:2e0eb239a0f3 -->
> English translation of [02-communication.md](../02-communication.md). The Chinese version is authoritative; terms follow the [glossary](glossary.md).

# 02 · Communication: transport, methods, events and security

> Back to the [design overview](README.md)

> This chapter defines all communication between host and app, and between apps (through the host): the underlying Channel and handshake, the wire protocol, method RPC, events, identity and allowlists, streams and backpressure, and the performance analysis and settled trade-offs. Terms are in the [README](README.md). The shape of the SDK's API is as in 04 (names and error codes in the appendix); this chapter defines the semantics at the protocol layer; code in it is interface sketches.

## 1. Goals and constraints

**Goals**

- An app depends only on @graftweb/app to communicate with the host and other apps; connection setup, reconnection, routing, serialization, timeouts, cancellation and backpressure are all handled by Graft.
- Methods: registered on the host or app side, called remotely by the host or other apps; calls between apps are forwarded by the host; arguments such as buffers can be declared for zero-copy transfer.
- Events: the emitter decides whether to wait; the payload of an awaitable event is updated in a chain, in subscriber order; events can be declared cancelable; forwarded on demand (with no subscribers, nothing crosses sides).
- Security: the host is the trust domain, and the caller's/emitter's identity is always injected by the host; an app can set an allowlist for each method/event.

**Browser constraints (the basis of the design)**

| Constraint | Impact |
|---|---|
| Apps run in cross-site iframes (separate runtime origins) and can communicate with the host only through postMessage | The bottom layer can only be window.postMessage + MessageChannel |
| Under site isolation (default on Chrome/Edge desktop, Firefox Fission) cross-site iframes are in different renderer processes | Every message is a cross-process IPC; "transfer" is zero-copy in JS semantics, but physically there is usually still one inter-process copy (see §9) |
| SharedArrayBuffer can only be shared within one agent cluster, and requires crossOriginIsolated | The host and cross-site apps **cannot** share a SAB; "zero-copy" can only be ownership transfer, not shared memory |
| Navigation of the document in an iframe (init → the app's start page, MPA navigation, reload) destroys the old document, and its MessagePorts stop working with it | Every document must handshake again; Channel lifetime = document lifetime, instance lifetime = iframe lifetime |
| There is no reliable cross-browser notification of MessagePort closing | Disconnection is detected by combining the iframe's load event, a bye message on pagehide, and heartbeats |
| postMessage has no backpressure, and the receiver's queue is unbounded | Large data must go through streams with a credit window |
| Transferable ReadableStream is unavailable in Safari, and its behavior/performance is uncertain when transferred again through an intermediate realm | The default stream implementation is based on MessagePort (PortStream); native streams are only an optional optimization |
| Same-origin sibling iframes can script each other through parent.frames[i] | Every app must have its own origin (a hard requirement on the runtime origin, §7.1; 01 §3.1) |

## 2. Layers

~~~
┌──────────── App SDK (@graftweb/app) ────────────┐   ┌──────────── Host SDK (@graftweb/host) ───────────┐
│ methods expose/call · events on/emit · storage proxy │   │ methods expose/call · events · storage service · policy │
│ ── RPC layer: id allocation, timeouts, cancellation, errors, transfer │   │ ── Router: identity injection, ACL, forwarding, subscription aggregation │
│ ── stream layer: PortStream (credit window)   │   │ ── stream layer                               │
│ ── Channel: MessagePort, batching, heartbeat, reconnection │   │ ── ChannelManager: handshake, instance↔Channel mapping │
└──────────────── MessagePort ─────────────────┘   └───────────────────────────────────────────────┘
                      ▲  handed over by the host through window.postMessage during the handshake
~~~

- **Channel**: one MessagePort between the host and one document of an app instance. Each app instance has at most one main Channel at a time, plus possibly some additional ports (Worker, SW, streams).
- **Router**: only on the host. All traffic between apps goes through the Router; the Router maintains the method table, the subscription table and the table of calls in flight, and writes identity when forwarding.
- There is no direct channel between apps (v1). Exception: a MessagePort/stream forwarded through the host becomes a direct connection between the two ends (§8.4).

## 3. Transport and handshake

### 3.1 Handshake (once per document)

Once the document (the init loader page or an app page) is ready, **the document initiates**, because the host cannot know when a new document in the iframe can receive messages.

~~~mermaid
sequenceDiagram
  participant H as Host (ChannelManager)
  participant F as iframe document (App SDK)
  H->>H: createInstance(appId) → instanceId, create the iframe, record {window, expectedOrigin}
  F->>H: window.parent.postMessage({graft:"hello", v:[1,1], role, sdk, caps, contentHash?}, "*")
  H->>H: check e.source === iframe.contentWindow and e.origin === expectedOrigin
  H->>H: new MessageChannel(); if the instance already has an old Channel → close and clean it up (§3.3)
  H->>F: e.source.postMessage({graft:"welcome", v:1, instanceId, appId, host:{origin, caps}, docSeq}, e.origin, [port2])
  F->>F: check e.source === window.parent and e.origin ∈ the allowed host origins
  F->>H: port: {t:"sync", methods:[...], subs:[...], events:[...]}
  H->>F: port: {t:"ready", interest:[...]} (events this document may emit that already have subscribers)
~~~

Key points:

- hello with targetOrigin "*" is safe: it holds no secrets and is only a "I am ready" signal; the secret (the port) travels only in the welcome direction, and welcome's targetOrigin **must be exactly e.origin**, so that if the iframe is navigated elsewhere meanwhile, the port does not end up with another document.
- The document checks where welcome comes from: e.source === window.parent, and e.origin is an allowed host origin. The loader page (role:"loader") goes by the hosts of /__graft/runtime.json, statically deployed on the runtime origin; app pages (role:"app") go by the hostOrigins of /__graft/env.json, a same-origin virtual resource generated by the SW, and when the browser gives location.ancestorOrigins[0], additionally require e.origin to equal it (older Firefox has no ancestorOrigins, so env.json is the necessary basis; Firefox masks it as "null" when the iframe has referrerpolicy="no-referrer", and the host's iframes all have that attribute, so the comparison is skipped when the value is "null"). frame-ancestors is sent twice (by the static server on the loader page and by the SW on every app HTML, taken from runtime.json.hosts / env.hostOrigins, see 01 §3.5, §5.4), further ensuring that the parent page is an allowed host.
- An app page's hello carries the contentHash from env.json; when it differs from the version the host expects, the host follows the incremental update flow (01 §5.5).
- Identity is determined **only** by "which iframe window + which origin"; the host binds instanceId→appId when it creates the iframe (the appId comes from the host's own package registry), and never trusts identity in message contents.
- A hello sent by a child iframe the app nests itself within the same page (such as a third-party ad) is ignored because e.source does not match.
- **There are only four window-level messages**: hello (setting up a Channel), diag (the runtime origin's early.js reports early errors with postMessage({graft:"diag", …}, hostOrigin) before the SDK connects), history (messages between route binding's history shim and the host, 07 §7) and size (the runtime origin's context.js reports the document's height, only with MountOptions.autoHeight, 04 §SDK.3.2). The host checks diag, history and size with the same e.source + e.origin as hello; it uses diag's content only for diagnostic display (instance.on("error")), hands history only to that instance's binding and uses size only for the height of that instance's iframe (clamped, limited in rate); none sets up a Channel or is a basis for identity, and all are limited in rate and length; all other graft window messages are dropped. All later communication goes through MessagePorts.
- **Tab mode** (01 §10.4): the instance's "window" is the WindowProxy the host got from window.open rather than iframe.contentWindow. The host checks e.source against that WindowProxy; the document side checks welcome with e.source === window.opener (when opener exists and there is no iframe parent). Elsewhere in this chapter, "iframe window" means "the iframe or window the host created for that instance".
- Version negotiation: hello carries the supported range of protocol major versions v:[min,max], and the host writes the chosen version into welcome; when incompatible, welcome carries error and the app SDK throws E_PROTOCOL_VERSION. caps lists optional capabilities (batch, native-streams, …).
- role: "loader" (the runtime origin's init loader page) or "app". On a loader's Channel only the host's built-in graft.boot.* method group is open (status / index / want / ready / error and the blob stream, see 01 §5.3); it takes no part in the app method table or events, so that a loader is never treated as an app.

### 3.2 Connection state and queueing on the app side

Calls to call/emit/expose/on that the app SDK receives before ready go into a local queue and are sent in order after ready (the queue limit is configurable, 1000 by default; beyond it, E_BACKPRESSURE is thrown). The SDK exposes ready (a Promise) and state (connecting | ready | disconnected).

### 3.3 Navigation, reload and disconnection

During its lifetime an instance (iframe) goes through several documents: init → start page → (MPA) other pages → reload. Each document has one Channel, and docSeq increases. After a full-page navigation **the session is restored by instanceId**: instanceId, appId and the host's instance-level state (instance metadata, context the host keeps for that instance) stay unchanged; **document-level** state (methods, subscriptions, event declarations, calls in flight, additional ports, storage FileHandles) is cleared with the old document and rebuilt from the new document's sync snapshot.

Disconnection signals (any one of them marks the old Channel as dead):

1. A new hello from the same instance (the most reliable; it always happens after a navigation);
2. The iframe's load event (fired for cross-origin iframes too; it tells that the old document is gone before the new document's hello);
3. {t:"bye"}, sent on a best-effort basis by the SDK on the old document's pagehide;
4. Heartbeat and watchdog: the host pings a silent Channel (every quarter of the watchdog time limit, at most 15 s), and a document without any message within the watchdog time limit (the host policy watchdog.timeoutMs, 10 s by default) is reported unresponsive (only for the main document; an app's Workers may compute for long), and reported responsive once any message arrives afterwards. When the host's own timers are clearly late (the tab frozen or throttled, the computer asleep), it only pings again and makes no judgement. The heartbeat only marks "suspected stuck"; whether to terminate is up to the host policy (04 §SDK.8.4), and it is not treated as a disconnection directly;
5. The MessagePort close event, where the browser supports it, as an accelerating signal (feature-detected, not relied on).

When a Channel dies, the Router cleans up:

- deletes the methods, subscriptions and event declarations that document registered; recomputes the on-demand forwarding table and sends interest deltas to the emitters concerned (§6.5);
- calls in flight with that document as the **callee**: E_DISCONNECTED is returned to the caller;
- calls in flight with that document as the **caller**: cancel is sent to the callee;
- awaitable events the document takes part in: treated as that subscriber failing (continuing or aborting per the event's onError strategy, §6.3);
- the host-side instance's disconnect hook is fired (where the storage layer closes the document's storage data-plane port, reclaims FileHandles, releases rw file locks and locks held on its behalf by storage.lock, and closes streams in flight, see 03 §3.6, §3.7).

Calls in flight are not migrated across documents: once a document is destroyed, its JS state no longer exists, so migration would be meaningless. Callers can use the retry option for idempotent methods (§5.5).

### 3.4 Additional ports (Worker / Service Worker)

An app's Dedicated Worker or the runtime origin's SW may also need to communicate with the host directly (for example decoding a large file in a Worker, or the runtime origin's SW pulling package files from the host on demand, 01 §11). Proxying through the app's main thread adds a hop, so Graft provides:

~~~ts
const port = await app.requestPort({ purpose: "worker" }); // the host creates a MessageChannel and transfers a port over the main Channel
worker.postMessage({ graftPort: port }, [port]);             // in the Worker: connectPort(port)
~~~

Additional ports belong to the same instance and identity as the main Channel, and the host runs the same protocol on them. When the main Channel dies, the additional ports that document requested die with it (they belong to that document's session); the SW's lifetime is independent of documents, and how its port is renewed is defined in 01 together with v2's pulling on demand.

## 4. Wire protocol

All messages are plain structured-cloneable objects. The host validates every message it receives against a schema; invalid messages are dropped and counted (repeated violations may disconnect the instance).

### 4.1 Common fields

~~~ts
type Msg = {
  t: MsgType;          // message type
  id?: number;         // request id, a uint32 increasing monotonically per port of the sender; replies reuse the id
  xs?: Transferable[]; // objects this message transfers, the same references as appear in the body (see §5.3)
};
~~~

When forwarding, the host does not rewrite the original message but builds a new one: it allocates a new id (keeping the mapping (srcChannel,id) ↔ (dstChannel,id')), writes from, and keeps transferring with msg.xs as the transfer list.

### 4.2 Message types

| t | Direction | Body | Description |
|---|---|---|---|
| sync | App→Host | methods, subs, events | The full snapshot after the connection is set up (methods, subscriptions, event declarations) |
| ready | Host→App | interest | Handshake complete; the initial on-demand forwarding table |
| reg / unreg | App→Host | m, opts | Incremental registration/unregistration of methods |
| call | Both | to, m, a, dl?, opts? | A method call; the host adds from when forwarding |
| ret | Both | id, v | Return value |
| err | Both | id, e | Error (§5.6) |
| cancel | Both | id, reason? | Cancels a call/event in flight |
| wait | Host→App | id | The call reached an interactive host method (it waits for the user): the caller stops its own timer; only cancelling ends it |
| decl | App→Host | ev, opts | Declares an event (allowlist, cancelable, awaitable or not) |
| sub | App→Host | id, sid, ev, from, prio, filter? | Subscribes; sid is the subscriber's local subscription id; the host answers with ret (in effect) or err (E_ACCESS_DENIED etc.), i.e. Subscription.subscribed |
| unsub | App→Host | sid | Unsubscribes |
| revoke | Host→App | sid, e | An accepted subscription is revoked (a later declaration of the emitter does not allow it, §6.4) |
| interest | Host→App | id?, add[], del[] | Delta of the on-demand forwarding table: which (event names/patterns) have subscribers; with id, the document confirms with ret (the guarantee of §6.5) |
| emit | App→Host | id?, ev, p, wait, cancelable, dl? | Emits an event; with id when wait |
| ev | Host→App | id?, ev, p, from, sids[], wait, cancelable | Delivery to subscribers (sids are the subscriptions in this instance to run in order) |
| evack | App→Host | id, p?, cancelled?, reason?, errs? | Sent back after the subscriber has handled its segment of the chain |
| evret | Host→App | id, p, cancelled, by?, reason?, errs[] | The final result of an awaitable event |
| port | App→Host | id, purpose | A requestPort request; the host answers with ret, carrying the port in xs |
| ping / pong | Both | — | Heartbeat |
| bye | Both | — | App→Host: the document is about to unload; Host→App: the host closed the Channel (instance terminated, replaced, or in violation), and the document's calls in flight fail with E_DISCONNECTED at once |
| appready | App→Host | — | The app has finished registering (app.ready()); the host considers the instance ready |
| link | Host→App | peer, xs:[port] | Reserved: the host sets up a direct channel for a pair of apps (not implemented in v1, §12.5) |
| batch | Both | ms: Msg[] | Several small messages within the same task merged (§9.3) |

### 4.3 Addressing targets

~~~ts
// SDK layer: target = "host" | AppId | { app: AppId; instance: InstanceId }
// Wire protocol layer:
type Target = { kind: "host" } | { kind: "app"; appId: string; instanceId?: string }; // without instanceId, chosen per §5.4
type Source = { kind: "host" } | { kind: "app"; appId: string; instanceId: string };  // the caller/emitter, written only by the host
~~~

### 4.4 Names

- Method and event names: /^[a-z][a-z0-9-]*(\.[a-z][a-z0-9-]*)*$/i, at most 128 characters, with namespaces separated by dots, such as orders.create, ui.theme-changed.
- graft.* is a reserved namespace that only the host's built-in implementations can register/emit: the storage entry methods graft.fs.connect / graft.fs.requestShared (03 §3.6; file operations themselves go through the data-plane port they return, not through the Router), the loader methods graft.boot.* (01 §5.3), and the lifecycle events graft.lifecycle.* (suspend / resume / update; suspend is awaitable and non-cancelable (the app can only save its state within the 3 s limit, not veto hibernation), update is awaitable and cancelable, resume is fire-and-forget; corresponding to the app.onSuspend/onResume wrappers of 04 §SDK.4.2); app registrations get E_RESERVED.
- Subscriptions can use a suffix wildcard orders.* (only the last segment can be a wildcard, so that the on-demand forwarding table can match by prefix).
- Registrations/subscriptions violating the name rules get E_INVALID_NAME. The full names generated by defineContract(namespace, spec) of 04 §SDK.5.1 (namespace + "." + key, with camelCase allowed) must satisfy the same regular expression and length too; a namespace that is graft or starts with graft. throws E_RESERVED directly (except for the host's built-in contracts).

## 5. Methods (RPC)

### 5.1 Registration

~~~ts
app.expose("orders.create", async (input, ctx) => { ... }, {
  allow: ["com.acme.*", "erp.reports"],   // allowed caller appId patterns; "*" = all apps; omitted = host only (§7.3); wildcards do not match derived ids (§7.2)
  check?: (caller) => boolean,            // optional, an extra local check (run only in the callee's SDK)
  transferResult?: "auto" | "none",       // whether ArrayBuffers etc. in the return value are transferred automatically
  concurrency?: number,                   // limit of concurrent executions in this instance; the excess is queued
  instances?: "primary" | "any",          // target choice with multiple instances (§5.4), primary by default
});
// ctx (the handler's last parameter; its first with the expose option context: "first", 04 §SDK.5.2): { caller: Source; callerVersion?: string; signal: AbortSignal; deadline: number /* on the performance.now() clock */ }
// callerVersion: the calling app's version (injected by the host per instance; absent for host calls); identity decisions use only caller
~~~

Registration sends only declarative metadata (name, allow patterns, options) to the host; the function stays local. A method of the same name can be registered by several instances of the same app on the host (multiple instances), but a duplicate name within one instance gets E_EXISTS.

The host side's host.expose(name, fn, opts) is the same; a host method without allow is open to all installed apps (the host can tighten it with allow or policy).

### 5.2 Calls

~~~ts
const r = await app.call("erp", "orders.create", input);                 // default options
const r2 = await app.with({
  timeoutMs: 30_000,        // 30 s by default; 0 = no timeout (the host policy can set a limit)
  signal,                   // AbortSignal: cancellation
  transfer: [buf],          // explicit transfer list (or transfer(value, list) marks inside the arguments)
  waitForProviderMs: 5_000, // the longest wait while the target has not registered the method yet (startup race); default = min(timeoutMs, 10 s)
  retry: 0,                 // retries only on E_DISCONNECTED, for idempotent methods
}).call({ app: "erp", instance: id }, "orders.create", input);
// Contract form: app.remote("erp", Erp).createOrder.with({ signal })(input) (04 §SDK.5.2)
~~~

The flow of a call between apps:

~~~mermaid
sequenceDiagram
  participant A as App A
  participant H as Host Router
  participant B as App B
  A->>H: {t:"call", id:7, to:{kind:"app",appId:"b"}, m:"x.y", a:[...], dl:30000, xs:[buf]}
  H->>H: resolve the target instance; ACL: is from=A in the allow of x.y; host policy
  H->>B: {t:"call", id:91, from:{kind:"app",appId:"a",instanceId:"i3"}, m:"x.y", a:[...], dl:29990, xs:[buf]}
  B->>B: second local check in the SDK (allow + check), run handler(…, ctx)
  B->>H: {t:"ret", id:91, v, xs?}
  H->>A: {t:"ret", id:7, v, xs?}
~~~

- The deadline is passed as **remaining milliseconds** (each document's performance.timeOrigin differs, so absolute times cannot be passed), with the elapsed time subtracted at every hop. The callee's ctx.signal aborts automatically at the deadline.
- When the caller times out or aborts: it rejects locally at once (E_TIMEOUT / E_ABORTED) and sends cancel; the host forwards cancel to the callee, whose ctx.signal fires abort. A ret/err arriving afterwards is dropped.
- The host calling an app and an app calling the host are the single-hop cases of the same flow.
- **Interactive host methods** (`host.expose(name, fn, { interactive: true })`: consent dialogs, file pickers, methods that wait for the user) have no deadline: neither the caller's timeoutMs nor policy.callTimeoutMs and maxTimeoutMs apply, ctx.deadline is Infinity, and only cancellation (the caller's signal, the caller's document going away) ends a call. Before handing the call to the method the router sends the caller `{t:"wait", id}`, on which the caller's SDK stops timing the call; older SDKs, which do not know wait, drop it as an unknown t and still end the call at their own timeout. Capability descriptions mark such methods `interactive: true`.

### 5.3 Transfer declarations (zero-copy)

- **Arguments**: the caller lists the objects to transfer in the transfer option, or marks them with transfer(value, [buf]) from @graftweb/protocol (as is customary with Comlink); expose can also declare transferArgs:"auto", so that the caller's SDK collects ArrayBuffers/MessagePorts/ImageBitmaps etc. in the arguments automatically (this needs a shared contract; the typed contracts of 04 §SDK.5 can generate it at compile time).
- **Return values**: the callee returns transfer(value, list), or uses transferResult:"auto".
- **Forwarding**: a message puts the transferred objects both in the body and in xs. Structured cloning preserves reference identity within one message, so the xs[i] the receiver gets is the very object in the body; when forwarding, the host uses msg.xs directly as the transfer list, without walking the body and without accidental copies.
- **Semantics**: after transfer, the sender's ArrayBuffer is detached (byteLength becomes 0). If forwarding fails (target disconnected, refused by ACL), the buffer is no longer in the caller's hands and the error does not return it — the SDK documentation says this explicitly; callers that need to keep a copy slice() it themselves.
- Transferable types: ArrayBuffer, MessagePort, ImageBitmap, OffscreenCanvas, VideoFrame, AudioData, ReadableStream/WritableStream/TransformStream (see §8), RTCDataChannel (some browsers). For a TypedArray, transfer its .buffer.

### 5.4 Choosing an instance

When the target is an AppId (with no instance specified):

1. If exactly one instance of the app has registered the method → that one;
2. If several have → by default the instance **connected earliest and still online** (the primary instance, for predictable results); expose can declare instances:"any" to round-robin instead ("primary" by default);
3. If the app has instances but none has registered the method yet (loading) → wait for the registration per waitForProviderMs;
4. If the app is not running → whether to start it is decided by the manifest's activation/wakeOn and policy.onDemand?(appId); if it is not started, E_TARGET_UNAVAILABLE, and E_HIBERNATED when hibernated and waking is not allowed; not installed is E_NOT_FOUND_APP.

### 5.5 Concurrency, queueing and retries

- The limit of calls in flight per Channel is 1024 by default (counted separately in each direction); beyond it, the caller's SDK queues locally; the Router has a separate limit per instance, so that a single app cannot fill up the host.
- concurrency queues locally in the callee's SDK; time spent queued counts towards the deadline.
- retry applies only to E_DISCONNECTED (the callee's document disappeared), backing off 100 ms / 400 ms, bounded by waitForProviderMs meanwhile.

### 5.6 Errors

Structured cloning does support Error, but custom properties are lost, name is limited to built-in types, and stack leaks information about the other side. Errors are serialized uniformly:

~~~ts
type WireError = {          // i.e. GraftError{code,message,detail,hint,…}; the full code table is in appendix §4
  code: string;        // those of the communication layer: E_NOT_FOUND_APP | E_NOT_FOUND_METHOD | E_ACCESS_DENIED | E_TIMEOUT | E_ABORTED
                       // | E_TARGET_UNAVAILABLE | E_DISCONNECTED | E_HIBERNATED | E_SERIALIZE (not cloneable)
                       // | E_PROTOCOL_VERSION | E_RESERVED | E_EXISTS | E_INVALID_NAME | E_BACKPRESSURE | E_MESSAGE_TOO_LARGE
                       // | E_PROTOCOL (malformed message, usually not exposed to app code) | E_REMOTE (thrown by a handler)
  message: string;
  name?: string;       // the original error name thrown by the handler (with E_REMOTE)
  detail?: unknown;    // cloneable data attached when the handler throws a GraftError
  hint?: string;       // a fix hint for developers/AI (such as "add com.acme.crm to the allow of expose")
  stack?: string;      // forwarded only in the host's development mode
  cause?: WireError;
};
~~~

The app SDK restores it as a GraftError (detectable with instanceof, with a code). When a handler throws a plain Error, code is E_REMOTE, keeping name/message. Arguments that cannot be cloned (functions, DOM nodes) fail synchronously with E_SERIALIZE already on the **sender** (caught when postMessage throws DataCloneError) and never reach the other side.

### 5.7 What is not done (v1)

Passing function/object proxies (Comlink-style proxy) as arguments is not supported: it brings in cross-realm reference counting and GC problems, and makes ACLs hard to reason about. Callback needs are met by events or streams; stateful resources are represented by the host as handle ids (storage's FileHandle uses "value object + server-side handle id", with its lifetime bound to the Channel, see §3.3, 03 §3.5).

## 6. Events

### 6.1 Model

- **An event is owned by its emitter**: an event's identity is (emitter, name). The emitter can be the host or any app. Subscriptions specify the source:

~~~ts
app.on("orders.created", handler, { from: "erp" });        // only those emitted by erp
app.on("ui.*", handler, { from: "host" });                 // ui.* events emitted by the host
app.on("orders.created", handler, { from: ["erp", "crm"] });
app.on("orders.created", handler, { from: "*" });          // any source (whether it is allowed: see §7.3)
~~~

So "name clashes/emitting under a false name" are not a problem: the ev.source a subscriber sees is written by the host, and the subscription itself filters by source.

- **Declaration (optional)**: the emitter can declare an event in advance to set its allowlist and semantics; undeclared events are handled by the host's default policy.

~~~ts
app.declareEvent("orders.before-save", { allow: ["com.acme.*"], await: true, cancelable: true });
~~~

- **Emitting**:

~~~ts
app.emit("orders.created", payload);                                        // fire-and-forget, returns void
const r = await app.emit("orders.before-save", payload, {
  await: true, cancelable: true, timeoutMs: 10_000, subscriberTimeoutMs: 3_000, onError: "continue", transfer: [],
});
// r: { cancelled: false; payload; errors } | { cancelled: true; payload; by: Source; reason?: string; errors }
// errors: { by: Source; error: GraftError }[] —— subscribers skipped with onError:"continue"
~~~

- **Handling**:

~~~ts
app.on("orders.before-save", async (payload, ev) => {
  ev.source; ev.name; ev.awaitable; ev.cancelable; ev.signal;  // signal: the event timed out or was aborted by the emitter
  if (invalid) return ev.cancel("out of stock");               // only when cancelable, otherwise it throws
  return { ...payload, total: recompute(payload) };            // return a new payload; or modify payload in place and return undefined
}, { from: "erp", priority: 10 });
~~~

on() returns a Subscription: call it directly to unsubscribe; .subscribed is a Promise (the semantics of taking effect in §6.5; rejected with E_ACCESS_DENIED when refused); .onRevoked(fn) is called back when the subscription is revoked later.

When the handler's return value is not undefined, it becomes the new payload; otherwise the (possibly modified in place) payload is taken. ev.cancel(reason) returns a cancellation mark, and returning it aborts the chain.

### 6.2 Fire-and-forget

- The emitter's SDK looks up its local interest table: with no match it **sends no message at all** (only running local subscribers); with a match it sends one emit (without id).
- The host fans out in parallel by the subscription table: one ev message per instance with matching subscriptions (sids lists the matching subscriptions within that instance, which the SDK calls in order), without waiting for replies.
- Delivery guarantee: at most once; events from the same source reach the same subscriber in the order they were emitted (single-port FIFO + in-order forwarding by the Router); there is no global order across sources.

### 6.3 Awaitable events and chained payloads

**Order**: the global order = priority descending, with equal priorities in the order the host received sub (a global seq allocated by the Router). All subscriptions (including those within the emitter's own document) are reported to the host, so the host can compute a single global chain. Reason: predictable, independent of which side subscribers are on, and easy for AI-generated plugin-style apps to express intents like "validation before completion" with priority.

**Execution**: the host cuts the global chain into **segments of consecutive subscriptions of the same instance** and delivers segment by segment, one round trip per segment:

~~~mermaid
sequenceDiagram
  participant A as Emitter App A
  participant H as Host Router
  participant B as App B (subscriptions s1 prio 10, s2 prio 0)
  participant C as App C (subscription s3 prio 5)
  A->>H: {t:"emit", id:3, ev:"orders.before-save", p, wait:true, cancelable:true, dl:10000}
  H->>H: chain = [B.s1(10), C.s3(5), B.s2(0)] → segments [B:s1] [C:s3] [B:s2]
  H->>B: {t:"ev", id:40, sids:[s1], p, from:A, wait:true}
  B->>H: {t:"evack", id:40, p'}
  H->>C: {t:"ev", id:41, sids:[s3], p'}
  C->>H: {t:"evack", id:41, p'', cancelled:true, reason:"out of stock"}
  H->>A: {t:"evret", id:3, p'', cancelled:true, by:C, reason, errors:[]}
  Note over H,B: cancelled: B.s2 no longer receives it
~~~

- If the whole chain is within the emitter's own document (no remote interest), the SDK runs it locally, with **zero messages**.
- If the emitter's own subscriptions are in the middle of the chain, the host delivers that segment back to the emitter too (one extra round trip), to keep the global order consistent.
- Each segment is bounded by subscriberTimeoutMs (3 s by default, accumulated by the number of subscriptions in the segment), and the whole by timeoutMs. When a segment times out or a subscriber throws: onError:"continue" (default) records it in errors and continues with the previous payload; "abort" ends at once, with evret carrying E_REMOTE/E_TIMEOUT.
- Cancellation: only when emitted with cancelable:true. After ev.cancel(), the Router stops delivering to later subscribers, and evret.cancelled=true with by and reason. The emitter can also abort the whole event through signal (subscribers already delivered to get abort on ev.signal).
- A subscriber disconnecting while the chain runs: treated as that segment failing, handled per onError.
- The payload is cloned at every hop (two cross-process trips: host→subscriber, subscriber→host). Large data should go into an ArrayBuffer and be transferred (evack can carry xs too), or the payload should hold only references (such as storage paths).

**Non-awaitable events do not change the payload**: with fire-and-forget, the handler's return value and ev.cancel() are ignored (cancel throws, as a hint).

### 6.4 Subscription allowlists

- The emitter sets which apps can subscribe with the allow of declareEvent. The host checks on sub: not on the list → sub returns E_ACCESS_DENIED (an explicit failure, easy for developers to notice, rather than silently receiving nothing).
- A declaration later than the subscription (the emitter loaded later): the subscription is first registered as "pending"; when the declaration arrives the host re-evaluates, and refused subscribers get a revocation notice (the SDK rejects the subscribed of the Subscription concerned with E_ACCESS_DENIED, or fires onRevoked if it had already resolved).
- The host's own subscriptions are not limited by apps' lists (the host is the trust domain).

### 6.5 On-demand forwarding (subscription aggregation and incremental notices)

The Router maintains:

~~~ts
interestTable: Map<SourceKey /* "host" | appId */, Map<Pattern, Set<SubEntry>>>
// SubEntry: { instanceId, sid, prio, seq, filter? }
~~~

- When subscriptions change, the Router computes the effective set of patterns for every **source instance** (counting only subscriptions that pass the ACL), diffs it against the set notified last time, and sends interest {add, del}. interest holds only patterns, not subscriber identities (the emitter need not know who is listening).
- A subscription whose source is an appId applies to all instances of that app (new instances get the initial interest in ready).
- The emitter's SDK matches by prefix against its local interest table to decide whether to emit.
- **Guarantee of a subscription taking effect**: the subscribed Promise returned by on() resolves only after the host has confirmed the subscription and all online source instances concerned have confirmed receiving the interest update (a bounded wait, 1 s by default; on timeout it resolves too, but marked partial). So "events emitted after the subscription completed" are always forwarded, eliminating the race between interest and emit.
- **Events emitted by the host**: the default access rules of §7.3 (defaultEventAccess / defaultWaitableEventAccess) only constrain events **emitted by apps**; events emitted by the host can be subscribed to by all apps by default, and the host can tighten that with host.defineEvent(name, { allow }). host.emit(name, payload, { to }) can deliver **targeted**: to is an instanceId (a single instance), an appId (all instances of that app) or an array of them; without to it is delivered to all matching subscribers. graft.lifecycle.* is always targeted at the target instance (for example when one instance hibernates, only that instance receives suspend), and the awaitable chain runs only among that instance's subscribers.
- **Targeted delivery (by subscription filter)**: a subscription can carry an opaque filter (a cloneable plain object). The host's built-in event sources filter per subscription with host.defineEvent(name, { match(filter, payload, sub) }) and deliver only to matching instances; on-demand forwarding is computed the same way (for example storage's graft.fs.change, 03 §3.10: every watch carries a domain+path prefix, and only changes to watched paths are delivered). In v1, filter applies only to events emitted by the host; events emitted by apps are broadcast per subscription.

## 7. Security model

### 7.1 Where identity comes from

1. When the host creates an instance, it generates an instanceId and binds the appId (from the host's package registry, not self-reported by the app).
2. During the handshake, e.source (the iframe window) + e.origin (the runtime origin) confirm which instance's document this is, and then the port is handed over.
3. From then on the port is the identity: the Router writes from on every message from that port, overriding any self-reported field.
4. When forwarding between apps, from is written by the host; the ctx.caller / ev.source a callee/subscriber sees can therefore be trusted.

**A hard requirement on the runtime origin**: every app (every appId) must have its **own origin**. The default deployment is one subdomain per app under a separate site, a different site from the host, such as <key>.graftrun.example (01 §3.2, §3.3), with every response sending Origin-Agent-Cluster: ?1; the runtime origin's server sets no cookies. That site is not on the PSL for now: the runtime origin itself stores no app data (data lives on the host side, 03), and being a different site from the host is enough to keep the host's domain unaffected, which suffices for most scenarios. Known residual risks: apps are same-site cross-origin with each other, so colluding apps can use cookies with Domain=<runtime origin> as a covert channel around allowlists, and same-site apps may share a renderer process (weaker side-channel isolation); getting on the PSL is an optional future hardening (01 §3.3, §6.4). The reasons for separate origins:

- Same-origin sibling iframes can get each other's WindowProxy through parent.frames[i] and script each other's documents directly — taking the other's MessagePort is enough to assume its identity, and its storage can be read directly. A single-origin path scheme would void the identity guarantee.
- An iframe sandbox without allow-same-origin becomes an opaque origin that cannot register a Service Worker, so sandbox cannot replace separate origins.
- Multiple instances of the same app sharing an origin is acceptable (they are the same principal anyway).

### 7.2 Where allowlists are checked

| Location | What is checked | Reason |
|---|---|---|
| Host Router (authoritative) | Method allow patterns, event allow patterns, host policy | The host is the only trusted forwarding point; refused requests never reach the target and do not reveal whether it exists (uniformly E_ACCESS_DENIED or E_NOT_FOUND_METHOD, see below) |
| Callee SDK (defence in depth) | Compares allow again and runs the local check(caller) predicate | A function predicate cannot be sent to the host to run; it also guards against defects in host routing |

**Allowlist matching rules**: a pattern is an exact appId, "*", or a prefix wildcard ending in ".*" (com.acme.* matches com.acme.crm and what is below it, not com.acme itself). **Derived appIds** (drafts/previews, of the form "<appId>--draft-<n>", see 01 §2.4/§3.2; ordinary appIds may not contain "--") are separate principals: prefix wildcards (such as com.acme.*) do not implicitly match derived ids; only writing the derived id exactly, or "*", matches; a draft's Grant is decided by the host separately. Before matching, the host recognizes derived ids by "--", so that com.acme.* does not let com.acme.crm--draft-3 through by mistake.

To prevent probing, in production mode a method the caller may not call and a method that does not exist return the same error code, E_NOT_FOUND_METHOD; in the host's debug mode, E_ACCESS_DENIED is returned with a hint (such as "Method 'erp.getOrder' allows ['com.acme.*']; caller is 'org.other.app'"). Refused subscriptions always return E_ACCESS_DENIED (event names are no exploitable probing surface, and an explicit failure helps troubleshooting more).

### 7.3 The host policy layer

Defaults follow "secure by default": when an app writes no allow, a method is open only to the host (and other instances of the same app); to open it to other apps, allow must be written explicitly: listing appId patterns, or allow:"*" to let any other app call it (events likewise: allow:"*" in declareEvent lets any app subscribe).

~~~ts
app.expose("report.render", render);                            // callable only by the host (and other instances of this app)
app.expose("report.render", render, { allow: ["com.acme.*"] }); // the apps named
app.expose("report.render", render, { allow: "*" });            // callable by any other app
~~~

Subscribers of awaitable/cancelable events can rewrite the payload or abort the flow, a greater power, so without a declared allow they too can be subscribed only by the host; ordinary fire-and-forget events are only notifications and open by default. So "allowlists are optional" still holds (whether to write one is up to the app), but an omission fails on the safe side, and the error's hint says how to open it — especially important for AI-generated apps. The host policy sits above apps' lists and can tighten or loosen globally:

~~~ts
createHost({
  policy: {
    defaultMethodAccess: "host-only" | "open", // methods without allow: host-only by default (callable only by the host; other instances of the same appId too)
    defaultEventAccess: "open" | "host-only",  // fire-and-forget events without a declared allow: open by default
    defaultWaitableEventAccess: "host-only" | "open", // awaitable/cancelable events without a declared allow: only the host can subscribe by default
    canCall?(caller, target, method): boolean | Promise<boolean>, // for example combined with the permissions declared in the manifest; a promise holds the call within its deadline
    canSubscribe?(subscriber, source, event): boolean, // synchronous: asked on every delivery
    wildcardSource: boolean,                  // whether from:"*" subscriptions are allowed
    maxTimeoutMs: 120_000,
    onDemand?(appId): boolean | Promise<boolean>, // whether to start a target that is not running on demand (§5.4)
    // storage policies such as sharedStorage: see 03 §3.3
  },
});
~~~

The policy predicates fail on the safe side: `canCall` and `canSubscribe` allow on true and refuse on false; any other answer (undefined, a string, an object) refuses too and is logged as an error (once per predicate). `canCall` may answer with a promise (to ask a server, or the user): the router holds the call until it settles. The wait counts against the call's deadline (E_TIMEOUT past it, E_ABORTED when the call is cancelled), a rejected promise fails the call with its error, and the target method gets what time is left. Capability descriptions (`graft.describe`) are synchronous: a method for which `canCall` answers with a promise is left out. `canSubscribe` must answer synchronously, since it is asked on every event delivery; a promise refuses.

The method/event declarations in graft.json (exports, 01 §2.4) let the host know an app's exposed surface before it runs, and show/approve it at install time accordingly (for example an AI-generated app requesting to call erp.orders.*).

### 7.4 Other protections

- **Input validation**: the host validates the types/fields of every message; name regular expressions; unknown t rejected.
- **Resource limits** (per instance): calls in flight (1024 per channel), subscriptions (1000 by default), methods and events a document registers (1000 each; more are protocol violations), additional ports (64 per document; a new one beyond closes the one quiet longest, as a port whose worker ended without a bye stays open), the cloned size of a single message (see below), message rate (5000 msg/s by default, counted over the document and all its additional ports together; over it, call/sub/emit/port get E_BACKPRESSURE and other messages are dropped), and window messages (hello, diag: 50 per second per instance, the rest of the second ignored). These limits apply only to traffic through the Router; ports the host issues that do not go through the Router have limits set by their service — the storage data-plane ports in 03 §3.11/§3.12 (64 concurrent per port, 256 handles, 8 streams, domain quotas), and PortStreams connecting two ends directly after being forwarded by the Router are bounded by their credit windows.
- **Size limit of a single message** (`policy.maxMessageBytes`, 64 MiB by default): the Router estimates the cloned size of every message from app documents (each message of a batch separately) — bytes of copied ArrayBuffers (each buffer counted once), 2 bytes per character of strings, a few bytes for every other value; buffers and Blobs transferred in the message's xs do not count. Oversized call, sub, and emit with id get E_MESSAGE_TOO_LARGE back (detail: { size, limit }, with a hint suggesting transfer() or streams); an oversized ret / err / evack fails the call or event chain waiting for it with the same error; a non-waiting emit is dropped and logged; other types count as protocol violations. The check happens after the browser has already delivered the message, so what it prevents is the message going further (into a host method, being forwarded to another app and cloned again), not its reception. The estimate is one walk over the message, stopping once over the limit.
  - The basis for 64 MiB: structured cloning runs at several hundred MB/s (§9.2), so cloning 64 MiB once on the host's main thread takes about 0.1–0.3 s, already the limit of noticeable jank, and forwarding to another app clones it once more; larger data should use transfer() or PortStream (§8) anyway. Normal RPC is in KB, and storage's per-message limit is 256 KiB (03), so this limit hurts nothing legitimate.
  - Checked only on the host side: the app SDK's size budget is already near its limit, and checks on the app side cannot stop a malicious app.
- **Minimal information**: stack forwarded only in development mode; interest does not reveal subscriber identities; from holds only appId/instanceId.
- **Security of host methods**: the ctx.caller a host method receives is trustworthy, but its arguments are not — host implementers must validate them as external input (stressed in the documentation; the optional run-time schema validation of 04 §SDK.5.3 can be used).
- **Clickjacking/navigation**: the iframe sandbox and CSP, unrelated to the communication layer, are in 01 §4, §5.4; the communication layer only requires the iframe not to be allowed allow-top-navigation.

## 8. Streams and backpressure

### 8.1 PortStream (default implementation)

When a ReadableStream / WritableStream appears in a method's arguments or return value, the SDK replaces it with a PortStream automatically: it creates a MessageChannel, transfers one end along with the message, and pumps at the other end locally.

~~~
Sender                               Receiver
  ←───────── {t:"credit", n:4} ────────  (initial window)
  ── {t:"chunk", seq, data, xs:[buf]} ─→
  ── … at most n unacknowledged chunks … ─→
  ←───────── {t:"credit", n:1} ────────  (one returned for every chunk consumed)
  ── {t:"end"} / {t:"error", e} ───────→
  ←──── {t:"cancel", reason} ──────────  (the reader cancels; the sender calls reader.cancel)
~~~

- Chunks are ≤ 1 MiB by default (large chunks split, small ones under 4 KiB merged), with a window of 4 chunks (as in 03 §3.6.3), i.e. ≤ 4 MiB in flight per stream; configurable per stream.
- ArrayBuffer chunks are always transferred; non-binary chunks (strings, objects) are structured-cloned.
- Mapped to standard Web Streams: the receiver gets a ReadableStream whose highWaterMark corresponds to the window, and the consumer's reading speed naturally forms backpressure.
- Errors, cancellation and abort propagate both ways. Stream marks can appear at the top level of arguments/return values, in arrays and in plain objects (depth ≤ 8).
- Streams involving the host (arguments or return values of host methods, arguments or return values of calls the host makes) are registered on the Channel concerned and end with E_DISCONNECTED when the Channel closes. App↔App streams forwarded through the host and connecting the two ends directly (§8.4) do not go through the host, so when one end's document disappears the other end cannot know: the reader should cancel with a timeout or an AbortSignal.

### 8.2 Native transferable streams (optional optimization)

Chromium and Firefox support postMessage(stream, [stream]), Safari does not; and when a stream already transferred into the host is transferred on to another app, the data may still be relayed through the host realm. So they are used only when both sides' caps include native-streams and it is a single hop (host↔app); off by default, to be decided once the benefit is measured.

### 8.3 When to use streams, when to use transfer

| Scenario | Advice |
|---|---|
| Structured data < 64 KiB | Clone directly |
| Large buffers already in memory (images, whole files) | ArrayBuffer transfer, one message |
| Unknown size / more than a few dozen MiB / consumed while produced (file reads and writes, exports, logs) | Streams |
| Frequent small messages (cursors, progress) | Fire-and-forget events + batching, or a dedicated port |

### 8.4 Large streams across apps: moving endpoints

When the MessagePort of a PortStream is forwarded through the host, the **endpoint moves** rather than being relayed: after the host receives the port, it transfers it again in the xs of the forwarded message, and from then on chunks between A and B flow directly between the two ports, without passing the host's main thread. Identity is still guaranteed: the port was set up in a call authenticated by the host, and each end knows who the other is (ctx.caller / the call's target). So large data transfers between apps pay the authentication cost only once, and do not occupy the host's main thread.

## 9. Performance and resource analysis

The figures below are order-of-magnitude estimates, based on how postMessage is implemented in Chromium (Mojo IPC across processes, the task queue within a process) and public benchmarking experience; during implementation they are replaced by measurements with the benchmark suite of §9.5; measurements are in §9.6.

### 9.1 Cost of a single message

| Path | Round-trip latency (idle, magnitude) | Notes |
|---|---|---|
| Same process (app main thread ↔ its own Worker) | 20–100 µs | Task scheduling + cloning |
| Host ↔ app (site isolation, cross-process) | 0.1–0.5 ms | One IPC each way; the receiver must enqueue a task |
| An app A → host → app B call | 0.3–1 ms | Two cross-process round trips + processing on the host's main thread |
| Awaitable event with k remote segments | k × (0.2–0.5 ms) | A sequential chain; latency grows linearly with the number of segments |

When the host's main thread is busy (long tasks, rendering), latency is amplified: the Router shares the thread with the host UI, and any long task > 50 ms adds directly to all communication between apps.

### 9.2 Cost of data

- **Structured cloning**: for plain objects/arrays, serialization + deserialization throughput is in the hundreds of MB/s; a JSON-like object of 1 MB takes about 5–20 ms (both sides together), and produces temporary memory of the same size. When forwarding between apps through the host, the host also deserializes and serializes once more (the Router must read the body to inject from; see the optimization below).
- **ArrayBuffer transfer**: zero-copy in JS semantics (the sender is detached). Within a process it is true zero-copy; across processes the browser must get the bytes to the other process, usually with one memcpy (large buffers may use a shared memory segment), at about memory bandwidth (GB/s), tens of ms for 100 MiB, but with no field-by-field serialization and no copy on the JS heap.
- **SharedArrayBuffer**: unavailable between the host and cross-site apps (§1).

### 9.3 Optimizations

1. **Batching**: control messages produced within the same task (reg, sub, interest, cancel, etc.) and fire-and-forget events delivered by the host (when they have no transferred objects) are merged into a batch at the end of the microtask (at most 256 per batch), handled by the receiver in one task. The gain is clear for event storms and the many reg/sub at startup (the fixed cost of postMessage and the receiver's task scheduling dominate; measurements in §9.6). Requests and replies carrying user data are sent at once, so that values that cannot be cloned report E_SERIALIZE synchronously.
2. **On-demand forwarding**: events without subscribers cost zero messages (§6.5); awaitable events that can be satisfied locally cost zero messages.
3. **Separating envelope and body (the Router does not touch the body)**: the Router needs only the envelope (t, id, to, m, from). When forwarding a call, the body a is put in a separate field and forwarded as is — structured cloning cannot avoid deserialization on the host side, but optionally the caller's SDK can pre-encode a large body into an ArrayBuffer (such as MessagePack/CBOR) and transfer it, so the host only transfers without parsing. Enabled automatically above a threshold (for example > 256 KiB), as a v1.1 optimization; the cost difference between cloning and encoding must be measured.
4. **Moving the Router into a Worker (alternative)**: after the ChannelManager handshake, transfer all ports to a Dedicated Worker within the host running the Router, with the host's main thread handling only the host's own methods. Pros: long tasks of the host UI do not block communication between apps; cons: one more hop for host method calls (same process, about 50 µs), and more implementation complexity. The Router is designed as pure logic without DOM dependencies, to allow migrating later.
5. **Moving endpoints**: forwarding of large streams and ports is not relayed through the host (§8.4).
6. **Subscription aggregation**: several subscriptions to the same (source, name) within one instance receive only one ev for fire-and-forget (the sids list), dispatched locally.

### 9.4 Resource use

- Router state: about 200 B per method entry, about 150 B per subscription, about 200 B per call in flight. Even 100 apps × 50 methods × 50 subscriptions stay under a MiB, negligible.
- Each Channel: one MessagePort (a few KB inside the browser), with a heartbeat every 15 s.
- The main cost is not in the communication layer: each cross-site iframe is a renderer process (from a few dozen MiB, see 04 §SDK.8.1). The memory risk of the communication layer is **message pile-up without backpressure**: the limits and stream windows (§7.4, §8.1) exist for this.

### 9.5 Benchmark suite (implementation phase)

Implemented as `packages/e2e/bench/` (`npm run bench`), with results in §9.6; not covered yet: pre-encoding, and a comparison of batching on/off (the numbers from before batching are kept in §9.6).


- Call round trips: host↔app, app→host→app, p50/p99 idle and with a 50 ms long task on the host's main thread;
- Cloning vs transfer vs pre-encoding: 1 KiB–100 MiB;
- Events: fire-and-forget fan-out to 1/10/100 subscribers; awaitable events with 1–10 segments;
- Streams: throughput and peak memory of a 1 GiB file through PortStream, windows 1/4/16;
- Total time of 10k small events with batching on/off;
- Measured separately in the three major browsers (Chromium, Firefox, Safari).

### 9.6 Measurements

Environment: Playwright 1.49 headless browsers (Chromium 131, Firefox 132, WebKit 18.2), Linux x86-64; host page `localhost`, runtime origin `<key>.localhost` (one site per app), the real `createHost` + app SDK, a minimal app. Command `npm run bench` (`packages/e2e/bench/`, results in `bench/results/*.json|md`). Firefox and WebKit coarsen `performance.now()` to 1 ms on pages that are not cross-origin isolated, so a 0 of theirs in the tables means < 1 ms.

| Path (ms, p50 / p99) | Chromium | Firefox | WebKit |
|---|---|---|---|
| Host → app empty call round trip | 0.1 / 0.4 | 0 / 2 | 0 / 1 |
| App → host | 0.1 / 0.6 | 0 / 2 | 0 / 2 |
| App → host → app | 0.2 / 0.7 | 1 / 2 | 1 / 2 |
| Same, with a 50 ms long task on the host's main thread every 100 ms: mean / max | 0.23 / 51 (host→app); 0.57 / 52 (app→host→app) | 0.63 / 54; 1.18 / 55 | 0.59 / 52; 1.19 / 57 |

| App → host arguments (ms p50: clone / transfer) | Chromium | Firefox | WebKit |
|---|---|---|---|
| 64 KiB | 0.9 / 0.2 | 1 / 1 | 0 / 0 |
| 1 MiB | 3.4 / 1.4 | 5 / 3 | 1 / 1 |
| 16 MiB | 48 / 15 | 94 / 54 | 22 / 2 |
| 64 MiB | 163 / 62 | 324 / 163 | 84 / 3 |
| PortStream 256 MiB host → app | 1525 MB/s | 409 MB/s | 1802 MB/s |

| Events | Chromium | Firefox | WebKit |
|---|---|---|---|
| Awaitable event, 1 / 2 / 5 / 10 segments (p50 ms) | 0.2 / 0.4 / 0.8 / 1.8 | 0 / 1 / 2 / 3 | 0 / 1 / 2 / 4 |
| 10,000 fire-and-forget events to 10 apps: the host's emit loop / all delivered (ms) | 71 / 159 | 151 / 934 | 154 / 490 |
| (before batching) | 1323 / 1330 | 1126 / 12596 | 306 / 1147 |
| Fan-out of 1000 fire-and-forget events: 1 subscriber (1 app) / 10 (10 apps with 1 each) / 100 (20 apps with 5 each), all delivered (ms) | 19 / 23 / 52 | 31 / 94 / 187 | 36 / 63 / 116 |

| PortStream 1 GiB host → app (1 MiB chunks) | Chromium | Firefox | WebKit |
|---|---|---|---|
| Window 1 / 4 / 16: throughput (MB/s) | 759 / 1512 / 1778 | 278 / 335 / 348 | 1063 / 1598 / 2265 |
| Window 1 / 4 / 16: peak PSS of all browser processes above the baseline during the transfer (MiB) | 68 / 65 / 18 | 715 / 76 / 787 | 16 / 22 / 41 |

Conclusions:

- The magnitudes of §9.1 hold: a cross-process empty call round trip takes 0.1–0.3 ms, about double when forwarded through the host, and awaitable events grow linearly by about 0.15–0.3 ms per segment.
- Long tasks of the host only affect the calls that run into them (each waits for at most one long task, about 50 ms): p50 is unchanged and the mean rises by 0.1–0.6 ms; "moving the Router into a Worker" of §9.3 is worth doing only when the host has frequent long tasks.
- Transfer is about 3 times faster than cloning on Chromium and about 2 times on Firefox (there is still one copy across processes); in WebKit the iframe shares the host's process, and transfer is independent of size (3 ms for 64 MiB) — consistent with §9.2.
- PortStream reaches 1.5–1.8 GB/s on Chromium/WebKit, about 0.4 GB/s on Firefox. With window 1 every chunk waits for a round trip, and Chromium and WebKit drop to about a half to two thirds of window 4; window 16 gains only 4–40% over 4. Data in flight is by definition at most window × chunk (4 MiB); the PSS peak depends mostly on chunks the producer newly allocates that wait to be reclaimed (Firefox twice came near 0.8 GiB, regardless of the window), so the default window stays 4.
- Fan-out is paid per subscribing document: the host sends one batch of messages to each document with a matching subscription, and several subscriptions in a document are called locally one after another, so delivering to 100 subscribers (20 documents) takes only about twice as long as to 10 subscribers (10 documents), not 10 times; per event and subscriber that is 0.5–1.9 µs.
- **Batching of fire-and-forget events**: at first every event was one `ev` message per subscribing instance, and in Firefox 10 apps receiving 10,000 each took 12.6 s. Now the fire-and-forget `ev` the host delivers (without transferred objects) goes through the microtask batching of item 1 of §9.3, so a burst of events takes only a few messages per document (at most 256 per batch); one that cannot be cloned is dropped alone at flush and logged, and the rest are delivered as usual. On the app side, fire-and-forget handlers are called synchronously and share one signal that never aborts, no longer creating an AbortController and a Promise for every event. Result: all delivered in Chromium 1330 → 159 ms, Firefox 12.6 s → 0.93 s, WebKit 1147 → 490 ms. Fire-and-forget `emit` from apps is still sent at once, to keep E_SERIALIZE synchronous.

## 10. Issues and risks to consider

| Issue/risk | Response |
|---|---|
| A shared runtime origin letting identities be assumed | One origin per app (hard requirement, §7.1) |
| A navigation race handing the port to the wrong document | welcome's targetOrigin exactly e.origin; e.source checked |
| An old document vanishing unnoticed, calls hanging forever | Multiple signals: new hello / iframe load / bye / heartbeat; every call has a timeout by default |
| Startup race: the caller ready before the provider | waitForProviderMs; the subscribed semantics of on() |
| Message pile-up blowing up memory | Per-instance limits, token bucket, stream credit windows |
| An awaitable event chain too long, or a subscriber stuck | subscriberTimeoutMs, the onError strategy, the overall timeoutMs |
| Buffers lost when a transfer fails | Semantics stated explicitly in the SDK documentation; slice() when a copy is needed |
| A malicious app probing other apps' methods | No permission and non-existence uniformly return E_NOT_FOUND_METHOD; ACLs checked on the host |
| Long tasks on the host's main thread slowing all communication | Monitoring + an optional Router Worker (§9.3) |
| Safari not supporting native transferable streams | PortStream is the default |
| Frozen background tabs causing false heartbeat judgements | The heartbeat only marks "suspected lost", never destroys instances |
| Error information leaking (stack) | Forwarded only in development mode |
| Protocol evolution | hello version range + caps negotiation; unknown fields ignored, unknown t dropped |

## 11. Interfaces with other chapters

- **01 (app packages, loading and the runtime origin)**: one origin per app + Origin-Agent-Cluster (01 §3); the handshake with the document initiating hello, including role:"loader" (01 §5.3); the loader checks welcome by the hosts of /__graft/runtime.json, app pages by the hostOrigins (+ ancestorOrigins) of /__graft/env.json generated by the SW (01 §3.4); the app's hello carries contentHash (01 §5.5); a loader Channel opens only graft.boot.*; lifecycle events graft.lifecycle.* (01 §7.3, §8.1); the loader transfers packages with Channel(role:"loader") + PortStream, packages are stored in the runtime origin's Cache Storage (content-addressed), and the SW reads only the local cache (01 §5.2, §5.6); SW pulling on demand (lazy resources) is for v2, using requestPort then; the method/event declarations in the manifest's exports are used by host policy (01 §2.4).
- **03 (file storage and sharing)**: graft.fs.connect / graft.fs.requestShared are the host's built-in reserved methods (through the Router, with identity injected by the host); connect returns a data-plane MessagePort transferred over and bound to that instance's identity, after which file operations connect directly to the host's Storage Worker without the Router (03 §3.2, §3.6); error shapes use GraftError, streams reuse PortStream (≤1 MiB chunks, window 4); data-plane ports, FileHandles, rw file locks and locks held on its behalf by storage.lock are reclaimed by the instance disconnect hook; change notifications use the host event graft.fs.change + targeted delivery by subscription filter (03 §3.10).
- **04 (SDK API)**: the shape of the API is as in 04, and names, options and error codes as in the appendix: call(target, method, ...args) + with(opts), emit options {await, cancelable, timeoutMs, subscriberTimeoutMs, onError, transfer}, handlers (payload, ev), ctx as the handler's last parameter (or its first with context: "first"); starting on demand goes through the manifest's activation/wakeOn and policy.onDemand (04 §SDK.3.4); the figures of §9 are used together with the resource analysis of 04 §SDK.8.

## 12. Settled trade-offs

1. **Order of awaitable events**: global priority order (§6.3). The alternative, "the emitter's local subscribers first, then remote ones", saves some round trips, but the order would depend on which side subscribers are on, which is hard to reason about.
2. **Default access without allow**: secure by default (§7.3) — methods and awaitable/cancelable events are host-only by default (plus other instances of the same appId), fire-and-forget events are open by default; an app can write allow:"*" explicitly to let any other app call or subscribe.
3. **Wildcard-source subscriptions from:"*"**: allowed by default, but still bound by each source's event allow; the host can turn them off with policy.wildcardSource.
4. **Where the Router runs**: on the host's main thread in v1, with the code kept free of DOM dependencies, migrating to a Worker once benchmarks show long tasks matter significantly (§9.3).
5. **Direct App↔App channels** (the host setting up a dedicated MessageChannel for a pair of apps after authentication, with later calls bypassing the host): not in v1, with only the link message reserved. It lowers latency, but the host can neither revoke access after the port is transferred nor observe the traffic; only streams/ports use moving endpoints (§8.4). The complete design, with answers for revocation and observability, is in [05](../05-app-links.md) (in Chinese; reviewed, not implemented).
6. **Function/object proxy arguments**: not supported in v1 (§5.7).
7. **Pre-encoding large bodies** (MessagePack/CBOR + transfer): a v1.1 optimization, with the threshold set by benchmarks (§9.3).
8. **Method targets with multiple instances**: the "primary instance" (connected earliest) by default; expose can choose instances:"any" to round-robin; no broadcast calls (calling all instances and aggregating); use events instead.
9. **Between instances of the same app**: the same appId is the same principal, and calls between them are allowed by default, without allowlists.
10. **Runtime origin site**: by default a separate site + one subdomain per app, not on the PSL; the PSL is an optional future hardening (§7.1, 01 §3.3).
