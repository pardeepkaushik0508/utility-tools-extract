# AI extraction

Optional. It fills gaps that the fixed rules leave, using text already saved. It never causes a request to a source.

## Providers

| Order | Provider | Key | Notes |
|---|---|---|---|
| 1 | Groq | `GROQ_API_KEY` | |
| 2 | Gemini | `GEMINI_API_KEY` | |
| 3 | OpenRouter | `OPENROUTER_API_KEY` | Only models that cost nothing are used |
| 4 | Anthropic | `ANTHROPIC_API_KEY` | Optional; asked only when no other could answer, at most `ANTHROPIC_DAILY_REQUESTS` times a day |

Every key is optional, and `AI_PROVIDER_ORDER` changes the order. A provider that is limited, down or invents things is skipped and paused; pauses and daily use are stored, so a restart does not forget them. A call is counted before it is made. If UtilityTools uses the same keys, both share the provider's free limit.

## How it works

1. The fixed rules read the text first. Only what they leave open goes to a model, as text and without any tools.
2. The model returns fields, each with a quote.
3. A value is used only if the quote is in the text word for word and contains the value. For PDFs the quote is looked up page by page, and the page number becomes the evidence.
4. Dates, amounts and links then go through the same parsers and domain checks as everything else.
5. Up to two providers are asked. It fills empty fields only.

The answer is stored under a hash of the text and the version of the questions, so the same text is never sent twice, whichever model answered. Documents of results, merit lists and document verification are not sent at all, because they name candidates. After repeated bad answers the text is marked as tried.

## States

| `ai.state` | Meaning |
|---|---|
| `READY` | Working |
| `NO_API_KEY` | No provider has a key; work waits in the queue |
| `OFF` | `AI_EXTRACTION=false` |

Everything else works without it. Outages delay AI work and lose nothing.

## Evidence

| Check | Result |
|---|---|
| Invented quotes and values are dropped | PASS, stand-in client |
| Instructions hidden in a page change nothing | PASS, stand-in client |
| Same text is not sent twice | PASS |
| Fallback, daily limits and pauses across restarts | PASS, stand-in servers |
| Real providers: accuracy, limits, cost | **NOT TESTED**: no key was available. Check the first results by hand |

Page text leaves this service for the providers that have a key. It is public notice text, without credentials or caller data.
