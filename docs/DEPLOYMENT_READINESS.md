# Deployment readiness

**Verdict: PARTIAL.** The image and configuration are ready. Nothing was deployed, and no source may be used yet.

| Item | State | Evidence |
|---|---|---|
| Docker build | PASS | Built from a clean `npm ci` |
| Runs with 0.5 CPU, 512 MB, read-only file system | PASS | 19 of 19 `test:api` checks |
| Migration command | PASS | `node dist/migrate.js` in the image, on PostgreSQL 18; repeated and simultaneous runs are safe |
| Health and readiness | PASS | Database stopped: `/health` 200, `/ready` 503; recovered without a restart |
| Restart recovery | PASS | Killed container and new container kept budget and queue |
| Graceful shutdown | PASS | `docker stop`: 0.4 s, exit code 0 |
| Logs | PASS | JSON, no database address |
| `render.yaml` | PARTIAL | Plan names and fields occur in Render's published schema; full validation NOT TESTED |
| CI on GitHub | NOT TESTED | Nothing was pushed |
| Render deployment | NOT TESTED | Needs approval, costs money |
| Receiver in UtilityTools | PASS in a scratch copy, not installed | [integrations/utilitytools](../integrations/utilitytools/README.md) |
| Live source | BLOCKED | Permission |

## Before going live

1. Approve the monthly cost: [RENDER_DEPLOYMENT.md](RENDER_DEPLOYMENT.md).
2. Merge `phase-2`, push, and let CI pass.
3. Deploy with all sources off and run `npm run test:api`.
4. Install the receiver in UtilityTools and set the shared secrets.
5. Get permission for one source, enable it, and compare the first records with the official notices.
