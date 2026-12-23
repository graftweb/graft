# @graft/vue

Vue 3 bindings for Graft (docs/design/04 §SDK.6.3), with the same capabilities as `@graft/react`.

- `@graft/vue/host`: `<GraftHostProvider>`, `<GraftApp>`, `provideGraftHost`, `useGraftHost`, `useInstance`, `useInstanceState`, `useHostMethod`, `useHostEvent`.
- `@graft/vue/app`: `<GraftProvider>`, `provideGraft`, `useGraft`, `useGraftContext`, `useRemote`, `useGraftEvent`, `useGraftMethod`, `useStorageFile`, `useGraftRouteSync` (vue-router).

`vue` is a peer dependency, and so are `@graft/host` (for the host entry) and `@graft/app` (for the app entry). See the [guide](../../docs/guide/vue-svelte.md).
