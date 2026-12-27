> **Superseded.** The integration exists on the UtilityTools branch `feature/data-extract-integration`; see [docs/UTILITYTOOLS_INTEGRATION.md](docs/UTILITYTOOLS_INTEGRATION.md). Kept for reference only.

# Task: connect UtilityTools to the utilitytools-data-extract API

Paste everything below into Claude Code, opened in the **UtilityTools** repository.

---

You are a senior full-stack engineer working in the existing UtilityTools repository (https://utilitytools.in/). Connect its government jobs and results features to a separate, already built extraction API. Implement it, test it, and report honestly what you ran.

This is a real government information site. A wrong deadline or fee harms candidates. When unsure, leave a value empty and send the record for review.

## Rules

- Read the code before changing it. Follow its framework, database layer, naming, authentication and test tools. Reuse the existing scheduler, admin area, alerts and publishing workflow; do not build parallel ones.
- Do not touch the production server or database, deploy, commit or push without my approval. Use a local or test database.
- Migrations must be additive: no dropped or renamed columns, and the previous release must still run on the new schema.
- Never put the API key in client code, a public environment variable, a log, a URL or git.
- Add no dependency unless nothing present can do the job.
- Do not change public URLs, slugs, metadata, structured data, sitemaps or canonical tags.
- If the repository contradicts something here, tell me instead of forcing it.

## Step 1: audit, then show me a short plan

Report with file paths:

1. Framework, runtime, database, test tools, and how jobs are deployed (Docker, Nginx).
2. The government jobs and results modules: models, admin pages, public pages.
3. The existing scheduler and any current synchronization or scraping code.
4. Database schemas for these records, their unique keys, and existing duplicates.
5. How publishing, review and admin edits work now.
6. How SEO fields are generated.

Then list the files you will change and the migration, and wait for my confirmation before changing the schema. Continue with everything else without stopping.

## The API

Base URL from `GOV_FETCHER_BASE_URL`. Every `/api/v1` call needs `Authorization: Bearer <GOV_FETCHER_API_KEY>`. Server side only.

| Endpoint | Use |
|---|---|
| `GET /health` | Public. `{"status":"ok"}` |
| `GET /api/v1/status` | Enabled sources |
| `GET /api/v1/sources` | Each source: `id, name, type, hostname, enabled, permission, permissionNote, categories[], supportsDetails, health{status, consecutiveFailures, pausedUntil, lastSuccessAt, lastFailureAt, lastErrorCode}` |
| `GET /api/v1/sources/:sourceId/status` | Health of one source |
| `POST /api/v1/sources/:sourceId/test` | One live check; send `{}` |
| `GET /api/v1/categories` | `id, sources[], enabledSources[]` |
| `GET /api/v1/notifications`, `/:id` | Stored records (newest 1,000). Never contacts a source. Query: `updatedAfter` (ISO 8601), `category`, `sourceId`, `limit` (1-100), `cursor`. **Main way to receive changes** |
| `POST /api/v1/signals` | Say there is news: `{ "type": "WEBHOOK" \| "SOURCE_UPDATE" \| "ADMIN_SYNC", "sourceId", "categories"? }`. Queued; returns `data[]` of `{ category, alreadyQueued, notBefore }` |
| `POST /api/v1/extract` | One source and category |
| `POST /api/v1/sync` | All enabled sources, with change detection. For reconciliation, not polling |
| `GET /api/v1/statistics` | `requestBudget`, `synchronization`, `notifications` (coverage), `ai`, `sourceHealth`, `recentRequests` with the reason for each |

The service may send at most **40 requests to each source in any 24 hours**. That is a limit, not a target. It keeps pages and records across restarts, fetches missing details and re-checks close deadlines from its own queue, and answers from stored data whenever it can. Never design anything that refreshes on a short timer.

Success: `{ success: true, requestId, data, meta }`. Failure: `{ success: false, requestId, error: { code, message } }`. Unknown request fields are refused with 400.

`POST /api/v1/sync`, all fields optional:

```json
{ "sourceIds": ["upsc"], "categories": ["results"], "includeDetails": true, "limitPerCategory": 10,
  "known": [{ "id": "…", "fingerprint": "…", "listingFingerprint": "…" }] }
```

- `known`: at most 500 entries from our database. Always send it, so changes are judged against our data.
- `data[]`: `{ changeType, duplicateOf, record }`; `changeType` is `NEW`, `UPDATED`, `UNCHANGED`, `NEEDS_REVIEW` or `DUPLICATE`.
- `meta.summary`: count per change type. `meta.partial`, `meta.stale`.
- `meta.targets[]`: `sourceId, category, ok, returned, available, nextCursor, cached, stale, partial, errors[{sourceId, category, code, message}]`.
- At most 100 records per call. A first call can take 25 s; if `partial` is true, the next call completes it.

`POST /api/v1/extract`: `{ sourceId, category, includeDetails?, limit? (1-100, default 10), cursor? }`. `data[]` holds records directly. `meta`: `available, nextCursor, cached, stale, partial, skippedRows, rejectedRecords, errors[]`. Continue a sync target by passing its `nextCursor` as `cursor`; omit `cursor` rather than sending null.

Categories: `latest_jobs, recruitment, results, admit_cards, answer_keys, admissions, exam_notifications, exam_dates, notifications, syllabus, corrections, merit_lists, counselling, document_verification, job_updates, scholarships`. Only some have a source.

Record (all keys always present; unknown is `null` or `[]`):

```ts
type DateValue = { date: string | null; endDate: string | null; dateTime: string | null; raw: string; tentative: boolean } | null;
type Money = { amount: number | null; currency: 'INR'; raw: string } | null;
interface GovRecord {
  id: string; title: string; category: string; detectedCategory: string | null;
  description: string | null; organization: string | null; department: string | null;
  examinationName: string | null; recruitmentName: string | null; advertisementNumber: string | null;
  state: string | null; country: string | null; recruitmentYear: number | null; totalVacancies: number | null;
  importantDates: Record<'notificationRelease'|'applicationStart'|'applicationEnd'|'feeDeadline'|'correctionStart'|'correctionEnd'|'examDate'|'admitCardDate'|'answerKeyDate'|'resultDate'|'counsellingDate', DateValue>;
  applicationFees: Record<'general'|'obc'|'ews'|'sc'|'st'|'female'|'ph', Money> & { other: { label: string; raw: string }[]; paymentMethods: string[]; exemptions: string[] };
  ageLimit: { minimum: number | null; maximum: number | null; calculationDate: DateValue; relaxation: string | null; criteria: string[] };
  qualification: { post: string | null; requirement: string }[];
  vacancies: { post: string; total: number | null; general: number | null; obc: number | null; ews: number | null; sc: number | null; st: number | null; other: { label: string; count: number }[] }[];
  selectionProcess: string[]; salary: string | null; payLevel: string | null; jobLocation: string | null; requiredDocuments: string[];
  importantLinks: Record<'officialWebsite'|'applyOnline'|'notificationPdf'|'result'|'admitCard'|'answerKey'|'syllabus'|'correction'|'login', string | null> & { other: { label: string; url: string; official: boolean }[] };
  source: { id: string; hostname: string; type: 'official' | 'secondary'; url: string; listingUrl: string; fetchedAt: string; publishedAt: DateValue };
  extraction: { level: 'LISTING' | 'DETAIL'; missingFields: string[] };
  verification: {
    status: 'DISCOVERED' | 'PENDING_VERIFICATION' | 'VERIFIED' | 'NEEDS_REVIEW' | 'REJECTED' | 'EXPIRED';
    evidenceAuthority: 'OFFICIAL' | 'SECONDARY'; lastVerifiedAt: string | null;
    warnings: { code: string; field: string; message: string }[];
    conflicts: { field: string; values: { raw: string; url: string }[] }[];
    evidence: { field: string; raw: string; url: string }[];
  };
  listingFingerprint: string; fingerprint: string;
}
```

Meaning that matters:

- `date: null` with `raw` present: text was published but is not one clear date. Show the text to editors, not to the public as a date.
- `dateTime` is Indian Standard Time.
- A warning with code `AI_EXTRACTED` names a field an AI found in the page; its quote is in `evidence`. Such records are always `NEEDS_REVIEW`. Show editors the quote.
- A field listed in `conflicts` was contradicted; never pick a value automatically.
- The service never sets `VERIFIED` or `REJECTED`. Those are ours, set by a person.
- `source.publishedAt` is an upload date, not a result or application date.
- Named links are on government domains; `other` with `official: false` is not.

Errors: 400 `INVALID_REQUEST`; 401 `UNAUTHENTICATED`; 403 `SOURCE_DISABLED`; 404; 409 `CURSOR_EXPIRED` (restart without a cursor); 422 `CATEGORY_NOT_SUPPORTED`; 429 `RATE_LIMITED` (30 requests a minute by default); 502 `SOURCE_*`, `ALL_SOURCES_FAILED`; 503 `REQUEST_BUDGET_EXHAUSTED` (normal; wait for `Retry-After`), `NO_ACTIVE_SOURCES`, `SOURCE_RATE_LIMITED`, `SERVICE_BUSY`; 504 `SOURCE_TIMEOUT`, `OPERATION_TIMEOUT`. Honour `Retry-After`.

## Step 2: build

**Configuration.** Validate at startup and document in the example environment file:

```
GOV_FETCHER_ENABLED=false
GOV_FETCHER_BASE_URL=
GOV_FETCHER_API_KEY=
GOV_FETCHER_TIMEOUT_MS=30000
GOV_RECONCILE_HOURS=6
GOV_SYNC_DRY_RUN=true
GOV_AUTO_PUBLISH_ENABLED=false
```

Require an https base URL and a key only when enabled. With the feature off, the application must behave exactly as before.

**Client.** One server-only module: bearer header, timeout, refused redirects, response validation, typed errors carrying `code`, status and `Retry-After`. Retry once, only for connection failures and timeouts. Never retry 400, 401, 403, 404 or 422. Never log the key.

**Storage.** Additive migration providing: a **unique** external id; both fingerprints; source id and URL; fetched and last-seen times; verification status; the full record as JSON; admin overrides stored separately; a link to the public item; and a synchronization history table (start, end, trigger, dry run, summary, per-target results, error code). Map to existing columns where they fit.

**Receiving changes.** In the existing scheduler, read `/notifications?updatedAfter=<start of the last successful read>` with `cursor` until `nextCursor` is null, and store the records by the rules below, comparing `fingerprint` with ours to decide new, updated or unchanged. This costs no source request.

**Signals.** Send `/signals` only for real events: a verified webhook we receive (`WEBHOOK`), a source's own update notice (`SOURCE_UPDATE`), or an administrator's "Sync now" (`ADMIN_SYNC`). Never on a timer.

**Reconciliation.** At most every `GOV_RECONCILE_HOURS`, in the existing scheduler:

1. Stop if disabled. Take a lock in the database so two runs cannot overlap, including across containers; it must expire if a run crashes.
2. Load `known` (up to 500, most recently seen first), call `/sync` with `includeDetails: true`; details already stored cost nothing.
3. Validate each record; skip and log invalid ones without failing the run.
4. `NEW`: insert unpublished. `UPDATED`: update source data, keep overrides, send for review. `UNCHANGED`: last-seen time only. `NEEDS_REVIEW`: upsert into the review queue. `DUPLICATE`: attach to `duplicateOf`, no second public item.
5. For `NEEDS_REVIEW`, look up the id to learn whether it is new.
6. Do not replace stored details with a record whose `extraction.level` is `LISTING`.
7. Never delete or unpublish because a record is missing or a source failed.
8. For a target with `nextCursor`, continue with `/extract`, at most three pages per run.
9. Write a history row even on failure.

**Existing content.** Before inserting, look for an item created by hand for the same notice (same official document URL, or same organization, advertisement number and category). If found, propose the link in the review queue; do not merge automatically and never match on title alone.

**Manual corrections.** An admin override always wins over synchronized data and survives every run. When the source later changes an overridden field, show both values.

**Dry run.** Fetch, compare and record history marked as dry run; write no content. Show what would change.

**Publishing.** Never publish automatically unless `GOV_AUTO_PUBLISH_ENABLED` is true **and** `evidenceAuthority` is `OFFICIAL`, there are no conflicts or doubtful warnings, the data is not stale, and the critical fields for the category are present. Even then, an update to a published item goes to review. With the flag off, a person approves everything. `SECONDARY` records always need a person and an official document. Show missing values as "not announced".

**Admin area.** Inside existing admin authentication and CSRF protection: source health, remaining request budget and the reason for each recent request, coverage by category, last runs with statistics, buttons for "Sync now", "Dry run" and "Test source" (blocked while a run is active), and a review queue showing warnings, conflicts, evidence text and official links, with approve, correct and reject. Escape all text; allow only `http` and `https` links, with `rel="noopener noreferrer"`.

**SEO.** Use the existing publishing path so slugs, metadata, structured data and sitemaps are produced as today. A slug never changes after publication. Unpublished records must not appear in sitemaps or public APIs.

**Alerts.** Use the existing mechanism for `ACCESS_DENIED`, `PARSER_CHANGED`, `VALIDATION_FAILED`, a 401 from the service, or no successful run for 24 hours.

## Step 3: test

Mock the API; tests must not call it. Cover at least: feature off changes nothing; missing configuration when on; the key never reaches the client bundle or logs; timeout, 401, 429 and malformed responses; each change type; the same sync twice creates no duplicates; two simultaneous runs; an override surviving an update; dry run writing no content; `LISTING` not replacing `DETAIL`; a failed or partial target deleting nothing; conflicts, stale and `SECONDARY` data never published automatically; unpublished records absent from public pages and sitemap; admin actions refused without admin rights.

Run the full existing suite, lint, type-check and production build. Search the built client assets for the variable name and key.

## Step 4: prepare deployment, do not run it

The application runs at `/opt/utilitytools` in a Docker container named `utilitytools`, behind Nginx. Confirm the details from the repository, then write commands for me to run:

1. Back up the database and verify the backup.
2. Record the current image and commit.
3. Add the variables with the feature **off**, build, migrate, restart, check health and key pages.
4. Enable with dry run on. Review history for several days.
5. Turn dry run off, automatic publishing still off.

Rollback, in order of preference: set `GOV_FETCHER_ENABLED=false` and restart; return to the recorded image (the additive migration may stay); restore the backup only as a last resort, stating what would be lost.

## Final report

Files changed, migration, test commands with real results, what was not tested and why, the deployment and rollback commands, and any open decisions for me. Use PASS, FAIL, PARTIAL, BLOCKED or NOT TESTED with evidence, and do not call mocked results live.
