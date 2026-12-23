Versions: chromium 131.0.6778.33, firefox 132.0, webkit 18.2

#### Startup (ms to ready, p50 of 3)

| case | chromium | firefox | webkit |
| --- | --- | --- | --- |
| cold | 94.1 (loader 32.2, app connected 90.4) | 121 (loader 30, app connected 117) | 149 (loader 40, app connected 126) |
| secondInstance | 28.8 (app connected 27.7) | 43 (app connected 39) | 78 (app connected 64) |
| warmAfterTerminate | 39.1 (app connected 35.8) | 46 (app connected 44) | 69 (app connected 65) |

#### Calls (ms: p50 / p99; mean with 50 ms host long tasks every 100 ms)

| path | chromium | firefox | webkit |
| --- | --- | --- | --- |
| hostToApp | 0.1 / 0.4; busy mean 0.228, max 50.6 | 0 / 2; busy mean 0.63, max 54 | 0 / 1; busy mean 0.594, max 52 |
| appToHost | 0.1 / 0.6; busy mean 0.247, max 51.3 | 0 / 2; busy mean 0.646, max 56 | 0 / 2; busy mean 0.644, max 54 |
| appToHostToApp | 0.2 / 0.7; busy mean 0.567, max 51.5 | 1 / 2; busy mean 1.18, max 55 | 1 / 2; busy mean 1.192, max 57 |

#### App → host payload (ms p50: clone / transfer)

| size | chromium | firefox | webkit |
| --- | --- | --- | --- |
| 1KiB | 0.1 / 0.1 | 0 / 0 | 0 / 0 |
| 64KiB | 0.9 / 0.2 | 1 / 1 | 0 / 0 |
| 1MiB | 3.4 / 1.4 | 5 / 3 | 1 / 1 |
| 16MiB | 48.3 / 15 | 94 / 54 | 22 / 2 |
| 64MiB | 163.3 / 62 | 324 / 163 | 84 / 3 |
| PortStream 256 MiB host → app | 1525 MB/s | 409 MB/s | 1802 MB/s |

#### Events

| case | chromium | firefox | webkit |
| --- | --- | --- | --- |
| awaitable, 1 segments (p50 / p99 ms) | 0.2 / 0.5 | 0 / 5 | 1 / 12 |
| awaitable, 2 segments (p50 / p99 ms) | 0.3 / 0.9 | 1 / 2 | 1 / 2 |
| awaitable, 5 segments (p50 / p99 ms) | 0.7 / 1.8 | 1 / 3 | 2 / 7 |
| awaitable, 10 segments (p50 / p99 ms) | 1.7 / 3 | 3 / 13 | 3 / 8 |
| 10 000 fire-and-forget to 10 apps: emit / all delivered (ms) | 1322.8 / 1330 | 1126 / 12596 | 306 / 1147 |

#### Storage (an app in an iframe; engine on the host page or in the storage worker)

| measure | chromium | firefox | webkit |
| --- | --- | --- | --- |
| page: backend | idb | idb | idb |
| page: 1 KiB files, writes/s (32 in flight) · sequential ms each | 828 · 1.7 | 553 · 2.2 | 766 · 2 |
| page: read N small files (ms) · list (ms) · N | 2899.2 · 222.2 · 10000 | 1922 · 260 · 3000 | 569 · 44 · 3000 |
| page: 100 MiB stream write / read MB/s · blob() ms | 45 / 78 · 256.9 | 80 / 163 · 420 | 178 / 552 · 524 |
| worker: backend | web-object | web-object | idb |
| worker: 1 KiB files, writes/s (32 in flight) · sequential ms each | 750 · 1.8 | 588 · 1.9 | 634 · 2.3 |
| worker: read N small files (ms) · list (ms) · N | 2975.2 · 207.1 · 10000 | 1280 · 93 · 3000 | 673 · 38 · 3000 |
| worker: 100 MiB stream write / read MB/s · blob() ms | 102 / 140 · 161.3 | 121 / 227 · 2 | 186 / 400 · 523 |

#### Memory (PSS of all browser processes, MiB)

| apps | chromium | firefox | webkit |
| --- | --- | --- | --- |
| 0 (host page) | 165.8 | 368.8 | 412.5 |
| 1 apps | 194.4 (28.6 per app) | 378.3 (9.5 per app) | 490.6 (78.1 per app) |
| 5 apps | 273.4 (21.5 per app) | 407.8 (7.8 per app) | 519.2 (21.3 per app) |
| 10 apps | 374.2 (20.8 per app) | 403 (3.4 per app) | 556.8 (14.4 per app) |
