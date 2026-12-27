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

Use the project ID and secret shown in the portal. **Ingestion requires HTTPS**:
first configure native TLS or a trusted TLS reverse proxy as described below.
The default HTTP listener still serves the local admin portal and health check,
but rejects ingestion with `403` and stores nothing. It never redirects telemetry
requests, since a redirect cannot protect credentials already sent over HTTP.

```sh
curl https://telemetry.example.com/v1/projects/PROJECT_ID/telemetry \
  -H 'Content-Type: application/json' \
  -H 'Authorization: Bearer YOUR_PROJECT_SECRET' \
  -d '{"type":"request.completed","payload":{"status":200,"duration_ms":42},"client_id":"device-123","client_public_key":"YOUR_PUBLIC_KEY","timestamp":"2026-12-27T08:00:00Z"}'
```

PowerShell:

```powershell
Invoke-RestMethod -Method Post `
  -Uri 'https://telemetry.example.com/v1/projects/PROJECT_ID/telemetry' `
  -Headers @{ Authorization = 'Bearer YOUR_PROJECT_SECRET' } `
  -ContentType 'application/json' `
  -Body '{"type":"request.completed","payload":{"status":200,"duration_ms":42},"client_id":"device-123","client_public_key":"YOUR_PUBLIC_KEY","timestamp":"2026-12-27T08:00:00Z"}'
```

Successful ingestion returns `201` with an event ID and server receipt time.
Unknown projects, wrong secrets, and paused projects return `401` and store
nothing. Projects cannot be created through the ingestion endpoint.

Each request is one event, with a maximum JSON body size of 256 KiB:

| Field | Meaning |
| --- | --- |
| `type` | Required event type, 1–100 characters. |
| `payload` | Required JSON object; arbitrary application telemetry. |
| `client_id` | Required nonempty string, at most 256 characters. |
| `client_public_key` | Required nonempty string, at most 16,384 characters; multiline PEM is accepted. |
| `timestamp` | Required ISO 8601 timestamp with a timezone, normalized to UTC. |

The event type, client ID, and public key are trimmed. Client IDs and public keys
are caller-supplied metadata, **not verified identities**. Public keys are stored
as opaque text; this endpoint does not verify signatures or possession of a
private key. The registered project bearer secret remains required for
authentication. Do not send private keys. Missing or invalid fields return
`400` without storing an event. This tightens the initial API contract:
existing callers must now supply all five fields and use HTTPS.

`event_type` is also accepted as an alias for `type`. Supply either field;
if both are supplied their values must match. Payload fields are automatically
discovered as metrics for that project and event type.

The dashboard groups counts by project and shows total events, events received
today (UTC), active projects, and the most recent arrivals. Filter the stream
by project and exact event type; load older events with cursor pagination.
Expand any event to see its payload, client ID, and client public key.
Refresh explicitly to fetch new arrivals.
You can rename, pause/re-enable, rotate credentials, or permanently delete
projects and their telemetry. Rotating a secret immediately invalidates the
previous credential without deleting events.

## Custom dashboard pages

Use **Dashboard pages** to create a named page, then **Add graph** to configure
each panel. Every panel independently selects its project, event type, metric,
graph type, calculation, time range, grouping, time bucket, color, and width.
Supported views are **bar, line, area, pie, table, and single value**. Edit or
remove panels, move them up/down, or switch between half/full width. Rename or
delete pages without deleting telemetry. Page definitions and panel order are
stored in SQLite, not browser storage, and survive reloads and service restarts.
Pages can be bookmarked using their `#dashboard=...` URL.

An event type's metric catalogue is the **union (OR)** of all payload fields ever
received for that event type **within that project**. For example, these two
`request.completed` payloads:

```json
{"duration_ms": 42, "status": "ok"}
{"duration_ms": 80, "bytes": 1024}
```

make `duration_ms`, `status`, and `bytes` available. Fields absent from an event
are missing, not zero. Discovery is not limited to the chart's time range or the
event stream's most recent page. Existing telemetry is backfilled on upgrade.
Fields are represented by JSON Pointer paths, e.g. `/duration_ms` or
`/http/duration_ms`; `/` and `~` inside field names are escaped as `~1` and `~0`.
Arrays and empty objects remain single values for tables. The catalogue tracks
all observed value kinds; numeric chart calculations ignore nonnumeric values.
`$events` is a built-in metric with value `1` on every event, useful for event counts.

Choose **raw values** to place actual stored values in a graph/table, or **count,
sum, average, minimum, maximum, or latest** to calculate results per group.
Count includes non-null values of any kind; the numeric calculations require
numbers, and booleans are not numbers. Group by event occurrence time (UTC),
client ID, another metric such as `/status`, or all events together. `latest`
uses occurrence time with event ID as a tie-breaker. Single-value panels display
the final group; select **All events** to summarize the whole selected time range.
Pie charts require nonnegative numeric values and a nonzero total.

Optional formulas apply **per event before aggregation**:

```text
value / 1000
metric("/errors") / metric("/requests") * 100
(metric("/duration_ms") + 5) * 2
```

`value` is the selected metric. Use `metric("/path")` to combine metrics from the
same event. Only numeric constants, `+`, `-`, `*`, `/`, `%`, unary signs, and
parentheses are supported. There is no code execution or arbitrary SQL.
Missing/nonnumeric operands, division by zero, and nonfinite formula results
are skipped and reported on the panel. Formulas cannot join separate events or
different projects. Numeric aggregation overflow produces `null`, not infinity.

Time ranges are the last hour, 24 hours, 7 days, 30 days, or all time. Time
buckets are 1 minute, 5 minutes, 1 hour, or 1 day; raw values retain their actual
timestamps. Click **Refresh** to fetch new telemetry and update graphs. Each
panel is limited to 50,000 scanned events and 1,000 output points/groups.
Exceeding a limit produces a visible error, never silently truncated results:
narrow the time range or aggregate raw values. Deleting a project also removes
its panels and metric catalogue, while preserving unrelated pages and panels.

The authenticated admin API exposes:

| Endpoint | Purpose |
| --- | --- |
| `GET /api/projects/{id}/event-types` | Event types and their union of metrics |
| `GET/POST /api/dashboards` | List/create pages |
| `GET/PATCH/DELETE /api/dashboards/{id}` | Read, rename/reorder, or delete a page |
| `POST /api/dashboards/{id}/panels` | Create a graph |
| `PATCH/DELETE /api/dashboards/{id}/panels/{panel_id}` | Edit/remove a graph |
| `GET /api/dashboards/{id}/panels/{panel_id}/data` | Query graph values |

Page reordering accepts `{"panel_order":["PANEL_ID_1","PANEL_ID_2"]}` containing
every panel exactly once. Panel definitions require `title`, `chart_type`,
`project_id`, `event_type`, `metric`, and `aggregation`; optional fields are
`formula`, `group_by`, `group_metric`, `bucket` (seconds), `time_range` (seconds,
`0` for all time), `width` (`half`/`full`), and `color` (six-digit hex).
These APIs use the same admin session and CSRF protection as project management.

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
| `APPMAGNIFIQUE_TLS_CERT` | Empty; PEM certificate/full-chain file for native HTTPS |
| `APPMAGNIFIQUE_TLS_KEY` | Empty; matching PEM private key file for native HTTPS |
| `APPMAGNIFIQUE_TRUSTED_PROXIES` | Empty; comma-separated exact proxy IP addresses |

`.env` is read by Docker Compose, **not** by the Python application. For native
execution, export variables in your shell or service manager.

Project configuration, hashed ingestion secrets, and telemetry are persisted
in the configured SQLite database. Mount it on your own storage and inspect
or export it with any SQLite-compatible tool. Back up a running instance using
SQLite's backup API or CLI `.backup` command, not by copying only the main
database file while WAL writes are active. Alternatively stop the service
before copying the database. Restore with the service stopped.
Existing databases are automatically upgraded with nullable client-metadata
columns; historical telemetry is preserved and has `null` client metadata.

Admin sessions expire after eight hours and are kept in memory; restarting
the service signs everyone out. Changing the admin password requires a service
restart and does not affect ingestion secrets. Project changes take effect
without a restart. Secrets are bearer credentials: use generated secrets or
similarly high-entropy values, not memorable passwords.

## HTTPS setup

### Native TLS

Supply both certificate paths externally and restart the service:

```powershell
$env:APPMAGNIFIQUE_TLS_CERT = 'C:\certs\fullchain.pem'
$env:APPMAGNIFIQUE_TLS_KEY = 'C:\certs\private-key.pem'
python -m appmagnifique
```

The listener now serves **https://localhost:8080** (use a hostname covered by
your certificate). Native TLS requires TLS 1.2 or newer and automatically
enables secure session cookies. Keep private keys outside the repository.
Certificates are loaded on startup; restart after renewal.

For Docker, set `APPMAGNIFIQUE_TLS_CERT` and `APPMAGNIFIQUE_TLS_KEY` in `.env`
to the **host** certificate/key paths, then run:

```sh
docker compose -f compose.yaml -f compose.https.yaml up --build -d
```

The override mounts the files read-only. Ensure the container user (UID 10001)
can read them; do not make private keys world-readable. The port remains bound
to localhost by default.

### TLS reverse proxy

Alternatively terminate TLS at your reverse proxy and leave the application's
listener on HTTP. Set `APPMAGNIFIQUE_TRUSTED_PROXIES` to the exact IP address(es)
the application sees for that proxy and set `APPMAGNIFIQUE_SECURE_COOKIE=true`.
The proxy **must overwrite** `X-Forwarded-Proto` with the actual incoming scheme,
not pass through or append client-supplied values. Only a single `https` header
from an allowlisted directly connected IP is accepted. `Forwarded` headers,
untrusted senders, duplicate headers, and comma-separated scheme chains are
not trusted.

For a same-host nginx proxy, for example, trust `127.0.0.1` and use:

```nginx
server {
    listen 443 ssl;
    server_name telemetry.example.com;
    ssl_certificate /etc/certs/fullchain.pem;
    ssl_certificate_key /etc/certs/private-key.pem;
    client_max_body_size 256k;
    location / {
        proxy_pass http://127.0.0.1:8080;
        proxy_set_header Host $host;
        proxy_set_header X-Forwarded-Proto $scheme;
    }
}
```

For Docker, allowlist the proxy's container/gateway IP as seen by the application,
not blindly `127.0.0.1`. Restrict backend network access to trusted infrastructure;
any process at an allowlisted IP can assert the forwarded scheme. Do not expose
the HTTP backend directly or add arbitrary client IPs to the allowlist.
Successful HTTPS responses include HSTS.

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

The browser regression in `tests/browser.cjs` verifies all six graph types,
metric discovery, formulas, editing, sizing, ordering, persistence, and ingestion.
With Node.js available:

```sh
npm ci
npx playwright install chromium
npm run check:js
npm run test:browser
```

These are development-only dependencies; the running service needs no Node.js
or Python packages. GitHub Actions also runs the browser regression on Linux.
Set `PYTHON_BIN`, `BROWSER_EXECUTABLE`, or `OPENSSL_BIN` to use alternate
executables. OpenSSL is used only to generate temporary test certificates;
the service itself does not require it. The browser check exercises native
HTTPS and cleans up its temporary service, certificate, key, and database.
The native-TLS unit test skips when OpenSSL is unavailable.

Licensed under [MIT](LICENSE).
