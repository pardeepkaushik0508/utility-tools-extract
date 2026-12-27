# Performance

Measured 27 December 2026. Network time to sources is not included, except under "Live".

## On limits like Render's smallest paid plans

The Docker image with 0.5 CPU and 512 MB, PostgreSQL 18 with 0.1 CPU and 256 MB, 5,000 stored records, 60 requests each, one after another:

| Request | Median | 95% | Target |
|---|---|---|---|
| One stored record | 2 ms | 51 ms | 1 s — PASS |
| List of 20 | 8 ms | 92 ms | 1 s — PASS |
| List of 100 | 79 ms | 94 ms | 1 s — PASS |
| `/extract` from a saved page | 7 ms | 100 ms | 500 ms — PASS |
| `/budget` | 3 ms | 68 ms | 500 ms — PASS |
| `/coverage` | 6 ms | 96 ms | 500 ms — PASS |
| `/statistics` | 97 ms | 102 ms | 500 ms — PASS |

The slow 5% are pauses imposed by the CPU limit. The first `/extract` after a start took 276 ms.

| Work | Time |
|---|---|
| 30-page PDF to text | 1.2 s |
| Saving 5,000 records | 6.6 s |
| Memory after this load | 52 MB |

A new listing took 41 ms of our own time on a developer computer. The 5 s target for listings therefore depends on the source: **NOT TESTED** live.

## Live

Measured against Goa SSC, whose policy allows it, with 8 requests: from the signal to the last delivery took 25 s, of which most is the deliberate 3 s between requests and one killed process. 78 records were delivered.

## SQLite and PostgreSQL

Same computer, same fixture, medians of 12:

| | SQLite file | PostgreSQL |
|---|---|---|
| New listing | 10 ms | 41 ms |
| Listing from a saved page | 7 ms | 13 ms |
| Stored records | 5 ms | 6 ms |

Both can be used. PostgreSQL is slower by some milliseconds, because each step is a round trip to a server. That is the price of state that survives redeploys.

## Requests

An earlier simulation of one day of half-hourly `/sync` calls dropped from 336 requests to 19. It predates PDF reading, which adds one request per new document.

## Measuring in operation

`performance` in `GET /api/v1/statistics` separates network, parsing, pdf, ai, database and delivery time since start, and gives the last 24 hours by operation. `GET /api/v1/history` lists single operations.
