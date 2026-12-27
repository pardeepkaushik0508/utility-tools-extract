# Receiver for UtilityTools

Receives records from utilitytools-data-extract and puts them into the existing Government Jobs pipeline. It never publishes: new records wait as `verified` or `needs_review` for an admin. No dependency is added.

## Install

1. Copy the files:

   | File | To |
   |---|---|
   | `extractIngest.cjs`, `extractIngestStore.cjs` | `server/services/govJobs/` |
   | `govExtractIngest.test.js` | `tests/api/` |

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

3. Create two different secrets with `npm run generate-secret` in utilitytools-data-extract, and set:

   | UtilityTools | utilitytools-data-extract |
   |---|---|
   | `DATA_EXTRACT_API_KEY` | `DELIVERY_API_KEY`, same value |
   | `DATA_EXTRACT_SIGNING_SECRET` | `DELIVERY_SIGNING_SECRET`, same value |
   | | `DELIVERY_URL=https://utilitytools.in/api/integrations/data-extract` |

   Without the first two, the endpoint answers 404.

4. Run `node --test tests/api/govExtractIngest.test.js`.

Two collections are created on first use: `GovExtractDeliveries` (answers already given, removed after 30 days) and `GovExtracts` (the last version received of each record). To uninstall, remove the lines from `app.js`; posts stay.

The path in `DELIVERY_URL` is part of the signature. A proxy that rewrites the path makes every request fail with `BAD_SIGNATURE`.

## What it does with a record

| Case | Result |
|---|---|
| New | `CREATED`: a post through `pipeline.ingest` with auto-publish off, or an update of the post the pipeline recognises as the same notice |
| Changed | `UPDATED`: empty fields are filled, and fields still showing the service's earlier value follow it |
| Changed, but an admin edited that field | The admin's value stays; the difference is added to the post's open `exceptions` |
| Changed, and the post is published | Nothing public changes; every difference becomes an open exception |
| Same version, or a repeated delivery | Nothing changes |
| Older version, or only a headline after details | `IGNORED` |
| Conflict, warning status or unofficial source | The post waits as `needs_review`; contradicted fields stay empty |

Contradicted and tentative values are never written.

**Known problem in UtilityTools** (found on 27 December 2026, not caused by this code): accepting a date exception in the admin panel moves the post's other dates one day earlier. The cause is in `resolveException` in `aggregate.js`. Fix it before accepting date exceptions.

## Contract

`POST` with `application/json`, at most 1 MB:

```json
{ "schemaVersion": 1, "deliveryId": "<uuid>", "revision": 1766793600000, "record": { } }
```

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

## Replacing a secret

1. Here: move the current value to `…_PREVIOUS`, set the new one, restart.
2. In utilitytools-data-extract: set the new value, restart.
3. Here: remove `…_PREVIOUS`, restart.
