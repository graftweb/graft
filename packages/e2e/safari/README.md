# Graft in real Safari

Playwright drives its own WebKit build, not Safari. `run.mjs` runs the core end-to-end scenarios and the storage
benchmarks in Safari itself through `safaridriver` (W3C WebDriver over HTTP; Node only, no dependencies) and writes
the results as JSON to `results/<label>.json`.

| Group | What |
|---|---|
| env | Safari version; on the host page: secure context, quota and usage, `persisted()`, OPFS, Web Locks; whether website data survives from one WebDriver session to the next; whether `<key>.localhost` resolves |
| loading | cold load through the loader and the service worker; direct warm start; SPA fallback, 404 and ranges; self-healing with caches and service worker gone, and with only the service worker gone; versions side by side; origins apart. The cold app frame also reports its quota (a third-party frame) and whether it may set a cookie |
| storage | the engine on the page (IndexedDB) and in the storage worker (OPFS or not): 16 MiB stream, random access, usage; two tabs: changes, one rw handle per file, reading while another tab writes |
| sqlite | 10 000 rows in whole and page writes, reload, query; crash injection: terminate the instance and close the tab while transactions commit, then integrity and durability checks |
| bench | startup timings (`instance.timings`) and the storage benchmark (3000 × 1 KiB files, 100 MiB stream), engine on the page and in the worker |
| third-party | `host.checkRuntime()`, an app in a frame (cookie, localStorage, Cache Storage, quota, service worker) and in a tab (`host.openTab` from a click) |
| itp | the host's storage cleared as the browser does on its own, simulated (WebDriver sessions keep no website data, so days without interaction cannot pass): with localStorage kept, `host.storage.on("lost")` reports it; with localStorage cleared too, as Safari's 7-day cap on script-writable storage does, nothing is left to tell |

## Run

Once:

```sh
safaridriver --enable          # asks for an administrator password
# Safari > Settings > Advanced > "Show features for web developers", then Settings > Developer >
# "Allow remote automation" (before Safari 17: Develop > "Allow Remote Automation")
npm install && npm run build   # the runtime origin's site and sqlite3.wasm
```

Every run (Safari opens a window of its own, with the striped automation address bar; leave it alone until the
script ends):

```sh
node packages/e2e/safari/run.mjs                    # every group, results/default.json
node packages/e2e/safari/run.mjs --only loading     # some groups
```

The script starts `/usr/bin/safaridriver` and the test servers (`packages/e2e/server.mjs` on ports 4460 and up, one
host origin per group so that each gets a storage of its own) and stops them at the end. It exits with 1 if a step
failed; the JSON has every step with its data or its error. Each run uses new app ids and file names, since Safari
keeps website data between runs. To clear it: Safari > Settings > Privacy > Manage Website Data, search for
`localhost`, Remove.

## Settings WebDriver cannot change

Run the groups again with the setting on, under a label of its own, then turn it back off:

| Setting | Where | Run |
|---|---|---|
| Block all cookies | Safari > Settings > Privacy > "Block all cookies" | `node packages/e2e/safari/run.mjs --only env,loading,third-party --label block-all-cookies` |
| Cross-site tracking allowed | Safari > Settings > Privacy > untick "Prevent cross-site tracking" | `node packages/e2e/safari/run.mjs --only loading,third-party --label no-tracking-prevention` |

A private window cannot be opened through WebDriver. To check it by hand: File > New Private Window, start a server
with `PORT=4470 node packages/e2e/server.mjs`, open `http://localhost:4470/full?tabMode=all`, and run
`await fullTest.checkRuntime()` in the Web Inspector console (Develop > Show Web Inspector).

Send back the files in `results/`.

## iOS and iPadOS in the Simulator

safaridriver drives Safari in a booted iOS Simulator (Xcode, iOS 26 runtime; with Xcode 27's safaridriver the iOS 18
runtime opens a session but then answers "no such window" to every command):

```sh
xcrun simctl boot <udid>                       # xcrun simctl list devices available
xcrun simctl spawn <udid> defaults write com.apple.WebInspector RemoteAutomationEnabled -bool YES
node packages/e2e/safari/run.mjs --label ios-26 \
  --capabilities '{"browserName":"safari","platformName":"iOS","safari:useSimulator":true,"safari:deviceUDID":"<udid>"}'
```

The Simulator shares the Mac's network, so `localhost` and `*.localhost` reach the test servers. Without the Simulator
app running, WebDriver's clicks never reach the page, so the tab step of third-party fails ("the click never reached the
page"); a click synthesized by a script has no user activation, and `host.openTab` then fails at once with
`E_RUNTIME_UNSUPPORTED` (`popup-blocked`). Check tabs by hand on a device or in the Simulator app.

"Block All Cookies" (Settings > Apps > Safari) is a managed setting there; with the Simulator shut down, set
`safariAcceptCookies` to `0` (block all; the default is `1.5`) under `restrictedValue` in both
`data/Library/UserConfigurationProfiles/UserSettings.plist` and `EffectiveUserSettings.plist` of the device's directory
(`~/Library/Developer/CoreSimulator/Devices/<udid>/`), boot it again and run the groups under a label of their own.

## Other drivers

`--driver-cmd <path> --capabilities '<alwaysMatch JSON>'` runs the same script with another W3C driver, for example
chromedriver with `'{"browserName":"chrome"}'`. `--driver <url>` uses a driver that is already running.
