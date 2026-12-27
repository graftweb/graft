# @graftweb/devtools

A debugging panel for Graft hosts, in a shadow root over the page or inside an element of yours: instances with their state, timings and actions (hibernate, resume, reload, terminate), channels and calls in flight, the router's methods, subscriptions and interest, a message log (summaries, no payloads; filter, pause), route bindings (host URL and app route, entries, the history shim's state, the last history messages and why any was dropped), storage domains with usage, ACLs and leases, the apps' errors, and the host's capability description.

```ts
const { mountDevtools } = await import("@graftweb/devtools");   // load it on demand: it is not part of @graftweb/host
const devtools = mountDevtools(host);                        // Ctrl+Shift+G opens and closes it
devtools.open();
devtools.show("messages");
// mountDevtools(host, { container: document.getElementById("debug")!, hotkey: false })   // inline
```

It only reads the host (`host.diagnostics()`, `host.inspect()`, `host.trace()`, `host.storage`, `host.describeForAI()`) and acts through the instance buttons. The message log records while the panel exists; dispose it to stop.
