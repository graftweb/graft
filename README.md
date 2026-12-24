# Graft

A framework for self-improving web applications: a host web application loads complete, independent web apps — any front-end stack, sandboxed in their own origin — and gives them methods, events and storage.

- An app package is only data to the host: no app server. The host hands it to a runtime origin, where a loader and a service worker serve it.
- Apps talk to the host and to each other through methods and events; the host guarantees who the caller is and enforces each method's and event's allow list.
- Apps keep their files on the host side, in a private storage domain or in named shared ones, through an object-oriented API.

Status: in development. Guide: [docs/guide](docs/guide/README.md). Design: [docs/design](docs/design/en/README.md) (translated from the [Chinese original](docs/design/README.md)). Examples: [graft-examples](https://github.com/graftweb/graft-examples). The public runtime origin: [graftrun](https://github.com/graftweb/graftrun).

| Package | |
|---|---|
| [`@graftweb/host`](packages/host) | Host SDK, and `<graft-app>` (`@graftweb/host/element`) |
| [`@graftweb/app`](packages/app) | App SDK |
| [`@graftweb/protocol`](packages/protocol) | Shared protocol, contracts, manifest and error types |
| [`@graftweb/runtime`](packages/runtime) | Runtime origin: loader and service worker; `graft-runtime serve` for local development |
| [`@graftweb/react`](packages/react) | React bindings |
| [`@graftweb/vue`](packages/vue) | Vue bindings |
| [`@graftweb/svelte`](packages/svelte) | Svelte bindings |
| [`@graftweb/pack`](packages/pack) | Build and check packages; the `graft` command |
| [`@graftweb/vite-plugin`](packages/vite-plugin) | Vite plugin: manifest, simulated host, `.graft` on build; a local runtime origin for hosts |
| [`@graftweb/create`](packages/create) | `npm create @graftweb` |
| [`@graftweb/app-fs`](packages/app-fs) | `node:fs/promises`-style API over app storage |
| [`@graftweb/sqlite`](packages/sqlite) | SQLite (the official sqlite-wasm build) on app storage |
| [`@graftweb/host-tauri`](packages/host-tauri) | Hosts in Tauri: apps served by a custom protocol, storage on disk |
| [`@graftweb/devtools`](packages/devtools) | A debugging panel for host pages |

## Development

```sh
npm install
npm run build
npm run typecheck
npm test
```

## License

[Apache License 2.0](LICENSE)
