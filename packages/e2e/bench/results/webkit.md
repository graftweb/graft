## webkit 18.2

### Startup (ms, p50 of 3)

| case | frameCreated | loaderConnected | appConnected | appReady | total |
| --- | --- | --- | --- | --- | --- |
| cold | 10 | 40 | 126 | 149 | 149 |
| secondInstance | 36 | — | 64 | 78 | 78 |
| warmAfterTerminate | 36 | — | 65 | 69 | 69 |

### Round trips (ms: p50 / p99 / max, mean)

| path | idle | host with 50 ms long tasks every 100 ms | samples over 10 ms (busy) |
| --- | --- | --- | --- |
| hostToApp | 0 / 1 / 2, 0.316 | 0 / 2 / 52, 0.594 | 17 of 3000 |
| appToHost | 0 / 2 / 8, 0.38 | 0 / 3 / 54, 0.644 | 21 of 3000 |
| appToHostToApp | 1 / 2 / 4, 0.592 | 1 / 50 / 57, 1.192 | 37 of 3000 |

### App → host payloads (ms p50: clone / transfer)

| size | clone | transfer |
| --- | --- | --- |
| 1KiB | 0 | 0 |
| 64KiB | 0 | 0 |
| 1MiB | 1 | 1 |
| 16MiB | 22 | 2 |
| 64MiB | 84 | 3 |

PortStream host → app: 268435456 bytes in 149 ms (1802 MB/s)

### Awaitable event chain (ms p50 / p99)

| segments | p50 | p99 |
| --- | --- | --- |
| 1 segments | 1 | 12 |
| 2 segments | 1 | 2 |
| 5 segments | 2 | 7 |
| 10 segments | 3 | 8 |

10 000 fire-and-forget events to 10 apps: emit loop 306 ms on the host, all delivered after 1147 ms (each app: 10000 events over 463 ms)

### Storage

| where | backend | small files | writes/s (32 in flight) | sequential write ms | read all ms | list ms | delete ms | 100 MiB write MB/s | read MB/s | blob() ms |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| page | idb | 3000 × 1 KiB | 1119 | 2 | 472 | 43 | 11 | 178 | 504 | 530 |
| worker | idb | 3000 × 1 KiB | 952 | 2.3 | 532 | 38 | 12 | 185 | 426 | 541 |

### Memory (PSS of all browser processes)

| apps | total MiB | per app MiB |
| --- | --- | --- |
| 0 | 412.5 |  |
| 1 apps | 490.6 | 78.1 |
| 5 apps | 519.2 | 21.3 |
| 10 apps | 556.8 | 14.4 |

