## chromium 131.0.6778.33

### Startup (ms, p50 of 3)

| case | frameCreated | loaderConnected | appConnected | appReady | total |
| --- | --- | --- | --- | --- | --- |
| cold | 7.9 | 32.2 | 90.4 | 93.8 | 94.1 |
| secondInstance | 7.5 | — | 27.7 | 28.8 | 28.8 |
| warmAfterTerminate | 7.4 | — | 35.8 | 38.9 | 39.1 |

### Round trips (ms: p50 / p99 / max, mean)

| path | idle | host with 50 ms long tasks every 100 ms | samples over 10 ms (busy) |
| --- | --- | --- | --- |
| hostToApp | 0.1 / 0.4 / 0.8, 0.134 | 0.1 / 0.5 / 50.6, 0.228 | 7 of 3000 |
| appToHost | 0.1 / 0.6 / 1.9, 0.134 | 0.1 / 0.4 / 51.3, 0.247 | 7 of 3000 |
| appToHostToApp | 0.2 / 0.7 / 1.3, 0.262 | 0.2 / 2.5 / 51.5, 0.567 | 18 of 3000 |

### App → host payloads (ms p50: clone / transfer)

| size | clone | transfer |
| --- | --- | --- |
| 1KiB | 0.1 | 0.1 |
| 64KiB | 0.9 | 0.2 |
| 1MiB | 3.4 | 1.4 |
| 16MiB | 48.3 | 15 |
| 64MiB | 163.3 | 62 |

PortStream host → app: 268435456 bytes in 176 ms (1525 MB/s)

### Awaitable event chain (ms p50 / p99)

| segments | p50 | p99 |
| --- | --- | --- |
| 1 segments | 0.2 | 0.5 |
| 2 segments | 0.3 | 0.9 |
| 5 segments | 0.7 | 1.8 |
| 10 segments | 1.7 | 3 |

10 000 fire-and-forget events to 10 apps: emit loop 1322.8 ms on the host, all delivered after 1330 ms (each app: 10000 events over 1321.7 ms)

### Storage

| where | backend | small files | writes/s (32 in flight) | sequential write ms | read all ms | list ms | delete ms | 100 MiB write MB/s | read MB/s | blob() ms |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| page | idb | 10000 × 1 KiB | 1248 | 1.8 | 2433.3 | 145.5 | 13.7 | 31 | 440 | 253 |
| worker | web-object | 10000 × 1 KiB | 1223 | 1.7 | 2531.1 | 157.6 | 13.3 | 114 | 240 | 147.8 |

### Memory (PSS of all browser processes)

| apps | total MiB | per app MiB |
| --- | --- | --- |
| 0 | 165.8 |  |
| 1 apps | 194.4 | 28.6 |
| 5 apps | 273.4 | 21.5 |
| 10 apps | 374.2 | 20.8 |

