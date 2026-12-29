# Changelog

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
