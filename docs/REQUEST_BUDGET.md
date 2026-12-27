# Request budget

At most **40 requests to each source in any 24 hours**, one at a time over all sources. The service does not start with a higher limit.

## Rules

- Every source has its own 40: 38 for ordinary work and 2 for urgent work. One that is used up, paused or blocked does not hold up the others.
- A budget does not authorise anything. A source is contacted only when it is enabled and its permission is confirmed.
- The window rolls. Nothing resets at midnight, on restart or on deploy.
- So no calendar day in India (Asia/Kolkata) can ever hold more than 40 per source either. `indiaDay` in `GET /api/v1/budget` counts the current one. A reset at midnight would allow 80 requests within a few minutes around it.
- Every request is a row in the `requests` table, written before anything is sent. First requests, redirects, retries, failures, PDFs and source tests all count, for the source they were made for. AI calls and deliveries go to other services and do not.
- Two requests of each source are kept for close deadlines and administrators (`RESERVED_REQUESTS`).
- Checking and reserving happen in one transaction under one lock, so several processes or servers on one database share the limits.
- Without the database no request is sent; callers get `503 STORAGE_UNAVAILABLE`.
- Requests to one source are 2–3 seconds apart. HTTP 401 or 403 stops a source until an operator's test succeeds.

## Where requests are saved

| Method | Effect |
|---|---|
| Saved pages and documents | A listing is reused for 6 hours, a detail page for 7 days, a document until its record changes |
| One homepage | All sections of SarkariResult.com come from one request. Its section pages are never requested |
| Comparison first | Every entry is compared with all stored records, of every source and category, before anything is queued |
| UtilityTools asked first | A page whose details it already has is not downloaded. Its answers are not requests to a source |
| Kept after a failure | A page that could not be parsed or stored is saved and read again, not requested again |
| Conditional requests | `ETag` and `Last-Modified` are sent when the source gave them. The request still counts |
| Listing first | Details are queued only for new or changed entries |
| Queue keys | The same work is queued once |

## Reading it

`GET /api/v1/budget` gives `used`, `remaining`, `reserved`, `available` and `nextAvailableAt` of each source, and totals for monitoring ([API.md](API.md)). `recentRequests` in `GET /api/v1/statistics` gives the reason and the page type of each request; `externalRequests` adds them up, and `discovery` shows what the listing entries turned out to be.

## Upgrading from the shared budget

Until 28 December 2026 all sources shared one budget of 40. There is no schema change and nothing to migrate: every row of `requests` has held its `source_id` from the first version, so the history counts for the right source at once and no count is reset. `MAX_SOURCE_SHARE_PERCENT` no longer exists; a value that is still set is ignored.

After a rollback, the older version counts all sources together again. It then sends nothing until fewer than 38 requests in total are left in the window.

## Evidence

| Requirement | Result |
|---|---|
| Request 41 is refused before it reaches the network | PASS |
| Midnight and restarts change nothing | PASS |
| Four processes on two sources are granted exactly 40 for each | PASS |
| Goa SSC at 38, SarkariResult.com at 0: its homepage is fetched, also after a restart | PASS |
| HTTP 403 or 429 from one source pauses only that one | PASS |
| 23:59 and 00:30 India time share one limit | PASS |
| Count survives a killed and a replaced container | PASS: 5 recorded, 5 after each |
| Database away: 503, nothing sent | PASS |
| Redirects, retries, failures count | PASS |

Tests: `tests/integration/scheduler.test.ts`, `tests/integration/storage.test.ts`, `tests/integration/homepage.test.ts`. Measurements: [HOMEPAGE_FIRST_REPORT.md](HOMEPAGE_FIRST_REPORT.md).
