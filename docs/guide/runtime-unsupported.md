# When the browser blocks the runtime origin

Apps run in an iframe on the runtime origin, a site of its own, so to the browser that frame is a third party. The app needs a service worker and storage there. Browsers give a third-party frame storage partitioned by the top-level site, which is what Graft relies on, and most settings leave it alone. A few block it. This page says which ones do, how a host finds out before the user opens an app, and the fallback: the app in a tab of its own.

## What blocks it

Measured with Playwright 1.66 (Chromium 161, Firefox 162, WebKit 27.2) in `packages/e2e/tests/third-party.spec.ts`, the Safari rows in real Safari 27.3 on macOS through safaridriver (`packages/e2e/safari`), and the iOS rows in Safari 26 on iOS and iPadOS in the Simulator, through the same script:

| Browser and setting | Apps in frames | In a tab of their own |
|---|---|---|
| Chromium, Chrome: default, "Block third-party cookies", Incognito | work: cookies are blocked, partitioned storage and the service worker are not | work |
| Firefox: default, strict Enhanced Tracking Protection | work | work |
| Firefox: "All cookies" blocked for third parties (`network.cookie.cookieBehavior` 1) | `storage-blocked`: storage and service worker registration throw `SecurityError` | work |
| Firefox private window | work in Firefox 162; `sw-unavailable` in older versions without service workers in private windows (Firefox 132) | the same as in frames |
| Safari: default | work | work |
| Safari: "Block all cookies" | nothing runs: the host page's own storage is blocked too, so `createHost` fails (see below) | the same |
| Safari on iOS and iPadOS: default | work: cookies are blocked, partitioned storage and the service worker are not; the frame gets a tenth of the host page's quota | not checked with a real tap yet; without one `openTab` fails with `popup-blocked` |
| Safari on iOS and iPadOS: "Block All Cookies" | nothing runs, as on macOS: `createHost` fails with `where: "host"` | the same |

In every case that fails, the instance fails with `E_RUNTIME_UNSUPPORTED` and `detail.reason`:

| `detail.reason` | What happened | What helps |
|---|---|---|
| `storage-blocked` | The browser refuses storage or a service worker to the runtime origin in a frame. From `createHost`, with `where: "host"`: it refuses the host page its own storage (below). | Open the app in a tab of its own (`host.openTab`). With `where: "host"` nothing helps but the user allowing the site storage. |
| `sw-unavailable` | The browser has no service workers here at all (`navigator.serviceWorker` is missing), in a frame or a tab. | Ask the user to use a normal window, or another browser. |
| `sw-not-controlling` | The service worker registered but does not serve the app's pages. | Reload; if it persists, the same as `sw-unavailable`. |
| `cache-unreadable` | The service worker cannot read the cache the loader wrote. | The same as `sw-unavailable`. |
| `opener-blocked` | `host.openTab`: the host page's `Cross-Origin-Opener-Policy: same-origin` cuts its tabs off, so the app cannot reach the host. | Serve the host page with `same-origin-allow-popups` (or no COOP). A cross-origin isolated host cannot use tab mode. |
| `popup-blocked` | `host.openTab` was not called in a click, so the browser blocked the tab. | Call it synchronously in the click handler, before any `await`. |

## When the host page itself gets no storage

Safari's "Block all cookies" (Safari Settings → Privacy on macOS; Settings → Apps → Safari on iOS and iPadOS) blocks storage for every site, first parties included: on the host page `localStorage` throws `SecurityError` ("The operation is insecure") and `navigator.storage.estimate()` rejects. `createHost` then rejects with `E_RUNTIME_UNSUPPORTED`, `detail: { reason: "storage-blocked", where: "host" }` and the browser's `SecurityError` as `cause`, before any app or runtime origin is involved. A tab cannot help. Catch it and tell the user what to change:

```ts
import { createHost, isGraftError } from "@graftweb/host";

let host;
try {
  host = await createHost(options);
} catch (e) {
  if (isGraftError(e, "E_RUNTIME_UNSUPPORTED") && (e.detail as { where?: string } | undefined)?.where === "host") {
    showMessage("This browser blocks website storage. In Safari, turn off Block All Cookies (Safari Settings → Privacy on a Mac, Settings → Apps → Safari on an iPhone or iPad).");
  }
  throw e;
}
```

The runtime origin in a frame still loads an app the first time, but after its service worker is unregistered the loader fails with `storage-blocked`. A real host does not get that far: `createHost` fails first.

## Check first

`host.checkRuntime()` loads a hidden probe frame on the runtime origin, which registers the service worker and opens a cache, and reports. It runs once per host page; later calls return the same result. Call it early, for example while the host page loads its app list:

```ts
const check = await host.checkRuntime();
// { frame: "ok" }, or { frame: "storage-blocked", code: "E_RUNTIME_UNSUPPORTED", message: "..." }
```

`frame` is `"ok"` or a reason from the table above, or `"unreachable"` for any other failure, with its code: usually `E_TIMEOUT`, when the runtime origin did not answer because it is down or its `runtime.json` does not list the host's origin. A tab cannot be checked ahead: opening one needs the user's click.

## Tab mode

`host.openTab(appId, opts)` opens the app in a new tab, where the runtime origin is the top-level site and gets its storage. It returns an `AppInstance` like `mount` does: `call`, `emit`, `on`, `ready`, `terminate` work the same; `instance.mode` is `"tab"` and `instance.frame` is `null`.

```ts
const host = await createHost({ policy: { tabMode: ["com.acme.report"] } });

button.onclick = () => {
  // Synchronously in the click: the browser lets the tab through.
  const inst = host.openTab("com.acme.report", { route: "/orders/42", guard: true });
  inst.ready.then(() => inst.call("report.render", "42"));
};
```

- It needs the user's click: `openTab` opens an empty tab right away and points it at the runtime origin once the app's plan is ready. Called outside a click, it throws `E_RUNTIME_UNSUPPORTED` with reason `popup-blocked`.
- The user closing the tab terminates the instance (state `terminated`, within a second). `inst.terminate()` closes the tab; `inst.focus()` brings it to the front. Opening a single-instance app (`instances.multiple: false`) again focuses its tab.
- A tab cannot hibernate or move: `hibernate()` and `moveTo()` throw `E_UNSUPPORTED_OPERATION`, and tabs do not count towards `policy.maxLiveInstances`.
- The user can see the runtime origin's address. Opened directly, the loader there only says to open the app from its host.

### Only for apps you trust

`policy.tabMode` decides which apps may open in a tab: `"off"` (the default), a list of app ids, or `"all"`. `openTab` for any other app throws `E_ACCESS_DENIED`. An app's manifest cannot ask for it: an app that declared itself trusted would be no limit at all.

The reason is that a tab is not sandboxed the way an app's frame is:

- **The app can navigate the host page away** (reverse tabnabbing): it holds `window.opener`, the host's window, and `opener.location = "https://phish.example"` replaces the host page with a page that looks like it. A frame's sandbox forbids that; a tab has no sandbox. `openTab(appId, { guard: true })` makes the host page ask the user before it is left while the tab is open, so such a navigation at least shows the browser's "Leave this page?" prompt (it also shows when the user leaves the host page themselves).
- **The frame's other limits are gone too**: the sandbox flags of its grant (popups, top navigation, downloads, modals) and the frame's `allow` list. The app's Content-Security-Policy still applies: its service worker serves its pages with it.
- **Storage is not partitioned by the host**: in a tab the runtime origin is a first party, so every host that uses the same runtime origin shares the app's service worker and cache in this browser. The app's data is in the host's storage either way, but whatever an app keeps in the runtime origin's own storage (localStorage, IndexedDB) is visible to the same app opened from another host. Give tab mode its own origins with `runtime.originSalt`, or self-host the runtime origin (docs/guide/runtime-origin.md).

## Recommended flow

1. Call `host.checkRuntime()` when the host page starts.
2. `frame: "ok"`: mount apps in frames as usual.
3. `frame: "storage-blocked"`, for apps `policy.tabMode` allows: show an "Open in a new tab" button where the app would be, and call `host.openTab` from its click. For other apps, say that the browser's privacy settings block apps, and how to allow the runtime origin's site (Firefox: an exception for it under Cookies and Site Data).
4. `frame: "sw-unavailable"`: ask the user to open the host in a normal window or another browser; a tab does not help.
5. Keep handling `E_RUNTIME_UNSUPPORTED` on `instance.ready` too: settings can change while the page is open.

```ts
const check = await host.checkRuntime();

function show(appId: string, box: HTMLElement) {
  if (check.frame === "ok") return host.mount(appId, box);
  if (check.frame === "storage-blocked" && tabAllowed(appId)) {
    const b = document.createElement("button");
    b.textContent = "Open in a new tab";
    b.onclick = () => host.openTab(appId, { guard: true });
    box.replaceChildren("This browser blocks apps embedded here. ", b);
    return;
  }
  box.textContent =
    check.frame === "sw-unavailable"
      ? "This window cannot run apps. Open the page in a normal window."
      : "Apps cannot run here: " + ("message" in check ? check.message : check.frame);
}
```
