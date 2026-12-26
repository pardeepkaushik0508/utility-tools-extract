# UtilityTools integration

For the developer who later connects the main UtilityTools application. Nothing here has been applied to it.

```
news (webhook, administrator) → POST /api/v1/signals ─┐
                                                      ▼
UtilityTools ← GET /api/v1/notifications?updatedAfter ← this service's store
    → validate → database upsert → check against the official notice → existing publishing workflow
```

Reading `/notifications` never contacts a source. `/sync` refreshes listings older than 6 hours; use it for reconciliation, not as a poll. The service sends at most 40 requests a day and fetches missing details and close deadlines by itself.

The browser must never call this service. The key stays on the UtilityTools server; never give it a public prefix such as `NEXT_PUBLIC_`.

## Configuration in UtilityTools

```
GOV_FETCHER_ENABLED=false
GOV_FETCHER_BASE_URL=
GOV_FETCHER_API_KEY=
GOV_FETCHER_TIMEOUT_MS=30000
GOV_RECONCILE_HOURS=6
GOV_SYNC_DRY_RUN=true
GOV_AUTO_PUBLISH_ENABLED=false
```

| Flag | Effect |
|---|---|
| `GOV_FETCHER_ENABLED` | Off: no calls at all |
| `GOV_SYNC_DRY_RUN` | On: fetch, compare and log; write nothing |
| `GOV_AUTO_PUBLISH_ENABLED` | Off: every record waits for a person. Keep it off |

Keep `GOV_FETCHER_TIMEOUT_MS` above this service's `OPERATION_TIMEOUT_MS` (25 s).

Endpoints, request and response formats and error codes are in [API.md](API.md).

## Client (server side, Node 20+)

```ts
export interface SyncItem {
  changeType: 'NEW' | 'UPDATED' | 'UNCHANGED' | 'DUPLICATE' | 'NEEDS_REVIEW';
  duplicateOf: string | null;
  record: { id: string; category: string; fingerprint: string; listingFingerprint: string; [field: string]: unknown };
}
export interface Known { id: string; fingerprint: string; listingFingerprint: string }

export class GovFetcherError extends Error {
  constructor(readonly code: string, readonly status: number, readonly retryAfter: number | null) {
    super(`Gov fetcher: ${code} (HTTP ${status})`);
  }
}

const base = () => (process.env.GOV_FETCHER_BASE_URL ?? '').replace(/\/$/, '');
const timeoutMs = () => Number(process.env.GOV_FETCHER_TIMEOUT_MS ?? 30000);

/** Fails early when the service is down; allows time for a host that sleeps. */
export async function wake(): Promise<void> {
  const res = await fetch(`${base()}/health`, { signal: AbortSignal.timeout(90_000) });
  if (!res.ok) throw new GovFetcherError('NOT_HEALTHY', res.status, null);
}

async function call<T>(path: string, body?: unknown): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    let failure: GovFetcherError;
    try {
      const res = await fetch(`${base()}/api/v1${path}`, {
        method: body === undefined ? 'GET' : 'POST',
        redirect: 'error',
        headers: {
          authorization: `Bearer ${process.env.GOV_FETCHER_API_KEY}`,
          ...(body !== undefined && { 'content-type': 'application/json' }),
        },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(timeoutMs()),
      });
      const json = await res.json().catch(() => null);
      if (res.ok && json?.success) return json as T;
      failure = new GovFetcherError(json?.error?.code ?? 'BAD_RESPONSE', res.status, Number(res.headers.get('retry-after')) || null);
    } catch {
      failure = new GovFetcherError('UNREACHABLE', 0, null);
    }
    // One retry, only for problems that pass quickly. Everything else waits for the next cycle.
    const quick = ['UNREACHABLE', 'OPERATION_TIMEOUT', 'BAD_RESPONSE'].includes(failure.code) && ![401, 403].includes(failure.status);
    if (!quick || attempt >= 1) throw failure;
    await new Promise((r) => setTimeout(r, 5000));
  }
}

export const sync = (known: Known[]) =>
  call<{ data: SyncItem[]; meta: { summary: Record<string, number>; partial: boolean; targets: { sourceId: string; category: string; ok: boolean; nextCursor: string | null; stale: boolean; errors: { code: string }[] }[] } }>(
    '/sync', { includeDetails: true, limitPerCategory: 10, known: known.slice(0, 500) });
export const sources = () => call<{ data: { id: string; enabled: boolean; health: { status: string } }[] }>('/sources');
```

Usage:

```ts
await wake();
const { data, meta } = await sync(knownFromDatabase);
```

A plain request:

```bash
curl -H "Authorization: Bearer $GOV_FETCHER_API_KEY" -H 'Content-Type: application/json' \
  -d '{"includeDetails":true,"limitPerCategory":10}' "$GOV_FETCHER_BASE_URL/api/v1/sync"
```

## One synchronization cycle

Between reconciliations, read `GET /notifications?updatedAfter=<last read>` (follow `nextCursor`) and upsert what it returns, and send `POST /signals` when there is real news. A reconciliation, at most every `GOV_RECONCILE_HOURS`:

1. Stop if disabled, or if the previous cycle is still running (use a database lock).
2. `wake()`.
3. Load up to 500 `{id, fingerprint, listingFingerprint}`, most recently seen first.
4. `sync(known)`.
5. Validate each record with your own schema. Do not trust it because it came from this service.
6. Upsert as below, or only log in dry-run mode.
7. For a target with `nextCursor`, optionally continue with `POST /extract`, a few pages per cycle.
8. Save a history row: start, end, `meta.summary`, and each target's `ok`, `stale` and `errors`.

| Result | Action |
|---|---|
| `NEW` | Insert unpublished |
| `UPDATED` | Update source fields, keep admin edits, send for review |
| `UNCHANGED` | Update `last_seen_at` only |
| `NEEDS_REVIEW` | Upsert, put in the review queue with `warnings` and `conflicts` |
| `DUPLICATE` | Attach to `duplicateOf`; do not create a second public item |

Rules:

- Never delete or unpublish because a record is missing: listings are limited in length and sources fail.
- Do not replace details with a record whose `extraction.level` is `LISTING`.
- For `NEEDS_REVIEW`, check your own table to see whether the id is new.
- Treat `stale: true` data as old: do not advance "last verified" times.

## Retries

The client retries once, for connection failures and timeouts. Do not retry 400, 401, 403, 404 or 422; they need a person. For 429 and 503 wait at least `Retry-After`, normally the next cycle. `REQUEST_BUDGET_EXHAUSTED` is normal: stored data is still served, so do not alert on it unless it lasts for days. Do not cache responses; the service already does.

## Database mapping (suggestion)

| Column | From |
|---|---|
| `external_id` (**unique**) | `id` |
| `fingerprint`, `listing_fingerprint` | same names |
| `source_id`, `source_url`, `fetched_at` | `source.id`, `source.url`, `source.fetchedAt` |
| `title`, `category`, `organization`, `advertisement_number` | same names |
| `application_end`, `exam_date`, … | `importantDates.*.date` |
| `payload` (JSON) | the whole record |
| `verification_status` | `verification.status`, then your own value |
| `overrides` (JSON) | admin corrections, kept apart from `payload` |
| `published_id` | your public item |

Show `overrides` over `payload`, so synchronization never undoes a correction. The unique constraint on `external_id` is the real protection against duplicates.

## Verification before publishing

This service never sets `VERIFIED`. An editor should open the official notice (`importantLinks.notificationPdf`, or `source.url` when `evidenceAuthority` is `OFFICIAL`) and confirm title, dates, fees and vacancies. Records with `evidenceAuthority: SECONDARY` need an official document. Nothing with a conflict or a `null` critical date should be published automatically. Show null as "not announced", never as a guess.

## Monitoring

Show `GET /sources` in the admin area: `enabled`, `health.status`, `lastSuccessAt`, `lastErrorCode`. Alert on `ACCESS_DENIED`, `PARSER_CHANGED` and `VALIDATION_FAILED`, or when no cycle has succeeded for a day. A manual "test source" button can call `POST /sources/:id/test`. `GET /statistics` shows the request budget, the queue and the reason for each request.

## Rollout and rollback

1. Deploy with everything off.
2. Enable with dry run on for several days and read the logs.
3. Turn dry run off; review every record by hand.

To roll back, set `GOV_FETCHER_ENABLED=false` and restart. Published content is unaffected. Make database changes additive so the previous release still runs.
