# UtilityTools integration

```
UtilityTools worker ── signal, every 6 hours ──▶ this service ──▶ official sources
        ▲                                              │
        └──────────── signed delivery ◀────────────────┘
   check again → merge → publish, or exception queue → Hindi article
```

- Setup, settings, publishing rules and the exact contract: [the receiver](../integrations/utilitytools/README.md).
- Endpoints of this service: [API.md](API.md).

## Configuration

Create two different secrets with `npm run generate-secret`. Both applications need the same values:

| Here | Value | In UtilityTools |
|---|---|---|
| `DELIVERY_URL` | `https://utilitytools.in/api/integrations/data-extract`, exactly: no port, query or last slash | – |
| `DELIVERY_API_KEY` | First secret, at least 32 characters | `DATA_EXTRACT_API_KEY` |
| `DELIVERY_SIGNING_SECRET` | Second secret, at least 32 characters | `DATA_EXTRACT_SIGNING_SECRET` |
| `API_KEY` | Already set | `DATA_EXTRACT_SERVICE_KEY`, for signals and to wake a sleeping instance (needed on a host that lets it sleep) |
| – | – | `DATA_EXTRACT_URL`: the `https://` address of this service, for the same |
| `CACHE_MAX_ENTRIES` | `600` | – |

- The three `DELIVERY_*` values belong together: with only some of them the service does not start. `API_KEY` and both secrets must all differ.
- Set UtilityTools first. Until it has both secrets it answers 404, and deliveries here wait.
- `CACHE_MAX_ENTRIES=600` is the default, enough for two sources. Set it where an older `.env` says less.

## Who decides what

| | This service | UtilityTools |
|---|---|---|
| When to look | Its own timer, close deadlines, request limit | Sends signals; an admin can send one at any time |
| Facts | Reads and checks them, keeps the evidence | Checks again, merges with what it knows, keeps an admin's corrections |
| Publishing | Never | Always |
| Database | Its own | MongoDB; this service has no access to it |

## Guarantees

- **Nothing is lost.** A record and its delivery are stored together. If UtilityTools is away, deliveries wait and are repeated for up to ten attempts; then `POST /api/v1/deliveries/retry` sends them again.
- **Nothing is downloaded twice.** Before a download this service asks which pages UtilityTools has read. An unofficial copy of such a page creates no second post.
- **Nothing is applied twice.** Deliveries carry an id and a revision. Repeated, late and out-of-order ones change nothing.
- **Nobody else can deliver.** Each delivery needs the key and a signature over time, id, path and content.
- **The browser is not involved.** All keys stay on the two servers.

## Watching it

| Question | Where |
|---|---|
| Was a signal sent? | `GET /api/admin/gov-jobs/data-extract` in UtilityTools |
| How many requests are left today? | `GET /api/v1/budget` |
| Does a source work? | `GET /api/v1/sources`: `health` |
| Is a delivery stuck? | `GET /api/v1/deliveries`: `pending`, `problems` |
| What waits for a person? | The exception queue in the UtilityTools admin panel |

## Going live, and back

1. Deploy UtilityTools with the secrets, automation on, auto-publish off.
2. Deploy this service with the delivery settings.
3. Compare the first waiting records with their official notices. Then switch auto-publish on.

To stop: switch auto-publish or the single source off in the admin panel; or remove `DATA_EXTRACT_API_KEY` and restart, after which deliveries wait here. Published posts stay.

## Receiver version

UtilityTools answers with an `X-Extract-Receiver` header. When its number rises, this service sends every job-news record it has read in detail once more, from its own database and without a request at a source. So the two can be deployed in any order.
