# Joint session history with a cross-site app frame

Experiments for binding a host page's path to an app's routes: what each engine does with the joint session history
when the app runs in a cross-site, sandboxed frame (the sandbox of `sandboxFor`, without `allow-top-navigation`).
The tests observe rather than assert: each one records what the browser did, and `report.mjs` turns the records into
a table per experiment, one column per browser. FINDINGS.md sums up the results.

| File | What |
|---|---|
| server.mjs | The host page on `http://localhost:<port>`, the app pages on `http://127.0.0.1:<port>` (cross-site). The host logs its history events and every event of the app in `window.HL`; the app reports load, popstate, hashchange, pageshow/pagehide and Navigation API `navigate` events. `/__graft/init?to=` imitates the loader's `location.replace`; `/c/*` its `location.reload` |
| history.spec.ts | The experiments in Playwright's Chromium, Firefox and WebKit: `results/<browser>.jsonl` |
| safari.mjs | The same experiments in real Safari (macOS, or iOS in the Simulator) through safaridriver, or any W3C driver: `results/<label>.jsonl`. WebDriver's Back and Forward are the browser's own traversal |
| report.mjs | `node report.mjs > results/raw.md`: every `results/*.jsonl` |

The experiments, by question:

- q1: `pushState`/`replaceState` in the frame, then the top's `history.back()` and the browser's Back.
- q2: which navigations in the frame add an entry (hash, links, `assign`, `replace`, `reload`, forms, the host setting `iframe.src` or the frame's location); the loader's cold start.
- q3: `history.back()`/`go(-n)` in the frame past its own entries, and over a host entry.
- q4: removing the frame while it has entries of its own, then Back.
- q5: the host owns the history: the host `pushState`s, the app `replaceState`s; on the host's popstate the host posts the route and the app `replaceState`s and dispatches a `PopStateEvent`.
- q6: the Navigation API in the frame: `entries()`, and a `navigate` listener that prevents, intercepts, or turns a push into a replace ("redirect").
- q7: reloading the top, leaving and coming back (bfcache), a deep link in a fresh tab.

## Run

```sh
npx playwright test -c history/playwright.config.ts    # Chromium, Firefox, WebKit (from packages/e2e)
node history/safari.mjs                                 # macOS Safari (setup: ../safari/README.md)
node history/safari.mjs --label ios-26 --capabilities '{"browserName":"safari","platformName":"iOS","safari:useSimulator":true,"safari:deviceUDID":"<udid>"}'
node history/report.mjs > history/results/raw.md
```

`history.length` differs by one between engines for the same steps: Chromium and WebKit keep the tab's initial
`about:blank` entry, Firefox replaces it. Compare the differences (the "adds" rows), not the lengths.
