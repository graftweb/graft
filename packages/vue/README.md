# @graftweb/vue

Vue 3 bindings for Graft (docs/design/04 §SDK.6.3), with the same capabilities as `@graftweb/react`.

- `@graftweb/vue/host`: `<GraftHostProvider>`, `<GraftApp>`, `provideGraftHost`, `useGraftHost`, `useInstance`, `useInstanceState`, `useHostMethod`, `useHostEvent`.
- `@graftweb/vue/app`: `<GraftProvider>`, `provideGraft`, `useGraft`, `useGraftContext`, `useRemote`, `useGraftEvent`, `useGraftMethod`, `useStorageFile`, `useGraftRouteSync` (vue-router).

`vue` is a peer dependency, and so are `@graftweb/host` (for the host entry) and `@graftweb/app` (for the app entry). See the [guide](../../docs/guide/vue-svelte.md).
