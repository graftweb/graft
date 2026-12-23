# Benchmarks

Opt-in performance measurements of the whole stack (docs/design/02 §9.6, 03 §3.11, 04 §SDK.8.8):
a real `createHost` on `localhost`, apps on `<key>.localhost` runtime origins, in Chromium, Firefox
and WebKit.

```sh
npm run build                 # the runtime origin's site
npm run bench                 # all three engines; or: npm run bench -- --project=chromium
node packages/e2e/bench/summary.mjs   # bench/results/summary.md from the JSON results
```

Each run writes `results/<browser>.json` and `results/<browser>.md`. Memory is the PSS of the browser's
processes read from `/proc` (Linux only; null elsewhere).

| Test | What |
|---|---|
| memory | PSS with 0, 1, 5 and 10 apps |
| startup | cold, second instance, warm after terminate; `instance.timings` phases |
| calls | host → app, app → host, app → host → app round trips; again with 50 ms long tasks on the host every 100 ms |
| payloads | app → host arguments of 1 KiB to 64 MiB, cloned and transferred; a 256 MiB PortStream |
| events | awaitable chains of 1, 2, 5 and 10 segments; 10 000 fire-and-forget events to 10 apps |
| storage | 1 KiB files (write, read, list, delete) and a 100 MiB stream, engine on the page (IndexedDB) and in the storage worker (OPFS) |
