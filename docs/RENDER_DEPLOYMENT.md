# Render deployment

Facts about Render were checked against its documentation on 27 December 2026. **This service has not been deployed yet.**

## Choose the storage

The request budget must survive restarts and deploys. Render's free web service sleeps and keeps no files, and its free database is deleted after 30 days, so both options **cost money**. Check the price Render shows before you apply.

On a sleeping instance the timers stop: jobs that are due stay queued, with the budget unused. UtilityTools wakes it in its active hours, but only when `DATA_EXTRACT_URL` and `DATA_EXTRACT_SERVICE_KEY` are set there. `uptimeSeconds` of a few seconds in `GET /api/v1/statistics` means that your own request woke it.

| | PostgreSQL (what `render.yaml` sets up) | SQLite |
|---|---|---|
| Needs | The `0.5c-512mb` web service and a `0.1c-256mb` database | The web service and a 1 GB disk |
| Instances | Any number | One |
| Deploys | Without interruption | Short interruption |
| `DATABASE_URL` | Filled in by Render | `sqlite:/var/data/extract.db` |

For SQLite, mount the disk at `/var/data` and remove two parts of `render.yaml`: `databases`, and `preDeployCommand` (it cannot see the disk; the server creates the tables itself). Without a mounted disk the service refuses to start, because every deploy would reset the budget.

It also runs on a server you already have, with Docker and a volume: see [LOCAL_SETUP.md](LOCAL_SETUP.md).

## 1. Put the code on GitHub

Create an empty private repository named `utilitytools-data-extract` on GitHub (no README, licence or `.gitignore`), merge the finished branch into `main`, then:

```
git status
git remote add origin https://github.com/YOUR-USER/utilitytools-data-extract.git
git push -u origin main
```

Check that `git status` does not list `.env`. Wait for the **CI** workflow to pass in the Actions tab.

## 2. Create the secrets

Run `npm run generate-secret` three times, for `API_KEY`, `DELIVERY_API_KEY` and `DELIVERY_SIGNING_SECRET`. They must differ from each other and from your local ones. Keep them in a password manager.

## 3a. Deploy with the Blueprint (recommended)

1. In the Render Dashboard choose **New > Blueprint**.
2. Connect GitHub and allow access to this repository only.
3. Select the repository and the `main` branch. Render reads `render.yaml`.
4. Enter the key when asked for `API_KEY`.
5. Enter the keys of the AI providers you use. All may stay empty; `ANTHROPIC_API_KEY` is never needed.
6. Enter `DELIVERY_URL`, `DELIVERY_API_KEY` and `DELIVERY_SIGNING_SECRET`, or leave all three empty and add them once the receiver is live in UtilityTools.
7. Check the prices shown, then apply.

New commits deploy only after CI passes (`autoDeployTrigger: checksPass`).

## 3b. Or deploy manually

**New > Web Service**, connect the repository, then:

| Setting | Value |
|---|---|
| Name | `utilitytools-data-extract` |
| Branch | `main` |
| Runtime | Node |
| Build command | `npm ci --include=dev && npm run build && npm prune --omit=dev` |
| Start command | `node dist/server.js` |
| Pre-deploy command | `node dist/migrate.js` (PostgreSQL only) |
| Instance type | 0.5 CPU, 512 MB |
| Health check path | `/health` |

Environment variables: `NODE_ENV=production`, `TRUST_PROXY_HOPS=1`, `DATABASE_URL`, `API_KEY`, `ENABLE_OFFICIAL_SOURCES=true`, and the optional ones above. For PostgreSQL use the **internal** address of a database in the same region. Do not set `PORT`; Render provides it. The Node version comes from `.node-version`.

## 4. Verify

PowerShell:

```powershell
$env:BASE_URL = 'https://YOUR-SERVICE.onrender.com'
$env:API_KEY = 'YOUR-RENDER-KEY'
npm run test:api
```

Linux:

```bash
BASE_URL=https://YOUR-SERVICE.onrender.com API_KEY=YOUR-RENDER-KEY npm run test:api
```

These override `.env`. 

## 5. Sources

`render.yaml` switches official sources on. Only the one without a restriction, `gssc`, is then contacted, within the first minutes. To start without any, set `ENABLE_OFFICIAL_SOURCES=false` in `render.yaml` first.

For another source, get permission ([SOURCE_REVIEW.md](SOURCE_REVIEW.md)) and add its id to `PERMISSION_CONFIRMED_SOURCES`, in `render.yaml` if you used the Blueprint.

A source may treat Render's addresses differently from yours. If the result is `SOURCE_ACCESS_DENIED`, leave it off; do not look for a way around it.

## Logs

Open the service's **Logs** page. Lines are JSON; search by `requestId`, `errorCode` or `"operation":"fetch"`.

## Rollback

On the service's **Deploys** page, press **Rollback** next to an earlier successful deploy. Render then **switches automatic deploys off**; fix the problem and turn them on again. The database is not rolled back, so the request history is kept.

## If a deploy fails

| Symptom | Fix |
|---|---|
| `Invalid environment configuration` | The log names the variable. Usually `API_KEY` is missing |
| `tsc: not found` | The build command lacks `--include=dev` |
| Health check fails | The path must be `/health`; do not set `PORT` or `HOST` |
| `is not on a persistent disk` | `DATABASE_URL` names a file outside a mounted disk |
| Wrong Node version | Remove any `NODE_VERSION` variable |

More in [TROUBLESHOOTING.md](TROUBLESHOOTING.md).
