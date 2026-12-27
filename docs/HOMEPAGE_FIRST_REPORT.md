# Homepage-first discovery

Measured on 27 December 2026 (Windows 11, Node.js 24.20.0). Before is commit `e1dd794` of `main`, after is branch `homepage-first`, merged on the same day. All numbers come from mocked HTTP; no source was contacted, and no production data or request count was touched.

## Result

Ten simulated days of a SarkariResult.com-like site: 200 entries leading to 165 articles, then five new entries a day (four new recruitments and one new stage of a known one).

| | Before | After |
|---|---|---|
| External requests | 333 | **235** (−29%) |
| – section pages | 88 | 0 |
| – homepage | 0 | 26 |
| – articles | 245 | 209 |
| Requests a day once the backlog is read | 23 | **9** (−61%) |
| Articles requested more than once | 44 | 8, each after a new stage appeared |
| Records stored, all with details | 245 | 245 |
| Requests avoided by reusing a saved article | 0 | 44 |
| Article reads answered from the cache | 0% | 17% (44 of 253) |
| First backlog finished after | 144 h | 128 h |
| Average time until a new recruitment was read | 21 h | **0 h**: at the first look after it appeared |

| Cost | Before | After |
|---|---|---|
| Database queries | 16,706 | 12,401 (−26%) |
| Processing time, PostgreSQL / SQLite | 11.4 s / 15.0 s | 10.6 s / 14.2 s |
| Highest process memory, PostgreSQL / SQLite | 283 / 292 MB | **342 / 343 MB** |
| Memory really kept at the end (SQLite) | 35 MB | 35 MB |
| Highest memory with a 96 MB heap limit (SQLite) | 244 MB | 243 MB |

Request counts are the same on both databases. The higher memory is not kept: Node.js collects it when the heap is limited. The time comes from single runs and the difference is too small to rely on.

To repeat it, with an empty database: `node scripts/benchmark-discovery.ts <checkout> sqlite:<new file>`.

The parser was also run on a homepage saved from the real site: 230 records and 196 articles from one page.

## Which requests were unnecessary, and why

| Request | Why it happened | Now |
|---|---|---|
| Six section pages, each several times a day | Every category had its own listing | One homepage holds all sections |
| The same article once per category | Saved copies belonged to a record, not to an address | One copy per address, read separately for each record |
| A page UtilityTools has already read | Nobody asked it | One signed question before downloading. Not part of the numbers above |
| An article that another source had already covered | Only records of the same source were compared | All records are compared; the entry is kept, linked and not fetched |
| The same page after a parser or database failure | The download was thrown away with the error | Kept and read again |
| Articles about past years | Any missing detail was queued | Only with `HISTORICAL_DISCOVERY=true` |

Other sources still have separate listing pages, because their homepages do not hold the same data.

## Required scenarios

Each is a test in `tests/integration/homepage.test.ts` and passes on PostgreSQL and SQLite.

| | Scenario | Requests |
|---|---|---|
| A | 200 entries, none changed | 1 |
| B | 200 entries, 5 new | 6 |
| C | One article in five categories | 2, for five records |
| D | 5 new entries, articles already saved | 1 |
| E | AI fails | None to the source |
| F | Restart during the queue | Continues, no page twice |
| G | HTTP 403 | Recorded, source suspended, queue kept |
| H | Limit reached | No more; the rest waits |

## Checks

| Check | Result |
|---|---|
| Tests | 647 of 647: 376 on PostgreSQL, 271 on SQLite |
| Type check, lint, formatting, production build | Pass |
| Both applications together, on PostgreSQL and SQLite: six entries, three of them read by UtilityTools before | 1 homepage and 3 article requests; the 3 known posts unchanged; 3 new ones wait for review; all deliveries repeated: no change; wrong key or signature: refused |
| Live request to SarkariResult.com, real AI providers, deployment | **Not tested** |

## Settings

| Variable | Default | Meaning |
|---|---|---|
| `MAX_SOURCE_SHARE_PERCENT` | 60 | Removed since: every source has its own limit ([REQUEST_BUDGET.md](REQUEST_BUDGET.md)) |
| `HISTORICAL_DISCOVERY` | false | New |
| `CACHE_MAX_ENTRIES` | 300, was 200; 600 since | Saved pages. Raise it where it is set lower explicitly |
| `ENABLE_SECONDARY_SOURCES`, `PERMISSION_CONFIRMED_SOURCES` | off | `true` and `sarkariresult-com` switch the source on, once permission is held |
| `DELIVERY_URL`, `DELIVERY_API_KEY`, `DELIVERY_SIGNING_SECRET` | unset | Without them deliveries are disabled; `GET /api/v1/deliveries` gives this as `disabledReason` |

`migrations/003_homepage_first.sql` runs at start. It keeps all records and turns saved pages into the new form, so upgrading causes no requests.

## Limitations

- **Permission.** The source stays off. It has answered servers with HTTP 403 before, and this change does not alter that.
- **Fewer old entries.** The six section pages, saved earlier, held 415 records; the homepage shows about 230. An entry that comes and goes between two looks (about 6 hours apart) is missed.
- **The first backlog takes days.** About 196 articles at 38 requests a day is five to six days. News, and what UtilityTools has already, is not held up by it.
- **Silent changes.** If an article changes but its homepage entry does not, this is noticed after 7 days, or within a day when its deadline is near.
- **Two stages in one category at one address** share a record.
- **Publishing.** Hindi articles, linking the stages of a recruitment and publication happen in UtilityTools. Its receiver was merged on the same day; nothing arrives there until both sides have the secrets. Records from secondary sources wait for a person's review.
- **Monitoring** is JSON (`GET /api/v1/statistics`); there is no admin page.

## Changed files

| Part | Files |
|---|---|
| Discovery, cache, queue | `src/services/extraction.service.ts`, `store.service.ts`, `deduplication.service.ts`, `http.service.ts`, `src/server.ts` |
| Source | `src/adapters/sarkariresult-com.ts`, `src/config/sources.ts` |
| Settings | `src/config/env.ts`, `constants.ts`, `.env.example` |
| Database | `migrations/003_homepage_first.sql` |
| Tests, benchmark | `tests/integration/homepage.test.ts`, `scheduler.test.ts`, `tests/unit/`, `tests/fixtures/sarkariresult-home.html`, `scripts/benchmark-discovery.ts` |
