# @graft/react

React bindings for Graft (docs/design/04 §SDK.6).

- `@graft/react/host`: `<GraftHostProvider>`, `<GraftApp>`, `useGraftHost`, `useInstance`, `useHostMethod`, `useHostEvent`.
- `@graft/react/app`: `<GraftProvider>`, `useGraft`, `useGraftContext`, `useRemote`, `useGraftEvent`, `useGraftMethod`, `useStorageFile`, `useGraftRouteSync`.

`react` is a peer dependency, and so are `@graft/host` (for the host entry) and `@graft/app` (for the app entry).
