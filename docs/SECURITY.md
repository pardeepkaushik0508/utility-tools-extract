# Security

No service is completely secure. This describes what is in place, what is not, and the risks that remain.

## Authentication

- One bearer key: 32 random bytes from `npm run generate-secret`. Startup fails if it is missing, short or not random-looking.
- Compared as SHA-256 digests in constant time.
- Valid keys are checked before failed attempts are throttled, so an attacker behind the same proxy cannot lock UtilityTools out.
- There is no request signing. A stolen key works until it is rotated; TLS and secrecy of the key are the protection.

**Rotation without downtime**

1. Generate a new key.
2. On Render, set `API_KEY_PREVIOUS` to the old key and `API_KEY` to the new one; deploy.
3. Update UtilityTools to the new key.
4. Remove `API_KEY_PREVIOUS`; deploy.

If a key has leaked, skip step 2's overlap: replace `API_KEY` at once.

## Outbound requests (SSRF)

- Callers cannot supply URLs, headers, cookies or proxies.
- Every URL, including redirects and discovered detail links, must match the source's exact host and path patterns, over HTTPS on the default port, with no credentials or query string.
- DNS answers are validated inside the socket lookup, and the socket connects to those same addresses, so there is no second lookup to rebind. One non-public address rejects the whole answer. IPv6 is limited to global unicast.
- Redirects are followed manually, at most `MAX_REDIRECTS`. TLS verification is never disabled.

## Untrusted content

- Only HTML and XML types are accepted; binary data is refused; PDFs are linked, never downloaded.
- Size is limited before and after decompression.
- Markup depth (200) and node count (100,000) are checked before any selector runs.
- Scripts are never executed. Output is plain text with control and direction-override characters removed.
- Every record must pass a strict schema before it leaves.
- Consumers must still escape text when rendering it and treat it as data, never as instructions.

## AI

- Page text is sent to the Anthropic API when `AI_EXTRACTION` is on and a key is set. It is public notification text; no credentials or caller data are included. The default model requires Anthropic's 30-day data retention.
- The text is passed as untrusted data. The model has no tools, its answer must match a schema, and no request is ever made because of it: links it names are only stored, and only on government domains.
- The API address is fixed in code, and the key is scrubbed from logs.

## Limits

At most 40 external requests in a rolling 24 hours, one at a time, enforced in the store before anything is sent. The service will not start with a higher limit.

Rate limit per window, body size (128 KB), request/header timeouts, 100 connections, bounded queues, an operation deadline, a circuit breaker per source, and bounded caches that are cleared at `MEMORY_SOFT_LIMIT_MB`.

## Logs and secrets

Logs are JSON with method, path, status, duration, source and error code. Query strings, headers and bodies are not logged. Configured keys and bearer tokens are scrubbed from error text. Clients see only a generic message for internal errors. No secret is in the repository, `render.yaml` or the Docker image.

## Accepted dependency advisories

`npm audit` reports **6 packages (5 high, 1 moderate)**, all under `cheerio` 1.2.0, the newest release. They come from advisories in `domutils` and `css-what`. No cheerio release uses the fixed versions, and forcing them breaks it (tested: selectors stop working). `npm audit fix --force` would install cheerio 0.22 from years ago; do not run it.

| Advisory | Why it is not reachable here |
|---|---|
| `domutils`: stack overflow or slow processing on deep or wide documents | Depth and node count are limited first. Without the limit, 5,000 nested tags did crash the text helper; real pages reach depth 23 |
| `domutils`: `getFeed()` | Never called |
| `css-what`: hostile selectors | All selectors are constants in this code |

`parse5` is pinned to a fixed version through `overrides`. CI prints the audit without failing on it. **Check for a new cheerio release monthly** and remove this section when one fixes it.

## Remaining risks

- API rate limits are per process and reset on restart. The request budget and source health do not, unless `STATE_FILE` is lost.
- `TRUST_PROXY_HOPS=1` assumes one proxy hop on Render. If that is wrong, failed logins are grouped by the wrong address. Successful logins are unaffected.
- An official site that is itself compromised could publish false facts that pass every check. Human review before publishing remains necessary.
- Render's outbound addresses are shared; a source may block them because of other tenants.
