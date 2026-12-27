# UtilityTools integration

```
UtilityTools worker ── signal, every 6 hours ──▶ this service ──▶ official sources
        ▲                                              │
        └──────────── signed delivery ◀────────────────┘
   check again → merge → publish, or exception queue → Hindi article
```

- Setup, settings, publishing rules and the exact contract: [the receiver](../integrations/utilitytools/README.md).
- Endpoints of this service: [API.md](API.md).

## Who decides what

| | This service | UtilityTools |
|---|---|---|
| When to look | Its own timer, close deadlines, request limit | Sends signals; an admin can send one at any time |
| Facts | Reads and checks them, keeps the evidence | Checks again, merges with what it knows, keeps an admin's corrections |
| Publishing | Never | Always |
| Database | Its own | MongoDB; this service has no access to it |

## Guarantees

- **Nothing is lost.** A record and its delivery are stored together. If UtilityTools is away, deliveries wait and are repeated for up to ten attempts; then `POST /api/v1/deliveries/retry` sends them again.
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
