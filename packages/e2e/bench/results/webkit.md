## webkit 18.2

### Startup (ms, p50 of 3)

| case | frameCreated | loaderConnected | appConnected | appReady | total |
| --- | --- | --- | --- | --- | --- |
| cold | 31 | 52 | 111 | 119 | 119 |
| secondInstance | 13 | — | 49 | 55 | 55 |
| warmAfterTerminate | 26 | — | 61 | 63 | 63 |

### Round trips (ms: p50 / p99 / max, mean)

| path | idle | host with 50 ms long tasks every 100 ms | samples over 10 ms (busy) |
| --- | --- | --- | --- |
| hostToApp | 0 / 1 / 1, 0.352 | 0 / 1 / 57, 0.624 | 19 of 3000 |
| appToHost | 0 / 1 / 3, 0.352 | 0 / 2 / 53, 0.641 | 19 of 3000 |
| appToHostToApp | 1 / 1 / 5, 0.66 | 1 / 51 / 54, 1.296 | 39 of 3000 |

### App → host payloads (ms p50: clone / transfer)

| size | clone | transfer |
| --- | --- | --- |
| 1KiB | 0 | 0 |
| 64KiB | 1 | 0 |
| 1MiB | 3 | 1 |
| 16MiB | 28 | 5 |
| 64MiB | 90 | 6 |

PortStream host → app: 268435456 bytes in 201 ms (1335 MB/s)

### Awaitable event chain (ms p50 / p99)

| segments | p50 | p99 |
| --- | --- | --- |
| 1 segments | 1 | 8 |
| 2 segments | 1 | 9 |
| 5 segments | 2 | 4 |
| 10 segments | 4 | 13 |

10 000 fire-and-forget events to 10 apps: emit loop 149 ms on the host, all delivered after 464 ms (each app: 10000 events over 10 ms)

### Storage

| where | backend | small files | writes/s (32 in flight) | sequential write ms | read all ms | list ms | delete ms | 100 MiB write MB/s | read MB/s | blob() ms |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| page | idb | 3000 × 1 KiB | 1030 | 2.6 | 566 | 50 | 15 | 158 | 495 | 571 |
| worker | idb | 3000 × 1 KiB | 846 | 3 | 675 | 44 | 15 | 154 | 435 | 607 |

### Fire-and-forget fan-out (1000 events)

| subscribers | apps | host emit loop ms | all delivered ms | µs per event |
| --- | --- | --- | --- | --- |
| 1 subscribers | 1 | 26 | 36 | 36 |
| 10 subscribers | 10 | 27 | 63 | 63 |
| 100 subscribers | 20 | 36 | 116 | 116 |

### PortStream host → app, 1024 MiB in 1 MiB chunks

| window | MB/s | browser PSS peak over base MiB |
| --- | --- | --- |
| 1 | 1063 | 16 |
| 4 | 1598 | 21.5 |
| 16 | 2265 | 40.8 |

### Memory (PSS of all browser processes; MiB, per app MiB, processes)

| apps | each app a site | all apps one site |
| --- | --- | --- |
| 0 | 670.8, —, 6 | 902, —, 8 |
| 1 apps | 691.9, 21.1, 6 | 917.5, 15.5, 8 |
| 5 apps | 722.1, 10.3, 6 | 937, 7, 8 |
| 10 apps | 759.2, 8.8, 6 | 767.6, -13.4, 6 |
| 20 apps | 834.9, 8.2, 6 | 836.6, -3.3, 6 |

