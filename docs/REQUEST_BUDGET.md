# Request budget

At most **40 requests to sources in any 24 hours**, one at a time. The service does not start with a higher limit.

## Rules

- The window rolls. Nothing resets at midnight, on restart or on deploy.
- So no calendar day in India (Asia/Kolkata) can ever hold more than 40 either. `indiaDay` in `GET /api/v1/budget` counts the current one. A reset at midnight would allow 80 requests within a few minutes around it.
- Every request is a row in the `requests` table, written before anything is sent. First requests, redirects, retries, failures, PDFs and source tests all count. AI calls and deliveries go to other services and do not.
- Two requests are kept for close deadlines and administrators (`RESERVED_REQUESTS`).
- Checking and reserving happen in one transaction under one lock, so several processes or servers on one database share the limit.
- Without the database no request is sent; callers get `503 STORAGE_UNAVAILABLE`.
- Requests to one source are 2–3 seconds apart. HTTP 401 or 403 stops a source until an operator's test succeeds.

## Where requests are saved

| Method | Effect |
|---|---|
| Saved pages and documents | A listing is reused for 6 hours, a detail page for 7 days, a document until its record changes |
| Conditional requests | `ETag` and `Last-Modified` are sent when the source gave them. The request still counts |
| Listing first | Details are queued only for new or changed entries |
| Queue keys | The same work is queued once |

## Reading it

`GET /api/v1/budget` gives `maximum`, `used`, `remaining`, `reserved`, `available` and `nextAvailableAt`. `recentRequests` in `GET /api/v1/statistics` gives the reason for each request.

## Evidence

| Requirement | Result |
|---|---|
| Request 41 is refused before it reaches the network | PASS |
| Midnight and restarts change nothing | PASS |
| Four processes together are granted exactly 40 | PASS |
| 23:59 and 00:30 India time share one limit | PASS |
| Count survives a killed and a replaced container | PASS: 5 recorded, 5 after each |
| Database away: 503, nothing sent | PASS |
| Redirects, retries, failures count | PASS |

Tests: `tests/integration/scheduler.test.ts`, `tests/integration/storage.test.ts`.
