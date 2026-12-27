# AI extraction

Optional. It fills gaps that the fixed rules leave, using text already saved. It never causes a request to a source.

## How it works

1. The text of a saved detail page or PDF goes to the Claude API (`AI_MODEL`, default `claude-opus-5-6`). The model has no tools.
2. It returns fields, each with a quote.
3. A value is used only if the quote is in the text word for word and contains the value. For PDFs the quote is looked up page by page, and the page number becomes the evidence.
4. Dates, amounts and links then go through the same parsers and domain checks as everything else.
5. It fills empty fields only. The record becomes `NEEDS_REVIEW` with an `AI_EXTRACTED` warning per field.

The answer is stored under a hash of the text, so the same text is never sent twice. After repeated bad answers the text is marked as tried.

## States

| `ai.state` | Meaning |
|---|---|
| `READY` | Working |
| `NO_API_KEY` | Work waits in the queue |
| `OFF` | `AI_EXTRACTION=false` |

Everything else works without it. Outages of the Claude API delay AI work by an hour and lose nothing.

## Evidence

| Check | Result |
|---|---|
| Invented quotes and values are dropped | PASS, stand-in client |
| Instructions hidden in a page change nothing | PASS, stand-in client |
| Same text is not sent twice | PASS |
| Real Claude API, real accuracy, real cost | **NOT TESTED**: no key was available |

Page text leaves this service for Anthropic. It is public notice text, without credentials or caller data.
