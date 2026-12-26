# Test report

Run on 27 December 2026: Windows 11, Node.js 24.20.0.

## Automated tests (mocked network, synthetic fixtures)

| Test | Total | Passed | Failed | Skipped |
|---|---|---|---|---|
| Unit | 49 | 49 | 0 | 0 |
| Integration | 57 | 57 | 0 | 0 |
| Security | 100 | 100 | 0 | 0 |
| **All** | **206** | **206** | **0** | **0** |

Coverage: 95.80% of lines, 84.96% of branches.

### Request budget and scheduling

| Requirement | Test |
|---|---|
| Request 41 is refused | PASS: 40 reach the mocked source, the next does not |
| Restart and midnight do not reset the count | PASS; also checked on the built server, killed and restarted with 40 requests recorded |
| Several workers share the limit | PASS: four processes on one file were granted exactly 40 together |
| Redirects, retries and failures count | PASS |
| Duplicate fetching prevented; saved data needs no request | PASS, also after a restart |
| 403 suspends the source, also after a restart | PASS |
| 429 honours `Retry-After` | PASS, including a two-day pause |
| Queued work survives restarts and low priorities are not starved | PASS |
| Nothing is fabricated | PASS: AI facts without a matching quote on the page are dropped |

Six protections were broken one at a time in scratch copies (budget check, quote check, duplicate check, priority aging, long `Retry-After`, stop after 403). Each change made at least one test fail.

### Measured effect

One simulated day of half-hourly `/sync` calls with details, UPSC fixtures, mocked network, no failures:

| | Before | Now |
|---|---|---|
| External requests | 336 | 19 |
| Median response | 33 ms | 17 ms |

Response times leave out real network time and the deliberate gaps between requests. Real sources list more items, so the first day will use more requests, up to the limit of 40.

To check that the tests can fail, four protections were broken one at a time in a scratch copy (host check, DNS check, markup depth limit, stop after 403). Each change made at least one test fail.

## Other checks

| Check | Result |
|---|---|
| Type-check, lint, formatting | PASS |
| Production build and start; `npm run test:api` | PASS, 10 of 10 checks |
| Development server start | PASS |
| Start without `API_KEY` | PASS: exits with code 1 and names the variable |
| Render build command in a clean copy | PASS: no development packages remain |
| `render.yaml` against Render's published schema | PASS |
| Shutdown on `SIGTERM` | PARTIAL: handler ran and exited 0 when the event was emitted in-process; Windows cannot send the real signal |
| API key in server logs | PASS: not found |
| Client code in the integration guide | PASS: type-checked and run against the local server |
| Docker image | **NOT TESTED**: the Docker engine was not running. CI builds the image |
| GitHub Actions | **NOT TESTED**: only parsed; nothing has been pushed |
| Render deployment | **NOT TESTED**: not authorised |

| AI extraction against the real Anthropic API | **NOT TESTED**: no key was available. Tests use a stand-in client |
| Docker image and Render disk settings after this change | **NOT TESTED** |

## Live extraction (low volume, real sites)

These results are from before request scheduling was added. No source was contacted while building it.

| Source | Level | Result |
|---|---|---|
| UPSC | Live verified | 21 records: 2 advertisements, 9 examinations with details, 10 results; answer keys were genuinely empty. No failures. Repeat sync: 21 unchanged, from cache |
| HSSC | Saved page only | Parsers were run on pages saved during the source review: 10 records from each of 3 listings. Not run through the service, because permission is needed |
| SarkariResult.com.cm | Saved page only | Same: 6 listings and 1 article. Not run through the service |
| SSC, NTA | Not implemented | — |
| SarkariResult.com | Blocked | Not contacted |

"Live verified" means the values were read as the page showed them. It does not mean anyone checked the facts against the official PDFs.

## Defects found by live testing and fixed

- UPSC pages for examinations past the application stage have no date overview; the parser rejected them.
- One unreadable detail page marked its whole source as changed.
- HSSC test notices listed under "Results" would have filled the result link.
