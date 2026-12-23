# @graft/svelte

Svelte bindings for Graft (docs/design/04 §SDK.6.3): plain modules (no `.svelte` files), for Svelte 4 and 5.

- `@graft/svelte/host`: the `graftApp` action (`<div use:graftApp={{ host, appId, params, route }} />`), `setGraftHost`/`getGraftHost`, the stores `instanceOf` and `instanceState`, `hostMethod`, `onHostEvent`.
- `@graft/svelte/app`: `setGraft`/`getGraft`, `graftContext(app)` (the context map for `mount`), `contextStore`, `remote`, `onGraftEvent`, `graftMethod`, `storageFile` (a store with `save`), `graftRouteSync`.

Functions that subscribe clean up when the component that called them is destroyed; called elsewhere, they return the function that does it. `svelte` is a peer dependency, and so are `@graft/host` and `@graft/app`. See the [guide](../../docs/guide/vue-svelte.md).
