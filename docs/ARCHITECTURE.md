# Architecture

```
request → request id → security headers → authentication → rate limit → schema validation
        → ExtractionService
            → saved page? → one-at-a-time queue → health check
            → HttpService: URL guard → budget ledger → DNS guard → size/type limits
            → adapter (parse) → finalize (validate, fingerprint, status)
        → JSON

timer, signal, missing details, close deadline → job queue → Scheduler → the same path → AI (saved text only)

record saved ─(same transaction)→ delivery queue → second Scheduler → signed POST → UtilityTools
```

| Folder | Responsibility |
|---|---|
| `src/config` | Environment, categories, and the source registry (`sources.ts`) |
| `migrations` | Database tables, one SQL file per step |
| `integrations/utilitytools` | The receiving side, to be copied into UtilityTools |
| `src/security` | Credential check, outbound URL guard, DNS/address guard, delivery signature |
| `src/services` | HTTP client, extraction, store (budget, pages, records, queue), scheduler, delivery, AI, health, duplicate detection |
| `src/adapters` | One parser per source; pure functions, no network |
| `src/extractors` | Shared HTML, PDF, date, record and detail parsing; `finalize.ts` validates |
| `src/validators` | Zod schemas for requests and for every record leaving the service |
| `src/middleware`, `src/routes` | Express wiring |

## Decisions

**Requests need a reason.** The scheduler wakes when work is queued, a postponed job becomes eligible, a request slot frees up, a deadline is due, or a listing has not been looked at for `REFRESH_INTERVAL_HOURS`. That interval grows with the number of listings, so that they use at most half of their source's budget. Sources are contacted only within `OPERATING_HOURS` (India time). A request is sent only for the reasons listed in `src/services/store.service.ts`, and the reason is stored with it.

**The budget is a ledger.** Each request, redirect and retry inserts a row in an exclusive transaction before it is sent. The limit counts a source's rows younger than 24 hours, so nothing resets at midnight or on restart, all servers on one database share it, and a source that has used its budget does not hold up the others. If the store fails, no request is sent. AI calls go to the AI providers, not to a source, and are counted separately.

**Priorities age.** Order: listings, because they show what is new and which known pages did not change, close deadline (within 3 days), new admit cards and results, new jobs, corrections, answer keys, admissions, other categories. The backlog, which is whatever a listing held at the first look and what has waited since an earlier one, always comes after all of these, unless its deadline is close. Notices of past years are not queued unless `HISTORICAL_DISCOVERY=true`. Every day of waiting is worth one level, so nothing waits for ever. A job is leased while it runs and returns by itself if the process dies.

**The backlog is paced.** Requests for old gaps open evenly over the operating hours: about one every half hour with 38 requests and 04:00-23:00. Before this the whole budget went in the first minutes of the morning, and as it is a rolling limit, no listing could be looked at again until the next day. Time the service was asleep is caught up, news and deadlines are never paced, and the limit itself is unchanged. `BACKLOG_PACING=false` turns it off.

**A busy AI provider pauses the AI queue, not each text.** When no provider takes any text, the queue waits until the first one does again.

**Incremental.** Listings are refreshed after `CACHE_TTL_SECONDS` when someone asks, conditionally where the source supports it. A detail page is fetched again only when its listing entry changes, a deadline within 3 days has not been checked for a day, or after 7 days.

**Listings are compared before anything is queued.** One request can hold several categories. Every entry is compared, in a few batched queries, with all stored records by address and by recruitment (the distinctive words and the year of the headline, and an advertisement number that does not contradict). An entry is new, unchanged, possibly updated, a new stage, already saved, or completely known from another source; only what is really missing becomes a job. Stages stay separate records. A listing whose fingerprint did not change ends there.

**UtilityTools is asked before a download.** It reads some of the same pages itself. Before the first download for a record without details, one signed question covers up to 100 queued pages; those it has read leave the queue. Only the exact address and the same kind of notice count. If it does not answer, the backlog waits an hour and news is fetched anyway. `/extract` calls do not ask.

**A page is fetched once, whoever needs it.** There is no table of locks: requests are sent one at a time for the whole database, and the ledger refuses one whose page was saved in the meantime. AI work has its own lane, so it never holds up requests.

**AI points, code decides.** The model gets the text of a saved detail page or document and no tools, and returns fields with quotes. A fact is used only if the quote is on the page word for word and contains the value; dates, amounts and links then go through the same parsers as everything else. It fills empty fields only, never overrides, and the record becomes `NEEDS_REVIEW`. Answers are stored by content hash and reused.

**Documents are read once.** A PDF is fetched as a queued job, turned into text in a separate thread and discarded. A saved text is read again when the rules or an AI answer change, without a request.

**Deliveries cannot be lost or applied twice.** A record and its queue entry are written in one transaction; a newer version replaces one that was not sent yet. The receiver remembers delivery ids. While the receiver fails, the whole queue waits, not only one record.

**The database clock is not used.** Times are written by the application, so tests can move them. Servers sharing a database need synchronised clocks.

**Answers are synchronous.** `/extract` and `/sync` finish within `OPERATION_TIMEOUT_MS` (25 s). At the deadline, whatever is ready is returned with `partial: true`. A fetch already under way finishes in the background and fills the cache, so repeating the call makes progress.

**Pages are saved, parsed copies are cached.** The compressed page is kept in the store so it can be read again without a request; parsed copies in memory only save time. If a refresh fails, the previous copy is served for up to 24 hours, labelled `stale: true` with the reason in `errors`.

**A redesign is an error, not an empty result.** Adapters check that the expected structure exists. If not, the source becomes `PARSER_CHANGED`. A structure that exists but holds no rows is a valid empty listing.

**Contradictions stay visible.** If a source gives two values for one fact, the field is `null`, both values are in `verification.conflicts`, and the status is `NEEDS_REVIEW`.

**Politeness.** One request at a time in total, 2–3 s apart per source. HTTP 401/403 stops a source, across restarts, until an operator's test succeeds. `Retry-After` is obeyed. Only network errors, timeouts and 5xx are retried.

**Cheerio with a guard.** See "Accepted dependency advisories" in [SECURITY.md](SECURITY.md).

## What is stored

In the database (`DATABASE_URL`): request ledger, history and finished deliveries (30 days), saved pages and document texts (`CACHE_MAX_ENTRIES`), the newest 20,000 records, the queue, a copy of the source registry with health, counters and AI answers. API rate limits and some counters are in memory.

- `postgresql://…` works for any number of instances. `sqlite:/path/file.db` is for one instance with a persistent disk; it uses the same queries and migrations, translated in `src/services/sqlite.ts`. On Render the service refuses a file that is not on a mounted disk.
- If the database is lost, the request history is forgotten and the budget starts empty.
- To change the tables, add a file such as `migrations/002_name.sql`. Applied files are never edited. Files are applied in order, in one transaction, and must also run on SQLite (the tests check this).
- Permanent history and publishing belong to the UtilityTools database.

## Adding a source

1. Review its terms, `robots.txt` and real HTML; record the findings in [SOURCE_REVIEW.md](SOURCE_REVIEW.md).
2. Add an entry to `src/config/sources.ts` with the exact host and the narrowest path patterns.
3. Write `src/adapters/<id>.ts` with `parseListing` (and `parseDetail` if it has detail pages); throw `parserChanged()` when the structure is missing.
4. Register it in `src/adapters/index.ts`.
5. Add a synthetic fixture and tests, including a changed-structure case.
