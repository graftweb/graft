## firefox 132.0

### Startup (ms, p50 of 3)

| case | frameCreated | loaderConnected | appConnected | appReady | total |
| --- | --- | --- | --- | --- | --- |
| cold | 14 | 30 | 117 | 120 | 121 |
| secondInstance | 13 | — | 39 | 43 | 43 |
| warmAfterTerminate | 12 | — | 44 | 45 | 46 |

### Round trips (ms: p50 / p99 / max, mean)

| path | idle | host with 50 ms long tasks every 100 ms | samples over 10 ms (busy) |
| --- | --- | --- | --- |
| hostToApp | 0 / 2 / 2, 0.34 | 0 / 3 / 54, 0.63 | 20 of 3000 |
| appToHost | 0 / 2 / 14, 0.378 | 0 / 3 / 56, 0.646 | 19 of 3000 |
| appToHostToApp | 1 / 2 / 3, 0.55 | 1 / 50 / 55, 1.18 | 36 of 3000 |

### App → host payloads (ms p50: clone / transfer)

| size | clone | transfer |
| --- | --- | --- |
| 1KiB | 0 | 0 |
| 64KiB | 1 | 1 |
| 1MiB | 5 | 3 |
| 16MiB | 94 | 54 |
| 64MiB | 324 | 163 |

PortStream host → app: 268435456 bytes in 656 ms (409 MB/s)

### Awaitable event chain (ms p50 / p99)

| segments | p50 | p99 |
| --- | --- | --- |
| 1 segments | 0 | 5 |
| 2 segments | 1 | 2 |
| 5 segments | 1 | 3 |
| 10 segments | 3 | 13 |

10 000 fire-and-forget events to 10 apps: emit loop 1126 ms on the host, all delivered after 12596 ms (each app: 10000 events over 11211 ms)

### Storage

| where | backend | small files | writes/s (32 in flight) | sequential write ms | read all ms | list ms | delete ms | 100 MiB write MB/s | read MB/s | blob() ms |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| page | idb | 3000 × 1 KiB | 1063 | 1.9 | 1641 | 94 | 22 | 68 | 196 | 384 |
| worker | web-object | 3000 × 1 KiB | 1129 | 1.8 | 1082 | 587 | 13 | 313 | 332 | 3 |

### Memory (PSS of all browser processes)

| apps | total MiB | per app MiB |
| --- | --- | --- |
| 0 | 368.8 |  |
| 1 apps | 378.3 | 9.5 |
| 5 apps | 407.8 | 7.8 |
| 10 apps | 403 | 3.4 |

