# Graft host in Tauri

A Tauri 2 application that is a Graft host (docs/design/01 §10.2): createHost with the graft:// runtime and storage
on disk from @graftweb/host-tauri, and the Rust plugin tauri-plugin-graft. Two apps are installed from files: one keeps
a run counter in its storage domain and exposes a method; the other calls that method through the host. The page
checks the result, prints it on the Rust side and closes the window.

| Check | |
|---|---|
| graftOrigins | each app on an origin of its own, graft://<key> |
| ready | both apps connect over the host router and become ready |
| appToAppThroughHost | one app calls another through the host |
| storageKept | the counter survives a restart (run it twice: runs goes up) |
| contentsOnDisk | a 100 KB file the app writes is an object under <app data>/graft/objects |

## Run

Linux needs the WebKitGTK development packages (Ubuntu: libwebkit2gtk-4.1-dev libgtk-3-dev libsoup-3.0-dev).

    npm install && npm run build          # the packages, at the repository root
    node examples/tauri/build.mjs         # the frontend into examples/tauri/dist
    cd examples/tauri/src-tauri
    cargo run                             # or: xvfb-run -a cargo run
    # GRAFT_TAURI_REPORT {"runs":1,...,"ok":true}

The routing rules the plugin applies are the service worker's; packages/host-tauri/tauri-plugin runs the shared
vectors of packages/protocol/test (cargo test there).
