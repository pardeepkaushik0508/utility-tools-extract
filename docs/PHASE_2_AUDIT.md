# Phase 2 audit

27 December 2026, branch `phase-2`. The state before is commit `d77aa73`. This describes the first part of the work; the later part (automatic scheduling, more sources, OCR, more AI providers, SQLite as a second choice, automatic publishing) is in [TEST_REPORT.md](TEST_REPORT.md) and [DEPLOYMENT_READINESS.md](DEPLOYMENT_READINESS.md).

## What was found, and what was done

| Area | Before | Now |
|---|---|---|
| Storage | One SQLite file on a local disk | PostgreSQL with migrations; nothing is kept on the local disk |
| Budget | Rolling 40 per 24 hours, in the file | Same rule, in PostgreSQL, atomic across processes and servers |
| PDFs | Linked, not read | Text is extracted in an isolated thread, with page numbers as evidence |
| Delivery | UtilityTools had to poll | Signed delivery with a transactional queue; receiver supplied |
| Categories | 16 | 17: `government_schemes` added |
| Record status | Headline or details | Also `PARTIAL` and `EXTRACTED` |
| Monitoring | `/statistics` | Also `/budget`, `/coverage`, `/queue`, `/sync/status`, `/deliveries`, `/errors`, `/history`, `/verification/pending`, `/ready` |

Phase 1 behaviour was kept; its 206 tests still pass, adapted to asynchronous storage.

## Comparison

"Before" is the checkpoint; "After" is this version.

| Feature | Before | After | Evidence |
|---|---|---|---|
| Tests | 206 total, 206 passed, 0 failed | 262 total, 262 passed, 0 failed — PASS | [TEST_REPORT.md](TEST_REPORT.md) |
| Coverage | 95.8% lines, 85.0% branches | 95.3% lines, 83.8% branches | `npm run test:coverage` |
| Extraction speed | 10 ms per listing | 41 ms per listing; 30-page PDF 1.2 s — PASS | Without network time; [PERFORMANCE_REPORT.md](PERFORMANCE_REPORT.md) |
| Cached API response | 7 ms | 13 ms on the same computer; median 7 ms, p95 100 ms at 0.5 CPU — PASS (target 500 ms) | Same |
| Supported categories | 16 names, 8 with an adapter | 17 names, 8 with an adapter — PARTIAL | [DATA_COVERAGE.md](DATA_COVERAGE.md) |
| Working authorised sources | 0 | 0 — BLOCKED: no permission on file | [SOURCE_REVIEW.md](SOURCE_REVIEW.md) |
| Complete / incomplete records | 0 / 0 | 0 / 0 — NOT TESTED with live data | Follows from the row above |
| External requests used by this work | — | 0 | No live source was contacted |
| Persistent storage | Local file | PostgreSQL — PASS: survived kill, new container and database outage | [TEST_REPORT.md](TEST_REPORT.md) |
| Security warnings | 6 (Cheerio) | 6, unchanged — PARTIAL: assessed, no fix released | [SECURITY_REVIEW.md](SECURITY_REVIEW.md) |
| Docker build | NOT TESTED | PASS: built and run with 0.5 CPU, 512 MB, read-only | [TEST_REPORT.md](TEST_REPORT.md) |
| Render readiness | Needed a disk | PARTIAL: configuration ready, never deployed | [DEPLOYMENT_READINESS.md](DEPLOYMENT_READINESS.md) |

The budget of 40 requests does not guarantee complete data. What it allows is calculated in [DATA_COVERAGE.md](DATA_COVERAGE.md).

## Open

- Permission for every source, and with it any live result.
- Nine categories without a source.
- AI extraction against the real Anthropic API.
- Deployment to Render, CI on GitHub, and installing the receiver in UtilityTools.
