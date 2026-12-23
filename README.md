# Graft

A framework for self-improving web applications: a host web application loads complete, independent web apps — any front-end stack, sandboxed in their own origin — and gives them methods, events and storage.

- An app package is only data to the host: no app server. The host hands it to a runtime origin, where a loader and a service worker serve it.
- Apps talk to the host and to each other through methods and events; the host guarantees who the caller is and enforces each method's and event's allow list.
- Apps keep their files on the host side, in a private storage domain or in named shared ones, through an object-oriented API.

Status: in development. Guide: [docs/guide](docs/guide/README.md). Design: [docs/design](docs/design/README.md) (Chinese). Examples: [examples](examples/README.md).

| Package | |
|---|---|
| [`@graft/host`](packages/host) | Host SDK, and `<graft-app>` (`@graft/host/element`) |
| [`@graft/app`](packages/app) | App SDK |
| [`@graft/protocol`](packages/protocol) | Shared protocol, contracts, manifest and error types |
| [`@graft/runtime`](packages/runtime) | Runtime origin: loader and service worker |
| [`@graft/react`](packages/react) | React bindings |
| [`@graft/pack`](packages/pack) | Build and check packages; the `graft` command |
| [`@graft/vite-plugin`](packages/vite-plugin) | Vite plugin: manifest, simulated host, `.graft` on build |
| [`create-graft-app`](packages/create-graft-app) | `npm create graft-app` |
| [`@graft/app-fs`](packages/app-fs) | `node:fs/promises`-style API over app storage |
| [`@graft/devtools`](packages/devtools) | A debugging panel for host pages |

## Development

```sh
npm install
npm run build
npm run typecheck
npm test
```

## License

[Apache License 2.0](LICENSE)
