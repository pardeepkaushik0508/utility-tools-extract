# Local setup

## 1. Install

Install Node.js 24 (`node -v` should print `v24…`), then in the project folder:

```
npm ci
```

## 2. Configure

PowerShell:

```powershell
Copy-Item .env.example .env
npm run generate-secret
notepad .env
```

Linux:

```bash
cp .env.example .env
npm run generate-secret
nano .env
```

Paste the generated value after `API_KEY=`. `.env` is git-ignored. Then:

```
npm run verify-config
```

It lists every invalid variable by name (never by value) and shows which sources are enabled.

## 3. Run and check

```
npm run dev
```

In another terminal, `npm run test:api` runs ten checks: health, refused credentials, each read endpoint, and refused input. It contacts no source.

Manual request, PowerShell:

```powershell
$key = ((Get-Content .env) -match '^API_KEY=')[0].Substring(8)
$headers = @{ Authorization = "Bearer $key" }
Invoke-RestMethod http://localhost:10000/api/v1/sources -Headers $headers
Invoke-RestMethod http://localhost:10000/api/v1/extract -Method Post -Headers $headers -ContentType application/json -Body '{"sourceId":"upsc","category":"results","limit":5}'
```

Linux:

```bash
KEY=$(grep '^API_KEY=' .env | cut -d= -f2)
curl -H "Authorization: Bearer $KEY" http://localhost:10000/api/v1/sources
curl -H "Authorization: Bearer $KEY" -H 'Content-Type: application/json' \
  -d '{"sourceId":"upsc","category":"results","limit":5}' http://localhost:10000/api/v1/extract
```

`/extract` answers `403 SOURCE_DISABLED` until `ENABLE_OFFICIAL_SOURCES=true` and `PERMISSION_CONFIRMED_SOURCES=upsc` are set and the server restarted.

## 4. Test and build

```
npm run verify
npm start
```

`npm start` runs the compiled build. Tests use synthetic fixtures and a mocked network; they need no key and contact nobody.

## 5. Docker (optional)

```
docker build -t utilitytools-data-extract .
docker run --rm -p 10000:10000 --env-file .env -e STATE_FILE=/data/state.db -v extract-state:/data --read-only --cap-drop ALL --security-opt no-new-privileges utilitytools-data-extract
```

## Environment variables

Every variable, its default and its purpose is in [.env.example](../.env.example). Only `API_KEY` is required. Out-of-range values stop the service from starting.
