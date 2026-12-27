# PDF extraction

Official notices are downloaded once, reduced to text, and the file is discarded. The text is kept and reused, so an unchanged document is never fetched or recognised again.

## What is read

Dates, fees, age limits, qualification, total, post-wise and category-wise vacancies, salary and pay level, selection process, advertisement number and the application link, in English and Hindi, also with Hindi digits.

- Tables may continue over several pages, and an advertisement may describe many posts.
- Each value has evidence with its page: `…/Advt-16.pdf#page=2`.
- A value that contradicts the listing or another page becomes a conflict. Vacancies that do not add up to the stated total do too.
- A table that could be read only in part is marked `TABLE_INCOMPLETE`.

**Scans and old Hindi fonts** (Kruti Dev and similar) are recognised from the picture of the page, by Tesseract inside the service, for at most `OCR_MAX_PAGES` pages. Recognition can misread a digit, so these records always become `NEEDS_REVIEW`.

## Limits

| Risk | Protection |
|---|---|
| Wrong file | Content type and `%PDF-` signature |
| Size | `MAX_PDF_BYTES`, 10 MB, also after decompression |
| Pages | `MAX_PDF_PAGES`, 60; a longer document gets a `PDF_TRUNCATED` warning |
| Time, memory | `PDF_TIMEOUT_MS` 20 s, `PDF_MEMORY_MB` 160 MB; the parser's thread is ended |
| Hostile content | Separate thread without the service's environment; scripts and attachments are not used |
| Address | Exact host and path pattern of the source |
| Recognition | `OCR_MAX_PAGES` 10, `OCR_TIMEOUT_MS` 240 s |

The thread shares the process: it is a limit on resources and secrets, not a full sandbox.

## When a document cannot be read

`extraction.pdf` becomes `UNREADABLE`, the record `NEEDS_REVIEW`, and the warning names the reason: `NO_TEXT`, `ENCRYPTED`, `DAMAGED` or `LIMIT_EXCEEDED`. No value is invented.

## Evidence

| Document | Result |
|---|---|
| Goa SSC, Advt. 6 of 2026 (real) | 2 posts, 32 vacancies, dates, fees, age, pay levels, qualification: all as printed |
| Goa SSC, Advt. 5 of 2026 (real) | 26 posts, 676 vacancies, fees, highest age 45: all as printed |
| Scanned Hindi page (made for the test) | Recognised; waits for review |
| 4 scanned pages, 0.5 CPU | 27 s, at most 250 MB |
| Encrypted, damaged, too long, too large, too slow | Refused with the reason |

Only one authority's documents could be used, because the other sources need permission. Expect new layouts to need new rules; what is not understood stays empty.
