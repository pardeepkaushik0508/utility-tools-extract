# API reference

Base path `/api/v1`. Every endpoint except `/health` and `/ready` needs:

```
Authorization: Bearer <API_KEY>
```

Keys are never accepted in the query string. Unknown fields and query parameters are refused. Responses are never cacheable (`no-store`). You may send `X-Request-Id` (8–64 letters, digits, `-`, `_`); it is echoed back.

## Envelope

```json
{ "success": true, "requestId": "…", "data": [], "meta": { "count": 0, "durationMs": 3 } }
{ "success": false, "requestId": "…", "error": { "code": "SOURCE_DISABLED", "message": "…" } }
```

## Endpoints

| Method and path | Purpose | Contacts a source |
|---|---|---|
| `GET /health` | `{"status":"ok"}`: the process runs. Public | No |
| `GET /ready` | `{"status":"ready"}`, or 503 while the database is away. Public | No |
| `GET /api/v1/status` | Service state and enabled sources | No |
| `GET /api/v1/sources` | All registered sources with permission and health | No |
| `GET /api/v1/sources/:sourceId/status` | Health of one source | No |
| `POST /api/v1/sources/:sourceId/test` | One live request, bypassing the cache | **Yes** |
| `GET /api/v1/categories` | Categories and the sources offering them | No |
| `GET /api/v1/notifications` | Stored records | No |
| `GET /api/v1/notifications/:id` | One such record | No |
| `POST /api/v1/extract` | Extract one category from one source | If not cached |
| `POST /api/v1/sync` | Extract across sources and report changes | If not cached |
| `POST /api/v1/signals` | Queue a refresh because there is news | Later, from the queue |
| `GET /api/v1/statistics` | Budget, queue, coverage, health and the reason for each request | No |
| `GET /api/v1/budget` | Requests used and left in the rolling 24 hours, per source and in total | No |
| `GET /api/v1/coverage` | Sources, records and pending work per category | No |
| `GET /api/v1/queue` | Waiting jobs, the 50 most urgent in detail | No |
| `GET /api/v1/sync/status` | Last and next synchronization, health of each source | No |
| `GET /api/v1/verification/pending` | Records a person still has to check; query as for `/notifications` | No |
| `GET /api/v1/deliveries` | Deliveries to UtilityTools by state, and the latest problems | No |
| `GET /api/v1/errors`, `GET /api/v1/history` | Latest failures, or all operations, with duration. Query: `limit` (1–200, default 50) | No |
| `POST /api/v1/process-pending` | Run queued jobs now. Body: `maxJobs` (1–40, default 10) | **Yes**, if jobs need it |
| `POST /api/v1/deliveries/retry` | Queue rejected and given-up deliveries again. Body: `{}` | No |

Any call that would contact a source is subject to that source's request budget. `GET /notifications` costs nothing, survives restarts and keeps the newest 20,000 records; poll it as often as you like.

### GET /api/v1/notifications

Query: `sourceId`, `category`, `limit` (1–100, default 20), `cursor` (from `meta.nextCursor`), `updatedAfter` (ISO 8601 with offset; compares when the record last changed here).

### POST /api/v1/extract

```json
{ "sourceId": "upsc", "category": "exam_notifications", "includeDetails": true, "limit": 10, "cursor": null }
```

Omit `cursor` on the first call (`null` is not accepted). `limit` defaults to 10. `includeDetails` defaults to `false`; it has an effect only where `supportsDetails` is true, and costs one request per record whose details are not saved yet. Missing details are queued and fetched in the background anyway, so `false` is usually enough.

`meta`: `available` (items in the listing), `nextCursor`, `cached`, `stale`, `partial`, `skippedRows`, `rejectedRecords`, `errors[]`.

- `stale: true`: the refresh failed and earlier data is served; see `errors`.
- `partial: true`: some records have listing data only (`DETAIL_UNAVAILABLE` warning). Repeat the call later.

### POST /api/v1/sync

All fields are optional:

```json
{
  "sourceIds": ["upsc"],
  "categories": ["results"],
  "includeDetails": false,
  "limitPerCategory": 20,
  "known": [{ "id": "upsc_…", "fingerprint": "…", "listingFingerprint": "…" }]
}
```

`known` (up to 500) is what your database already holds; changes are judged against it, whatever this service has stored. Without it, the comparison uses the stored records.

At most 100 records are returned in total, shared equally between the selected source/category pairs.

`data[]` is `{ "changeType", "duplicateOf", "record" }`:

| changeType | Meaning |
|---|---|
| `NEW` | Not known |
| `UPDATED` | Facts changed |
| `UNCHANGED` | Same facts |
| `NEEDS_REVIEW` | New or changed, and contains a conflict or doubtful value |
| `DUPLICATE` | A secondary copy of the official record named in `duplicateOf` |

`meta.summary` counts these. `meta.targets[]` reports each pair separately: `ok`, `returned`, `available`, `nextCursor` (continue with `/extract`), `cached`, `stale`, `partial`, `errors`. One failing source does not fail the call.

### POST /api/v1/signals

For authorised webhooks, a source's own update signal, and administrators. Uses the same bearer key; relay third-party webhooks through your server rather than giving out the key.

```json
{ "type": "WEBHOOK", "sourceId": "upsc", "categories": ["results"] }
```

`type` is `SOURCE_UPDATE`, `WEBHOOK` or `ADMIN_SYNC`; without `categories`, all listings of the source are refreshed. No URL is accepted. `data[]` is `{ category, alreadyQueued, notBefore }`. Repeated signals about a listing cause at most one request in 15 minutes. `ADMIN_SYNC` may use the reserved requests.

### GET /api/v1/budget

`sources` has one entry per source. Only these limit anything:

| Field | Content |
|---|---|
| `enabled`, `status`, `consecutiveFailures`, `pausedUntil` | Authorisation, health and cooldown of this source |
| `maximum`, `used`, `remaining`, `reserved`, `available` | Rolling 24 hours. `available` leaves out what is reserved for urgent work |
| `eligible` | An ordinary request may be sent now |
| `nextAvailableAt`, `nextUrgentAt` | When budget and cooldown allow the next ordinary or urgent request. Null: now, or, while the source is disabled or `ACCESS_DENIED`, never by itself |
| `indiaDay` | Requests of the current calendar day in India |

The same names outside `sources` are totals for monitoring. `used` adds up all sources, the others only the enabled ones. Queued work also waits for `OPERATING_HOURS`; `synchronization.nextEligibleAt` in the statistics includes that.

### GET /api/v1/statistics

| Field | Content |
|---|---|
| `requestBudget` | Totals: `maximumPer24Hours`, `consumed`, `remaining`, `reservedForUrgent`, `indiaDay`, `nextRequestAt`, `nextUrgentRequestAt`; and `sources`, as in `GET /budget` |
| `synchronization` | `nextEligibleAt` (null: nothing to do), `lastSuccessfulAt`, `queuedListings`, `missingDetailPages`, `pendingDocuments`, `queuedDeadlineChecks` |
| `notifications` | `total`, `complete`, `pending`, `byStatus`, `byCategory` (`records`, `complete`, `withDetails`) |
| `cachedPages`, `storedRecords`, `duplicateRequestsPrevented` | Totals |
| `detailsHeldByUtilityTools` | Queued downloads dropped because UtilityTools has the details. Counted again if the entry is queued again on a later day |
| `externalRequests` | Last 24 hours by page type (homepage, category, detail, document), redirects and retries |
| `discovery` | Listing entries since the database was created, by `NEW_RECORD`, `UNCHANGED_RECORD`, `POSSIBLY_UPDATED`, `CACHED_DETAIL_AVAILABLE`, `CROSS_SOURCE_DUPLICATE`, `NEW_RECRUITMENT_STAGE`. An entry is counted each time its listing is read |
| `ai` | `state` (`READY`, `OFF`, `NO_API_KEY`), `calls`, `resultsReused`, `processedRecords`, `queued` |
| `sources`, `categories`, `delivery` | Totals |
| `performance` | Time per phase since start (network, parsing, pdf, ai, database, delivery), and operations of the last 24 hours |
| `sourceHealth` | Health of every source |
| `recentRequests` | Every external request of the last 24 hours: time, source, path, `pageType`, `kind` (`INITIAL`, `REDIRECT`, `RETRY`), `outcome`, `reason` and its `explanation` |

`complete` means the essentials for the category are present without conflict, for example a deadline and an official document for recruitment. The remaining counters (`cacheHits`, `upstreamFetches`…) restart with the process.

## Categories

`latest_jobs`, `recruitment`, `results`, `admit_cards`, `answer_keys`, `admissions`, `exam_notifications`, `exam_dates`, `notifications`, `syllabus`, `corrections`, `merit_lists`, `counselling`, `document_verification`, `job_updates`, `scholarships`, `government_schemes`

All are valid identifiers, but only some have a source today; `GET /categories` shows which. Others answer `422 CATEGORY_NOT_SUPPORTED`.

| Source | Categories |
|---|---|
| `upsc` | latest_jobs, exam_notifications (details), results, answer_keys |
| `hssc` | latest_jobs, results, notifications |
| `gssc` | latest_jobs, recruitment, results, notifications, syllabus, corrections, merit_lists, exam_dates, document_verification, job_updates |
| `mcc` | counselling |
| `nsp` | scholarships |
| `sarkariresult-com-cm` | latest_jobs, results, admit_cards, answer_keys, admissions, syllabus (all with details) |
| `sarkariresult-com` | The same, and recruitment, notifications; all from its homepage |

## Record

Schema: `src/validators/notification.schema.ts`. Structure only, with invented values:

```json
{
  "id": "upsc_0123456789abcdef01234567",
  "title": "Example Examination, 2099",
  "category": "exam_notifications",
  "detectedCategory": null,
  "organization": "Union Public Service Commission",
  "advertisementNumber": "04/2099",
  "recruitmentYear": 2099,
  "totalVacancies": null,
  "importantDates": {
    "applicationEnd": {
      "date": "2099-01-05", "endDate": null, "dateTime": "2099-01-05T18:00:00+05:30",
      "raw": "5 Jan 2099, 06:00 PM", "tentative": false
    },
    "examDate": null
  },
  "applicationFees": { "general": { "amount": 100, "currency": "INR", "raw": "₹ 100/-" }, "other": [], "paymentMethods": [], "exemptions": [] },
  "importantLinks": { "notificationPdf": null, "other": [{ "label": "…", "url": "…", "official": false }] },
  "source": { "id": "upsc", "type": "official", "url": "…", "listingUrl": "…", "fetchedAt": "…", "publishedAt": null },
  "extraction": { "level": "LISTING", "pdf": "NONE", "missingFields": ["totalVacancies"] },
  "verification": { "status": "DISCOVERED", "evidenceAuthority": "OFFICIAL", "lastVerifiedAt": null, "warnings": [], "conflicts": [], "evidence": [] },
  "listingFingerprint": "…",
  "fingerprint": "…"
}
```

All keys are always present. Other fields: `description`, `department`, `examinationName`, `recruitmentName`, `state`, `country`, `ageLimit`, `qualification`, `vacancies`, `selectionProcess`, `salary`, `payLevel`, `jobLocation`, `requiredDocuments`.

**Dates.** `date: null` with `raw` present means text was published but is not one clear date ("Notify Soon"). Times are Indian Standard Time. Numeric dates are read day-first.

**Links.** Named slots accept only `gov.in`, `nic.in`, `ac.in`, `res.in` and `mil.in` hosts. Everything else is in `importantLinks.other` with `official: false`. Some links are `http:`.

**Always null today:** `description` and `recruitmentName` (no source publishes them as facts), and `lastVerifiedAt`.

**Status**

| Status | Set when |
|---|---|
| `DISCOVERED` | Listing data only |
| `PARTIAL` | Details read, but essentials of the category are missing |
| `EXTRACTED` | Essentials read from an unofficial source |
| `PENDING_VERIFICATION` | Essentials read from an official source, nothing doubtful |
| `NEEDS_REVIEW` | Conflict, impossible date order, unreadable date or document, doubtful category, or a value found by AI |
| `EXPIRED` | The application deadline has passed |
| `VERIFIED`, `REJECTED` | Reserved for UtilityTools; this service never sets them |

`evidenceAuthority` says whether the page itself was official. It is not a verification.

**Documents.** `extraction.pdf` is `NONE`, `READ` or `UNREADABLE`. Evidence from a document ends in `#page=<number>`. See [PDF_EXTRACTION.md](PDF_EXTRACTION.md).

**AI.** A field found by AI has an `AI_EXTRACTED` warning naming it and the quoted text in `evidence`. The quote was checked word for word against the saved page. When the words printed beside the value name the field themselves, the warning is `AI_LABELLED` and asks for no review; a value whose words name another field is dropped. `CATEGORY_BY_TITLE` says that a job-news list filed the entry under its nearest section (a correction form under jobs), which is no contradiction. After an update of the parser (`PARSER_VERSION`), saved pages of incomplete and doubtful records are read again once, without a request.

**Fingerprints.** `fingerprint` covers all facts. `listingFingerprint` covers the listing entry alone, so a listing-only run is not mistaken for a change to a detailed record. Store both.

## Errors

| HTTP | Codes |
|---|---|
| 400 | `INVALID_REQUEST`, `INVALID_JSON`, `BAD_REQUEST` |
| 401 | `UNAUTHENTICATED` |
| 403 | `SOURCE_DISABLED` |
| 404 | `NOT_FOUND`, `SOURCE_NOT_FOUND`, `RECORD_NOT_FOUND` |
| 405, 413 | `METHOD_NOT_ALLOWED`, `PAYLOAD_TOO_LARGE` |
| 409 | `CURSOR_EXPIRED`: the listing changed, restart without a cursor |
| 422 | `CATEGORY_NOT_SUPPORTED` |
| 429 | `RATE_LIMITED` |
| 500 | `INTERNAL_ERROR` |
| 502 | `SOURCE_ACCESS_DENIED`, `SOURCE_UNAVAILABLE`, `SOURCE_BAD_RESPONSE`, `SOURCE_PARSER_CHANGED`, `SOURCE_VALIDATION_FAILED`, `BLOCKED_DESTINATION`, `ALL_SOURCES_FAILED` |
| 503 | `STORAGE_UNAVAILABLE`, `REQUEST_BUDGET_EXHAUSTED`, `SOURCE_RATE_LIMITED`, `SOURCE_CIRCUIT_OPEN`, `SERVICE_BUSY`, `NO_ACTIVE_SOURCES`, `SHUTTING_DOWN` |
| 504 | `SOURCE_TIMEOUT`, `OPERATION_TIMEOUT` |

`Retry-After` is sent when the wait is known. 201 and 202 are not used: queued work is reported by `/statistics`.
