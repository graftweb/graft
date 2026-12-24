# tauri-plugin-graft

The Rust side of [Graft](https://github.com/graftweb/graft) hosts in Tauri 2: it serves Graft app packages on a custom
protocol, every app on an origin of its own, without a service worker, and keeps the storage backend's file contents
on disk under the application's data directory. The JavaScript side is the npm package
[`@graftweb/host-tauri`](https://www.npmjs.com/package/@graftweb/host-tauri), of the same version.

```rust
tauri::Builder::default().plugin(tauri_plugin_graft::init())
```

with the permission `"graft:default"` in the host window's capability, and in the page:

```ts
import { createHost } from "@graftweb/host";
import { tauriBackend, tauriRuntime } from "@graftweb/host-tauri";

const host = await createHost({ runtime: { origin: "graft://{app}", provider: tauriRuntime() }, storage: await tauriBackend() });
```

| Platform | Apps' origins |
|---|---|
| macOS, iOS, Linux | `graft://<key>` |
| Windows, Android | `http://graft.<key>.localhost` (`https` with Tauri's `useHttpsScheme`) |

Ship the app SDK for apps without a build step with the frontend: copy `@graftweb/runtime`'s `dist/site/__graft/sdk/`
to the frontend's `__graft/sdk/`; the protocol serves it to every app at `/__graft/sdk/app.js`.

Its routing runs the same test vectors as the service worker of the web runtime origin. Design:
[docs/design/01 §10.2](https://github.com/graftweb/graft/blob/main/docs/design/01-package-loading.md) (Chinese).
