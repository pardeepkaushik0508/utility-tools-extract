# Render deployment

Facts about Render were checked against its documentation on 27 December 2026. **This service has not been deployed yet.**

## A paid plan is needed

The request budget, queue and source suspensions must survive restarts. Render's free plan has no persistent disk and loses all files on every restart, deploy and sleep, so `render.yaml` asks for the **Starter** plan with a 1 GB disk. **This costs money**; check the price Render shows before you apply it.

To avoid the cost, run the Docker image on a server you already have, with a volume on `/data` (see [LOCAL_SETUP.md](LOCAL_SETUP.md)). Do not use the free plan with `STATE_FILE` on its temporary disk: every deploy would reset the 40-request limit.

A service with a disk runs as one instance and is briefly unavailable during a deploy.

## 1. Put the code on GitHub

Create an empty private repository named `utilitytools-data-extract` on GitHub (no README, licence or `.gitignore`). Then, in PowerShell or Linux:

```
git status
git add .
git status
git commit -m "Initial release"
git remote add origin https://github.com/YOUR-USER/utilitytools-data-extract.git
git push -u origin main
```

Check that the second `git status` does not list `.env`. Wait for the **CI** workflow to pass in the Actions tab.

## 2. Create an API key

```
npm run generate-secret
```

Use a different key from your local one and keep it in a password manager.

## 3a. Deploy with the Blueprint (recommended)

1. In the Render Dashboard choose **New > Blueprint**.
2. Connect GitHub and allow access to this repository only.
3. Select the repository and the `main` branch. Render reads `render.yaml`.
4. Enter the key when asked for `API_KEY`.
5. Enter `ANTHROPIC_API_KEY`, or leave it empty to run without AI.
6. Check the plan and disk price shown, then apply.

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
| Instance type | Starter, with a 1 GB disk mounted at `/var/data` |
| Health check path | `/health` |

Environment variables: `NODE_ENV=production`, `TRUST_PROXY_HOPS=1`, `STATE_FILE=/var/data/state.db`, `API_KEY=<your key>`, and optionally `ANTHROPIC_API_KEY`. Do not set `PORT`; Render provides it. The Node version comes from `.node-version`.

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

## 5. Enable a source

Read [SOURCE_REVIEW.md](SOURCE_REVIEW.md), set `ENABLE_OFFICIAL_SOURCES=true` and `PERMISSION_CONFIRMED_SOURCES` under **Environment**, and save to redeploy. Then run `npm run test:api -- --live upsc`. If you deployed with the Blueprint, change the value in `render.yaml` too, or the next Blueprint sync will turn it off again.

A source may treat Render's addresses differently from yours. If the result is `SOURCE_ACCESS_DENIED`, leave it off; do not look for a way around it.

## Logs

Open the service's **Logs** page. Lines are JSON; search by `requestId`, `errorCode` or `"operation":"fetch"`.

## Rollback

On the service's **Deploys** page, press **Rollback** next to an earlier successful deploy. Render then **switches automatic deploys off**; fix the problem and turn them on again. The disk is not rolled back, so the request history is kept.

## If a deploy fails

| Symptom | Fix |
|---|---|
| `Invalid environment configuration` | The log names the variable. Usually `API_KEY` is missing |
| `tsc: not found` | The build command lacks `--include=dev` |
| Health check fails | The path must be `/health`; do not set `PORT` or `HOST` |
| Wrong Node version | Remove any `NODE_VERSION` variable |

More in [TROUBLESHOOTING.md](TROUBLESHOOTING.md).
