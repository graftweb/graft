# Methods and events

Hosts and apps offer each other **methods** (request and response) and **events** (one to many). The host routes everything: calls from one app to another go through it, and it writes who the caller is.

## Methods

```ts
// An app offers a method; by default only the host (and this app's other instances) may call it.
app.expose("report.render", async (orderId: string, ctx) => {
  ctx.caller;   // { kind: "host" } or { kind: "app", appId, instanceId }
  ctx.signal;   // aborted when the caller gives up or the deadline passes
  return render(orderId);
});

// Any app may call this one.
app.expose("report.count", () => 3, { allow: "*" });
// These apps only (".*" is a prefix; it never matches drafts).
app.expose("report.export", exportCsv, { allow: ["com.acme.*", "org.partner.viewer"] });

// Calls: target "host", an app id, or { app, instance }.
await app.call("host", "erp.getOrder", "42");
await app.call("com.acme.report", "report.count");
await app.with({ timeoutMs: 5_000, signal }).call("host", "erp.getOrder", "42");
```

The host does the same with `host.expose` (every installed app may call a host method unless you pass `allow`), `host.call(target, …)` and `instance.call(…)`.

Options of a call: `timeoutMs` (30 s by default; 0 = none, the host may cap it), `signal`, `transfer`, `waitForProviderMs` (wait for the target to register the method while it starts), `retry` (only on `E_DISCONNECTED`; for idempotent methods). Options of `expose`: `allow`, `concurrency`, `instances` (`"primary"` by default — the oldest instance — or `"any"`), `context` (`"last"` by default, or `"first"`: where the implementation gets `ctx`, see below).

### Where ctx comes

An implementation gets the caller's arguments, then `ctx`: `fn(...args, ctx)`. A caller that leaves an optional argument out sends fewer arguments, so `ctx` comes earlier: with `(q: string, limit?: number, ctx) => …`, a call with `q` alone gives `ctx` as `limit`. Expose such a method with `context: "first"`, and `ctx` comes first whatever the caller sends:

```ts
app.expose("orders.find", (ctx, q: string, limit?: number) => find(q, limit, ctx.signal), { context: "first" });
host.expose(Erp, { getOrder: (ctx, id) => db.get(id, ctx.caller) }, { context: "first" });   // ImplOf<typeof Erp, "first">
```

The default stays `"last"`. A contract method with `args` schemas (below) gets its arguments up to the schemas' number, left-out ones as `undefined`, so `ctx` is where `ImplOf` puts it in either position; arguments beyond the schemas are passed on before `ctx`, as before. Without schemas the number of parameters is not known at run time, and `ctx` comes right after what the caller sent: use `context: "first"` for methods with optional parameters there.

A host method that waits for the user — a consent dialog, a file picker — is exposed with `interactive: true`. Its calls have no deadline: neither the caller's `timeoutMs` nor the host's `policy.callTimeoutMs` and `maxTimeoutMs` end them, and `ctx.deadline` is `Infinity`. Only cancelling does: the caller's `signal`, or its document going away, aborts `ctx.signal`, so close the dialog then. The host tells the caller's SDK to stop its timer (apps built with an SDK older than this keep theirs). `graft.describe` marks such methods `interactive`.

```ts
host.expose("erp.perm.request", (scope: string, ctx) => showConsentDialog(scope, { signal: ctx.signal }), { interactive: true });

// app: wait as long as the user takes, or bound it yourself
const ok = await app.with({ signal: AbortSignal.timeout(5 * 60_000) }).call("host", "erp.perm.request", "crm.write");
```

A method that throws reaches the caller as a `GraftError` with code `E_REMOTE` and the original name and message. Throw a `GraftError` yourself to give a code, `detail` and a `hint`.

## Typed contracts

Define methods and events once; the side that implements them and the side that calls them share the types.

```ts
import { defineContract, method, event, transfer, type Transfer } from "@graftweb/app";

export const Erp = defineContract("erp", {
  methods: {
    getOrder: method<(id: string) => Order>(),
    exportCsv: method<(q: Query) => Transfer<ArrayBuffer>>(),
  },
  events: {
    orderChanged: event<{ id: string }>(),
    beforeDelete: event<{ id: string }, { await: true; cancelable: true }>({ await: true, cancelable: true }),
  },
});

// host
host.expose(Erp, {
  getOrder: (id) => db.get(id),
  exportCsv: async (q) => transfer(await build(q)),
});

// app
const erp = app.remote("host", Erp);
const order = await erp.getOrder("42");                 // Order
await erp.getOrder.with({ timeoutMs: 5_000 })("42");
app.on(Erp.events.orderChanged.name, (p) => refresh(p.id), { from: "host" });
```

Method names are `<namespace>.<key>`; names are letters, digits and `-` in dot-separated parts, ≤ 128 characters, and `graft.*` is reserved. `method({ args: [schema], returns: schema })` takes [Standard Schema](https://standardschema.dev) validators (zod, valibot, arktype) to check values at run time: the side that exposes the contract checks the arguments, and its implementation gets the schemas' outputs; the side that calls through `remote(target, Contract)` checks the result. A failure is `E_SERIALIZE` with `detail.issues` (`[{ at: "args[0]" | "result", message, path? }]`). In an app the checks are a chunk of the SDK that only apps with schemas load. `host.contracts.publish(Erp, { source })` puts a contract and its TypeScript source into the host's capability description.

## Events

```ts
// Subscribe: from "host", an app id, "*", or a list. Patterns end in ".*".
const sub = app.on("erp.order.*", (payload, ev) => { ev.source; }, { from: "host" });
await sub.subscribed;   // the host and the sources know of it
sub();                  // unsubscribe

// Fire and forget: nothing is sent when nobody listens.
app.emit("report.generated", { id: "r1" });
```

### Awaited and cancelable events

The emitter decides. Subscribers run one after another — higher `priority` first, then in the order they subscribed, across the host and all apps — and each may return a new payload. A cancelable event stops at the first subscriber that cancels.

```ts
const r = await host.emit("erp.beforeDelete", { id: "42" }, { await: true, cancelable: true, timeoutMs: 10_000 });
// r: { cancelled: false, payload, errors } | { cancelled: true, payload, by, reason, errors }

app.on("erp.beforeDelete", (payload, ev) => {
  if (isLocked(payload.id)) return ev.cancel("locked by the approval app");
  return { ...payload, checkedBy: app.context.appId };   // undefined keeps the payload
}, { from: "host", priority: 10 });
```

Options: `subscriberTimeoutMs` (3 s per subscriber), `onError` (`"continue"` — skip a subscriber that throws or times out, listed in `errors` — or `"abort"`).

### Who may subscribe

`app.declareEvent(name, { allow, await, cancelable })` sets who may subscribe to an app's event. Without a declaration, plain events are open to every app and awaited or cancelable events to the host only — a subscriber of those can change the payload or stop the chain. A refused subscription rejects `sub.subscribed` with `E_ACCESS_DENIED`.

## Large data

- `transfer(buffer)` moves an ArrayBuffer instead of copying it (it is detached on the sending side). Return `transfer(value, [buf])` from a method to do the same.
- `ReadableStream` and `WritableStream` arguments and results stream with backpressure.
- MessagePorts are always transferred.
- Everything else is structured-cloned: no functions, DOM nodes or objects with behavior.

## Errors

| Code | |
|---|---|
| `E_NOT_FOUND_METHOD` | no such method — or not allowed (the host does not tell the two apart unless it runs with `debug`) |
| `E_ACCESS_DENIED` | not allowed (subscriptions; calls in debug mode, with a hint) |
| `E_TIMEOUT`, `E_ABORTED` | the deadline passed; the signal aborted |
| `E_DISCONNECTED` | the other document went away (navigation, crash) |
| `E_TARGET_UNAVAILABLE`, `E_HIBERNATED`, `E_NOT_FOUND_APP` | the target app is not running and may not be started, is asleep, is not installed |
| `E_SERIALIZE` | a value cannot be cloned, or failed its schema (`detail.issues`) |
| `E_REMOTE` | the other side threw |
| `E_INVALID_NAME`, `E_RESERVED`, `E_EXISTS`, `E_BACKPRESSURE` | bad name, `graft.*`, registered twice, too much in flight |
| `E_MESSAGE_TOO_LARGE` | a message over the host's size limit (64 MiB by default; `transfer()` buffers do not count) |

Every code, what raises it and what to do about it: [Error codes](errors.md).
