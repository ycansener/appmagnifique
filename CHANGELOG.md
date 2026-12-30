# Changelog

## Unreleased

- Reorder dashboard pages and folders together at every hierarchy level using
  drag handles or accessible up/down buttons. Save sibling order in SQLite,
  preserve it through renames/restarts, and append new or moved items.

- Add HTTPS and bearer-authenticated `GET /v1/clients/status?client_id=...`,
  returning 200 for known allowed clients in the authenticated project, 403 for
  globally banned IDs, and 404 for unknown clients, without storing telemetry.

- Show associated projects in the moderation client table and add a persistent
  project filter for client totals, activity timestamps, and event distributions.
  Keep client bans global while filtering displayed activity.

- Add a built-in Moderation page with searchable, paginated client activity,
  per-client event-type distributions, and persistent global ban/unban controls.
  Reject banned client IDs with 403 on all ingestion routes (per-event results
  for batches), without deleting history or writing rejected telemetry/metrics.

- Add `*` (all events) graphs with project-scoped event counts and fields shared
  across received event types. Restrict formulas and grouping to common fields,
  recheck saved graphs when new types arrive, and index all-event chart queries.

- Replace text-heavy action toolbars with consistently sized icon controls,
  hover/focus hints, accessible labels, and distinct destructive actions.
- Put page-move controls beside every page and in the page toolbar, with an
  explicit destination dialog and current-location guidance.
- Simplify the dashboard library with compact creation controls and per-folder
  settings. Add inline validation, cancel/save feedback, safe folder destinations,
  and disabled deletion for nonempty folders.

- Make the entire sidebar follow the selected light/dark theme, including
  navigation, controls, folder trees, selection highlights, and borders.

- Add a persistent sidebar dark-theme toggle, restoring the browser preference
  before styles load and applying themed colors to forms, charts, tables,
  dialogs, event payloads, and sign-in branding.

- Remove the top navigation header and move Sign out into the sidebar,
  keeping Refresh in the content page.
  Keep an always-accessible desktop collapse button in an icon-only sidebar
  and provide a separate mobile Menu button, without relying on icon fonts.

- Align sidebar and header heights and page headings with the main content.
  Improve sidebar text contrast and toggle sizing, and remember desktop sidebar
  collapse preferences across page loads.

- Restyle the portal with AdminLTE 4.10.6, Bootstrap 5, locally bundled icons,
  a responsive collapsible sidebar, summary widgets, cards, and form controls.
  Include license notices and a repeatable `npm run vendor` asset update command.

- Replace the dashboard page dropdown with a left-hand pages-and-folders explorer.
- Create, rename, and move nested folders and move pages between folders.
  Folder nesting is limited to 20 levels; cyclic moves and deletion of nonempty
  folders are rejected.
- Preserve existing root-level pages, graphs, and bookmarked page IDs through
  additive SQLite migration. Page links support browser back/forward navigation.
- Provide keyboard-accessible folder disclosures and a responsive stacked
  explorer layout on smaller screens.

## 0.4.0 — 2026-12-30

### Added

- `POST /v1/telemetry/batch`: accept 1–100 events in one SQLite transaction,
  with the existing 256 KiB request limit and per-event results.
- Required client-generated `event_id` in batch events. Optional `event_id` on
  both single-event routes enables deduplication across retries and routes.
- Per-project deduplication survives restarts. Reusing an ID with different
  event contents returns 409; matching retries return the original receipt.
- Runtime and Docker image version metadata.

### Compatibility

- Existing single-event clients remain supported without event IDs.
- HTTPS, bearer authentication, project event allowlists, and required metadata
  are enforced for batch ingestion as well as individual requests.
- Batch responses use HTTP 200 and ordered `results`; each event has status
  201 (accepted or duplicate), 400 (invalid), 403 (not allowed), or 409 (ID conflict).
  Invalid events do not prevent valid events in the same batch from being stored.
- Existing telemetry and dashboard data are preserved by additive migration.

## Earlier releases

Initial self-hosted telemetry ingestion, project settings and event allowlists,
custom dashboards, separate portal pages, Railway deployment, and SDK integration.
