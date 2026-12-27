# Data coverage

`GET /api/v1/coverage` shows the live state. 16 of 17 categories have an adapter; 10 can be used today, all of them from one authority, Goa SSC. That is real data, but **not national coverage**: the large sources need their owners' permission.

| Category | Usable now | After permission | State |
|---|---|---|---|
| `latest_jobs`, `results` | Goa SSC | UPSC, HSSC, SarkariResult.com.cm, SarkariResult.com | Working |
| `notifications` | Goa SSC | HSSC, SarkariResult.com | Working |
| `syllabus` | Goa SSC | SarkariResult.com.cm, SarkariResult.com | Working |
| `recruitment` | Goa SSC | SarkariResult.com | Working |
| `exam_dates`, `corrections`, `merit_lists`, `document_verification`, `job_updates` | Goa SSC | — | Working |
| `answer_keys` | — | UPSC, SarkariResult.com.cm, SarkariResult.com | BLOCKED: permission |
| `exam_notifications` | — | UPSC | BLOCKED: permission |
| `admit_cards`, `admissions` | — | SarkariResult.com.cm, SarkariResult.com | BLOCKED: permission |
| `counselling` | — | MCC | BLOCKED: permission |
| `scholarships` | — | NSP | BLOCKED: permission |
| `government_schemes` | — | — | Not covered: no usable source |

## What 40 requests allow

38 requests a day are available for ordinary work. Refreshing every listing each 6 hours, as the cache allows:

| Enabled | Listings | Listing requests a day | Left for detail pages and PDFs |
|---|---|---|---|
| UPSC | 4 | 16 | 22 |
| UPSC and HSSC | 7 | 28 | 10 |
| SarkariResult.com | 1 page | 4 | 34 |

- An unchanged entry needs no further request, so on ordinary days this is enough for new entries.
- A first run finds more entries than that. UPSC had 21 in an earlier live test; their details and documents take one to two days.
- On a day with more new documents than requests, the rest wait. The order is close deadlines, results and admit cards, jobs, corrections, answer keys, admissions, others.
- Redirects and retries lower these numbers.

How many notices exist at a source is unknown to this service, so it reports counts, not a percentage of all notices.

## When a record is complete

Complete means the essentials for its category are present without a conflict, for example a deadline and an official document for a recruitment.

| Status | Meaning |
|---|---|
| `DISCOVERED` | Headline only |
| `PARTIAL` | Some details read, essentials missing |
| `EXTRACTED` | Essentials read from an unofficial source; needs an official document |
| `PENDING_VERIFICATION` | Essentials read from an official source, nothing doubtful |
| `NEEDS_REVIEW` | Conflict, doubtful value, unreadable document, or a value found by AI |
| `EXPIRED` | Deadline passed |

A value that is not published stays `null` and is listed in `extraction.missingFields`.
