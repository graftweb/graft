# @graftweb/host-tauri

Graft hosts in Tauri 2 (docs/design/01 §10.2): apps on a custom protocol, each on an origin of its own
(graft://<key>/), served from a package store on disk without a service worker; and a storage backend whose file
contents live on disk under the application's data directory.

    import { createHost } from "@graftweb/host";
    import { tauriBackend, tauriRuntime } from "@graftweb/host-tauri";

    const host = await createHost({
      runtime: { origin: "graft://{app}", provider: tauriRuntime() },
      storage: await tauriBackend(),
    });

The Rust side is the plugin in tauri-plugin/ (crate tauri-plugin-graft):

    tauri::Builder::default().plugin(tauri_plugin_graft::init())

with the permission "graft:default" in the host window's capability. Ship the app SDK for apps without a build step
with the frontend: copy @graftweb/runtime's dist/site/__graft/sdk/ to your frontend's __graft/sdk/; the protocol serves
it to every app at /__graft/sdk/app.js.

| | |
|---|---|
| tauriRuntime() | RuntimeProvider: copies a package's files into the plugin's package store (once per content hash) and binds the app's origin to it before its frame opens. |
| tauriBackend() | StorageBackend: the tree's metadata in the webview's IndexedDB ("graft-tauri"), file contents as files under <app data>/graft/objects. |

Platforms: macOS and Linux keep a custom scheme's authority, so every app has its own origin. Windows and Android map
custom schemes onto one localhost origin; tauriRuntime refuses them (E_RUNTIME_UNSUPPORTED) until the plan of
docs/design/01 §10.2.1 is done. Verified on Linux (Tauri 2.13, WebKitGTK 2.52): the tauri example of
https://github.com/graftweb/graft-examples.
