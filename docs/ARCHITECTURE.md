# Architecture

```
request → request id → security headers → authentication → rate limit → schema validation
        → ExtractionService
            → saved page? → one-at-a-time queue → health check
            → HttpService: URL guard → budget ledger → DNS guard → size/type limits
            → adapter (parse) → finalize (validate, fingerprint, status)
        → JSON

signal, missing details, close deadline → job queue → Scheduler → the same path → AI (saved text only)
```

| Folder | Responsibility |
|---|---|
| `src/config` | Environment, categories, and the source registry (`sources.ts`) |
| `src/security` | Credential check, outbound URL guard, DNS/address guard |
| `src/services` | HTTP client, extraction, SQLite store (budget, pages, records, queue), scheduler, AI, health, duplicate detection |
| `src/adapters` | One parser per source; pure functions, no network |
| `src/extractors` | Shared HTML, date, record and detail parsing; `finalize.ts` validates |
| `src/validators` | Zod schemas for requests and for every record leaving the service |
| `src/middleware`, `src/routes` | Express wiring |

## Decisions

**Requests need a reason.** There is no polling interval. The scheduler wakes when work is queued, a postponed job becomes eligible, a request slot frees up, or a deadline is due. A request is sent only for the reasons listed in `src/services/store.service.ts`, and the reason is stored with it.

**The budget is a ledger.** Each request, redirect and retry inserts a row in an exclusive transaction before it is sent. The limit counts rows younger than 24 hours, so nothing resets at midnight or on restart, and processes sharing the file share the limit. If the store fails, no request is sent. AI calls go to Anthropic, not to a source, and are counted separately.

**Priorities age.** Order: close deadline (within 3 days), results, admit cards, corrections, recruitment, answer keys, admissions, other categories, older gaps. Every 6 hours of waiting is worth one level, so nothing waits for ever. A job is leased while it runs and returns by itself if the process dies.

**Incremental.** Listings are refreshed after `CACHE_TTL_SECONDS` when someone asks, conditionally where the source supports it. A detail page is fetched again only when its listing entry changes, a deadline within 3 days has not been checked for a day, or after 7 days.

**AI points, code decides.** The model gets the text of a saved detail page and no tools, and returns fields with quotes. A fact is used only if the quote is on the page word for word and contains the value; dates, amounts and links then go through the same parsers as everything else. It fills empty fields only, never overrides, and the record becomes `NEEDS_REVIEW`. Answers are stored by content hash and reused.

**Answers are synchronous.** `/extract` and `/sync` finish within `OPERATION_TIMEOUT_MS` (25 s). At the deadline, whatever is ready is returned with `partial: true`. A fetch already under way finishes in the background and fills the cache, so repeating the call makes progress.

**Pages are saved, parsed copies are cached.** The compressed page is kept in the store so it can be read again without a request; parsed copies in memory only save time. If a refresh fails, the previous copy is served for up to 24 hours, labelled `stale: true` with the reason in `errors`.

**A redesign is an error, not an empty result.** Adapters check that the expected structure exists. If not, the source becomes `PARSER_CHANGED`. A structure that exists but holds no rows is a valid empty listing.

**Contradictions stay visible.** If a source gives two values for one fact, the field is `null`, both values are in `verification.conflicts`, and the status is `NEEDS_REVIEW`.

**Politeness.** One request at a time in total, 2–3 s apart per source. HTTP 401/403 stops a source, across restarts, until an operator's test succeeds. `Retry-After` is obeyed. Only network errors, timeouts and 5xx are retried.

**Cheerio with a guard.** See "Accepted dependency advisories" in [SECURITY.md](SECURITY.md).

## What is stored

`STATE_FILE` is one SQLite file: request ledger (30 days), saved pages (`CACHE_MAX_ENTRIES`), the newest 1,000 records, the queue, source health and AI answers. API rate limits and some counters are in memory.

- The file must be on a disk that survives deploys. If it is deleted, the request history is forgotten and the budget starts empty.
- Processes on one machine can share the file. SQLite does not work across machines or on network drives; that would need a database server.
- Permanent history and publishing belong to the UtilityTools database.

## Adding a source

1. Review its terms, `robots.txt` and real HTML; record the findings in [SOURCE_REVIEW.md](SOURCE_REVIEW.md).
2. Add an entry to `src/config/sources.ts` with the exact host and the narrowest path patterns.
3. Write `src/adapters/<id>.ts` with `parseListing` (and `parseDetail` if it has detail pages); throw `parserChanged()` when the structure is missing.
4. Register it in `src/adapters/index.ts`.
5. Add a synthetic fixture and tests, including a changed-structure case.
