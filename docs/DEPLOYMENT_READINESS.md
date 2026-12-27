# Deployment readiness

**Verdict: ready to deploy, not deployed.** The complete flow was run on one computer with one real source. Render, GitHub and the UtilityTools production site were not touched.

| Item | State | Evidence |
|---|---|---|
| End to end, on PostgreSQL and on SQLite | PASS | [TEST_REPORT.md](TEST_REPORT.md): signal → live source → signed delivery → published posts, with a killed process in between |
| Docker build | PASS | Built from a clean `npm ci`, 476 MB |
| 0.5 CPU, 512 MB | PASS | 111 MB in normal work; 250 MB while recognising a scan |
| Budget after a kill | PASS | Same count before and after, no page fetched twice |
| Migration | PASS | Repeated and simultaneous runs are safe |
| `render.yaml` | PASS | Valid against Render's published schema |
| Receiver in UtilityTools | PASS in tests | Branch `feature/data-extract-integration`, not merged |
| AI with real keys | NOT TESTED | No key was available |
| CI on GitHub, Render | NOT TESTED | Nothing was pushed or deployed |

## Before going live

1. Merge `production-completion` here and `feature/data-extract-integration` in UtilityTools. Push, and let CI pass.
2. Approve the monthly cost: [RENDER_DEPLOYMENT.md](RENDER_DEPLOYMENT.md).
3. Set the secrets on both sides: [the receiver](../integrations/utilitytools/README.md). Deploy UtilityTools first.
4. In UtilityTools, leave auto-publish off for the first day and compare the waiting records with the official notices. Then switch it on.
5. Ask for permission for the other sources; most categories depend on it: [DATA_COVERAGE.md](DATA_COVERAGE.md).
