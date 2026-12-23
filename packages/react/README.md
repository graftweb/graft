# @graftweb/react

React bindings for Graft (docs/design/04 §SDK.6).

- `@graftweb/react/host`: `<GraftHostProvider>`, `<GraftApp>`, `useGraftHost`, `useInstance`, `useHostMethod`, `useHostEvent`.
- `@graftweb/react/app`: `<GraftProvider>`, `useGraft`, `useGraftContext`, `useRemote`, `useGraftEvent`, `useGraftMethod`, `useStorageFile`, `useGraftRouteSync`.

`react` is a peer dependency, and so are `@graftweb/host` (for the host entry) and `@graftweb/app` (for the app entry).
