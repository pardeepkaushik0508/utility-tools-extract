# Receiver for UtilityTools

Signals utilitytools-data-extract when to look at its sources, receives its signed records, and puts them into the existing Government Jobs pipeline. With the portal's auto-publish on, complete official records go live by themselves, and those of a job-news site once an admin has switched that source on; the rest waits for an admin. No dependency is added. Details complete the record the portal already has of that page; `extractSignals.cjs` also wakes a sleeping instance.

All of this is already applied in UtilityTools, together with the settings, the admin endpoints and report (`extractReport.js`), and the changes it needs in `pipeline.js` and `aggregate.js`. **Take it from there rather than copying by hand.** The files here are copies of it.

## Set up

1. The files and where they are:

   | File | To |
   |---|---|
   | `extractIngest.cjs`, `extractIngestStore.cjs`, `extractSignals.cjs` | `server/services/govJobs/` |
   | `govExtractIngest.test.js`, `govExtractSignals.test.js` | `tests/api/` |

2. In `server/app.js`, directly **above** `app.use(express.json({ limit: '2mb' }))` (the signature covers the raw bytes):

   ```js
   app.use(
     '/api/integrations/data-extract',
     apiLimiter,
     require('./services/govJobs/extractIngest.cjs').createIngest({
       apiKeys: [process.env.DATA_EXTRACT_API_KEY, process.env.DATA_EXTRACT_API_KEY_PREVIOUS],
       signingSecrets: [process.env.DATA_EXTRACT_SIGNING_SECRET, process.env.DATA_EXTRACT_SIGNING_SECRET_PREVIOUS],
       store: require('./services/govJobs/extractIngestStore.cjs')
     })
   );
   ```

   and in the minute tick of `server/services/govJobs/worker.js`, where automation is on: `await signals.signalWhenDue()`.

3. Create two different secrets with `npm run generate-secret` in utilitytools-data-extract, and set:

   | UtilityTools | utilitytools-data-extract |
   |---|---|
   | `DATA_EXTRACT_API_KEY` | `DELIVERY_API_KEY`, same value |
   | `DATA_EXTRACT_SIGNING_SECRET` | `DELIVERY_SIGNING_SECRET`, same value |
   | | `DELIVERY_URL=https://utilitytools.in/api/integrations/data-extract` |
   | `DATA_EXTRACT_SERVICE_KEY` | `API_KEY`, same value |
   | `DATA_EXTRACT_URL` = the address of the service, `https://…` | |
   | `DATA_EXTRACT_SIGNAL_HOURS=6` | |

   Without the first two, the endpoint answers 404. Without the service key and address, no signals are sent; the service then works by its own timer.

4. Run `node --test tests/api/govExtractIngest.test.js tests/api/govExtractSignals.test.js`.
5. In the admin panel, switch on **Automation** (signals), and **Auto publish** once the first records look right.

Three collections are created on first use: `GovExtractState` (when the next signal is due), `GovExtractDeliveries` (answers already given, removed after 30 days) and `GovExtracts` (the last version received of each record). To uninstall, remove the lines from `app.js`; posts stay.

The path in `DELIVERY_URL` is part of the signature. A proxy that rewrites the path makes every request fail with `BAD_SIGNATURE`.

## Signals

The worker sends one signal per enabled source every `DATA_EXTRACT_SIGNAL_HOURS`, within the portal's active hours. The due time is in the database, so several servers or a restart send it once. After a failure it tries again in 15 minutes. A lost signal costs nothing: the service also looks by itself. A repeated one starts nothing twice.

| Admin endpoint | Does |
|---|---|
| `GET /api/admin/gov-jobs/data-extract` | Last and next signal, last error |
| `POST /api/admin/gov-jobs/data-extract/signal`, optionally `{"sourceId":"gssc"}` | Signals now |

## When a record is published

All of these must hold:

- **Auto publish** is on, for the portal and for the source.
- The record has no conflict.
- It comes from an official source and the service calls it complete (`PENDING_VERIFICATION`). For everything that is no job, admission, scholarship or scheme, a row of the official list with its document is enough, whichever link field carries it.
- Or it comes from a job-news site that an admin has switched on, the service calls it complete (`EXTRACTED`), and it has an official link. It is shown as reported, not as official.
- The portal's own publish checks pass, and no exception is open.
- No admin has rejected, withdrawn or unpublished the post.

Everything else becomes `needs_review` with its reasons, or stays `verified` until its details arrive. Values read by recognition or by AI always wait. The Hindi article of a published post is then written by the existing blog pipeline.

## What it does with a record

| Case | Result |
|---|---|
| New | `CREATED`: a post through `pipeline.ingest`, or an update of the post the pipeline recognises as the same notice |
| Changed | `UPDATED`: empty fields are filled, and fields still showing the service's earlier value follow it |
| Changed, but an admin edited that field | The admin's value stays; the difference is added to the post's open `exceptions` |
| Changed, and the post is published | If the record may be published by itself, the post follows it. Otherwise nothing public changes and every difference becomes an open exception |
| New, with the headline of another notice but its own document | A separate post; the name of the document is added to the title |
| New and unofficial, but the portal has read the same page itself | `DUPLICATE`: no second post, nothing changes |
| Same version, or a repeated delivery | Nothing changes |
| Older version, or only a headline after details | `IGNORED` |
| Conflict, warning status, or an unofficial source that is not switched on | The post waits as `needs_review`; contradicted fields stay empty |

Contradicted and tentative values are never written.

## Contract

`POST` with `application/json`, at most 1 MB:

```json
{ "schemaVersion": 1, "deliveryId": "<uuid>", "revision": 1766793600000, "detailUrl": "https://…", "record": { } }
```

`detailUrl` is the notice's own page, or null. It may be left out.

| Header | Value |
|---|---|
| `Authorization` | `Bearer <DELIVERY_API_KEY>` |
| `Idempotency-Key` | the delivery id |
| `X-Extract-Timestamp` | Unix time in seconds; accepted within 300 s |
| `X-Extract-Signature` | `v1=` + hex HMAC-SHA256 of the lines `v1`, timestamp, delivery id, `POST`, path, hex SHA-256 of the body, joined by `\n` |

| Answer | Sender's reaction |
|---|---|
| `200 {"success":true,"deliveryId":"…","result":"CREATED\|UPDATED\|DUPLICATE\|IGNORED"}` | Done |
| 400, 409, 413, 415, 422 | Rejected; not sent again until `POST /api/v1/deliveries/retry` |
| Anything else, including 401, 404 and redirects | Tried again: after 1 min, 4 min, 16 min … at most 6 h, up to 10 times |

## Asking what is known

`POST …/known`, with the same headers and a signature over this path:

```json
{ "schemaVersion": 1, "deliveryId": "<uuid>", "pages": [{ "id": "<record id>", "url": "https://…", "category": "results" }] }
```

At most 100 pages. The answer `{"success":true,"deliveryId":"…","known":["<record id>"]}` names those whose details the portal has: read by its own sources from that address, an official notice it has read, or delivered before. A page counts only for the same kind of notice. Nothing is changed.

## Replacing a secret

1. Here: move the current value to `…_PREVIOUS`, set the new one, restart.
2. In utilitytools-data-extract: set the new value, restart.
3. Here: remove `…_PREVIOUS`, restart.
