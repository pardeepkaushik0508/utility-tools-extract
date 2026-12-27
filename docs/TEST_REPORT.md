# Test report

The counts below are from before homepage-first discovery; for the current ones see [HOMEPAGE_FIRST_REPORT.md](HOMEPAGE_FIRST_REPORT.md).

Run on 27 December 2026: Windows 11, Node.js 24.20.0, PostgreSQL 17 and 18, Docker.

## This service

Mocked network and stored fixtures; nothing contacts the internet.

| Tests | On PostgreSQL | Again on SQLite |
|---|---|---|
| Unit | 85 passed | — |
| Integration | 143 passed | 143 passed |
| Security | 107 passed | 107 passed |
| **All** | **335 of 335** | **250 of 250** |

The 206 tests of the first phase are among them, adapted to asynchronous storage. Coverage: 95.5% of lines, 84.8% of branches.

| Requirement | Result |
|---|---|
| Request 41 is refused; redirects, retries and failures count | PASS |
| Midnight in India, restarts and four processes at once do not break the limit | PASS, on both databases |
| Missed signals: the timer looks by itself. Repeated signals: one request per page | PASS |
| Every adapter, including a changed page layout | PASS |
| PDFs: Hindi and English, tables over several pages, many posts, scans, old fonts, damaged and oversized files | PASS |
| AI fallback, daily limits, pauses across restarts, invented quotes, hidden instructions | PASS, stand-in servers |
| Delivery: signature, repeats, outages, crash | PASS |

## UtilityTools branch

| Tests | Result |
|---|---|
| Unit | 238 of 238 |
| API, except the receiver | All pass; 3 live download tests are skipped by design |
| Receiver and signals, on a real MongoDB in memory | 19 of 19 |

## End to end, with a real source

The real UtilityTools server code and the built service ran as separate processes, connected over HTTPS with real signatures. The source was Goa SSC, whose policy allows reuse. The run was limited to 10 requests, 2 of them reserved.

| Step | PostgreSQL | SQLite |
|---|---|---|
| One signal; a second one at once | Second sends nothing | Same |
| Service killed after 3 requests | Count kept, work continued | Same |
| Requests; pages fetched twice | 8; 0 | 8; 0 |
| Deliveries accepted; failed | 78; 0 | 78; 0 |
| Secrets in the log | None | None |

The published job matches its official PDF: 32 posts, last date 5 January 2027, six fees, highest age 45. Looking at the records that waited showed two mistakes in the receiver: results with the same headline were merged, and a year guessed from a headline counted as a contradiction. Both are repaired and tested. The 77 records stored by the SQLite run were then replayed through the receiver, without new requests:

| Records | Result |
|---|---|
| 47 results, 1 job | Published by themselves |
| 3 "results" that are eligibility lists, 2 supplements to advertisements | Exception queue, with the reason |
| 13 jobs, 11 notices | Waiting for their details, which the next days' requests bring |

Only the address of the receiver was simulated: a test script led one made-up host name to the local server.

## Other checks

| Check | Result |
|---|---|
| Type-check, lint, formatting, build | PASS |
| Docker image: build, start, kill and restart with a volume | PASS |
| SQLite outside a mounted disk on Render | PASS: refuses to start |
| `render.yaml` against Render's published schema | PASS; a broken copy is rejected |
| Real AI providers | **NOT TESTED**: no key was available |
| GitHub Actions, Render, production UtilityTools | **NOT TESTED**: nothing was pushed or deployed |

## Earlier live extraction

From the first phase, before the sources that need permission were locked.

| Source | Level | Result |
|---|---|---|
| UPSC | Live verified | 21 records: 2 advertisements, 9 examinations with details, 10 results; answer keys were genuinely empty. No failures. Repeat sync: 21 unchanged, from cache |
| HSSC | Saved page only | Parsers were run on pages saved during the source review: 10 records from each of 3 listings. Not run through the service, because permission is needed |
| SarkariResult.com.cm | Saved page only | Same: 6 listings and 1 article. Not run through the service |
| SarkariResult.com | Saved page only | 27 December 2026: 6 listings (415 records) and 7 articles read from a home connection. Not run through the service, and not tried from Render |

"Live verified" means the values were read as the page showed them. It does not mean anyone checked the facts against the official PDFs.

## Defects found by live testing and fixed

- UPSC pages for examinations past the application stage have no date overview; the parser rejected them.
- One unreadable detail page marked its whole source as changed.
- HSSC test notices listed under "Results" would have filled the result link.
