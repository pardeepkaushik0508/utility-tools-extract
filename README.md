# utilitytools-data-extract

A small API that reads approved public government notification pages and returns clean, validated JSON. UtilityTools calls it from its server; this service publishes nothing.

- **Off by default.** No source is contacted until you enable it.
- **Never guesses.** Unclear or contradictory facts are returned as `null` with the original text kept.
- **Frugal.** At most 40 external requests in any 24 hours, sent only for a recorded reason. Saved pages, records and the request history survive restarts.
- **Closed.** Callers choose a source id and a category, never a URL.

## Quick start

Needs Node.js 24. Commands are the same in PowerShell and Linux unless shown.

```
npm ci
npm run generate-secret
```

Copy `.env.example` to `.env` (`Copy-Item .env.example .env` or `cp .env.example .env`), then paste the generated value after `API_KEY=`.

```
npm run verify-config
npm run dev
```

In a second terminal:

```
npm run test:api
```

To try live extraction, set `ENABLE_OFFICIAL_SOURCES=true` and `PERMISSION_CONFIRMED_SOURCES=upsc` in `.env` once you hold permission, restart, and run `npm run test:api -- --live upsc`.

## Sources

| Source | State |
|---|---|
| UPSC (`upsc`) | Implemented; **confirm permission first** |
| HSSC (`hssc`) | Implemented; **needs written permission first** |
| SarkariResult.com.cm (`sarkariresult-com-cm`) | Implemented; **needs permission first** |
| SSC, NTA | Registered only; no adapter |
| SarkariResult.com | Blocked: it refused access |

Reasons and evidence: [docs/SOURCE_REVIEW.md](docs/SOURCE_REVIEW.md).

## Commands

| Command | Does |
|---|---|
| `npm run dev` | Development server with reload |
| `npm run build`, `npm start` | Compile to `dist/`, run it |
| `npm run verify` | Type-check, lint, all tests, build |
| `npm test`, `test:unit`, `test:integration`, `test:security`, `test:coverage` | Tests (never touch the network) |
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
- [Troubleshooting](docs/TROUBLESHOOTING.md)
- [Test report](docs/TEST_REPORT.md)
- [Final audit](docs/FINAL_AUDIT.md)
- [Prompt for integrating the main application](CLAUDE_UTILITYTOOLS_INTEGRATION_PROMPT.md)
