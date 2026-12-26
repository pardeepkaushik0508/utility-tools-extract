# Troubleshooting

Start with `GET /api/v1/sources`: `health.status` and `lastErrorCode` explain most problems. Then search the logs for the `requestId`.

| What you see | Meaning | What to do |
|---|---|---|
| Service exits at start | Invalid environment | Run `npm run verify-config`; it names the variable |
| 401 with the right key | Header malformed | Send exactly `Authorization: Bearer KEY`, without quotes or a trailing newline |
| 429 `RATE_LIMITED` | More than `RATE_LIMIT_MAX_REQUESTS` in the window | Slow down, or raise the limit |
| 403 `SOURCE_DISABLED` | Source is not enabled | See [SOURCE_REVIEW.md](SOURCE_REVIEW.md) |
| `ACCESS_DENIED` | The site refused (401/403). Requests to it have stopped | Contact the site. After access is granted, `POST /sources/:id/test` resumes it. Do not work around it |
| `RATE_LIMITED` source | The site asked for a pause | Wait until `pausedUntil` |
| `REQUEST_BUDGET_EXHAUSTED` | The 24-hour limit is used up. Saved data is still served, and queued work resumes by itself | Wait until `requestBudget.nextRequestAt`; `recentRequests` in `/statistics` shows what used it |
| Start fails naming `STATE_FILE` | Production needs a file on a persistent disk | Set it, for example `/var/data/state.db` |
| `ai.state` is `NO_API_KEY` | AI work is waiting | Set `ANTHROPIC_API_KEY`, or `AI_EXTRACTION=false` |
| `npm test` fails with "reading 'config'" on Windows | The terminal opened the folder with a lower-case drive letter | `cd D:\...` with a capital letter, then run it again |
| `SOURCE_CIRCUIT_OPEN` | Three failures in a row; paused five minutes | Wait, or run the source test |
| `PARSER_CHANGED` | A listing page layout changed (one odd detail page appears only in `errors`) | Compare the page with `src/adapters/<id>.ts`; update the adapter, its fixture and tests |
| `BLOCKED_DESTINATION` | Redirect or DNS answer outside the approved list | Check whether the site moved. Change `allowedPaths` or `hostname` only after a new review |
| `stale: true` | Refresh failed; older data served | See `errors`; data is kept for up to 24 hours |
| `partial: true` | Time ran out or a detail page failed | Repeat the call; finished pages are cached |
| `OPERATION_TIMEOUT` | The listing was slow | Repeat after `Retry-After` seconds |
| 404 `RECORD_NOT_FOUND` | Never extracted, or older than the newest 1,000 | Extract again; keep records in your database |
| `npm audit` shows 6 findings | Known, assessed | See [SECURITY.md](SECURITY.md) |
