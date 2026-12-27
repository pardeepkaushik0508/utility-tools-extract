# Security review

27 December 2026, for the Phase 2 changes. How each protection works is in [SECURITY.md](SECURITY.md).

| Checked | Result |
|---|---|
| Every endpoint except `/health` and `/ready` needs the key | PASS |
| Outbound requests only to approved hosts and paths; private addresses refused | PASS |
| Delivery only to a configured `https://` host name, private addresses refused, redirects not followed | PASS. The address check on a real private DNS answer is tested for the shared lookup, not through delivery |
| Signature covers time, delivery id, path and body | PASS: changed body, path, key and secret are refused |
| Replay | PASS: refused after 300 s; within it, answered without a second effect |
| Duplicate delivery | PASS, also after a lost answer and a crash |
| Secret rotation | PASS: old and new accepted together, old refused afterwards |
| Strict schema at the receiver | PASS: unknown fields, objects in place of text, `javascript:` links, `VERIFIED` status |
| Secrets in logs | PASS: delivery secrets and the database address not found |
| SQL injection | PASS by inspection: values are always parameters |
| PDF limits | PASS: type, signature, size, pages, time, memory |
| Prompt injection | PASS with a stand-in client |
| Container | PASS: non-root, read-only file system, no capabilities |
| Dependencies | PARTIAL: six warnings, below |

To check that the tests can fail, ten protections were broken one at a time in a scratch copy: signature, timestamp, repeated delivery, acknowledged id, retry pause, superseding, PDF signature, PDF time limit, vacancy conflict, migration lock. Every change made at least one test fail.

UtilityTools' database is not reachable from this service and needs no access from it.

## The six Cheerio warnings

`npm audit --omit=dev`: 5 high, 1 moderate, in `cheerio`, `cheerio-select`, `css-select`, `css-what`, `domutils` and `htmlparser2`. Two packages cause them; the other four only depend on those two. `cheerio` 1.2.0 is the newest release, and npm's only "fix" installs 0.22, which is years older. Do not run `npm audit fix --force`.

| Cause | npm severity | Production impact here |
|---|---|---|
| `domutils`: deep or wide documents exhaust stack or CPU | High | Low. Reachable only through a page of an approved source, and depth (200) and nodes (100,000) are checked before any selector runs |
| `domutils`: `getFeed()` | High | None: not called |
| `css-what`: hostile selectors | Moderate | None: selectors are constants |

None exposes data or runs code. The remaining risk is an approved site wasting CPU within those limits. Check monthly for a new `cheerio`.

## Dependencies

Added: `pg` (PostgreSQL) and `unpdf` (PDF text, no native code). For tests: `pdf-lib`, `@types/pg`. None was unused.

## Remaining risks

- A stolen API key works until it is replaced.
- The PDF parser shares the process with the service, in its own thread.
- An official site that is compromised can publish false facts that pass every check. A person has to verify.
