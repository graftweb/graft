Versions: chromium 131.0.6778.33, firefox 132.0, webkit 18.2

#### Startup (ms to ready, p50 of 3)

| case | chromium | firefox | webkit |
| --- | --- | --- | --- |
| cold | 86 (loader 29.1, app connected 83.7) | 95 (loader 27, app connected 93) | 119 (loader 52, app connected 111) |
| secondInstance | 22.9 (app connected 21.7) | 38 (app connected 35) | 55 (app connected 49) |
| warmAfterTerminate | 34.2 (app connected 31.1) | 41 (app connected 38) | 63 (app connected 61) |

#### Calls (ms: p50 / p99; mean with 50 ms host long tasks every 100 ms)

| path | chromium | firefox | webkit |
| --- | --- | --- | --- |
| hostToApp | 0.1 / 0.6; busy mean 0.225, max 50.8 | 0 / 2; busy mean 0.583, max 52 | 0 / 1; busy mean 0.624, max 57 |
| appToHost | 0.1 / 0.4; busy mean 0.241, max 50.7 | 0 / 1; busy mean 0.594, max 52 | 0 / 1; busy mean 0.641, max 53 |
| appToHostToApp | 0.3 / 0.8; busy mean 0.567, max 51.6 | 1 / 2; busy mean 1.235, max 68 | 1 / 1; busy mean 1.296, max 54 |

#### App → host payload (ms p50: clone / transfer)

| size | chromium | firefox | webkit |
| --- | --- | --- | --- |
| 1KiB | 0.1 / 0.1 | 0 / 0 | 0 / 0 |
| 64KiB | 0.8 / 0.2 | 1 / 1 | 1 / 0 |
| 1MiB | 3.2 / 1.3 | 4 / 3 | 3 / 1 |
| 16MiB | 38.4 / 11.5 | 68 / 38 | 28 / 5 |
| 64MiB | 157.7 / 48.1 | 281 / 158 | 90 / 6 |
| PortStream 256 MiB host → app | 1525 MB/s | 443 MB/s | 1335 MB/s |

#### Events

| case | chromium | firefox | webkit |
| --- | --- | --- | --- |
| awaitable, 1 segments (p50 / p99 ms) | 0.1 / 0.7 | 0 / 1 | 1 / 8 |
| awaitable, 2 segments (p50 / p99 ms) | 0.3 / 1 | 1 / 5 | 1 / 9 |
| awaitable, 5 segments (p50 / p99 ms) | 0.9 / 1.6 | 2 / 3 | 2 / 4 |
| awaitable, 10 segments (p50 / p99 ms) | 1.8 / 3.7 | 3 / 5 | 4 / 13 |
| 10 000 fire-and-forget to 10 apps: emit / all delivered (ms) | 71.5 / 155 | 140 / 808 | 149 / 464 |
| 1000 fire-and-forget to 1 subscribers: emit / all delivered (ms) | 11.9 / 19 (1 apps) | 20 / 31 (1 apps) | 26 / 36 (1 apps) |
| 1000 fire-and-forget to 10 subscribers: emit / all delivered (ms) | 10.8 / 23 (10 apps) | 26 / 94 (10 apps) | 27 / 63 (10 apps) |
| 1000 fire-and-forget to 100 subscribers: emit / all delivered (ms) | 21.5 / 52 (20 apps) | 37 / 187 (20 apps) | 36 / 116 (20 apps) |
| PortStream 1 GiB host → app, window 1: MB/s · PSS peak over base MiB | 759 · 67.9 | 278 · 715 | 1063 · 16 |
| PortStream 1 GiB host → app, window 4: MB/s · PSS peak over base MiB | 1512 · 64.6 | 335 · 76.4 | 1598 · 21.5 |
| PortStream 1 GiB host → app, window 16: MB/s · PSS peak over base MiB | 1778 · 17.9 | 348 · 786.5 | 2265 · 40.8 |

#### Storage (an app in an iframe; engine on the host page or in the storage worker)

| measure | chromium | firefox | webkit |
| --- | --- | --- | --- |
| page: backend | idb | idb | idb |
| page: 1 KiB files, writes/s (32 in flight) · sequential ms each | 1461 · 1.4 | 1169 · 1.7 | 1030 · 2.6 |
| page: read N small files (ms) · list (ms) · N | 2127.5 · 128.6 · 10000 | 1442 · 78 · 3000 | 566 · 50 · 3000 |
| page: 100 MiB stream write / read MB/s · blob() ms | 35 / 484 · 182.6 | 75 / 273 · 267 | 158 / 495 · 571 |
| worker: backend | web-object | web-object | idb |
| worker: 1 KiB files, writes/s (32 in flight) · sequential ms each | 1417 · 1.5 | 1223 · 1.7 | 846 · 3 |
| worker: read N small files (ms) · list (ms) · N | 2142.3 · 140 · 10000 | 1058 · 70 · 3000 | 675 · 44 · 3000 |
| worker: 100 MiB stream write / read MB/s · blob() ms | 118 / 256 · 12.6 | 88 / 330 · 3 | 154 / 435 · 607 |

#### Memory (PSS of all browser processes, MiB (per app); processes)

| apps | chromium, each app a site | chromium, one site | firefox, each app a site | firefox, one site | webkit, each app a site | webkit, one site |
| --- | --- | --- | --- | --- | --- | --- |
| 0 (host page) | 175.8; 7 | 202.5; 7 | 422.4; 6 | 439.1; 6 | 670.8; 6 | 902; 8 |
| 1 apps | 206 (30.2); 9 | 226.7 (24.2); 9 | 431.7 (9.3); 6 | 437.3 (-1.8); 6 | 691.9 (21.1); 6 | 917.5 (15.5); 8 |
| 5 apps | 285.7 (22); 17 | 284.2 (16.3); 13 | 460 (7.5); 6 | 456.3 (3.4); 6 | 722.1 (10.3); 6 | 937 (7); 8 |
| 10 apps | 388.1 (21.2); 27 | 358.5 (15.6); 18 | 494.8 (7.2); 6 | 489.5 (5); 6 | 759.2 (8.8); 6 | 767.6 (-13.4); 6 |
| 20 apps | 575.2 (20); 47 | 491.4 (14.4); 28 | 509.9 (4.4); 6 | 506.1 (3.4); 6 | 834.9 (8.2); 6 | 836.6 (-3.3); 6 |
