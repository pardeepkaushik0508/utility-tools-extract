# utilitytools-data-extract

A small API that reads approved public government notification pages and returns clean, validated JSON. It works by itself: it looks at its sources, reads new notices and sends them, signed, to UtilityTools, which decides what is published.

- **Off by default.** No source is contacted until you enable it.
- **Never guesses.** Unclear or contradictory facts are returned as `null` with the original text kept.
- **Frugal.** At most 40 requests to each source in any 24 hours, sent only for a recorded reason. Saved pages, records and the request history are kept in PostgreSQL, or in one SQLite file, and survive restarts and redeploys.
- **Closed.** Callers choose a source id and a category, never a URL.

## Quick start

Needs Node.js 24. PostgreSQL 14 or later is needed for the tests and for any host without a persistent disk. Commands are the same in PowerShell and Linux unless shown.

```
npm ci
npm run generate-secret
```

Copy `.env.example` to `.env` (`Copy-Item .env.example .env` or `cp .env.example .env`), then paste the generated value after `API_KEY=` and set `DATABASE_URL` to an empty database (`postgresql://…`) or to a file (`sqlite:` and its full path).

```
npm run verify-config
npm run dev
```

In a second terminal:

```
npm run test:api
```

To try live extraction, set `ENABLE_OFFICIAL_SOURCES=true` in `.env`, restart, and run `npm run test:api -- --live gssc`.

## Sources

| Source | State |
|---|---|
| Goa Staff Selection Commission (`gssc`) | Implemented; its policy allows reuse with acknowledgement |
| UPSC (`upsc`) | Implemented; **confirm permission first** |
| HSSC (`hssc`) | Implemented; **needs written permission first** |
| Medical Counselling Committee (`mcc`), National Scholarship Portal (`nsp`) | Implemented; **need permission first** |
| SarkariResult.com.cm (`sarkariresult-com-cm`), SarkariResult.com (`sarkariresult-com`) | Implemented; **need permission first** |
| SSC, NTA | Registered only; no adapter |

Reasons and evidence: [docs/SOURCE_REVIEW.md](docs/SOURCE_REVIEW.md).

## Commands

| Command | Does |
|---|---|
| `npm run dev` | Development server with reload |
| `npm run build`, `npm start` | Compile to `dist/`, run it |
| `npm run verify` | Type-check, lint, all tests, build |
| `npm test`, `test:unit`, `test:integration`, `test:security`, `test:coverage` | Tests (never touch the internet; they start their own temporary PostgreSQL, and repeat what uses the database on SQLite) |
| `npm run migrate` | Create or update the tables (the server also does this at start) |
| `npm run lint`, `typecheck`, `format` | Code checks |
| `npm run generate-secret` | Print a new API key |
| `npm run verify-config` | Validate environment variables and list enabled sources |
| `npm run test:api` | Check a running server (`BASE_URL` for a remote one) |

## Documentation

- [Local setup](docs/LOCAL_SETUP.md)
- [API reference](docs/API.md)
- [Architecture](docs/ARCHITECTURE.md)
- [Security](docs/SECURITY.md)
- [Source review](docs/SOURCE_REVIEW.md)
- [Render deployment](docs/RENDER_DEPLOYMENT.md)
- [UtilityTools integration](docs/UTILITYTOOLS_INTEGRATION.md)
- [Receiver for UtilityTools](integrations/utilitytools/README.md)
- [Troubleshooting](docs/TROUBLESHOOTING.md)

Reports:

- [Phase 2 audit](docs/PHASE_2_AUDIT.md), with the before and after table
- [Request budget](docs/REQUEST_BUDGET.md)
- [Homepage-first discovery](docs/HOMEPAGE_FIRST_REPORT.md), measured before and after
- [Data coverage](docs/DATA_COVERAGE.md)
- [AI extraction](docs/AI_EXTRACTION.md)
- [PDF extraction](docs/PDF_EXTRACTION.md)
- [Performance](docs/PERFORMANCE_REPORT.md)
- [Security review](docs/SECURITY_REVIEW.md)
- [Deployment readiness](docs/DEPLOYMENT_READINESS.md)
- [Test report](docs/TEST_REPORT.md)
- [Final audit of phase 1](docs/FINAL_AUDIT.md)
