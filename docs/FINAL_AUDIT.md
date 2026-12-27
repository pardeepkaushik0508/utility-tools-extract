# Final audit of phase 1

**Superseded by [PHASE_2_AUDIT.md](PHASE_2_AUDIT.md).** Kept as a record; statements about SQLite, PDFs, Docker and missing request signing are no longer true.

27 December 2026. Evidence is in [TEST_REPORT.md](TEST_REPORT.md).

## Phases

- [x] 1–3 Workspace audit, architecture, initialization
- [x] 4–6 Security foundation, source registry, source research
- [x] 7–9 Extraction, normalization, API
- [x] 10–12 Authentication, caching, automated tests
- [x] 13–14 Local execution, security review
- [x] 15–16 Render preparation, integration documents
- [ ] 17 Final verification: complete except Docker, CI and Render, which could not be run here

## Update: request scheduling and AI extraction

Added a persistent 40-request rolling budget, job queue, saved pages and records, signals, deadline checks and AI extraction. Tests are in [TEST_REPORT.md](TEST_REPORT.md), the design in [ARCHITECTURE.md](ARCHITECTURE.md). UPSC now needs confirmed permission. Where the text below differs, this section applies.

## Security review

| Checked | Finding |
|---|---|
| Hardcoded or exposed credentials | PASS: none in the repository; `.env` ignored; logs checked |
| Authentication on every endpoint except `/health` | PASS: tested on each, including unknown paths |
| SSRF, redirects, DNS rebinding | PASS: tested, including a real client refused at connection |
| Timeouts, response size, concurrency, queues | PASS |
| Rate limiting and failed-login throttling | PASS, per process |
| Untrusted HTML | PASS, with depth and size limits |
| Dependencies | PARTIAL: 6 packages flagged under cheerio, no fixed release exists; assessed as unreachable in [SECURITY.md](SECURITY.md) |
| Docker | NOT TESTED: non-root user, multi-stage, no secrets by design; never built |
| Environment validation | PASS |
| Memory growth | PASS by design (all stores bounded); 84 MB after a live sync; no long-duration test |

## Requirements met differently or not at all

| Requirement | What was done |
|---|---|
| `authorization.ts`, controllers, several small files | Not created: there is one trusted caller, and routes are thin |
| Request signing | Not implemented; it was optional. TLS and a bearer key are used |
| Separate experience, degree, subject and percentage fields | Not split. The published requirement text is in `qualification` |
| Application instructions | Not extracted, to avoid copying editorial text |
| `description`, `recruitmentName` | Always `null`: no source states them as facts |
| `VERIFIED`, `REJECTED` | Never set here; verification belongs to a person in UtilityTools |
| Eight of the sixteen categories | Valid identifiers without a source: `recruitment`, `exam_dates`, `corrections`, `merit_lists`, `counselling`, `document_verification`, `job_updates`, `scholarships` |
| UPSC PDFs | Linked, not read. Vacancies, fees and eligibility for UPSC are inside them and so are missing |

## Remaining risks

- Any site can change its layout; the affected source then reports `PARSER_CHANGED` until its adapter is updated.
- Enabling a source states that you hold permission. That is your decision.
- The request history lives in `STATE_FILE`. If that file is lost, the budget starts empty.
- AI extraction has not been run against the real API, and reads detail pages only: not PDFs, not vacancy tables.
- UPSC's website policies page exists but its reuse terms have not been read.
- The first detailed run can be `partial`; the queue completes it.
