# appmagnifique

An open-source, self-hosted telemetry inbox for your services. Create projects
in a small admin portal, assign ingestion secrets, and inspect incoming events
in a project-filtered dashboard. No accounts with third-party providers,
external databases, or Python packages are required.

## Start locally

Requires Python 3.11 or newer.

```powershell
git clone https://github.com/ycansener/appmagnifique.git
cd appmagnifique
$env:APPMAGNIFIQUE_ADMIN_PASSWORD = 'replace-with-a-unique-long-password'
python -m appmagnifique
```

On Linux/macOS:

```sh
export APPMAGNIFIQUE_ADMIN_PASSWORD='replace-with-a-unique-long-password'
python -m appmagnifique
```

Open **http://localhost:8080** and sign in with the configured password.
Create a project with your own secret (16–256 ASCII characters, no whitespace),
or leave the secret blank to generate one. Save the secret when it is shown:
only its SHA-256 hash is persisted, and it cannot be retrieved later.

## Docker

Copy `.env.example` to `.env`, set a strong admin password, then run:

```sh
docker compose up --build -d
```

The portal is published on localhost port 8080. The named `telemetry-data`
volume preserves data across container updates and restarts. Do not run
`docker compose down -v` unless you intend to erase that volume.

## Send telemetry

Use the project ID and secret shown in the portal:

```sh
curl http://localhost:8080/v1/projects/PROJECT_ID/telemetry \
  -H 'Content-Type: application/json' \
  -H 'Authorization: Bearer YOUR_PROJECT_SECRET' \
  -d '{"type":"request.completed","payload":{"status":200,"duration_ms":42}}'
```

PowerShell:

```powershell
Invoke-RestMethod -Method Post `
  -Uri 'http://localhost:8080/v1/projects/PROJECT_ID/telemetry' `
  -Headers @{ Authorization = 'Bearer YOUR_PROJECT_SECRET' } `
  -ContentType 'application/json' `
  -Body '{"type":"request.completed","payload":{"status":200,"duration_ms":42}}'
```

Successful ingestion returns `201` with an event ID and server receipt time.
Unknown projects, wrong secrets, and paused projects return `401` and store
nothing. Projects cannot be created through the ingestion endpoint.

Each request is one event, with a maximum JSON body size of 256 KiB:

| Field | Meaning |
| --- | --- |
| `type` | Optional event type, 1–100 characters; defaults to `event`. |
| `payload` | Required JSON object; arbitrary application telemetry. |
| `timestamp` | Optional ISO 8601 timestamp with a timezone, normalized to UTC; defaults to receipt time. |

The dashboard groups counts by project and shows total events, events received
today (UTC), active projects, and the most recent arrivals. Filter the stream
by project and exact event type; load older events with cursor pagination.
Expand any event to see its payload. Refresh explicitly to fetch new arrivals.
You can rename, pause/re-enable, rotate credentials, or permanently delete
projects and their telemetry. Rotating a secret immediately invalidates the
previous credential without deleting events.

## Configuration and data ownership

All instance configuration is supplied through environment variables, not
hard-coded application records:

| Variable | Default |
| --- | --- |
| `APPMAGNIFIQUE_ADMIN_PASSWORD` | Required, at least 16 characters |
| `APPMAGNIFIQUE_HOST` | `127.0.0.1` (Docker: `0.0.0.0`) |
| `APPMAGNIFIQUE_PORT` | `8080` |
| `APPMAGNIFIQUE_DB` | `data/appmagnifique.sqlite3` (Docker: `/data/appmagnifique.sqlite3`) |
| `APPMAGNIFIQUE_SECURE_COOKIE` | `false`; use `true` behind HTTPS |

`.env` is read by Docker Compose, **not** by the Python application. For native
execution, export variables in your shell or service manager.

Project configuration, hashed ingestion secrets, and telemetry are persisted
in the configured SQLite database. Mount it on your own storage and inspect
or export it with any SQLite-compatible tool. Back up a running instance using
SQLite's backup API or CLI `.backup` command, not by copying only the main
database file while WAL writes are active. Alternatively stop the service
before copying the database. Restore with the service stopped.

Admin sessions expire after eight hours and are kept in memory; restarting
the service signs everyone out. Changing the admin password requires a service
restart and does not affect ingestion secrets. Project changes take effect
without a restart. Secrets are bearer credentials: use generated secrets or
similarly high-entropy values, not memorable passwords.

## Deployment boundaries

This first release is designed for small, single-instance deployments.
Use a TLS reverse proxy before exposing it outside localhost. Enable secure
cookies, set request-size and concurrency limits, and rate-limit ingestion at
the proxy. The standard-library HTTP server is not a hardened internet edge.
No cross-origin browser ingestion is enabled; server-to-server clients can
send requests normally.

The portal has a single instance-admin role. All signed-in admins can see
all projects. Admin mutations require a CSRF token; sessions use HttpOnly,
SameSite=Strict cookies, and login failures are rate-limited per directly
connected IP (not untrusted forwarded headers). Behind a proxy that IP is
usually the proxy, so also enforce login rate limits at your edge.
There is no retention job, storage quota, multi-user authorization, batching,
or OpenTelemetry protocol support yet. Events remain until their project is
deleted; monitor disk usage and avoid sending sensitive data in payloads.

## Development

No dependencies to install:

```sh
python -m unittest discover -s tests -v
python -m compileall -q appmagnifique tests
```

Tests exercise the actual HTTP API against isolated, temporary SQLite databases.
GitHub Actions runs them on Linux and Windows.

An optional browser regression is included in `tests/browser.cjs`. With Node.js,
Playwright, and its Chromium browser available, run `node tests/browser.cjs`.
Set `PYTHON_BIN` or `BROWSER_EXECUTABLE` to use an alternate Python interpreter
or an existing Chromium browser. This check starts and cleans up its own
temporary service and database.

Licensed under [MIT](LICENSE).
