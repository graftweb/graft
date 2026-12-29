# @graftweb/host-tauri

Graft hosts in Tauri 2 (docs/design/01 §10.2): apps on a custom protocol, each on an origin of its own
(graft://<key>/), served from a package store on disk without a service worker; and a storage backend whose file
contents live on disk under the application's data directory.

> On macOS and iOS (WKWebView) an app's own localStorage and IndexedDB, on its graft:// origin, last one launch: WebKit
> keeps them for a session only in cross-site frames, as Safari does. Apps keep their data in the host's storage
> (`app.storage`), which tauriBackend() puts on disk and which lasts.

    import { createHost } from "@graftweb/host";
    import { tauriBackend, tauriRuntime } from "@graftweb/host-tauri";

    const host = await createHost({
      runtime: { origin: "graft://{app}", provider: tauriRuntime() },
      storage: await tauriBackend(),
    });

The Rust side is the plugin in tauri-plugin/ (crate tauri-plugin-graft on crates.io):

    tauri::Builder::default().plugin(tauri_plugin_graft::init())

with the permission "graft:default" in the host window's capability. Ship the runtime's scripts and the app SDK for
apps without a build step with the frontend: copy @graftweb/runtime's dist/site/__graft/context.js, history.js, early.js and
sdk/ to your frontend's __graft/; the protocol serves them to every app at the same paths. It inserts
/__graft/context.js into every HTML document (the host's theme and locale before the app connects),
/__graft/history.js into those of apps whose manifest says routing.bindable, and /__graft/early.js where it says
diagnostics.early, as the service worker does.

| | |
|---|---|
| tauriRuntime() | RuntimeProvider: copies a package's files into the plugin's package store (once per content hash) and binds the app's origin to it before its frame opens. |
| tauriBackend() | StorageBackend: the tree's metadata in the webview's IndexedDB ("graft-tauri"), file contents as files under <app data>/graft/objects. |

Every app has an origin of its own: graft://<key> on macOS, iOS and Linux, whose webviews keep a custom scheme's
authority; http://graft.<key>.localhost on Windows and Android, where Tauri serves custom schemes as
http://<scheme>.localhost and hands the plugin every host that starts with "graft." (https with Tauri's
useHttpsScheme; tauriRuntime({ origins }) to choose). Verified with the tauri example of
https://github.com/graftweb/graft-examples on Linux (WebKitGTK), macOS (WKWebView), Windows (WebView2) and the Android
emulator (system WebView); iOS is not verified yet (docs/design/01 §10.2.1).

The crate tauri-plugin-graft is released with this package, at the same version.
