# PDF extraction

Official notices from UPSC and HSSC are downloaded once, reduced to text, and the file is discarded. Only the text is kept.

## What is read

Labelled lines and simple tables: dates, total and post-wise vacancies, age limits, fees, qualification, selection process, salary, pay level, location, advertisement number and the application link. Facts in running text are left to [AI extraction](AI_EXTRACTION.md) or a person.

- Each value has evidence with its page: `…/Advt-16.pdf#page=2`.
- A value that contradicts the listing or another page becomes a conflict, and the record `NEEDS_REVIEW`.
- A table is used only when every column heading is a known one, so a wrapped heading cannot shift numbers.

## Limits

| Risk | Protection |
|---|---|
| Wrong file | Content type and `%PDF-` signature |
| Size | `MAX_PDF_BYTES`, 10 MB, also after decompression |
| Pages | `MAX_PDF_PAGES`, 60; a longer document gets a `PDF_TRUNCATED` warning |
| Time, memory | `PDF_TIMEOUT_MS` 20 s, `PDF_MEMORY_MB` 160 MB; the parser's thread is ended |
| Hostile content | Separate thread without the service's environment; nothing is rendered, scripts and attachments are not used |
| Address | Exact host and path pattern of the source |

The thread shares the process: it is a limit on resources and secrets, not a full sandbox.

## When a document cannot be read

`extraction.pdf` becomes `UNREADABLE`, the record `NEEDS_REVIEW`, and the warning names the reason: `NO_TEXT` (scanned), `ENCRYPTED`, `DAMAGED` or `LIMIT_EXCEEDED`. No value is invented.

**Not supported:** scanned documents (no OCR), complex tables, and old Hindi fonts that do not use Unicode.

## Evidence

Tested on generated documents, in `tests/integration/pdf.test.ts`: facts with page numbers, one download, conflicts, scanned, encrypted and damaged files, page, size, time and memory limits, a denied document. Real notices: **NOT TESTED**. Expect lower yield on them than on generated ones.
