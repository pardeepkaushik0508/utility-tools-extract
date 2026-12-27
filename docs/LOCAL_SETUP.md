# Local setup

## 1. Install

Install Node.js 24 (`node -v` should print `v24…`), then in the project folder:

```
npm ci
```

Install PostgreSQL 14 or later and create an empty database, for example with `createdb -U postgres data_extract`. To only run the service, a SQLite file does as well.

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

Paste the generated value after `API_KEY=` and set `DATABASE_URL`, for example `postgresql://postgres:PASSWORD@localhost:5432/data_extract` or `sqlite:D:/data/extract.db`. `.env` is git-ignored. Then:

```
npm run verify-config
```

It lists every invalid variable by name (never by value) and shows which sources are enabled.

## 3. Run and check

```
npm run dev
```

In another terminal, `npm run test:api` runs 19 checks: health, database, refused credentials, each read endpoint, and refused input. It contacts no source.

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

`npm start` runs the compiled build. Tests use synthetic fixtures and a mocked network; they need no key and contact nobody. They start a temporary PostgreSQL from the installed programs and remove it afterwards. If it is not found, set `PG_BIN` to its `bin` folder, or `TEST_DATABASE_URL` to an empty test database.

## 5. Docker (optional)

```
docker build -t utilitytools-data-extract .
docker run --rm --env-file .env utilitytools-data-extract node dist/migrate.js
docker run --rm -p 10000:10000 --env-file .env --read-only --cap-drop ALL --security-opt no-new-privileges utilitytools-data-extract
```

With SQLite, one container and a volume are enough, and the migration step is not needed:

```
docker run -d --restart unless-stopped -p 127.0.0.1:10000:10000 --env-file .env -e DATABASE_URL=sqlite:/data/extract.db -v extract-data:/data utilitytools-data-extract
```

Inside a container, `localhost` is the container. To reach PostgreSQL on your computer with Docker Desktop, use `host.docker.internal` in `DATABASE_URL`.

## Environment variables

Every variable, its default and its purpose is in [.env.example](../.env.example). Only `API_KEY` and `DATABASE_URL` are required. Out-of-range values stop the service from starting.
