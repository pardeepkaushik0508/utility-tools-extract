# Data coverage

**Today: no category has live data**, because no source has confirmed permission. The table shows what the adapters can read once permission exists. `GET /api/v1/coverage` shows the live state.

| Category | Official source | Secondary source | State |
|---|---|---|---|
| `latest_jobs` | UPSC, HSSC | SarkariResult.com.cm | BLOCKED: permission |
| `results` | UPSC, HSSC | SarkariResult.com.cm | BLOCKED: permission |
| `answer_keys` | UPSC | SarkariResult.com.cm | BLOCKED: permission |
| `exam_notifications` | UPSC | — | BLOCKED: permission |
| `notifications` | HSSC | — | BLOCKED: permission |
| `admit_cards`, `admissions`, `syllabus` | — | SarkariResult.com.cm | BLOCKED: permission |
| `scholarships`, `government_schemes` | — | — | Not covered: no source |
| `recruitment`, `exam_dates`, `corrections`, `merit_lists`, `counselling`, `document_verification`, `job_updates` | — | — | Not covered: no source |

So 8 of 17 categories have an adapter, 5 of them from an official source.

## What 40 requests allow

38 requests a day are available for ordinary work. Refreshing every listing each 6 hours, as the cache allows:

| Enabled | Listings | Listing requests a day | Left for detail pages and PDFs |
|---|---|---|---|
| UPSC | 4 | 16 | 22 |
| UPSC and HSSC | 7 | 28 | 10 |

- An unchanged entry needs no further request, so on ordinary days this is enough for new entries.
- A first run finds more entries than that. UPSC had 21 in an earlier live test; their details and documents take one to two days.
- On a day with more new documents than requests, the rest wait. The order is close deadlines, results, admit cards, corrections, jobs, answer keys, admissions, others.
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
