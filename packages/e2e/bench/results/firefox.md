## firefox 132.0

### Startup (ms, p50 of 3)

| case | frameCreated | loaderConnected | appConnected | appReady | total |
| --- | --- | --- | --- | --- | --- |
| cold | 11 | 27 | 93 | 95 | 95 |
| secondInstance | 10 | — | 35 | 38 | 38 |
| warmAfterTerminate | 11 | — | 38 | 41 | 41 |

### Round trips (ms: p50 / p99 / max, mean)

| path | idle | host with 50 ms long tasks every 100 ms | samples over 10 ms (busy) |
| --- | --- | --- | --- |
| hostToApp | 0 / 2 / 2, 0.33 | 0 / 2 / 52, 0.583 | 18 of 3000 |
| appToHost | 0 / 1 / 13, 0.354 | 0 / 3 / 52, 0.594 | 18 of 3000 |
| appToHostToApp | 1 / 2 / 12, 0.56 | 0 / 50 / 68, 1.235 | 39 of 3000 |

### App → host payloads (ms p50: clone / transfer)

| size | clone | transfer |
| --- | --- | --- |
| 1KiB | 0 | 0 |
| 64KiB | 1 | 1 |
| 1MiB | 4 | 3 |
| 16MiB | 68 | 38 |
| 64MiB | 281 | 158 |

PortStream host → app: 268435456 bytes in 606 ms (443 MB/s)

### Awaitable event chain (ms p50 / p99)

| segments | p50 | p99 |
| --- | --- | --- |
| 1 segments | 0 | 1 |
| 2 segments | 1 | 5 |
| 5 segments | 2 | 3 |
| 10 segments | 3 | 5 |

10 000 fire-and-forget events to 10 apps: emit loop 140 ms on the host, all delivered after 808 ms (each app: 10000 events over 486 ms)

### Storage

| where | backend | small files | writes/s (32 in flight) | sequential write ms | read all ms | list ms | delete ms | 100 MiB write MB/s | read MB/s | blob() ms |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| page | idb | 3000 × 1 KiB | 1169 | 1.7 | 1442 | 78 | 18 | 75 | 273 | 267 |
| worker | web-object | 3000 × 1 KiB | 1223 | 1.7 | 1058 | 70 | 14 | 88 | 330 | 3 |

### Fire-and-forget fan-out (1000 events)

| subscribers | apps | host emit loop ms | all delivered ms | µs per event |
| --- | --- | --- | --- | --- |
| 1 subscribers | 1 | 20 | 31 | 31 |
| 10 subscribers | 10 | 26 | 94 | 94 |
| 100 subscribers | 20 | 37 | 187 | 187 |

### PortStream host → app, 1024 MiB in 1 MiB chunks

| window | MB/s | browser PSS peak over base MiB |
| --- | --- | --- |
| 1 | 278 | 715 |
| 4 | 335 | 76.4 |
| 16 | 348 | 786.5 |

### Memory (PSS of all browser processes; MiB, per app MiB, processes)

| apps | each app a site | all apps one site |
| --- | --- | --- |
| 0 | 422.4, —, 6 | 439.1, —, 6 |
| 1 apps | 431.7, 9.3, 6 | 437.3, -1.8, 6 |
| 5 apps | 460, 7.5, 6 | 456.3, 3.4, 6 |
| 10 apps | 494.8, 7.2, 6 | 489.5, 5, 6 |
| 20 apps | 509.9, 4.4, 6 | 506.1, 3.4, 6 |

