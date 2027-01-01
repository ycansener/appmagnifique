# appmagnifique

Version **0.4.0**. See [CHANGELOG.md](CHANGELOG.md) for release notes.

An open-source, self-hosted telemetry inbox for your services. Manage projects
through environment variables or the web portal, and inspect incoming events
in a project-filtered dashboard. No accounts with third-party providers,
external databases, or Python packages are required.

## SDKs

Use the [AppMagnifique SDKs](https://github.com/ycansener/appmagnifique-sdk) to
send telemetry from Python, TypeScript/Node.js, Go, or C#. Each SDK includes
installation instructions, examples, and its own build pipeline.

## Start locally

Requires Python 3.11 or newer.

```powershell
git clone https://github.com/ycansener/appmagnifique.git
cd appmagnifique
$env:APPMAGNIFIQUE_ADMIN_PASSWORD = 'replace-with-a-unique-long-password'
$env:APPMAGNIFIQUE_PROJECTS = '[{"my-service":"replace-with-a-unique-ingestion-secret"}]'
python -m appmagnifique
```

On Linux/macOS:

```sh
export APPMAGNIFIQUE_ADMIN_PASSWORD='replace-with-a-unique-long-password'
export APPMAGNIFIQUE_PROJECTS='[{"my-service":"replace-with-a-unique-ingestion-secret"}]'
python -m appmagnifique
```

Open **http://localhost:8080** and sign in with the configured password.
By default, projects are loaded from `APPMAGNIFIQUE_PROJECTS` on startup. The portal
shows projects and the shared ingestion endpoint but cannot change
environment-managed credentials.
Only secret hashes are persisted. To create projects in the portal instead,
enable [web-managed projects](#web-managed-projects).

## Portal pages

Use the navigation to switch between **Projects** (`/projects`) for onboarding
and credentials, **Dashboards** (`/dashboards`) for saved dashboard pages and
graphs, **Events** (`/events`) for the filterable event stream,
**Incoming Requests** (`/incoming-requests`) for HTTP traffic and delivery errors, and
**Moderation** (`/moderation`) for client activity and ingestion bans.
The home URL opens Projects. Each page supports direct links, reloads, and
browser back/forward navigation; signing in keeps you on the requested page.
Event filters are included in the Events URL so they survive reloads and can
be bookmarked.

Value filters use checkbox dropdowns: **Project** and **Event type** on Events,
**Project** and **HTTP status** on Incoming Requests, and **Project** on
Moderation (including client details). Open a dropdown, check any number of
values, then choose **Apply filters**. **Select all** checks every listed value;
**Clear** removes that condition and includes all values. Choices within one
condition are combined with OR; different conditions are combined with AND.
Selections survive reloads, pagination, and detail/back links. Use Tab and Space
to operate checkboxes, and Escape to close the dropdown and return focus to its
button. Time ranges, page sizes, and graph settings remain single-choice;
client-ID search remains free text.

The portal uses **AdminLTE 4.10.6**, Bootstrap 5, and Bootstrap Icons, with a
collapsible navigation sidebar, dashboard folder explorer, summary widgets,
cards, and styled forms. Assets and MIT license notices are included locally
under `appmagnifique/static/vendor`; no CDN, external fonts, or runtime Node.js
installation is required. To regenerate the pinned assets during development,
run `npm ci` followed by `npm run vendor`.

Use **Dark theme** above Sign out in the sidebar to switch between light and
dark appearances. The choice is saved in this browser and applies across portal
pages and sign-in; light is the default.

### Incoming requests

The fixed **Incoming Requests** page sits above Moderation. It shows a separate
line for every observed project/HTTP-status pair, with zero-filled time buckets,
and a paginated table of timestamps, paths, methods, response codes, projects,
and error messages. Filter by project (including **N/A**), HTTP status, and the
last hour, 24 hours, 7 days, or 30 days. Filters and pagination survive reloads.
Paging uses a fixed time/ID snapshot so new requests do not shift page boundaries;
use Refresh to include newer traffic.

History covers HTTP responses handled by this service, including public assets,
health checks, portal API calls, authentication failures, and unsupported methods.
Project attribution comes from a recognized ingestion credential; requests with
no recognized credential are **N/A**, not a caller-supplied project name. Valid
credentials for a paused web-managed project are still attributable. Project
deletion retains request history and its recorded project name.

Counts are HTTP requests, **not accepted telemetry events**. A batch is one
HTTP-200 request even when individual events fail: its error column summarizes
the rejected event statuses/messages. This helps distinguish missing credentials,
wrong endpoints, HTTPS requirements, and project event-type rejections.

History starts on deployment, persists in the existing SQLite volume, and is
pruned on writes to the newest 100,000 requests and the last 30 days. No headers,
cookies, query strings, IP addresses, or request/response bodies are stored.
Paths and server-generated errors are limited to 2,048 and 1,024 characters.
Requests dropped before an HTTP response (including TLS handshake failures)
are not recorded. History-write failures do not change ingestion responses.
The signed-in, read-only API is `GET /api/incoming-requests`, with optional
`project_id` (or `none`), `status`, `range` in seconds, `limit` (1-100), `offset`,
and the returned `until`/`snapshot` pagination anchors.
Repeat `project_id` or `status` to select multiple values, for example
`?project_id=none&project_id=PROJECT_ID&status=201&status=403`.

All plotted charts share a hover panel showing every series at the hovered
time/category, sorted by descending value, including zero values. Pie charts show
their category values together. Focus a chart and use the arrow keys to inspect
time buckets; Escape dismisses the panel.

### Client moderation

The fixed **Moderation** page lists client IDs, accepted event totals, last
activity, associated projects, and ban status across all projects. Search client
IDs or use the pagination controls. Select a client ID to open a bookmarkable detail view with
its event-type counts, percentage distribution, and a chart of its top 10 types.
This page is built in; it does not create or modify saved dashboards.

Use the **Project** filter (or click a project in the **Projects** column) to
scope totals, last activity, pagination, and client event distributions to the
selected projects. A client remains a single row; **All projects** lists every project
with retained events for that client. The selected projects are kept in the URL,
including on client detail pages, reloads, and the back-to-clients link.
Bans remain global regardless of the filter. Banned IDs without retained events
appear only in **All projects**.

Counts represent stored, accepted telemetry events, not HTTP batch envelopes
or rejected attempts. Each accepted event in a batch counts individually;
deduplicated retries do not increase counts. Legacy events without a client ID
are excluded.

Use the **Ban client** icon to reject new events for that exact client ID
**across every project**. Confirmation is required, existing telemetry is kept,
and bans persist through restarts, credential rotation, and project deletion.
Use **Unban client** to allow new events again. Client IDs are trimmed before
matching and otherwise case-sensitive.

Single-event ingestion, including the legacy endpoint, returns **HTTP 403**
for a banned client. Batch ingestion retains its partial-success contract:
the overall HTTP response is **200**, with **403** for each blocked event and
normal results for other clients. Blocked events never write telemetry or metric
catalogue entries, including retries of previously accepted event IDs.
Ban updates and ingestion use serialized SQLite write transactions, so requests
processed after a ban commits cannot insert events for that client.

The signed-in admin API exposes `GET /api/moderation/clients` (optional `search`,
`limit` from 1-100, `offset`, and `project_id`), `GET /api/moderation/client?client_id=...`
(also accepts `project_id`), and
CSRF-protected `PATCH /api/moderation/client` with
`{"client_id":"device-123","banned":true}` (or `false` to unban).
Both GET endpoints accept repeated `project_id` parameters.

Client IDs remain caller-supplied metadata: this blocks the identifier, not a
verified person, device, or official app installation. It is not a replacement
for project authentication, registered installation credentials, or rate limits.

### Client status endpoint

Clients can check their status without an admin session:

```http
GET /v1/clients/status?client_id=device-123
Authorization: Bearer YOUR_PROJECT_SECRET
```

HTTPS is required. URL-encode the `client_id` query value. Client IDs use the
same trimming, case-sensitive matching, and 1-256 character limit as ingestion.

| HTTP status | JSON `status` | Meaning |
| --- | --- | --- |
| 200 | `allowed` | This client has accepted telemetry in the authenticated project and is not banned. |
| 403 | `banned` | The client ID is globally banned, even if it has no history in this project. |
| 404 | `not_found` | No retained telemetry exists for this client in the authenticated project, and the ID is not banned. |

Client-status results include `client_id` and `status`; `banned` and `not_found`
results also include `error`.
For example: `{"client_id":"device-123","status":"allowed"}`. Missing or invalid
client IDs return **400**; missing, invalid, paused, or removed project credentials
return **401**. Plain HTTP returns **403** with an HTTPS-required error, not a
ban status. POST, PATCH, and DELETE return **405**. Responses are not cacheable.

The check is read-only: it neither registers a new client nor stores telemetry.
A first-time client normally receives **404** and can still submit its first
event with valid project credentials and an accepted event type. Other projects'
accepted client histories are not exposed. An allowed status is a point-in-time
result, not a guarantee of future acceptance; ingestion always rechecks bans,
credentials, event types, and payloads.

## Docker

Copy `.env.example` to `.env`, set a strong admin password and project list, then run:

```sh
docker compose up --build -d
```

The portal is published on localhost port 8080. The named `telemetry-data`
volume preserves data across container updates and restarts. Do not run
`docker compose down -v` unless you intend to erase that volume.

## Deploy on Railway

The root `Dockerfile` is ready for Railway's Dockerfile builder; no build or
start-command override is required. The image listens on `0.0.0.0`, honors
Railway's injected `PORT`, and includes a port-aware Docker health check.

1. Create a Railway service from this GitHub repository. Railway detects the
   root `Dockerfile` automatically; select the Dockerfile builder if necessary.
2. Attach a **persistent volume mounted at `/data`**. Keep the service at **one
   replica**: SQLite and in-memory admin sessions are single-instance.
3. Add the following service variables, replacing the example passwords/secrets.
   Enter JSON directly in Railway's variable editor, **without shell quotes**:

   | Variable | Value |
   | --- | --- |
   | `APPMAGNIFIQUE_ADMIN_PASSWORD` | A unique password of at least 16 characters |
   | `APPMAGNIFIQUE_PROJECTS` | `[{"my-service":"replace-with-a-unique-ingestion-secret"},{"another-service":"replace-with-a-different-ingestion-secret"}]` |
   | `APPMAGNIFIQUE_TRUST_RAILWAY_PROXY` | `true` |
   | `APPMAGNIFIQUE_DB` | `/data/appmagnifique.sqlite3` (the image default; this is a file, not the mount directory) |

4. Set the service's **health-check path to `/health`**, then deploy.
5. Generate a Railway public domain in **Settings → Networking** and use its
   **HTTPS** URL for the portal and ingestion. Leave the domain target port
   aligned with Railway's `PORT`. Do not set `APPMAGNIFIQUE_PORT` unless you also
   intentionally override that routing.

No certificate files are needed on Railway: its public edge terminates TLS.
`APPMAGNIFIQUE_TRUST_RAILWAY_PROXY=true` explicitly trusts its single
`X-Forwarded-Proto: https` header and enables secure session cookies. This mode
requires Railway's `RAILWAY_ENVIRONMENT_ID` to be present; it is not enabled
automatically on other hosts. Railway's public network requires TLS; **do not
enable a TCP proxy or expose a direct HTTP backend**. Private-network callers
can forge proxy headers, so grant private-network access only to trusted services.
Use your HTTPS public domain for ingestion, including from other Railway apps.

The image starts as root to prepare Railway's root-owned mounted directory,
then drops supplementary groups and switches to UID/GID 10001 **before opening
SQLite or serving requests**. Only the database directory (including nested
directories within the volume), database file, and SQLite journal files have
their ownership adjusted; unrelated files are not changed. No data is deleted.
Do not override the startup user to a non-root UID unless you have already made
the database directory and files writable by that UID. `RAILWAY_RUN_UID=0` is
no longer required, but remains compatible with this startup sequence.
The database, event-metric catalogue, and dashboards all live under `/data`;
without a volume they will be lost on redeploy. Configure volume backups and
monitor disk use. Do not mount the volume during the image build or a pre-deploy
command: it must be available to the running container.

If deployment reports `unable to open database file`, keep the existing volume
mounted at `/data`, check that `APPMAGNIFIQUE_DB` is
`/data/appmagnifique.sqlite3`, and deploy the latest image. Remove any non-root
`RAILWAY_RUN_UID` override (or set it to `0`) so startup can prepare permissions.
SQLite needs write access to the parent directory for its WAL/SHM files, not
just to the database itself. Do not remove the volume to fix a permissions error.

After changing `APPMAGNIFIQUE_PROJECTS`, deploy/restart to load the new snapshot.
Use Railway's variable/secrets management; never commit production credentials.
Deployment is configured through Railway's service settings rather than the
deprecated `railway.json`/`railway.toml` format.

References: [Railway Dockerfiles](https://docs.railway.com/builds/dockerfiles),
[public networking](https://docs.railway.com/networking/public-networking/specs-and-limits),
and [volume permissions](https://docs.railway.com/volumes#permissions).

## Web-managed projects

Set **`APPMAGNIFIQUE_PROJECT_MANAGEMENT=web`**, then restart the service. On Windows:

```powershell
$env:APPMAGNIFIQUE_PROJECT_MANAGEMENT = 'web'
python -m appmagnifique
```

For Docker Compose, put the same setting in `.env` and run
`docker compose up --build -d`. On Railway, set it in the service variables and
redeploy. The admin password and HTTPS configuration remain required as before.

In this mode, **`APPMAGNIFIQUE_PROJECTS` is completely ignored**; project names
and credentials are managed in SQLite rather than synchronized from the environment.

1. Sign in and enter a **Project name** under **Projects**, then choose **Create project**.
2. Copy the generated secret. The secret is a
   64-character hexadecimal SHA-256 value derived from 256 cryptographically random
   bits, separate from the project's ID. It is displayed only after creation or regeneration.
3. Use **Rotate secret** to generate a replacement. The previous secret stops working
   immediately; update your SDK/application's configured credential.

The credential panel shows only the secret, not a project-specific URL or ID.
The **Send telemetry** section shows the single shared HTTPS ingestion endpoint
for all projects. The bearer secret selects the project automatically.

The database stores **`SHA256(secret)`**, never the plaintext secret. Incoming
bearer credentials are hashed using the same SHA-256 operation and compared
in constant time. Secrets are not returned by project-list endpoints. Credential
responses are marked `Cache-Control: no-store`; dismissing them, signing out, or
reloading clears the displayed plaintext. Save your secret in a secret manager:
it cannot be recovered from the stored hash.

## Accepted event types

Under **Projects**, open a project's **Project settings**, enter its accepted
event types (one per line), and choose **Save accepted events**. This works for
both web-managed and environment-managed projects; environment onboarding still
controls names, secrets, and activation. Event settings are persisted in SQLite
and survive restarts, credential rotation, and environment synchronization.

Only explicitly listed event types can be ingested. Matching is exact and
case-sensitive after trimming surrounding whitespace, including when using the
`event_type` alias. Unlisted events receive **HTTP 403** with an explanation;
neither telemetry nor metric fields are stored. Changes apply immediately on
both ingestion endpoints. Removing a type does not delete its existing events
or dashboard data.

**New and existing projects start with an empty list when this feature is first
installed. An empty list rejects all events.** Configure every existing project's
accepted types after upgrading; telemetry already stored is preserved.
There is no implicit wildcard or automatic acceptance of new types.

Administrators can also set `allowed_event_types` as a JSON array when creating
a web-managed project (`POST /api/projects`) or updating any project
(`PATCH /api/projects/{id}`), for example:

```json
{"allowed_event_types": ["request.completed", "user.signed_up"]}
```

The list allows at most 100 names, each 1–100 characters; duplicates are removed.
These admin requests require a signed-in session and CSRF token. SDK payloads
are unchanged: configure the project's accepted types to match the event names
your application sends.

## Batch ingestion and retries

SDK 0.4.0 buffers events by default and sends them to
`POST /v1/telemetry/batch` using the same HTTPS base URL and bearer secret:

```json
{
  "events": [{
    "event_id": "c3c0dd56-3781-4904-8636-c46e08b858c5",
    "type": "request.completed",
    "payload": {"duration_ms": 42},
    "distro_id": "production",
    "client_id": "worker-1",
    "client_public_key": "PUBLIC KEY",
    "timestamp": "2026-12-30T08:00:00Z"
  }]
}
```

Batches contain 1–100 events and the complete UTF-8 request must fit **256 KiB**.
The server authenticates once and commits valid events and their metric fields
in one transaction. HTTP **200** returns ordered per-event results:

```json
{"results": [{"event_id": "c3c0dd56-3781-4904-8636-c46e08b858c5", "status": 201,
             "id": 123, "received_at": "2026-12-30T08:00:01+00:00"}]}
```

Invalid events receive status 400, disallowed event types 403, and conflicting
IDs 409, with an `error` instead of a receipt. Other valid events are still
accepted. Invalid batch envelopes return HTTP 400; authentication and HTTPS
failures reject the entire request. Storage failures roll back the transaction.

Keep the same `event_id` and event contents when retrying after a timeout.
Deduplication is scoped to the authenticated project: identical retries return
the original ID and received timestamp without adding telemetry or metrics.
Reusing an ID with different contents is an error. Current project authorization
and event settings are checked even for retries.

Both single-event endpoints also support optional `event_id`; older clients
without it retain their existing behavior. Upgrade the server before SDK 0.4.0.
Buffered SDK emit acknowledges collection, not server delivery; use explicit
flush/shutdown and inspect delivery errors. SDKs default to bounded memory
buffers, with optional disk outboxes for restart recovery. In containers those
outboxes need their own persistent storage.

Project creation, rename, pause/enable, deletion, and rotation use the existing
admin session and CSRF protection. Ingestion still requires HTTPS and a matching
project-specific secret; a stored hash cannot be used directly as the bearer secret.
Projects, hashes, and telemetry survive restarts on persistent storage.

The default is **`APPMAGNIFIQUE_PROJECT_MANAGEMENT=environment`**. Switching to
`web` preserves existing project IDs, hashes, enabled state, and telemetry without
an environment sync. Previously removed projects whose hashes were cleared need
new secrets before ingestion can resume. Switching back to `environment` reapplies
the authoritative environment list: omitted projects are disabled and their
credentials cleared, while their telemetry is retained. Modes do not synchronize
automatically; changing the mode requires a restart.

## Environment-managed projects

This is the default mode, selected by `APPMAGNIFIQUE_PROJECT_MANAGEMENT=environment`.

`APPMAGNIFIQUE_PROJECTS` is a JSON **array of key/value objects**. The key is the
project name and its value is the project's ingestion secret:

```json
[
  {"my-service": "replace-with-a-unique-ingestion-secret"},
  {"another-service": "replace-with-a-different-ingestion-secret"}
]
```

A single JSON object mapping names to secrets is also accepted:

```json
{"my-service":"replace-with-a-unique-ingestion-secret"}
```

Names must be unique, trimmed strings of 1–100 characters without control
characters. Secrets must be **distinct per project**, 16–256 printable ASCII
characters without whitespace. Use high-entropy random secrets. Invalid JSON,
duplicate names, duplicate secrets, and invalid values stop startup with a
redacted configuration error. Missing configuration or `[]` accepts **no**
telemetry; it never falls back to old database credentials.

The environment is authoritative: adding a pair onboards a project, changing
its value rotates its secret, and removing it disables ingestion. Changes take
effect after restart/redeploy. Existing project IDs are preserved by exact name,
along with their events, metric catalogue, and dashboard panels. Removed
projects remain visible as disabled history; their stored credential is cleared.
Adding the same name again reactivates the original project and history.
Renaming a key creates a new project and disables the old one; names are
case-sensitive. Existing databases with duplicate names must be disambiguated
before migration; the service will not silently choose an owner.
Names that conflict with another project's ID are also rejected.

For an existing installation, include each existing project name in the variable
before upgrading to keep it enabled. Project creation, rename, pause, deletion,
and secret-rotation admin endpoints now return `409` because onboarding is
managed externally. The portal remains available for dashboards and telemetry.

Each secret grants **ingestion only into its own project**. It cannot ingest
into another project's name/ID, access the admin API, or create projects.
The bearer secret identifies and authenticates the project; request-body fields
never override project ownership. Project IDs remain stable internal references
for stored telemetry and dashboards, independent of secret rotation.

## Send telemetry

Send the project's secret to `POST /v1/telemetry`; no project ID or name is
required in the URL or body. **Ingestion requires HTTPS**:
first configure native TLS or a trusted TLS reverse proxy as described below.
The default HTTP listener still serves the local admin portal and health check,
but rejects ingestion with `403` and stores nothing. It never redirects telemetry
requests, since a redirect cannot protect credentials already sent over HTTP.

```sh
curl https://telemetry.example.com/v1/telemetry \
  -H 'Content-Type: application/json' \
  -H 'Authorization: Bearer YOUR_PROJECT_SECRET' \
  -d '{"type":"request.completed","payload":{"status":200,"duration_ms":42},"distro_id":"production-eu","client_id":"device-123","client_public_key":"YOUR_PUBLIC_KEY","timestamp":"2026-12-27T08:00:00Z"}'
```

PowerShell:

```powershell
Invoke-RestMethod -Method Post `
  -Uri 'https://telemetry.example.com/v1/telemetry' `
  -Headers @{ Authorization = 'Bearer YOUR_PROJECT_SECRET' } `
  -ContentType 'application/json' `
  -Body '{"type":"request.completed","payload":{"status":200,"duration_ms":42},"distro_id":"production-eu","client_id":"device-123","client_public_key":"YOUR_PUBLIC_KEY","timestamp":"2026-12-27T08:00:00Z"}'
```

Successful ingestion returns `201` with an event ID and server receipt time.
Unknown projects, wrong secrets, and paused projects return `401` and store
nothing. Projects cannot be created through the ingestion endpoint.

The original `POST /v1/projects/{id-or-URL-encoded-name}/telemetry` endpoint
remains supported for existing clients and still checks that the secret belongs
to the specified project. New clients should use `/v1/telemetry`. Secrets must
be unique across projects; web-managed creation/rotation rejects reused secrets
with `409`. If an older database contains duplicate secrets, secret-only
ingestion rejects the ambiguous credential with `401` until an administrator
rotates the affected projects to distinct secrets. Existing data is not changed.

Each request is one event, with a maximum JSON body size of 256 KiB:

| Field | Meaning |
| --- | --- |
| `type` | Required event type, 1–100 characters. |
| `payload` | Required JSON object; arbitrary application telemetry. |
| `distro_id` | Required nonempty string, at most 256 characters; identifies the distribution. |
| `client_id` | Required nonempty string, at most 256 characters. |
| `client_public_key` | Required nonempty string, at most 16,384 characters; multiline PEM is accepted. |
| `timestamp` | Required ISO 8601 timestamp with a timezone, normalized to UTC. |

Missing, null, blank, non-string, or oversized `distro_id` values return **400 Bad
Request** with `{"error":"distro_id is required and must be a non-empty string of at most 256 characters."}`.
The exact field name is `distro_id`, at the top level, on both ingestion routes;
the camel-case spelling `distroId` does not satisfy this requirement.
Update existing callers to include it (SDK 0.3.1 sends the corrected field name).
Accepted values are stored with each event and returned as `distro_id`
by the admin telemetry API. Historical events remain intact with `distro_id: null`.

The event type, distro ID, client ID, and public key are trimmed. Client IDs and public keys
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
`GET /api/telemetry` accepts repeated `project_id` and `type` parameters for
multi-value conditions; existing single-value URLs remain supported.
The signed-in `GET /api/filter-options` endpoint supplies configured/historical
event types, observed HTTP statuses, and retained request-history projects
(including deleted projects) for the value dropdowns.
Expand any event to see its payload, client ID, and client public key.
Refresh explicitly to fetch new arrivals.
Manage project onboarding and credentials in the environment, not the portal.
On the next restart, a rotated secret invalidates the previous credential
without deleting events.

## Custom dashboard pages

On **Dashboards**, use the **New page** (file-plus) icon in the sidebar to create a page, then
**Add graph** to configure each panel. Every panel independently selects its project, event type, metric,
graph type, calculation, time range, grouping, time bucket, color, and width.
Supported views are **bar, line, area, pie, table, and single value**. Edit or
remove panels, move them up/down, or switch between half/full width. Rename or
delete pages without deleting telemetry. Page definitions and panel order are
stored in SQLite, not browser storage, and survive reloads and service restarts.
Pages can be bookmarked using `/dashboards#dashboard=...`. Existing
`/#dashboard=...` bookmarks still open the selected dashboard.

The left-hand navigation is a cascading menu. Expand **Dashboards** with its
chevron to access the **Dashboard library** from any portal section; this branch
opens automatically on Dashboards. Opening or creating a page takes you to
Dashboards. The library lists pages directly instead of a page dropdown.
Select a folder to preselect the destination for new pages or subfolders.
To create items at the root, choose **All dashboards** in the creation dialog's
**Destination folder** field. Use folder names to organize views by project,
environment, purpose, or any combination; folders
do not limit which projects a graph can query. Folders can be nested up to
20 levels and expanded or collapsed in the explorer.

Click the **Reorder pages and folders** (up/down arrows) icon in the library
toolbar to arrange items. Drag a grip above or below a sibling, or use its
**Move up / Move down** icon buttons (also usable with the keyboard or on touch
screens). Pages and folders can be mixed in any order at the root and within
each folder. Changes save automatically in SQLite and survive reloads and
restarts. Click the checkmark when finished. New items and items moved from
another folder are appended; renaming an item does not change its position.
Use the move/settings dialogs below to change an item's destination folder.

To move a page, click the **folder-arrow icon beside its name** in the explorer,
or **Move page** in the page toolbar. The dialog shows the current location;
choose a **Destination folder** and confirm with the folder-check icon.
Use **All dashboards** to move a page back to the root. The **folder settings**
(sliders) icon beside each folder opens its name and destination settings.
Invalid self/descendant destinations are excluded. Renaming or moving folders preserves page links,
graphs, and nested contents. Only empty folders can be deleted, to avoid
accidentally deleting dashboard pages. Existing pages appear at the root after
upgrading. The hierarchy is stored in SQLite and survives restarts.

Action buttons use consistent icons with hints on hover or keyboard focus,
and accessible names for screen readers. New-page/folder forms, page moves,
and folder settings share a dialog with inline errors, cancel, and save controls.
Graph actions stay beside their graph; page actions stay beside the page title.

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

Select **`*` — All events** to query every received event type in the selected
project. Its available payload fields are the **intersection (AND)** of the
per-event-type catalogues: a field must have been observed in every received
event type, not necessarily every individual event. Formulas and grouping fields
follow the same restriction. Choose **Event count ($events)** with **Count events**
to count all matching events without selecting a payload field, even when no
fields are shared. Time ranges and grouping still apply. New event types are
included automatically; if a saved graph's field is no longer shared, the graph
shows a validation error rather than silently reporting a subset. Edit the graph
to select another common field or event count. Event counts remain valid.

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
| `GET /api/projects/{id}/event-types` | Event types and their union of metrics; `*` with common metrics |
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

Instance configuration is supplied through environment variables. Projects can
optionally be managed through the portal:

| Variable | Default |
| --- | --- |
| `APPMAGNIFIQUE_ADMIN_PASSWORD` | Required, at least 16 characters |
| `APPMAGNIFIQUE_PROJECT_MANAGEMENT` | `environment`; set `web` for portal-managed projects |
| `APPMAGNIFIQUE_PROJECTS` | `[]`; authoritative name/secret pairs in environment mode, ignored in web mode |
| `APPMAGNIFIQUE_HOST` | `127.0.0.1` (Docker/Railway: `0.0.0.0`) |
| `APPMAGNIFIQUE_PORT` | Overrides `PORT`, then defaults to `8080` |
| `PORT` | Railway-injected HTTP listening port |
| `APPMAGNIFIQUE_DB` | `data/appmagnifique.sqlite3` (Docker: `/data/appmagnifique.sqlite3`) |
| `APPMAGNIFIQUE_SECURE_COOKIE` | `false`; use `true` behind HTTPS |
| `APPMAGNIFIQUE_TLS_CERT` | Empty; PEM certificate/full-chain file for native HTTPS |
| `APPMAGNIFIQUE_TLS_KEY` | Empty; matching PEM private key file for native HTTPS |
| `APPMAGNIFIQUE_TRUSTED_PROXIES` | Empty; comma-separated exact proxy IP addresses |
| `APPMAGNIFIQUE_TRUST_RAILWAY_PROXY` | `false`; explicitly trust Railway's HTTPS edge headers |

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
restart and does not affect ingestion secrets. Environment project changes also
require a restart. Secrets are bearer credentials: use generated secrets or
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

The browser regressions verify all six graph types, metric discovery, formulas,
editing, sizing, ordering, persistence, and ingestion. `tests/browser_projects.cjs`
also checks web-mode startup, name-only project creation, hashing, secret rotation,
rejected old credentials, and restart persistence.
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
