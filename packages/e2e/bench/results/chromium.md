## chromium 131.0.6778.33

### Startup (ms, p50 of 3)

| case | frameCreated | loaderConnected | appConnected | appReady | total |
| --- | --- | --- | --- | --- | --- |
| cold | 7.8 | 29.1 | 83.7 | 85.9 | 86 |
| secondInstance | 7.9 | — | 21.7 | 22.8 | 22.9 |
| warmAfterTerminate | 7 | — | 31.1 | 34.2 | 34.2 |

### Round trips (ms: p50 / p99 / max, mean)

| path | idle | host with 50 ms long tasks every 100 ms | samples over 10 ms (busy) |
| --- | --- | --- | --- |
| hostToApp | 0.1 / 0.6 / 0.9, 0.133 | 0.1 / 0.4 / 50.8, 0.225 | 6 of 3000 |
| appToHost | 0.1 / 0.4 / 0.7, 0.127 | 0.1 / 0.4 / 50.7, 0.241 | 7 of 3000 |
| appToHostToApp | 0.3 / 0.8 / 1.1, 0.284 | 0.3 / 1.2 / 51.6, 0.567 | 17 of 3000 |

### App → host payloads (ms p50: clone / transfer)

| size | clone | transfer |
| --- | --- | --- |
| 1KiB | 0.1 | 0.1 |
| 64KiB | 0.8 | 0.2 |
| 1MiB | 3.2 | 1.3 |
| 16MiB | 38.4 | 11.5 |
| 64MiB | 157.7 | 48.1 |

PortStream host → app: 268435456 bytes in 176 ms (1525 MB/s)

### Awaitable event chain (ms p50 / p99)

| segments | p50 | p99 |
| --- | --- | --- |
| 1 segments | 0.1 | 0.7 |
| 2 segments | 0.3 | 1 |
| 5 segments | 0.9 | 1.6 |
| 10 segments | 1.8 | 3.7 |

10 000 fire-and-forget events to 10 apps: emit loop 71.5 ms on the host, all delivered after 155 ms (each app: 10000 events over 40.8 ms)

### Storage

| where | backend | small files | writes/s (32 in flight) | sequential write ms | read all ms | list ms | delete ms | 100 MiB write MB/s | read MB/s | blob() ms |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| page | idb | 10000 × 1 KiB | 1461 | 1.4 | 2127.5 | 128.6 | 10.7 | 35 | 484 | 182.6 |
| worker | web-object | 10000 × 1 KiB | 1417 | 1.5 | 2142.3 | 140 | 12.5 | 118 | 256 | 12.6 |

### Fire-and-forget fan-out (1000 events)

| subscribers | apps | host emit loop ms | all delivered ms | µs per event |
| --- | --- | --- | --- | --- |
| 1 subscribers | 1 | 11.9 | 19 | 19 |
| 10 subscribers | 10 | 10.8 | 23 | 23 |
| 100 subscribers | 20 | 21.5 | 52 | 52 |

### PortStream host → app, 1024 MiB in 1 MiB chunks

| window | MB/s | browser PSS peak over base MiB |
| --- | --- | --- |
| 1 | 759 | 67.9 |
| 4 | 1512 | 64.6 |
| 16 | 1778 | 17.9 |

### Memory (PSS of all browser processes; MiB, per app MiB, processes)

| apps | each app a site | all apps one site |
| --- | --- | --- |
| 0 | 175.8, —, 7 | 202.5, —, 7 |
| 1 apps | 206, 30.2, 9 | 226.7, 24.2, 9 |
| 5 apps | 285.7, 22, 17 | 284.2, 16.3, 13 |
| 10 apps | 388.1, 21.2, 27 | 358.5, 15.6, 18 |
| 20 apps | 575.2, 20, 47 | 491.4, 14.4, 28 |

