# Graft on Tauri: a runtime without a service worker

The technical check of docs/design/01 §10.2: a Tauri 2 application serves Graft app packages through a custom
protocol instead of a runtime origin with a service worker. Each app gets an origin of its own (graft://<key>/), the
routing rules are the service worker's (src-tauri/src/routes.rs, tested against the same vectors as
packages/protocol), and the page in dist/ checks what the design relies on:

| Check | |
|---|---|
| distinctOrigins | two apps have two origins, neither opaque |
| eventOriginMatches | a message's origin is the app's origin, as the router's identity check needs |
| storageSeparate | localStorage is per app |
| siblingBlocked | an app cannot script another app's document |
| spaFallback | a deep link of a single-page app answers with its index.html |
| missingIs404 | a missing file is a 404, not the fallback |
| portTransfer | a MessagePort posted with the app's exact origin as target reaches it and works |

## Run

Linux needs the WebKitGTK development packages (Ubuntu: libwebkit2gtk-4.1-dev libgtk-3-dev libsoup-3.0-dev).

    cd examples/tauri/src-tauri
    cargo test                 # the routing vectors
    cargo run                  # opens the window; prints GRAFT_TAURI_REPORT {...} and exits
    xvfb-run -a cargo run      # the same without a display

The application exits after printing its report; "ok": true means every check passed.
