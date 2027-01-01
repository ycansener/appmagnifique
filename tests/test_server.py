import hashlib
import http.client
import json
import ipaddress
import os
import shutil
import sqlite3
import ssl
import subprocess
import tempfile
import threading
import time
import unittest
from contextlib import closing
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime
from pathlib import Path
from unittest.mock import patch
from urllib.parse import urlencode

from appmagnifique.healthcheck import main as healthcheck
from appmagnifique import dashboards, incoming
from appmagnifique.config import listen_port, load_project_configuration, load_projects
from appmagnifique.server import MAX_BODY, Server, Store, main


class ServerTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.path = Path(self.temp.name) / "telemetry.sqlite3"
        self.store = Store(self.path)
        self.server = Server(("127.0.0.1", 0), self.store, "test-admin-password-long",
                             trusted_proxies=("127.0.0.1",))
        self.thread = threading.Thread(target=self.server.serve_forever, daemon=True)
        self.thread.start()
        self.cookie = ""
        self.csrf = ""
        self.tls_client_context = None

    def tearDown(self):
        self.server.shutdown()
        self.server.server_close()
        self.thread.join()
        self.temp.cleanup()

    def request(self, method, path, body=None, headers=None, raw=None):
        if self.tls_client_context:
            connection = http.client.HTTPSConnection(*self.server.server_address, timeout=5,
                                                     context=self.tls_client_context)
        else:
            connection = http.client.HTTPConnection(*self.server.server_address, timeout=5)
        all_headers = {"Cookie": self.cookie, "X-CSRF-Token": self.csrf, "X-Forwarded-Proto": "https"}
        if body is not None:
            raw = json.dumps(body)
            all_headers["Content-Type"] = "application/json"
        all_headers.update(headers or {})
        connection.request(method, path, body=raw, headers=all_headers)
        response = connection.getresponse()
        status = response.status
        response_headers = dict(response.getheaders())
        value = response.read()
        connection.close()
        if "application/json" in response_headers.get("Content-Type", ""):
            value = json.loads(value)
        return status, value, response_headers

    def login(self):
        status, value, headers = self.request("POST", "/api/login", {"password": "test-admin-password-long"})
        self.assertEqual(status, 200)
        self.cookie = headers["Set-Cookie"].split(";")[0]
        self.csrf = value["csrf"]

    def project(self, name="First project", secret=None):
        body = {"name": name, "allowed_event_types": ["request", "event", "a", "b", "other", "unrelated", "tls-event"]}
        if secret is not None:
            body["secret"] = secret
        status, value, _ = self.request("POST", "/api/projects", body)
        self.assertEqual(status, 201)
        return value

    def ingest(self, project, body=None, secret=None, *, secret_only=False):
        event = {"client_id": "client-123", "client_public_key": "test-public-key", "distro_id": "test-distro",
                 "timestamp": "2026-12-27T09:00:00+01:00"}
        event.update(body if body is not None else {"type": "request", "payload": {"duration": 42}})
        path = "/v1/telemetry" if secret_only else f"/v1/projects/{project['id']}/telemetry"
        return self.request("POST", path,
                            event,
                            {"Authorization": "Bearer " + (secret if secret is not None else project["secret"])})

    def wait_for_incoming(self, predicate):
        deadline = time.monotonic() + 5
        while time.monotonic() < deadline:
            with self.store.connect() as db:
                rows = [dict(row) for row in db.execute("SELECT * FROM incoming_requests")]
            if predicate(rows):
                return rows
            time.sleep(0.01)
        self.fail("Completed requests were not persisted in incoming request history.")

    def test_incoming_requests_capture_failures_batches_and_exclude_credentials(self):
        self.assertEqual(self.request("GET", "/api/incoming-requests")[0], 401)
        self.login()
        project = self.project()
        self.assertEqual(self.ingest(project, secret_only=True)[0], 201)
        self.assertEqual(self.ingest(project, {"type": "request", "payload": {}, "distro_id": ""},
                                     secret_only=True)[0], 400)
        self.assertEqual(self.ingest(project, {"type": "not-allowed", "payload": {}},
                                     secret_only=True)[0], 403)
        self.assertEqual(self.ingest(project, secret="private-invalid-secret", secret_only=True)[0], 401)
        self.assertEqual(self.request("POST", "/v1/telemetry/batch",
                                      {"events": [self.batch_event(), self.batch_event("rejected", type="unknown")]},
                                      {"Authorization": "Bearer " + project["secret"]})[0], 200)
        self.assertEqual(self.request("GET", "/missing?token=private-query-secret")[0], 404)
        self.assertEqual(self.request("HEAD", "/health")[0], 501)
        rows = self.wait_for_incoming(lambda rows:
                                     len([row for row in rows if row["path"] == "/v1/telemetry"]) == 4
                                     and any(row["path"] == "/v1/telemetry/batch" for row in rows)
                                     and any(row["method"] == "HEAD" for row in rows)
                                     and any(row["path"] == "/missing" for row in rows))
        events = [row for row in rows if row["path"] == "/v1/telemetry"]
        self.assertEqual({row["status"] for row in events}, {201, 400, 401, 403})
        for row in events:
            self.assertEqual(row["project_id"], None if row["status"] == 401 else project["id"])
        batch = next(row for row in rows if row["path"] == "/v1/telemetry/batch")
        self.assertEqual(batch["status"], 200)
        self.assertIn("403: Event type is not accepted", batch["error_message"])
        serialized = json.dumps(rows)
        for private in (project["secret"], self.csrf, self.cookie, "private-invalid-secret", "private-query-secret",
                        "test-public-key", "test-admin-password-long"):
            self.assertNotIn(private, serialized)
        status, result, _ = self.request("GET", "/api/incoming-requests?limit=100")
        self.assertEqual(status, 200)
        successful = next(row for row in result["requests"] if row["path"] == "/v1/telemetry" and row["status"] == 201)
        self.assertEqual(successful["project_name"], project["name"])
        self.assertEqual(successful["error_message"], "")
        self.assertEqual(self.request("POST", "/api/incoming-requests", {})[0], 405)

    def test_incoming_requests_zero_fill_filter_and_snapshot_pagination(self):
        self.login()
        first, second = self.project(), self.project("Second")
        until = time.time() - 60
        bucket = (int((until - 3600) // 60) + 2) * 60
        for timestamp, project, status in (
                (bucket + 1, (first["id"], first["name"]), 201),
                (bucket + 2, (first["id"], first["name"]), 201),
                (bucket + 121, (first["id"], first["name"]), 201),
                (bucket + 61, (first["id"], first["name"]), 403),
                (bucket + 1, (second["id"], second["name"]), 201),
                (bucket + 1, None, 401), (bucket + 2, None, 401)):
            incoming.record(self.store, timestamp, "POST", "/v1/telemetry", status, project, "")
        query = {"project_id": first["id"], "range": 3600, "until": until, "limit": 2}
        status, result, _ = self.request("GET", "/api/incoming-requests?" + urlencode(query))
        self.assertEqual(status, 200)
        self.assertEqual(result["total"], 4)
        self.assertEqual({series["status"] for series in result["chart"]["series"]}, {201, 403})
        self.assertEqual(sum(sum(series["values"]) for series in result["chart"]["series"]), 4)
        for series in result["chart"]["series"]:
            self.assertEqual(series["project_id"], first["id"])
            self.assertEqual(len(series["values"]), len(result["chart"]["labels"]))
            self.assertIn(0, series["values"])
        self.assertIn(2, next(series["values"] for series in result["chart"]["series"] if series["status"] == 201))
        query.update(status=201, snapshot=result["snapshot"])
        first_page = self.request("GET", "/api/incoming-requests?" + urlencode(query))[1]
        incoming.record(self.store, bucket + 62, "POST", "/late-request", 201, (first["id"], first["name"]), "")
        second_page = self.request("GET", "/api/incoming-requests?" + urlencode({**query, "offset": 2}))[1]
        self.assertEqual(first_page["total"], 3)
        self.assertEqual(second_page["total"], 3)
        pages = first_page["requests"] + second_page["requests"]
        self.assertEqual(len(pages), 3)
        self.assertEqual(len({entry["id"] for entry in pages}), 3)
        self.assertTrue(all(entry["path"] != "/late-request" for entry in pages))
        unknown = self.request("GET", "/api/incoming-requests?" + urlencode(
            {"project_id": "none", "status": 401, "until": until, "range": 3600}))[1]
        self.assertEqual(unknown["total"], 2)
        self.assertTrue(all(entry["project_name"] == "N/A" for entry in unknown["requests"]))
        multi = {**query, "project_id": [first["id"], second["id"], "none", first["id"]],
                 "status": [201, 401], "limit": 2}
        result = self.request("GET", "/api/incoming-requests?" + urlencode(multi, doseq=True))[1]
        self.assertEqual(result["total"], 6)
        self.assertEqual(sum(sum(series["values"]) for series in result["chart"]["series"]), 6)
        self.assertEqual({series["project_id"] for series in result["chart"]["series"]},
                         {first["id"], second["id"], None})
        self.assertEqual({series["status"] for series in result["chart"]["series"]}, {201, 401})
        pages = result["requests"]
        for offset in (2, 4):
            page = self.request("GET", "/api/incoming-requests?" + urlencode(
                {**multi, "snapshot": result["snapshot"], "offset": offset}, doseq=True))[1]
            self.assertEqual(page["total"], 6)
            pages += page["requests"]
        self.assertEqual(len({entry["id"] for entry in pages}), 6)
        self.assertNotIn("/late-request", [entry["path"] for entry in pages])

    def test_incoming_requests_retention_restart_and_deleted_project_history(self):
        self.login()
        project = self.project()
        self.wait_for_incoming(lambda rows: any(row["path"] == "/api/projects" for row in rows)
                               and any(row["path"] == "/api/login" for row in rows))
        with patch.object(incoming, "MAX_REQUESTS", 3):
            incoming.record(self.store, time.time() - 31 * 86400, "GET", "/expired", 200, None, "")
            for index in range(5):
                incoming.record(self.store, time.time() - 100 + index, "POST", "/retained", 201,
                                (project["id"], project["name"]), "")
            with self.store.connect() as db:
                self.assertEqual(db.execute("SELECT COUNT(*) FROM incoming_requests").fetchone()[0], 3)
                self.assertIsNone(db.execute("SELECT 1 FROM incoming_requests WHERE path = '/expired'").fetchone())
        self.server.store = Store(self.path)
        self.assertEqual(self.request("DELETE", f"/api/projects/{project['id']}")[0], 200)
        result = self.request("GET", "/api/incoming-requests?" + urlencode(
            {"project_id": project["id"], "status": 201}))[1]
        self.assertEqual(result["total"], 3)
        self.assertTrue(all(entry["project_name"] == project["name"] for entry in result["requests"]))
        self.assertEqual(sum(result["chart"]["series"][0]["values"]), 3)

    def test_incoming_requests_validate_filters(self):
        self.login()
        for query in ("range=12345", "range=0", "limit=0", "limit=101", "offset=-1", "offset=bad",
                      "project_id=bad", "status=99", "status=600", "status=no", "until=nan", "until=inf",
                      "until=1e100", "until=0", "snapshot=-1", "snapshot=99999999999999999999",
                      "project_id=none&project_id=bad", "status=200&status=600", "status=200&status=no"):
            with self.subTest(query=query):
                self.assertEqual(self.request("GET", "/api/incoming-requests?" + query)[0], 400)
        for path in ("/incoming-requests", "/incoming-requests.js"):
            self.assertEqual(self.request("GET", path)[0], 200)

    def test_secret_only_ingestion_identifies_owner_and_requires_https_and_auth(self):
        self.login()
        first, second = self.project(), self.project("Second")
        self.cookie, self.csrf = "", ""
        self.assertEqual(self.ingest(first, secret_only=True)[0], 201)
        self.assertEqual(self.ingest(second, {"type": "request", "payload": {"duration": 7},
                                             "project_id": first["id"], "project": first["name"]},
                                     secret_only=True)[0], 201)
        for secret in ("", "wrong", hashlib.sha256(first["secret"].encode()).hexdigest()):
            self.assertEqual(self.ingest(first, secret=secret, secret_only=True)[0], 401)
        self.assertEqual(self.request("POST", "/v1/telemetry", {})[0], 401)
        self.assertEqual(self.request("POST", "/v1/telemetry", {},
                                      {"Authorization": "Bearer " + first["secret"],
                                       "X-Forwarded-Proto": "http"})[0], 403)
        with self.store.connect() as db:
            events = db.execute("SELECT project_id FROM telemetry ORDER BY id").fetchall()
        self.assertEqual([row["project_id"] for row in events], [first["id"], second["id"]])

    def test_distro_id_is_required_on_both_routes_and_persisted(self):
        self.login()
        project = self.project()
        event = {"type": "request", "payload": {}, "client_id": "client",
                 "client_public_key": "public-key", "timestamp": "2026-12-27T08:00:00Z"}
        headers = {"Authorization": "Bearer " + project["secret"]}
        for path in ("/v1/telemetry", f"/v1/projects/{project['id']}/telemetry"):
            invalid_events = [event, {**event, "distroId": "wrong-field-name"}]
            invalid_events.extend({**event, "distro_id": value}
                                  for value in (None, 42, False, [], {}, "", " \t ", "x" * 257))
            for invalid in invalid_events:
                with self.subTest(path=path, distro_id=invalid.get("distro_id")):
                    status, response, _ = self.request("POST", path, invalid, headers)
                    self.assertEqual(status, 400)
                    self.assertEqual(response["error"],
                                     "distro_id is required and must be a non-empty string of at most 256 characters.")
        self.assertEqual(self.request("GET", "/api/telemetry")[1]["events"], [])
        self.assertEqual(self.request("GET", f"/api/projects/{project['id']}/event-types")[1]["event_types"], [])
        for path in ("/v1/telemetry", f"/v1/projects/{project['id']}/telemetry"):
            self.assertEqual(self.request("POST", path, {**event, "distro_id": " distro-42 "}, headers)[0], 201)
        self.server.store = Store(self.path)
        events = self.request("GET", "/api/telemetry")[1]["events"]
        self.assertEqual([entry["distro_id"] for entry in events], ["distro-42"] * 2)
        self.assertTrue(all("distroId" not in entry for entry in events))
        with self.store.connect() as db:
            self.assertEqual([row[0] for row in db.execute("SELECT distro_id FROM telemetry")], ["distro-42"] * 2)

    def test_project_event_allowlist_enforces_both_routes_and_preserves_history(self):
        self.login()
        status, first, _ = self.request("POST", "/api/projects", {"name": "Locked"})
        self.assertEqual(status, 201)
        self.assertEqual(first["allowed_event_types"], [])
        second = self.project("Other")
        paths = ("/v1/telemetry", f"/v1/projects/{first['id']}/telemetry", "/v1/projects/Locked/telemetry")
        event = {"type": "request", "payload": {"rejected_metric": 1}, "distro_id": "test",
                 "client_id": "client", "client_public_key": "key", "timestamp": "2026-12-27T08:00:00Z"}
        headers = {"Authorization": "Bearer " + first["secret"]}
        for path in paths:
            status, response, _ = self.request("POST", path, event, headers)
            self.assertEqual(status, 403)
            self.assertIn("Event type is not accepted", response["error"])
        self.assertEqual(self.request("GET", "/api/telemetry")[1]["events"], [])
        self.assertEqual(self.request("GET", f"/api/projects/{first['id']}/event-types")[1]["event_types"], [])
        self.assertEqual(self.ingest(second)[0], 201)
        self.assertEqual(self.request("PATCH", f"/api/projects/{first['id']}",
                                      {"allowed_event_types": [" request ", "request"]})[0], 200)
        self.server.store = Store(self.path)
        listed = self.request("GET", "/api/projects")[1]["projects"]
        self.assertEqual(next(p for p in listed if p["id"] == first["id"])["allowed_event_types"], ["request"])
        for path in paths:
            self.assertEqual(self.request("POST", path, {**event, "type": " request "}, headers)[0], 201)
            self.assertEqual(self.request("POST", path, {**event, "type": "Request"}, headers)[0], 403)
            self.assertEqual(self.request("POST", path, {**event, "type": "request.other"}, headers)[0], 403)
        alias = {key: value for key, value in event.items() if key != "type"}
        self.assertEqual(self.request("POST", "/v1/telemetry", {**alias, "event_type": "request"}, headers)[0], 201)
        self.assertEqual(self.request("PATCH", f"/api/projects/{first['id']}",
                                      {"allowed_event_types": []})[0], 200)
        self.server.store = Store(self.path)
        self.assertEqual(self.ingest(first, secret_only=True)[0], 403)
        self.assertEqual(self.ingest(second)[0], 201)
        self.assertEqual(len(self.request("GET", "/api/telemetry")[1]["events"]), 6)
        self.assertEqual({item["type"] for item in self.request(
            "GET", f"/api/projects/{first['id']}/event-types")[1]["event_types"]}, {"request", "*"})

    def batch_event(self, event_id="batch-1", **changes):
        return {"event_id": event_id, "type": "request", "payload": {"duration": 42},
                "client_id": "client", "client_public_key": "public", "distro_id": "test",
                "timestamp": "2026-12-27T08:00:00Z", **changes}

    def test_batch_partial_acceptance_and_project_isolation(self):
        self.login()
        first, second = self.project(), self.project("Second")
        events = [self.batch_event(), self.batch_event("rejected", type="unknown", payload={"private": 7}),
                  self.batch_event("bad", distro_id=""), self.batch_event("alias", event_type="request",
                                                                          project_id=second["id"])]
        status, result, _ = self.request("POST", "/v1/telemetry/batch", {"events": events},
                                         {"Authorization": "Bearer " + first["secret"]})
        self.assertEqual(status, 200)
        self.assertEqual([r["status"] for r in result["results"]], [201, 403, 400, 201])
        self.assertEqual([r["event_id"] for r in result["results"]], ["batch-1", "rejected", "bad", "alias"])
        self.assertIn("not accepted", result["results"][1]["error"])
        stored = self.request("GET", "/api/telemetry")[1]["events"]
        self.assertEqual(len(stored), 2)
        self.assertTrue(all(event["project_id"] == first["id"] for event in stored))
        self.assertEqual(self.request("GET", f"/api/projects/{first['id']}/event-types")[1]["event_types"][0]["type"],
                         "request")
        self.assertEqual(self.request("GET", f"/api/projects/{second['id']}/event-types")[1]["event_types"], [])

    def test_batch_limits_https_auth_and_invalid_event_ids(self):
        self.login()
        project = self.project()
        headers = {"Authorization": "Bearer " + project["secret"]}
        for body in ({}, {"events": []}, {"events": {}}, {"events": [self.batch_event()] * 101}):
            self.assertEqual(self.request("POST", "/v1/telemetry/batch", body, headers)[0], 400)
        self.assertEqual(self.request("POST", "/v1/telemetry/batch", {"events": [self.batch_event()]},
                                      {**headers, "X-Forwarded-Proto": "http"})[0], 403)
        self.assertEqual(self.request("POST", "/v1/telemetry/batch", {}, {"Authorization": "Bearer wrong"})[0], 401)
        self.assertEqual(self.request("POST", "/v1/telemetry/batch",
                                      {"events": [self.batch_event(payload={"large": "x" * MAX_BODY})]}, headers)[0], 413)
        events = [None, [], {}, self.batch_event(None), self.batch_event("../bad"),
                  self.batch_event("x" * 101)]
        result = self.request("POST", "/v1/telemetry/batch", {"events": events}, headers)[1]
        self.assertEqual([r["status"] for r in result["results"]], [400] * len(events))
        self.assertEqual(self.request("GET", "/api/telemetry")[1]["events"], [])
        events = [self.batch_event(str(i)) for i in range(100)]
        self.assertEqual([r["status"] for r in self.request("POST", "/v1/telemetry/batch",
                                                         {"events": events}, headers)[1]["results"]], [201] * 100)

    def test_event_ids_deduplicate_across_routes_and_restart(self):
        self.login()
        first, second = self.project(), self.project("Second")
        event = self.batch_event()
        headers = {"Authorization": "Bearer " + first["secret"]}
        receipt = self.request("POST", "/v1/telemetry", event, headers)[1]
        self.server.store = Store(self.path)
        result = self.request("POST", "/v1/telemetry/batch", {"events": [event, event]}, headers)[1]["results"]
        self.assertEqual(result, [{**receipt, "status": 201}] * 2)
        self.assertEqual(self.request("POST", f"/v1/projects/{first['id']}/telemetry", event, headers)[1], receipt)
        conflict = self.request("POST", "/v1/telemetry/batch",
                                {"events": [self.batch_event(payload={"different": 1})]}, headers)[1]["results"][0]
        self.assertEqual(conflict["status"], 409)
        self.assertEqual(self.request("POST", "/v1/telemetry", self.batch_event(distro_id="different"), headers)[0], 409)
        self.assertEqual(self.request("POST", "/v1/telemetry", event,
                                      {"Authorization": "Bearer " + second["secret"]})[0], 201)
        self.assertEqual(len(self.request("GET", "/api/telemetry")[1]["events"]), 2)
        catalogue = self.request("GET", f"/api/projects/{first['id']}/event-types")[1]["event_types"]
        self.assertTrue(all(metric["path"] != "/different" for metric in catalogue[0]["metrics"]))
        self.request("PATCH", f"/api/projects/{first['id']}", {"allowed_event_types": []})
        self.assertEqual(self.request("POST", "/v1/telemetry", event, headers)[0], 403)

    def test_batch_database_failure_rolls_back_all_writes(self):
        self.login()
        project = self.project()
        with patch("appmagnifique.server.dashboards.record_metrics",
                   side_effect=[None, RuntimeError("simulated storage failure")]), patch("logging.exception"):
            status = self.request("POST", "/v1/telemetry/batch",
                                  {"events": [self.batch_event("one"), self.batch_event("two")]},
                                  {"Authorization": "Bearer " + project["secret"]})[0]
        self.assertEqual(status, 500)
        self.assertEqual(self.request("GET", "/api/telemetry")[1]["events"], [])

    def test_concurrent_batch_retries_have_one_stored_event(self):
        self.login()
        project = self.project()
        event = self.batch_event("concurrent")
        headers = {"Authorization": "Bearer " + project["secret"]}
        with ThreadPoolExecutor(max_workers=8) as pool:
            responses = list(pool.map(lambda _: self.request("POST", "/v1/telemetry/batch",
                                                            {"events": [event]}, headers), range(8)))
        self.assertTrue(all(response[0] == 200 for response in responses))
        receipts = [response[1]["results"][0] for response in responses]
        self.assertTrue(all(receipt == receipts[0] for receipt in receipts))
        self.assertEqual(len(self.request("GET", "/api/telemetry")[1]["events"]), 1)

    def test_project_event_allowlist_validation_auth_and_atomic_updates(self):
        self.login()
        project = self.project()
        path = f"/api/projects/{project['id']}"
        for invalid in (None, {}, "request", [None], [42], [""], [" "], ["x" * 101], ["a"] * 101):
            with self.subTest(invalid=invalid):
                self.assertEqual(self.request("PATCH", path,
                                              {"name": "Not saved", "allowed_event_types": invalid})[0], 400)
                self.assertEqual(self.request("POST", "/api/projects",
                                              {"name": "Invalid", "allowed_event_types": invalid})[0], 400)
        listed = self.request("GET", "/api/projects")[1]["projects"]
        self.assertEqual(len(listed), 1)
        self.assertEqual(listed[0]["name"], project["name"])
        self.assertIn("request", listed[0]["allowed_event_types"])
        self.assertEqual(self.request("PATCH", path, {"allowed_event_types": []},
                                      {"X-CSRF-Token": ""})[0], 403)
        self.cookie, self.csrf = "", ""
        self.assertEqual(self.request("PATCH", path, {"allowed_event_types": []})[0], 401)

    def test_environment_project_event_settings_survive_sync_and_restrict_mutations(self):
        self.login()
        credentials = {"Configured": "environment-unique-secret"}
        self.server.project_credentials = self.store.sync_projects(credentials)
        project = self.request("GET", "/api/projects")[1]["projects"][0]
        project["secret"] = credentials["Configured"]
        path = f"/api/projects/{project['id']}"
        self.assertEqual(project["allowed_event_types"], [])
        self.assertEqual(self.ingest(project, secret_only=True)[0], 403)
        self.assertEqual(self.request("PATCH", path, {"allowed_event_types": ["request"]})[0], 200)
        for data in ({"name": "No"}, {"enabled": False},
                     {"allowed_event_types": [], "name": "No"}):
            self.assertEqual(self.request("PATCH", path, data)[0], 409)
        self.assertEqual(self.request("DELETE", path)[0], 409)
        self.assertEqual(self.request("POST", path + "/secret", {})[0], 409)
        self.server.store = Store(self.path)
        self.server.project_credentials = self.server.store.sync_projects(credentials)
        self.assertEqual(self.ingest(project, secret_only=True)[0], 201)
        self.assertEqual(self.ingest(project, {"type": "unknown", "payload": {}}, secret_only=True)[0], 403)
        self.assertEqual(self.request("GET", "/api/projects")[1]["projects"][0]["allowed_event_types"], ["request"])

    def test_secret_only_ingestion_tracks_rotation_pause_delete_and_stable_history(self):
        self.login()
        project = self.project()
        self.assertEqual(self.ingest(project, secret_only=True)[0], 201)
        self.request("PATCH", f"/api/projects/{project['id']}", {"enabled": False})
        self.assertEqual(self.ingest(project, secret_only=True)[0], 401)
        self.request("PATCH", f"/api/projects/{project['id']}", {"enabled": True, "name": "Renamed"})
        rotated = self.request("POST", f"/api/projects/{project['id']}/secret", {})[1]["secret"]
        self.assertEqual(self.ingest(project, secret_only=True)[0], 401)
        self.server.store = Store(self.path)
        self.assertEqual(self.ingest(project, secret=rotated, secret_only=True)[0], 201)
        events = self.request("GET", "/api/telemetry")[1]["events"]
        self.assertEqual([event["project_id"] for event in events], [project["id"]] * 2)
        self.request("DELETE", f"/api/projects/{project['id']}")
        self.assertEqual(self.ingest(project, secret=rotated, secret_only=True)[0], 401)

    def test_duplicate_secrets_are_rejected_and_legacy_duplicates_fail_closed(self):
        self.login()
        first, second = self.project(), self.project("Second")
        self.assertEqual(self.request("POST", "/api/projects",
                                      {"name": "Duplicate", "secret": first["secret"]})[0], 409)
        self.assertEqual(self.request("POST", f"/api/projects/{second['id']}/secret",
                                      {"secret": first["secret"]})[0], 409)
        self.assertEqual(self.ingest(second, secret_only=True)[0], 201)
        with self.store.connect() as db:
            db.execute("UPDATE projects SET secret_hash = ? WHERE id = ?",
                       (hashlib.sha256(first["secret"].encode()).hexdigest(), second["id"]))
        self.server.store = Store(self.path)
        self.assertEqual(self.ingest(first, secret_only=True)[0], 401)
        self.assertEqual(self.ingest(first)[0], 201)
        self.request("POST", f"/api/projects/{second['id']}/secret", {})
        self.assertEqual(self.ingest(first, secret_only=True)[0], 201)

    def test_secret_only_environment_credentials_remain_authoritative(self):
        credentials = {"App one": "unique-secret-for-app-one", "App two": "unique-secret-for-app-two"}
        self.server.project_credentials = self.store.sync_projects(credentials)
        with self.store.connect() as db:
            db.execute("UPDATE projects SET allowed_event_types = ?", (json.dumps(["request"]),))
            projects = {row["name"]: dict(row) for row in db.execute("SELECT * FROM projects")}
            db.execute("UPDATE projects SET secret_hash = 'tampered'")
        for name, secret in credentials.items():
            project = {**projects[name], "secret": secret}
            self.assertEqual(self.ingest(project, secret_only=True)[0], 201)
        first = {**projects["App one"], "secret": credentials["App one"]}
        self.server.project_credentials = self.store.sync_projects({"App one": "rotated-environment-secret"})
        self.assertEqual(self.ingest(first, secret_only=True)[0], 401)
        self.assertEqual(self.ingest(first, secret="rotated-environment-secret", secret_only=True)[0], 201)
        removed = {**projects["App two"], "secret": credentials["App two"]}
        self.assertEqual(self.ingest(removed, secret_only=True)[0], 401)
        self.server.project_credentials = self.store.sync_projects({})
        self.assertEqual(self.ingest(first, secret="rotated-environment-secret", secret_only=True)[0], 401)
        with self.store.connect() as db:
            self.assertEqual(db.execute("SELECT COUNT(*) FROM telemetry").fetchone()[0], 3)

    def test_static_portal_and_health(self):
        self.assertEqual(self.request("GET", "/health")[1], {"status": "ok"})
        for path, marker in (
            ("/", b"Telemetry dashboard"),
            ("/projects", b'id="projects-page"'),
            ("/dashboards", b'id="dashboards-page"'),
            ("/events", b'id="events-page"'),
            ("/moderation", b'id="moderation-page"'),
            ("/app.js", b"loadEvents"),
            ("/moderation.js", b"loadModeration"),
            ("/theme.js", b"appmagnifique.theme"),
            ("/style.css", b":root"),
        ):
            status, body, headers = self.request("GET", path)
            self.assertEqual(status, 200)
            self.assertIn(marker, body)
            self.assertEqual(headers["X-Content-Type-Options"], "nosniff")
            self.assertIn("script-src 'self'", headers["Content-Security-Policy"])
            self.assertEqual(headers["Cache-Control"], "no-store")
            if path in ("/", "/projects", "/dashboards", "/events", "/moderation"):
                self.assertEqual(headers["Content-Type"], "text/html; charset=utf-8")
        for path in ("/missing", "/projects/missing", "/dashboards/missing", "/events/missing", "/moderation/missing"):
            self.assertEqual(self.request("GET", path)[0], 404)
        with patch.dict(os.environ, {"APPMAGNIFIQUE_TLS_CERT": "",
                                     "APPMAGNIFIQUE_PORT": str(self.server.server_port)}):
            healthcheck()

    def test_branding_assets_are_public_and_have_browser_mime_types(self):
        for path in ("/favicon.svg", "/logo.svg", "/logo-dark.svg", "/icon.svg"):
            status, body, headers = self.request("GET", path)
            self.assertEqual(status, 200)
            self.assertEqual(headers["Content-Type"], "image/svg+xml; charset=utf-8")
            self.assertIn(b"<svg", body)
        status, body, headers = self.request("GET", "/site.webmanifest")
        self.assertEqual(status, 200)
        self.assertEqual(headers["Content-Type"], "application/manifest+json; charset=utf-8")
        self.assertEqual(json.loads(body)["icons"][0]["src"], "/icon.svg")

    def test_adminlte_assets_are_local_and_explicitly_served(self):
        for path, mime, marker in (
            ("/vendor/adminlte.min.css", "text/css", b"AdminLTE"),
            ("/vendor/adminlte.min.js", "text/javascript", b"AdminLTE"),
            ("/vendor/bootstrap.bundle.min.js", "text/javascript", b"Bootstrap"),
            ("/vendor/bootstrap-icons.min.css", "text/css", b"bootstrap-icons"),
            ("/vendor/fonts/bootstrap-icons.woff2", "font/woff2", b"wOF2"),
            ("/vendor/fonts/bootstrap-icons.woff", "font/woff", b"wOFF"),
            ("/vendor/LICENSES.txt", "text/plain", b"MIT"),
        ):
            status, body, headers = self.request("GET", path)
            self.assertEqual(status, 200)
            self.assertIn(marker, body)
            self.assertEqual(headers["Content-Type"].split(";")[0], mime)
        for path in ("/vendor/missing", "/vendor/../server.py", "/vendor/../../package.json"):
            self.assertEqual(self.request("GET", path)[0], 404)

    def test_admin_auth_csrf_logout_and_expiry(self):
        self.assertEqual(self.request("GET", "/api/projects")[0], 401)
        self.assertEqual(self.request("POST", "/api/login", {"password": "bad"})[0], 401)
        self.login()
        self.assertEqual(self.request("GET", "/api/session")[1]["csrf"], self.csrf)
        self.assertEqual(self.request("POST", "/api/projects", {"name": "No"}, {"X-CSRF-Token": ""})[0], 403)
        self.assertEqual(self.request("POST", "/api/logout")[0], 200)
        self.assertEqual(self.request("GET", "/api/projects")[0], 401)
        self.login()
        for session in self.server.sessions.values():
            session["expires"] = time.time() - 1
        self.assertEqual(self.request("GET", "/api/session")[0], 401)

    def test_login_origin_rate_limit_and_secure_cookie(self):
        self.assertEqual(self.request("POST", "/api/login", {"password": "test-admin-password-long"},
                                      {"Origin": "https://unrelated.example"})[0], 403)
        for _ in range(10):
            self.assertEqual(self.request("POST", "/api/login", {"password": "bad"})[0], 401)
        self.assertEqual(self.request("POST", "/api/login", {"password": "test-admin-password-long"})[0], 429)
        self.server.login_attempts.clear()
        self.server.secure_cookie = True
        status, _, headers = self.request("POST", "/api/login", {"password": "test-admin-password-long"})
        self.assertEqual(status, 200)
        self.assertIn("; Secure", headers["Set-Cookie"])
        self.assertIn("HttpOnly; SameSite=Strict", headers["Set-Cookie"])

    def test_registration_and_no_secret_in_reads(self):
        self.login()
        project = self.project(secret="custom-secret-12345678")
        status, value, _ = self.request("GET", "/api/projects")
        self.assertEqual(status, 200)
        self.assertEqual(value["projects"][0]["event_count"], 0)
        self.assertNotIn("secret", value["projects"][0])
        self.assertNotIn("secret_hash", value["projects"][0])
        with self.store.connect() as db:
            row = db.execute("SELECT * FROM projects").fetchone()
            self.assertNotEqual(row["secret_hash"], project["secret"])
            self.assertEqual(len(row["secret_hash"]), 64)
        for body in ({"name": ""}, {"name": "x", "secret": "short"}, {"name": 1},
                     {"name": "x", "secret": "long secret with spaces"},
                     {"name": "x", "secret": "é" * 16}):
            self.assertEqual(self.request("POST", "/api/projects", body)[0], 400)

    def test_only_registered_authorized_enabled_projects_ingest(self):
        self.login()
        project = self.project()
        unknown = dict(project, id="f" * 32)
        self.assertEqual(self.ingest(unknown)[0], 401)
        self.assertEqual(self.ingest(project, secret="wrong")[0], 401)
        self.assertEqual(self.request("POST", f"/v1/projects/{project['id']}/telemetry",
                                      {"payload": {}})[0], 401)
        self.assertEqual(self.ingest(project)[0], 201)
        self.assertEqual(self.request("PATCH", f"/api/projects/{project['id']}", {"enabled": False})[0], 200)
        self.assertEqual(self.ingest(project)[0], 401)
        self.request("PATCH", f"/api/projects/{project['id']}", {"enabled": True})
        self.assertEqual(self.ingest(project)[0], 201)
        self.assertEqual(self.request("GET", "/api/projects")[1]["projects"][0]["event_count"], 2)

    def test_rotation_rename_and_delete_cascade(self):
        self.login()
        project = self.project()
        self.ingest(project)
        self.request("PATCH", f"/api/projects/{project['id']}", {"name": "Renamed"})
        self.assertEqual(self.request("GET", "/api/projects")[1]["projects"][0]["name"], "Renamed")
        status, result, _ = self.request("POST", f"/api/projects/{project['id']}/secret", {})
        self.assertEqual(status, 200)
        self.assertEqual(self.ingest(project)[0], 401)
        self.assertEqual(self.ingest(project, secret=result["secret"])[0], 201)
        self.assertEqual(self.request("DELETE", f"/api/projects/{project['id']}")[0], 200)
        self.assertEqual(self.ingest(project, secret=result["secret"])[0], 401)
        self.assertEqual(self.request("GET", "/api/telemetry")[1]["events"], [])
        with self.store.connect() as db:
            self.assertEqual(db.execute("SELECT COUNT(*) FROM telemetry").fetchone()[0], 0)

    def test_validation_and_timestamp_normalization(self):
        self.login()
        project = self.project()
        for body in ({"payload": []}, {"payload": {}, "type": ""},
                     {"payload": {}, "timestamp": "invalid"}, {"payload": {}, "timestamp": None},
                     {"payload": {}, "timestamp": "2026-12-27T08:00:00"}):
            self.assertEqual(self.ingest(project, {"type": "event", "payload": {}, **body})[0], 400)
        status, _, _ = self.ingest(project, {"type": "event", "payload": {"nested": [1, True, None]},
                                            "timestamp": "2026-12-27T09:00:00+01:00"})
        self.assertEqual(status, 201)
        event = self.request("GET", "/api/telemetry")[1]["events"][0]
        self.assertEqual(event["occurred_at"], "2026-12-27T08:00:00+00:00")
        self.assertEqual(event["type"], "event")
        self.assertEqual(event["payload"], {"nested": [1, True, None]})
        self.assertEqual(event["client_id"], "client-123")
        self.assertEqual(event["client_public_key"], "test-public-key")
        self.assertEqual(event["distro_id"], "test-distro")
        self.assertEqual(self.request("GET", "/api/projects")[1]["projects"][0]["event_count"], 1)

    def test_project_and_type_filters_and_cursor_pagination(self):
        self.login()
        first, second = self.project(), self.project("Second")
        for project, kind in ((first, "a"), (second, "a"), (first, "b"), (first, "a")):
            self.assertEqual(self.ingest(project, {"type": kind, "payload": {}})[0], 201)
        result = self.request("GET", f"/api/telemetry?project_id={first['id']}&type=a&limit=1")[1]
        self.assertEqual(len(result["events"]), 1)
        self.assertEqual(result["events"][0]["project_id"], first["id"])
        before = result["next_before"]
        older = self.request("GET", f"/api/telemetry?project_id={first['id']}&type=a&limit=1&before={before}")[1]
        self.assertLess(older["events"][0]["id"], before)
        self.assertIsNone(older["next_before"])
        self.assertEqual(len(self.request("GET", "/api/telemetry")[1]["events"]), 4)
        for query in ("limit=0", "limit=101", "before=-1", "limit=abc"):
            self.assertEqual(self.request("GET", "/api/telemetry?" + query)[0], 400)
        self.assertEqual(self.request("GET", "/api/telemetry?type=%27%20OR%201=1--")[1]["events"], [])
        self.assertEqual(self.ingest(second, {"type": "other", "payload": {}})[0], 201)
        self.assertEqual(self.ingest(self.project("Excluded"), {"type": "a", "payload": {}})[0], 201)
        filters = urlencode({"project_id": [first["id"], second["id"], first["id"]],
                             "type": ["a", "b"], "limit": 2}, doseq=True)
        rows = []
        cursor = ""
        while True:
            result = self.request("GET", "/api/telemetry?" + filters + cursor)[1]
            rows.extend(result["events"])
            if result["next_before"] is None:
                break
            cursor = "&before=" + str(result["next_before"])
        self.assertEqual(len(rows), 4)
        self.assertEqual(len({row["id"] for row in rows}), 4)
        self.assertEqual({row["project_id"] for row in rows}, {first["id"], second["id"]})
        self.assertEqual({row["type"] for row in rows}, {"a", "b"})

    def test_filter_options_include_configured_historical_and_deleted_values(self):
        self.assertEqual(self.request("GET", "/api/filter-options")[0], 401)
        self.login()
        project = self.project()
        self.ingest(project, {"type": "other", "payload": {}})
        self.request("PATCH", f"/api/projects/{project['id']}", {"allowed_event_types": ["new.type"]})
        incoming.record(self.store, time.time() - 10, "POST", "/v1/telemetry", 418,
                        (project["id"], project["name"]), "")
        status, result, _ = self.request("GET", "/api/filter-options")
        self.assertEqual(status, 200)
        self.assertEqual(result["event_types"], ["new.type", "other"])
        self.assertIn(418, result["statuses"])
        self.assertIn({"id": project["id"], "name": project["name"]}, result["incoming_projects"])
        self.request("DELETE", f"/api/projects/{project['id']}")
        result = self.request("GET", "/api/filter-options")[1]
        self.assertIn({"id": project["id"], "name": project["name"]}, result["incoming_projects"])
        self.assertEqual(self.request("GET", "/filters.js")[0], 200)

    def test_malformed_oversized_and_non_json_requests(self):
        self.login()
        for raw in ('[]', '{"name":NaN}', '{"name":1e999}', '{"name":"\\ud800"}', '{', '{"name":'):
            self.assertEqual(self.request("POST", "/api/projects", raw=raw,
                                          headers={"Content-Type": "application/json"})[0], 400)
        self.assertEqual(self.request("POST", "/api/projects", raw='{"name":"x"}')[0], 415)
        self.assertEqual(self.request("POST", "/api/projects", raw=" " * (MAX_BODY + 1),
                                      headers={"Content-Type": "application/json"})[0], 413)
        self.assertEqual(self.request("POST", "/api/projects", raw="{}",
                                      headers={"Content-Type": "application/json", "Transfer-Encoding": "chunked"})[0], 400)
        self.assertEqual(self.request("POST", "/api/projects")[0], 400)

    def test_invalid_update_rolls_back_and_missing_project(self):
        self.login()
        project = self.project()
        self.assertEqual(self.request("PATCH", f"/api/projects/{project['id']}",
                                      {"name": "Changed", "enabled": "yes"})[0], 400)
        self.assertEqual(self.request("GET", "/api/projects")[1]["projects"][0]["name"], "First project")
        self.assertEqual(self.request("PATCH", "/api/projects/" + "a" * 32, {"name": "x"})[0], 404)

    def test_persistence_on_database_reopen(self):
        self.login()
        project = self.project()
        self.ingest(project)
        self.server.store = Store(self.path)
        self.assertEqual(self.request("GET", "/api/projects")[1]["projects"][0]["event_count"], 1)
        self.assertEqual(self.ingest(project)[0], 201)

    def test_ingestion_does_not_require_admin_session(self):
        self.login()
        project = self.project()
        self.cookie = ""
        self.csrf = ""
        self.assertEqual(self.ingest(project)[0], 201)
        self.assertEqual(self.request("GET", "/api/telemetry")[0], 401)

    def test_http_and_untrusted_forwarded_headers_are_rejected_without_storing(self):
        self.login()
        project = self.project()
        path = f"/v1/projects/{project['id']}/telemetry"
        event = {"type": "request", "payload": {}, "client_id": "client", "distro_id": "test-distro",
                 "client_public_key": "public-key", "timestamp": "2026-12-27T08:00:00Z"}
        authorization = {"Authorization": "Bearer " + project["secret"]}
        for protocol in ("", "http", "https,http", "https, https"):
            status, value, _ = self.request("POST", path, event,
                                            {**authorization, "X-Forwarded-Proto": protocol})
            self.assertEqual(status, 403)
            self.assertIn("HTTPS", value["error"])
        self.server.trusted_proxies = set()
        self.assertEqual(self.request("POST", path, event, authorization)[0], 403)
        self.assertEqual(self.request("POST", path, event,
                                      {**authorization, "Forwarded": "proto=https"})[0], 403)
        self.assertEqual(self.request("GET", "/api/projects")[1]["projects"][0]["event_count"], 0)
        self.server.trusted_proxies = {ipaddress.ip_address("127.0.0.1")}
        self.assertEqual(self.request("POST", path, event, authorization)[0], 201)

    def test_duplicate_forwarded_protocol_is_rejected(self):
        self.login()
        project = self.project()
        connection = http.client.HTTPConnection(*self.server.server_address, timeout=5)
        raw = json.dumps({"type": "event", "payload": {}, "client_id": "client", "distro_id": "test-distro",
                          "client_public_key": "key", "timestamp": "2026-12-27T08:00:00Z"})
        connection.putrequest("POST", f"/v1/projects/{project['id']}/telemetry")
        for protocol in ("https", "https"):
            connection.putheader("X-Forwarded-Proto", protocol)
        connection.putheader("Authorization", "Bearer " + project["secret"])
        connection.putheader("Content-Type", "application/json")
        connection.putheader("Content-Length", str(len(raw)))
        connection.endheaders(raw.encode())
        response = connection.getresponse()
        self.assertEqual(response.status, 403)
        response.read()
        connection.close()

    def test_required_event_fields_and_metadata_validation(self):
        self.login()
        project = self.project()
        path = f"/v1/projects/{project['id']}/telemetry"
        event = {"type": "request", "payload": {}, "client_id": "client", "distro_id": "test-distro",
                 "client_public_key": "public-key", "timestamp": "2026-12-27T08:00:00Z"}
        headers = {"Authorization": "Bearer " + project["secret"]}
        for field in event:
            invalid = {key: value for key, value in event.items() if key != field}
            self.assertEqual(self.request("POST", path, invalid, headers)[0], 400, field)
        for field, limit in (("client_id", 256), ("client_public_key", 16384)):
            for value in (None, 123, {}, "", "   ", "x" * (limit + 1)):
                self.assertEqual(self.request("POST", path, {**event, field: value}, headers)[0], 400)
        self.assertEqual(self.request("GET", "/api/telemetry")[1]["events"], [])
        public_key = "-----BEGIN PUBLIC KEY-----\nexample-public-key\n-----END PUBLIC KEY-----"
        self.assertEqual(self.request("POST", path, {**event, "client_public_key": public_key}, headers)[0], 201)
        self.assertEqual(self.request("GET", "/api/telemetry")[1]["events"][0]["client_public_key"], public_key)

    def test_existing_database_migrates_without_losing_telemetry(self):
        old_path = Path(self.temp.name) / "old.sqlite3"
        with closing(sqlite3.connect(old_path)) as db:
            db.executescript("""
                CREATE TABLE projects (id TEXT PRIMARY KEY, name TEXT NOT NULL,
                    secret_hash TEXT NOT NULL, enabled INTEGER NOT NULL, created_at TEXT NOT NULL);
                CREATE TABLE telemetry (id INTEGER PRIMARY KEY AUTOINCREMENT,
                    project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
                    type TEXT NOT NULL, payload TEXT NOT NULL, occurred_at TEXT NOT NULL,
                    received_at TEXT NOT NULL);
                INSERT INTO projects VALUES ('old', 'Legacy', 'hash', 1, '2026-12-27');
                INSERT INTO telemetry (project_id, type, payload, occurred_at, received_at)
                    VALUES ('old', 'old-event', '{"duration":12}', '2026-12-27', '2026-12-27');
                CREATE TABLE dashboards (id TEXT PRIMARY KEY, name TEXT NOT NULL, created_at TEXT NOT NULL);
                INSERT INTO dashboards VALUES ('old-page', 'Existing page', '2026-12-27');
            """)
        store = Store(old_path)
        with store.connect() as db:
            row = dict(db.execute("SELECT * FROM telemetry").fetchone())
            self.assertEqual(row["type"], "old-event")
            self.assertIsNone(row["client_id"])
            self.assertIsNone(row["client_public_key"])
            self.assertIsNone(row["distro_id"])
            self.assertIsNone(row["event_id"])
            self.assertEqual(dashboards.page(db, "old-page")["name"], "Existing page")
            self.assertIsNone(dashboards.page(db, "old-page")["folder_id"])
            self.assertEqual(db.execute("SELECT allowed_event_types FROM projects WHERE id = 'old'").fetchone()[0], "[]")
            self.assertEqual(dashboards.catalogue(db, "old")["event_types"][0]["metrics"][1]["path"], "/duration")
        Store(old_path)
        with store.connect() as db:
            self.assertEqual(db.execute("SELECT COUNT(*) FROM telemetry").fetchone()[0], 1)

    def test_native_tls_accepts_ingestion_without_forwarded_headers(self):
        openssl = shutil.which("openssl")
        if not openssl and os.name == "nt":
            candidate = Path(os.environ.get("ProgramFiles", r"C:\Program Files")) / "Git" / "usr" / "bin" / "openssl.exe"
            if candidate.is_file():
                openssl = str(candidate)
        if not openssl:
            self.skipTest("OpenSSL is needed only to generate this test's temporary certificate.")
        cert, key = Path(self.temp.name) / "cert.pem", Path(self.temp.name) / "key.pem"
        subprocess.run([openssl, "req", "-x509", "-newkey", "rsa:2048", "-nodes",
                        "-keyout", str(key), "-out", str(cert), "-days", "1",
                        "-subj", "/CN=localhost", "-addext", "subjectAltName=IP:127.0.0.1,DNS:localhost"],
                       check=True, capture_output=True, timeout=30)
        context = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
        context.minimum_version = ssl.TLSVersion.TLSv1_2
        context.load_cert_chain(cert, key)
        self.server.shutdown()
        self.server.server_close()
        self.thread.join()
        self.server = Server(("127.0.0.1", 0), self.store, "test-admin-password-long", tls_context=context)
        self.thread = threading.Thread(target=self.server.serve_forever, daemon=True)
        self.thread.start()
        self.tls_client_context = ssl.create_default_context(cafile=str(cert))
        self.login()
        project = self.project()
        event = {"type": "tls-event", "payload": {}, "client_id": "client", "distro_id": "test-distro",
                 "client_public_key": "public-key", "timestamp": "2026-12-27T08:00:00Z"}
        status, _, headers = self.request("POST", f"/v1/projects/{project['id']}/telemetry", event,
                                          {"Authorization": "Bearer " + project["secret"], "X-Forwarded-Proto": ""})
        self.assertEqual(status, 201)
        self.assertEqual(headers["Strict-Transport-Security"], "max-age=31536000")
        self.assertEqual(self.request("GET", "/api/telemetry")[1]["events"][0]["type"], "tls-event")
        status, result, _ = self.request("GET", "/v1/clients/status?client_id=client",
                                         headers={"Authorization": "Bearer " + project["secret"], "X-Forwarded-Proto": ""})
        self.assertEqual((status, result["status"]), (200, "allowed"))
        with patch.dict(os.environ, {"APPMAGNIFIQUE_TLS_CERT": str(cert),
                                     "APPMAGNIFIQUE_PORT": str(self.server.server_port)}):
            healthcheck()

    def dashboard(self, name="Service health"):
        status, result, _ = self.request("POST", "/api/dashboards", {"name": name})
        self.assertEqual(status, 201)
        return result

    def graph(self, page, project, **overrides):
        config = {"title": "Duration", "project_id": project["id"], "event_type": "request",
                  "metric": "/duration", "chart_type": "bar", "aggregation": "sum",
                  "time_range": 0, "group_by": "all", **overrides}
        status, result, _ = self.request("POST", f"/api/dashboards/{page['id']}/panels", config)
        self.assertEqual(status, 201, result)
        return result

    def graph_data(self, page, panel):
        return self.request("GET", f"/api/dashboards/{page['id']}/panels/{panel['id']}/data")

    def test_client_status_lifecycle_project_scope_and_read_only_checks(self):
        self.login()
        first, second = self.project(), self.project("Second")
        client_id = "client /?&%+#ü"
        path = "/v1/clients/status?" + urlencode({"client_id": client_id})

        def check(project):
            return self.request("GET", path, headers={"Authorization": "Bearer " + project["secret"],
                                                      "Cookie": "", "X-CSRF-Token": ""})

        status, result, headers = check(first)
        self.assertEqual((status, result["status"]), (404, "not_found"))
        self.assertEqual(headers["Cache-Control"], "no-store")
        self.assertEqual(self.ingest(first, {"type": "request", "payload": {}, "client_id": client_id})[0], 201)
        status, result, _ = check(first)
        self.assertEqual(status, 200)
        self.assertEqual(result, {"client_id": client_id, "status": "allowed"})
        self.assertEqual(check(second)[0], 404)
        self.request("PATCH", "/api/moderation/client", {"client_id": client_id, "banned": True})
        self.server.store = Store(self.path)
        for project in (first, second):
            status, result, _ = check(project)
            self.assertEqual((status, result["status"]), (403, "banned"))
            self.assertIn("banned", result["error"])
        self.request("PATCH", "/api/moderation/client", {"client_id": client_id, "banned": False})
        self.assertEqual(check(first)[0], 200)
        self.assertEqual(check(second)[0], 404)
        self.request("PATCH", "/api/moderation/client", {"client_id": "unseen", "banned": True})
        unseen = "/v1/clients/status?client_id=unseen"
        headers = {"Authorization": "Bearer " + first["secret"]}
        self.assertEqual(self.request("GET", unseen, headers=headers)[0], 403)
        self.request("PATCH", "/api/moderation/client", {"client_id": "unseen", "banned": False})
        self.assertEqual(self.request("GET", unseen, headers=headers)[0], 404)
        with self.store.connect() as db:
            self.assertEqual(db.execute("SELECT COUNT(*) FROM telemetry").fetchone()[0], 1)
            self.assertEqual(db.execute("SELECT COUNT(*) FROM metric_catalogue").fetchone()[0], 0)

    def test_client_status_https_auth_validation_and_secret_rotation(self):
        self.login()
        project = self.project()
        self.ingest(project)
        path = "/v1/clients/status?client_id=client-123"
        headers = {"Authorization": "Bearer " + project["secret"]}
        self.assertEqual(self.request("GET", path)[0], 401)
        self.assertEqual(self.request("GET", path, headers={"Authorization": "Bearer wrong"})[0], 401)
        for protocol in ("", "http", "https,http"):
            status, result, _ = self.request("GET", path, headers={**headers, "X-Forwarded-Proto": protocol})
            self.assertEqual(status, 403)
            self.assertIn("HTTPS", result["error"])
            self.assertNotIn("status", result)
        for suffix in ("", "?client_id=", "?client_id=%20", "?client_id=" + "a" * 257):
            self.assertEqual(self.request("GET", "/v1/clients/status" + suffix, headers=headers)[0], 400)
        normalized = "/v1/clients/status?" + urlencode({"client_id": " client-123 "})
        self.assertEqual(self.request("GET", normalized, headers=headers)[1]["client_id"], "client-123")
        for method in ("POST", "PATCH", "DELETE"):
            self.assertEqual(self.request(method, path, headers=headers)[0], 405)
        replacement = self.request("POST", f"/api/projects/{project['id']}/secret", {})[1]["secret"]
        self.assertEqual(self.request("GET", path, headers=headers)[0], 401)
        headers = {"Authorization": "Bearer " + replacement}
        self.assertEqual(self.request("GET", path, headers=headers)[0], 200)
        self.request("PATCH", f"/api/projects/{project['id']}", {"enabled": False})
        self.assertEqual(self.request("GET", path, headers=headers)[0], 401)
        self.request("PATCH", f"/api/projects/{project['id']}", {"enabled": True})
        self.assertEqual(self.request("GET", path, headers=headers)[0], 200)
        self.request("DELETE", f"/api/projects/{project['id']}")
        self.assertEqual(self.request("GET", path, headers=headers)[0], 401)

    def test_client_status_environment_credentials_remain_authoritative(self):
        self.login()
        project = self.project("Status app")
        self.ingest(project)
        path = "/v1/clients/status?client_id=client-123"
        secret = "environment-status-project-secret"
        self.server.project_credentials = self.store.sync_projects({"Status app": secret})
        self.assertEqual(self.request("GET", path, headers={"Authorization": "Bearer " + project["secret"]})[0], 401)
        self.assertEqual(self.request("GET", path, headers={"Authorization": "Bearer " + secret})[0], 200)
        with self.store.connect() as db:
            digest = hashlib.sha256(b"unconfigured-database-secret").hexdigest()
            db.execute("UPDATE projects SET secret_hash = ? WHERE id = ?", (digest, project["id"]))
        self.assertEqual(self.request("GET", path, headers={"Authorization": "Bearer unconfigured-database-secret"})[0], 401)
        self.assertEqual(self.request("GET", path, headers={"Authorization": "Bearer " + secret})[0], 200)
        self.server.project_credentials = self.store.sync_projects({})
        self.assertEqual(self.request("GET", path, headers={"Authorization": "Bearer " + secret})[0], 401)

    def test_moderation_client_totals_distribution_search_and_pagination(self):
        self.login()
        first, second = self.project(), self.project("Second")
        repeated = {"type": "request", "payload": {}, "client_id": "alpha", "event_id": "repeat"}
        self.ingest(first, repeated)
        self.ingest(first, repeated)
        self.ingest(first, {"type": "request", "payload": {}, "client_id": "alpha"})
        self.ingest(first, {"type": "other", "payload": {}, "client_id": "alpha"})
        self.ingest(second, {"type": "request", "payload": {}, "client_id": "alpha"})
        self.ingest(first, {"type": "request", "payload": {}, "client_id": "beta"})
        special = 'client_%/ ?&<script>+#'
        self.ingest(first, {"type": "event", "payload": {}, "client_id": special})
        self.assertEqual(self.ingest(first, {"type": "not-allowed", "payload": {}, "client_id": "alpha"})[0], 403)
        status, listing, _ = self.request("GET", "/api/moderation/clients?limit=1")
        self.assertEqual(status, 200)
        self.assertEqual(listing["total"], 3)
        self.assertEqual([(row["client_id"], row["event_count"]) for row in listing["clients"]], [("alpha", 4)])
        self.assertFalse(listing["clients"][0]["banned"])
        self.assertEqual(listing["clients"][0]["projects"],
                         [{"id": first["id"], "name": first["name"]}, {"id": second["id"], "name": second["name"]}])
        self.assertEqual(self.request("GET", "/api/moderation/clients?limit=1&offset=1")[1]["clients"][0]["client_id"], "beta")
        detail = self.request("GET", "/api/moderation/client?client_id=alpha")[1]
        self.assertEqual(detail["event_count"], 4)
        self.assertEqual(detail["event_types"], [{"type": "request", "event_count": 3}, {"type": "other", "event_count": 1}])
        self.assertTrue(detail["first_received_at"])
        self.assertTrue(detail["last_received_at"])
        searched = self.request("GET", "/api/moderation/clients?" + urlencode({"search": "_%"}))[1]
        self.assertEqual([row["client_id"] for row in searched["clients"]], [special])
        self.assertEqual(self.request("GET", "/api/moderation/client?" + urlencode({"client_id": special}))[1]["event_count"], 1)
        for query in ("limit=0", "limit=101", "offset=-1", "offset=bad", "offset=2147483648", "search=" + "a" * 257):
            self.assertEqual(self.request("GET", "/api/moderation/clients?" + query)[0], 400)
        self.assertEqual(self.request("GET", "/api/moderation/client")[0], 400)
        self.assertEqual(self.request("GET", "/api/moderation/client?client_id=missing")[0], 404)

    def test_moderation_project_filter_scopes_counts_projects_and_distribution(self):
        self.login()
        first, second, empty = self.project(), self.project("Second"), self.project("Empty")
        for project, client, event_type in ((first, "shared", "request"), (first, "shared", "other"),
                                             (first, "first-only", "request"), (second, "shared", "event")):
            self.ingest(project, {"client_id": client, "type": event_type, "payload": {}})
        first_url = "/api/moderation/clients?" + urlencode({"project_id": first["id"], "limit": 1})
        listing = self.request("GET", first_url)[1]
        self.assertEqual(listing["total"], 2)
        self.assertEqual([(row["client_id"], row["event_count"]) for row in listing["clients"]], [("shared", 2)])
        self.assertEqual(listing["clients"][0]["projects"], [{"id": first["id"], "name": first["name"]}])
        self.assertEqual(self.request("GET", first_url + "&offset=1")[1]["clients"][0]["client_id"], "first-only")
        second_url = "/api/moderation/clients?" + urlencode({"project_id": second["id"], "search": "shared"})
        listing = self.request("GET", second_url)[1]
        self.assertEqual(listing["total"], 1)
        self.assertEqual(listing["clients"][0]["event_count"], 1)
        self.assertEqual(listing["clients"][0]["projects"], [{"id": second["id"], "name": second["name"]}])
        detail_url = "/api/moderation/client?" + urlencode({"project_id": second["id"], "client_id": "shared"})
        detail = self.request("GET", detail_url)[1]
        self.assertEqual((detail["event_count"], detail["project_id"]), (1, second["id"]))
        self.assertEqual(detail["event_types"], [{"type": "event", "event_count": 1}])
        unfiltered = self.request("GET", "/api/moderation/client?client_id=shared")[1]
        self.assertEqual(unfiltered["event_count"], 3)
        multi = urlencode({"project_id": [first["id"], second["id"], first["id"]], "limit": 1}, doseq=True)
        listing = self.request("GET", "/api/moderation/clients?" + multi)[1]
        self.assertEqual(listing["total"], 2)
        self.assertEqual(listing["clients"][0]["event_count"], 3)
        self.assertEqual({project["id"] for project in listing["clients"][0]["projects"]},
                         {first["id"], second["id"]})
        self.assertEqual(self.request("GET", "/api/moderation/clients?" + multi + "&offset=1")[1]["clients"][0]["client_id"],
                         "first-only")
        detail = self.request("GET", "/api/moderation/client?" + multi + "&client_id=shared")[1]
        self.assertEqual(detail["event_count"], 3)
        self.assertEqual(detail["project_ids"], [first["id"], second["id"]])
        self.assertEqual({item["type"] for item in detail["event_types"]}, {"request", "other", "event"})
        self.assertEqual(self.request("GET", "/api/moderation/clients?" + multi + "&project_id=missing")[0], 404)
        self.request("PATCH", "/api/moderation/client", {"client_id": "shared", "banned": True})
        self.assertTrue(self.request("GET", detail_url)[1]["banned"])
        self.assertTrue(self.request("GET", first_url)[1]["clients"][0]["banned"])
        for project in (first, second):
            self.assertEqual(self.ingest(project, {"client_id": "shared", "type": "request", "payload": {}})[0], 403)
        self.assertEqual(self.request("GET", "/api/moderation/clients?project_id=" + empty["id"])[1]["clients"], [])
        detail = self.request("GET", "/api/moderation/client?" + urlencode(
            {"project_id": empty["id"], "client_id": "first-only"}))[1]
        self.assertEqual((detail["event_count"], detail["event_types"]), (0, []))
        self.request("PATCH", "/api/moderation/client", {"client_id": "orphan", "banned": True})
        self.assertEqual(self.request("GET", "/api/moderation/clients?search=orphan")[1]["clients"][0]["projects"], [])
        self.assertEqual(self.request("GET", second_url.replace("search=shared", "search=orphan"))[1]["clients"], [])
        for path in ("/api/moderation/clients?project_id=missing", "/api/moderation/client?client_id=shared&project_id=missing"):
            self.assertEqual(self.request("GET", path)[0], 404)

    def test_moderation_bans_reject_all_ingestion_routes_and_preserve_history(self):
        self.login()
        first, second = self.project(), self.project("Second")
        original = self.batch_event("existing")
        self.assertEqual(self.ingest(first, original)[0], 201)
        body = {"client_id": original["client_id"], "banned": True}
        self.assertEqual(self.request("PATCH", "/api/moderation/client", body)[0], 200)
        self.server.store = Store(self.path)
        detail_url = "/api/moderation/client?" + urlencode({"client_id": original["client_id"]})
        detail = self.request("GET", detail_url)[1]
        self.assertTrue(detail["banned"])
        self.assertTrue(detail["banned_at"])
        self.assertEqual(detail["event_count"], 1)
        for project in (first, second):
            for secret_only in (False, True):
                status, error, _ = self.ingest(project, {**original, "payload": {"blocked_field": 1}}, secret_only=secret_only)
                self.assertEqual(status, 403)
                self.assertIn("banned", error["error"])
        self.assertEqual(self.ingest(first, original)[0], 403)
        self.assertEqual(self.ingest(first, {"client_id": " " + original["client_id"] + " "})[0], 403)
        allowed = self.batch_event("allowed", client_id="allowed-client")
        status, batch, _ = self.request("POST", "/v1/telemetry/batch", {"events": [original, allowed, original]},
                                       {"Authorization": "Bearer " + first["secret"]})
        self.assertEqual(status, 200)
        self.assertEqual([row["status"] for row in batch["results"]], [403, 201, 403])
        with self.store.connect() as db:
            self.assertEqual(db.execute("SELECT COUNT(*) FROM telemetry").fetchone()[0], 2)
            self.assertEqual(db.execute("SELECT COUNT(*) FROM metric_catalogue WHERE path = '/blocked_field'").fetchone()[0], 0)
        self.assertEqual(self.request("GET", detail_url)[1]["event_count"], 1)
        self.assertEqual(self.request("PATCH", "/api/moderation/client", {**body, "banned": False})[0], 200)
        self.assertEqual(self.ingest(second, self.batch_event("after-unban"), secret_only=True)[0], 201)
        self.assertFalse(self.request("GET", detail_url)[1]["banned"])
        self.assertEqual(self.request("GET", detail_url)[1]["event_count"], 2)

    def test_moderation_permissions_validation_and_bans_without_history(self):
        path = "/api/moderation/client"
        body = {"client_id": "client-123", "banned": True}
        for method, url, data in (("GET", "/api/moderation/clients", None),
                                  ("GET", path + "?client_id=client-123", None), ("PATCH", path, body)):
            self.assertEqual(self.request(method, url, data)[0], 401)
        self.login()
        self.assertEqual(self.request("PATCH", path, body, {"X-CSRF-Token": ""})[0], 403)
        for invalid in ({}, {**body, "banned": "true"}, {**body, "banned": 1},
                        {**body, "client_id": ""}, {**body, "client_id": " "},
                        {**body, "client_id": "a" * 257}, {**body, "extra": True}):
            self.assertEqual(self.request("PATCH", path, invalid)[0], 400)
        self.assertEqual(self.request("POST", path, body)[0], 405)
        self.assertEqual(self.request("PATCH", "/api/moderation/clients", body)[0], 405)
        project = self.project()
        self.ingest(project)
        self.assertEqual(self.request("PATCH", path, body)[0], 200)
        self.request("DELETE", "/api/projects/" + project["id"])
        listing = self.request("GET", "/api/moderation/clients")[1]["clients"]
        self.assertEqual(len(listing), 1)
        self.assertEqual((listing[0]["event_count"], listing[0]["banned"]), (0, True))
        self.assertEqual(self.request("GET", path + "?client_id=client-123")[1]["event_types"], [])
        self.request("PATCH", path, {**body, "banned": False})
        self.assertEqual(self.request("GET", "/api/moderation/clients")[1]["clients"], [])

    def test_event_type_alias_and_metric_union_are_project_scoped(self):
        self.login()
        first, second = self.project(), self.project("Other project")
        self.assertEqual(self.ingest(first, {"event_type": "request", "payload": {"duration": 10, "nested": {"a/b~c": 2}}})[0], 201)
        self.assertEqual(self.ingest(first, {"type": "request", "payload": {"status": "ok", "duration": "slow"}})[0], 201)
        self.ingest(first, {"type": "other", "payload": {"unrelated": 5}})
        self.ingest(second, {"type": "request", "payload": {"private": 5}})
        self.assertEqual(self.ingest(first, {"type": "request", "event_type": "wrong", "payload": {"rejected": 1}})[0], 400)
        self.assertEqual(self.ingest(first, {"type": "request", "payload": {"unauthorized": 1}}, secret="wrong")[0], 401)
        types = self.request("GET", f"/api/projects/{first['id']}/event-types")[1]["event_types"]
        request = next(item for item in types if item["type"] == "request")
        fields = {field["path"]: field for field in request["metrics"]}
        self.assertEqual(set(fields), {"$events", "/duration", "/nested/a~1b~0c", "/status"})
        self.assertEqual(fields["/duration"]["kinds"], ["number", "string"])
        self.assertTrue(fields["/duration"]["numeric"])
        self.assertNotIn("/unrelated", fields)
        self.server.store = Store(self.path)
        self.assertEqual(self.request("GET", f"/api/projects/{first['id']}/event-types")[1]["event_types"], types)

    def test_environment_project_configuration_validation(self):
        projects = {"App one": "unique-secret-for-app-one", "App two": "unique-secret-for-app-two"}
        self.assertEqual(load_projects(json.dumps(projects)), projects)
        self.assertEqual(load_projects(json.dumps([{key: value} for key, value in projects.items()])), projects)
        self.assertEqual(load_projects("[]"), {})
        self.assertEqual(load_projects("{}"), {})
        for invalid in ("", "null", '"string"', "{", '[["App","secret-value-123456"]]',
                        '[{"App":"secret-value-123456"},{"App":"another-secret-123456"}]',
                        '{"App":"secret-value-123456","App":"another-secret-123456"}',
                        '[{"App":"secret-value-123456","Other":"another-secret-123456"}]',
                        '{"App":"secret-value-123456","Other":"secret-value-123456"}',
                        '{" App":"secret-value-123456"}', '{"App":"short"}',
                        '{"App":null}', '{"App":"secret with whitespace"}', '{"":"secret-value-123456"}',
                        '{"App":"secret-\\u0000-value-123456"}'):
            with self.assertRaises(ValueError) as error:
                load_projects(invalid)
            self.assertNotIn("secret-value-123456", str(error.exception))

    def test_web_management_bypasses_environment_projects_at_startup(self):
        self.assertIsNone(load_project_configuration("web", "invalid project JSON"))
        self.assertEqual(load_project_configuration("environment", "[]"), {})
        with self.assertRaises(ValueError):
            load_project_configuration("unsupported", '{"App":"do-not-expose-this-secret"}')
        with (
            patch.dict(os.environ, {
                "APPMAGNIFIQUE_ADMIN_PASSWORD": "test-admin-password-long",
                "APPMAGNIFIQUE_PROJECT_MANAGEMENT": "web",
                "APPMAGNIFIQUE_PROJECTS": "invalid project JSON",
                "APPMAGNIFIQUE_DB": str(self.path),
            }, clear=True),
            patch("appmagnifique.server.Server") as factory,
        ):
            factory.return_value.server_address = ("127.0.0.1", 8080)
            factory.return_value.serve_forever.side_effect = KeyboardInterrupt
            main()
        self.assertIsNone(factory.call_args.args[6])
        factory.return_value.server_close.assert_called_once()

    def test_web_generated_secret_hashing_rotation_and_restart(self):
        self.login()
        project = self.project(name="Web project")
        self.assertRegex(project["secret"], r"^[a-f0-9]{64}$")
        self.assertEqual(self.request("GET", "/api/projects")[1]["management"], "portal")
        with self.store.connect() as db:
            digest = db.execute("SELECT secret_hash FROM projects WHERE id = ?",
                                (project["id"],)).fetchone()[0]
        self.assertEqual(digest, hashlib.sha256(project["secret"].encode()).hexdigest())
        self.assertNotEqual(digest, project["secret"])
        self.assertEqual(self.ingest(project)[0], 201)
        self.assertEqual(self.ingest(project, secret=digest)[0], 401)
        status, rotated, headers = self.request("POST", f"/api/projects/{project['id']}/secret", {})
        self.assertEqual(status, 200)
        self.assertEqual(headers["Cache-Control"], "no-store")
        self.assertRegex(rotated["secret"], r"^[a-f0-9]{64}$")
        self.assertNotEqual(rotated["secret"], project["secret"])
        self.assertEqual(self.ingest(project)[0], 401)
        self.assertEqual(self.ingest(project, secret=rotated["secret"])[0], 201)
        self.server.store = Store(self.path)
        self.assertEqual(self.ingest(project, secret=rotated["secret"])[0], 201)
        with self.server.store.connect() as db:
            saved = db.execute("SELECT secret_hash FROM projects WHERE id = ?",
                               (project["id"],)).fetchone()[0]
        self.assertEqual(saved, hashlib.sha256(rotated["secret"].encode()).hexdigest())
        listed = self.request("GET", "/api/projects")[1]
        self.assertNotIn(project["secret"], json.dumps(listed))
        self.assertNotIn(rotated["secret"], json.dumps(listed))
        self.assertNotIn("secret_hash", json.dumps(listed))

    def test_environment_credentials_isolate_projects_and_ignore_body_project(self):
        self.login()
        secrets_by_name = {"App one": "unique-secret-for-app-one", "App two": "unique-secret-for-app-two"}
        self.server.project_credentials = self.store.sync_projects(secrets_by_name)
        for project in self.request("GET", "/api/projects")[1]["projects"]:
            self.assertEqual(self.request("PATCH", f"/api/projects/{project['id']}",
                                          {"allowed_event_types": ["request"]})[0], 200)
        response = self.request("GET", "/api/projects")[1]
        self.assertEqual(response["management"], "environment")
        projects = {row["name"]: row for row in response["projects"]}
        first = {**projects["App one"], "secret": secrets_by_name["App one"]}
        second = {**projects["App two"], "secret": secrets_by_name["App two"]}
        self.assertEqual(self.ingest(first)[0], 201)
        self.assertEqual(self.ingest(second)[0], 201)
        self.assertEqual(self.ingest(second, secret=first["secret"])[0], 401)
        self.assertEqual(self.ingest(first, secret=second["secret"])[0], 401)
        self.assertEqual(self.ingest({**first, "id": "App%20one"})[0], 201)
        self.assertEqual(self.ingest(first, {"type": "request", "payload": {"project_id": second["id"]},
                                           "project_id": second["id"], "project": "App two"})[0], 201)
        events = self.request("GET", "/api/telemetry")[1]["events"]
        self.assertEqual(events[0]["project_id"], first["id"])
        self.assertEqual(len([event for event in events if event["project_id"] == second["id"]]), 1)
        with self.store.connect() as db:
            db.execute("UPDATE projects SET secret_hash = ? WHERE id = ?", ("tampered", first["id"]))
        self.assertEqual(self.ingest(first)[0], 201)
        self.cookie, self.csrf = "", ""
        self.assertEqual(self.request("GET", "/api/telemetry",
                                      headers={"Authorization": "Bearer " + first["secret"]})[0], 401)

    def test_environment_sync_rotation_removal_and_existing_data_preservation(self):
        self.login()
        project = self.project(name="App")
        self.ingest(project)
        page = self.dashboard()
        self.graph(page, project)
        self.server.project_credentials = self.store.sync_projects({"App": "new-project-secret-123456"})
        self.assertEqual(self.ingest(project)[0], 401)
        self.assertEqual(self.ingest(project, secret="new-project-secret-123456")[0], 201)
        self.assertEqual(self.request("GET", "/api/projects")[1]["projects"][0]["id"], project["id"])
        self.assertEqual(self.request("POST", "/api/projects", {"name": "Forbidden"})[0], 409)
        self.assertEqual(self.request("PATCH", f"/api/projects/{project['id']}", {"enabled": False})[0], 409)
        self.assertEqual(self.request("POST", f"/api/projects/{project['id']}/secret", {})[0], 409)
        self.assertEqual(self.request("DELETE", f"/api/projects/{project['id']}")[0], 409)
        self.server.project_credentials = self.store.sync_projects({})
        self.assertEqual(self.ingest(project, secret="new-project-secret-123456")[0], 401)
        self.assertEqual(len(self.request("GET", "/api/telemetry")[1]["events"]), 2)
        self.assertEqual(len(self.request("GET", f"/api/dashboards/{page['id']}")[1]["panels"]), 1)
        with self.store.connect() as db:
            self.assertEqual(db.execute("SELECT secret_hash FROM projects WHERE id = ?", (project["id"],)).fetchone()[0], "")
        self.server.store = Store(self.path)
        self.server.project_credentials = self.server.store.sync_projects({"App": "restored-project-secret-123456"})
        self.assertEqual(self.request("GET", "/api/projects")[1]["projects"][0]["id"], project["id"])
        self.assertEqual(self.ingest(project, secret="restored-project-secret-123456")[0], 201)

    def test_environment_sync_is_atomic_on_ambiguous_names(self):
        self.login()
        first = self.project(name="Same name")
        self.project(name="Same name")
        with self.assertRaises(ValueError):
            self.store.sync_projects({"New app": "new-project-secret-123456", "Same name": "unique-project-secret-123456"})
        self.assertEqual(len(self.request("GET", "/api/projects")[1]["projects"]), 2)
        self.assertEqual(self.ingest(first)[0], 201)
        with self.assertRaises(ValueError):
            self.store.sync_projects({first["id"]: "unique-project-secret-123456"})

    def test_railway_proxy_requires_https_header_and_secure_cookies(self):
        self.server.trusted_proxies = set()
        self.server.trust_railway_proxy = True
        self.login()
        project = self.project()
        self.assertEqual(self.ingest(project)[0], 201)
        path = f"/v1/projects/{project['id']}/telemetry"
        for proto in ("", "http", "https,http"):
            self.assertEqual(self.request("POST", path, {"payload": {}},
                                          {"X-Forwarded-Proto": proto, "Authorization": "Bearer " + project["secret"]})[0], 403)
        with patch.dict(os.environ, {"APPMAGNIFIQUE_PORT": "", "PORT": "9876"}):
            self.assertEqual(listen_port(), 9876)
            with patch.dict(os.environ, {"APPMAGNIFIQUE_PORT": "8765"}):
                self.assertEqual(listen_port(), 8765)

    def test_dashboard_pages_panels_and_layout_persist(self):
        self.login()
        project = self.project()
        self.ingest(project, {"type": "request", "payload": {"duration": 10}})
        page, other = self.dashboard(), self.dashboard("Other page")
        first, second = self.graph(page, project), self.graph(page, project, chart_type="line")
        self.assertEqual(self.request("GET", "/api/dashboards")[1]["dashboards"][0]["panel_count"], 2)
        result = self.request("PATCH", f"/api/dashboards/{page['id']}",
                              {"name": "Renamed", "panel_order": [second["id"], first["id"]]})
        self.assertEqual(result[0], 200)
        self.assertEqual([panel["id"] for panel in result[1]["panels"]], [second["id"], first["id"]])
        self.assertEqual(self.request("PATCH", f"/api/dashboards/{page['id']}/panels/{first['id']}",
                                      {"width": "full", "title": "Edited"})[0], 200)
        self.server.store = Store(self.path)
        persisted = self.request("GET", f"/api/dashboards/{page['id']}")[1]
        self.assertEqual(persisted["name"], "Renamed")
        self.assertEqual(persisted["panels"][1]["width"], "full")
        self.assertEqual(self.request("DELETE", f"/api/dashboards/{other['id']}/panels/{first['id']}")[0], 404)
        self.assertEqual(self.request("DELETE", f"/api/dashboards/{page['id']}/panels/{first['id']}")[0], 200)
        self.assertEqual(self.request("DELETE", f"/api/dashboards/{page['id']}")[0], 200)
        self.assertEqual(len(self.request("GET", "/api/telemetry")[1]["events"]), 1)
        with self.store.connect() as db:
            self.assertEqual(db.execute("SELECT COUNT(*) FROM dashboard_panels").fetchone()[0], 0)

    def folder(self, name="Project", parent_id=None):
        status, result, _ = self.request("POST", "/api/dashboard-folders", {"name": name, "parent_id": parent_id})
        self.assertEqual(status, 201)
        return result

    def test_dashboard_folders_nested_moves_persistence_and_safe_delete(self):
        self.login()
        project = self.project()
        self.ingest(project)
        root = self.folder("My project")
        child = self.folder("Operations", root["id"])
        other = self.folder("Other project")
        status, page, _ = self.request("POST", "/api/dashboards", {"name": "Health", "folder_id": child["id"]})
        self.assertEqual(status, 201)
        panel = self.graph(page, project)
        listing = self.request("GET", "/api/dashboards")[1]
        self.assertEqual(len(listing["folders"]), 3)
        self.assertEqual(listing["dashboards"][0]["folder_id"], child["id"])
        for folder in (root, child):
            self.assertEqual(self.request("DELETE", f"/api/dashboard-folders/{folder['id']}")[0], 409)
        self.assertEqual(self.request("PATCH", f"/api/dashboard-folders/{child['id']}",
                                      {"name": "Production", "parent_id": other["id"]})[0], 200)
        self.server.store = Store(self.path)
        self.assertEqual(self.request("GET", f"/api/dashboard-folders/{child['id']}")[1]["parent_id"], other["id"])
        persisted = self.request("GET", f"/api/dashboards/{page['id']}")[1]
        self.assertEqual(persisted["folder_id"], child["id"])
        self.assertEqual(persisted["panels"][0]["id"], panel["id"])
        self.assertEqual(self.request("PATCH", f"/api/dashboards/{page['id']}", {"folder_id": None})[0], 200)
        self.assertEqual(self.request("DELETE", f"/api/dashboard-folders/{child['id']}")[0], 200)
        self.assertEqual(self.request("DELETE", f"/api/dashboard-folders/{other['id']}")[0], 200)
        self.assertEqual(self.request("GET", f"/api/dashboards/{page['id']}")[1]["folder_id"], None)
        self.assertEqual(len(self.request("GET", "/api/telemetry")[1]["events"]), 1)

    def test_dashboard_folder_cycles_depth_and_atomicity(self):
        self.login()
        root = self.folder()
        child = self.folder("Child", root["id"])
        for target in (root["id"], child["id"]):
            self.assertEqual(self.request("PATCH", f"/api/dashboard-folders/{root['id']}",
                                          {"name": "Not saved", "parent_id": target})[0], 400)
        self.assertEqual(self.request("GET", f"/api/dashboard-folders/{root['id']}")[1]["name"], root["name"])
        deepest = child
        for depth in range(3, dashboards.MAX_FOLDER_DEPTH + 1):
            deepest = self.folder(f"Level {depth}", deepest["id"])
        self.assertEqual(self.request("POST", "/api/dashboard-folders",
                                      {"name": "Too deep", "parent_id": deepest["id"]})[0], 400)
        self.assertEqual(self.request("POST", "/api/dashboards",
                                      {"name": "Page at deepest level", "folder_id": deepest["id"]})[0], 201)
        other = self.folder("Other root")
        self.assertEqual(self.request("PATCH", f"/api/dashboard-folders/{root['id']}",
                                      {"parent_id": other["id"]})[0], 400)
        self.assertIsNone(self.request("GET", f"/api/dashboard-folders/{root['id']}")[1]["parent_id"])
        self.assertEqual(self.request("PATCH", f"/api/dashboard-folders/{child['id']}",
                                      {"parent_id": None})[0], 200)
        self.assertEqual(self.request("PATCH", f"/api/dashboard-folders/{child['id']}",
                                      {"parent_id": other["id"]})[0], 200)

    def test_dashboard_library_order_persistence_rename_and_append_on_move(self):
        self.login()
        root = self.folder("Root")
        first, second = self.dashboard("First"), self.dashboard("Second")
        child = self.folder("Child", root["id"])
        nested = self.request("POST", "/api/dashboards", {"name": "Nested", "folder_id": root["id"]})[1]
        root_order = [{"kind": "page", "id": second["id"]}, {"kind": "folder", "id": root["id"]},
                      {"kind": "page", "id": first["id"]}]
        nested_order = [{"kind": "page", "id": nested["id"]}, {"kind": "folder", "id": child["id"]}]
        for parent_id, items in ((None, root_order), (root["id"], nested_order)):
            self.assertEqual(self.request("PATCH", "/api/dashboards/order",
                                          {"parent_id": parent_id, "items": items})[0], 200)
        self.assertEqual(self.request("PATCH", f"/api/dashboard-folders/{root['id']}",
                                      {"name": "A renamed root", "parent_id": None})[0], 200)
        self.assertEqual(self.request("PATCH", f"/api/dashboards/{first['id']}",
                                      {"name": "A renamed page", "folder_id": None})[0], 200)
        self.server.store = Store(self.path)
        for parent_id, expected in ((None, root_order), (root["id"], nested_order)):
            with self.store.connect() as db:
                actual = dashboards.library_items(db, parent_id)
            self.assertEqual([{"kind": row["kind"], "id": row["id"]} for row in actual], expected)
            self.assertEqual([row["position"] for row in actual], list(range(len(expected))))
        listing = self.request("GET", "/api/dashboards")[1]
        self.assertEqual([row["id"] for row in listing["dashboards"] if row["folder_id"] is None],
                         [second["id"], first["id"]])
        added = self.dashboard("Appended")
        self.assertEqual(added["position"], 3)
        self.assertEqual(self.request("PATCH", f"/api/dashboards/{nested['id']}",
                                      {"folder_id": None})[1]["position"], 4)
        self.assertEqual(self.request("PATCH", f"/api/dashboard-folders/{child['id']}",
                                      {"parent_id": None})[1]["position"], 5)

    def test_dashboard_library_order_validation_permissions_and_stale_contents(self):
        path = "/api/dashboards/order"
        self.assertEqual(self.request("PATCH", path, {})[0], 401)
        self.login()
        self.assertEqual(self.request("GET", path)[0], 405)
        root = self.folder()
        page = self.dashboard()
        child = self.folder("Child", root["id"])
        valid = {"parent_id": None, "items": [{"kind": "folder", "id": root["id"]},
                                            {"kind": "page", "id": page["id"]}]}
        self.assertEqual(self.request("PATCH", path, valid, {"X-CSRF-Token": ""})[0], 403)
        with self.store.connect() as db:
            before = dashboards.library_items(db, None)
        for body, expected in (
                ({}, 400), ({**valid, "extra": True}, 400), ({**valid, "parent_id": []}, 400),
                ({**valid, "items": None}, 400), ({**valid, "items": [None]}, 400),
                ({**valid, "items": [{"kind": "unknown", "id": page["id"]}]}, 400),
                ({**valid, "items": valid["items"][:1]}, 409),
                ({**valid, "items": valid["items"] * 2}, 409),
                ({**valid, "items": [valid["items"][0], {"kind": "folder", "id": child["id"]}]}, 409),
                ({**valid, "items": [valid["items"][0], {"kind": "page", "id": "0" * 32}]}, 409),
        ):
            with self.subTest(body=body):
                self.assertEqual(self.request("PATCH", path, body)[0], expected)
                with self.store.connect() as db:
                    self.assertEqual(dashboards.library_items(db, None), before)
        self.dashboard("Created in another tab")
        self.assertEqual(self.request("PATCH", path, valid)[0], 409)

    def test_dashboard_library_order_migrates_existing_hierarchy_once(self):
        self.login()
        last_folder, first_folder = self.folder("Z folder"), self.folder("A folder")
        last_page, first_page = self.dashboard("Z page"), self.dashboard("A page")
        child = self.folder("Child", last_folder["id"])
        with self.store.connect() as db:
            for table in ("dashboards", "dashboard_folders"):
                db.execute(f"ALTER TABLE {table} DROP COLUMN position")
            db.execute("DELETE FROM schema_migrations WHERE name = 'dashboard_order_v1'")
        self.server.store = Store(self.path)
        with self.store.connect() as db:
            items = dashboards.library_items(db, None)
            self.assertEqual([row["id"] for row in items],
                             [first_folder["id"], last_folder["id"], first_page["id"], last_page["id"]])
            self.assertEqual(dashboards.library_items(db, last_folder["id"])[0]["id"], child["id"])
        order = [{"kind": row["kind"], "id": row["id"]} for row in reversed(items)]
        self.assertEqual(self.request("PATCH", "/api/dashboards/order", {"parent_id": None, "items": order})[0], 200)
        self.server.store = Store(self.path)
        with self.store.connect() as db:
            self.assertEqual([row["id"] for row in dashboards.library_items(db, None)],
                             [row["id"] for row in order])

    def test_dashboard_folder_validation_and_admin_permissions(self):
        self.assertEqual(self.request("GET", "/api/dashboard-folders")[0], 401)
        self.login()
        folder = self.folder()
        page = self.dashboard()
        path = f"/api/dashboard-folders/{folder['id']}"
        for body in ({"name": ""}, {"name": "x" * 101}, {"name": 1}, {"name": "Bad", "parent_id": []}):
            self.assertEqual(self.request("POST", "/api/dashboard-folders", body)[0], 400)
        self.assertEqual(self.request("PATCH", path, {})[0], 400)
        self.assertEqual(self.request("PATCH", path, {"unexpected": True})[0], 400)
        self.assertEqual(self.request("PATCH", path, {"name": "No"}, {"X-CSRF-Token": ""})[0], 403)
        for value, expected in (([], 400), ("0" * 32, 404)):
            self.assertEqual(self.request("PATCH", path, {"parent_id": value})[0], expected)
            self.assertEqual(self.request("PATCH", f"/api/dashboards/{page['id']}",
                                          {"folder_id": value})[0], expected)
        self.assertEqual(self.request("DELETE", "/api/dashboard-folders/" + "0" * 32)[0], 404)
        self.assertEqual(self.request("GET", "/api/dashboard-folders/missing")[0], 404)
        self.assertEqual(self.request("GET", f"/api/dashboards/{page['id']}")[1]["folder_id"], None)

    def test_graph_aggregations_raw_and_project_event_isolation(self):
        self.login()
        first, second = self.project(), self.project("Other")
        for payload in ({"duration": 10}, {"duration": 30}, {"different": 1}, {"duration": "invalid"}):
            self.ingest(first, {"type": "request", "payload": payload})
        self.ingest(first, {"type": "unrelated", "payload": {"duration": 1000}})
        self.ingest(second, {"type": "request", "payload": {"duration": 2000}})
        page = self.dashboard()
        for operation, expected in (("sum", 40), ("avg", 20), ("min", 10), ("max", 30), ("latest", 30), ("count", 3)):
            panel = self.graph(page, first, aggregation=operation)
            result = self.graph_data(page, panel)
            self.assertEqual(result[0], 200)
            self.assertEqual(result[1]["points"][0]["value"], expected, operation)
            self.assertEqual(result[1]["scanned"], 4)
        panel = self.graph(page, first, aggregation="raw", chart_type="table")
        points = self.graph_data(page, panel)[1]["points"]
        self.assertEqual([point["value"] for point in points], [10, 30, "invalid"])
        self.assertTrue(all("client_id" in point and "event_id" in point for point in points))
        count = self.graph(page, first, metric="$events", aggregation="sum")
        self.assertEqual(self.graph_data(page, count)[1]["points"][0]["value"], 4)

    def test_graph_arithmetic_missing_values_and_zero_division(self):
        self.login()
        project = self.project()
        for payload in ({"duration": 20, "requests": 4}, {"duration": 30, "requests": 0},
                        {"duration": 40}, {"duration": 10, "requests": 2}):
            self.ingest(project, {"type": "request", "payload": payload})
        page = self.dashboard()
        panel = self.graph(page, project, formula='value / metric("/requests") * 100', aggregation="avg")
        result = self.graph_data(page, panel)[1]
        self.assertEqual(result["points"][0]["value"], 500)
        self.assertEqual(result["skipped"], 2)
        panel = self.graph(page, project, formula='(metric("/duration") + 5) * 2 - 10', aggregation="raw")
        self.assertEqual([point["value"] for point in self.graph_data(page, panel)[1]["points"]], [40, 60, 80, 20])

    def test_all_event_graphs_common_catalogue_counts_and_project_isolation(self):
        self.login()
        project, other = self.project(), self.project("Other")
        for event_type, payload, hour in (
                ("request", {"duration": 10, "status": "ok", "shared": 2, "request_only": 7}, 8),
                ("request", {"request_only": 8}, 8),
                ("other", {"duration": 20, "status": "bad", "shared": "mixed", "other_only": 9}, 9)):
            self.assertEqual(self.ingest(project, {"type": event_type, "payload": payload,
                "timestamp": f"2026-12-27T{hour:02}:00:00Z"})[0], 201)
        self.ingest(other, {"type": "event", "payload": {}})
        types = self.request("GET", f"/api/projects/{project['id']}/event-types")[1]["event_types"]
        common = {field["path"]: field for field in next(item for item in types if item["type"] == "*")["metrics"]}
        self.assertEqual(set(common), {"$events", "/duration", "/status", "/shared"})
        self.assertEqual(common["/shared"]["kinds"], ["number", "string"])
        self.assertTrue(common["/shared"]["numeric"])
        page = self.dashboard()
        for aggregation in ("count", "sum"):
            counter = self.graph(page, project, event_type="*", metric="$events", aggregation=aggregation)
            result = self.graph_data(page, counter)
            self.assertEqual(result[0], 200)
            self.assertEqual(result[1], {"points": [{"label": "All events", "value": 3}], "scanned": 3, "skipped": 0})
        panel = self.graph(page, project, event_type="*", formula='value + metric("/duration")')
        self.assertEqual(self.graph_data(page, panel)[1],
                         {"points": [{"label": "All events", "value": 60}], "scanned": 3, "skipped": 1})
        grouped = self.graph(page, project, event_type="*", group_by="metric", group_metric="/status")
        self.assertEqual(self.graph_data(page, grouped)[1]["points"],
                         [{"label": "ok", "value": 10}, {"label": "bad", "value": 20}])
        recent = self.graph(page, project, event_type="*", metric="$events", aggregation="count",
                            time_range=3600, group_by="client")
        with self.store.connect() as db:
            result = dashboards.query_panel(db, page["id"], recent["id"],
                                             current_time=datetime.fromisoformat("2026-12-27T09:30:00+00:00"))
        self.assertEqual(result, {"points": [{"label": "client-123", "value": 1}], "scanned": 1, "skipped": 0})
        self.server.store = Store(self.path)
        self.assertEqual(self.graph_data(page, counter)[1]["points"][0]["value"], 3)
        with patch.object(dashboards, "MAX_QUERY_EVENTS", 1):
            self.assertEqual(self.graph_data(page, counter)[0], 422)

    def test_all_event_graphs_enforce_common_fields_and_recheck_new_types(self):
        self.login()
        project = self.project()
        self.ingest(project, {"type": "request", "payload": {"duration": 10, "request_only": 1}})
        self.ingest(project, {"type": "other", "payload": {"duration": 20, "other_only": 2}})
        page = self.dashboard()
        common = self.graph(page, project, event_type="*")
        formula = self.graph(page, project, event_type="*", metric="$events", formula='metric("/duration")')
        grouped = self.graph(page, project, event_type="*", metric="$events", group_by="metric", group_metric="/duration")
        counter = self.graph(page, project, event_type="*", metric="$events", aggregation="count")
        path = f"/api/dashboards/{page['id']}/panels/{counter['id']}"
        for update in ({"metric": "/request_only"}, {"formula": 'metric("/other_only")'},
                       {"group_by": "metric", "group_metric": "/request_only"}):
            status, error, _ = self.request("PATCH", path, update)
            self.assertEqual(status, 400, error)
            self.assertIn("shared by all event types", error["error"])
        specific = self.graph(page, project, metric="/request_only")
        self.assertEqual(self.request("PATCH", f"/api/dashboards/{page['id']}/panels/{specific['id']}",
                                      {"event_type": "*"})[0], 400)
        self.assertEqual(self.graph_data(page, counter)[1]["points"][0]["value"], 2)
        self.ingest(project, {"type": "event", "payload": {}})
        for panel in (common, formula, grouped):
            self.assertEqual(self.graph_data(page, panel)[0], 400)
        result = self.graph_data(page, counter)
        self.assertEqual(result[0], 200)
        self.assertEqual(result[1], {"points": [{"label": "All events", "value": 3}], "scanned": 3, "skipped": 0})
        types = self.request("GET", f"/api/projects/{project['id']}/event-types")[1]["event_types"]
        self.assertEqual(next(item for item in types if item["type"] == "*")["metrics"],
                         [{"path": "$events", "kinds": ["number"], "numeric": True}])
        self.assertEqual(self.graph_data(page, specific)[1]["points"][0]["value"], 1)

    def test_all_event_graphs_validate_and_query_the_same_snapshot(self):
        self.login()
        project = self.project()
        self.ingest(project, {"type": "request", "payload": {"duration": 10}})
        page = self.dashboard()
        panel = self.graph(page, project, event_type="*")
        parse_formula = dashboards.parse_formula
        ingested = False

        def ingest_during_validation(expression):
            nonlocal ingested
            if not ingested:
                ingested = True
                self.assertEqual(self.ingest(project, {"type": "other", "payload": {}})[0], 201)
            return parse_formula(expression)

        with self.store.connect() as db, patch.object(dashboards, "parse_formula", ingest_during_validation):
            result = dashboards.query_panel(db, page["id"], panel["id"])
        self.assertEqual(result, {"points": [{"label": "All events", "value": 10}], "scanned": 1, "skipped": 0})
        self.assertEqual(self.graph_data(page, panel)[0], 400)

    def test_graph_time_and_category_grouping(self):
        self.login()
        project = self.project()
        for hour, status, duration in ((8, "ok", 10), (8, "bad", 20), (9, "ok", 30)):
            self.ingest(project, {"type": "request", "payload": {"duration": duration, "status": status},
                                 "timestamp": f"2026-12-27T{hour:02}:10:00Z"})
        page = self.dashboard()
        timed = self.graph(page, project, group_by="time", bucket=3600, chart_type="line")
        points = self.graph_data(page, timed)[1]["points"]
        self.assertEqual([point["value"] for point in points], [30, 30])
        self.assertEqual(points[0]["label"], "2026-12-27T08:00:00+00:00")
        category = self.graph(page, project, group_by="metric", group_metric="/status", chart_type="pie")
        self.assertEqual(self.graph_data(page, category)[1]["points"],
                         [{"label": "ok", "value": 40}, {"label": "bad", "value": 20}])
        recent = self.graph(page, project, time_range=3600)
        with self.store.connect() as db:
            result = dashboards.query_panel(db, page["id"], recent["id"],
                                             current_time=datetime.fromisoformat("2026-12-27T09:30:00+00:00"))
        self.assertEqual(result["points"][0]["value"], 30)

    def test_graph_validation_auth_and_atomic_layout_update(self):
        self.assertEqual(self.request("GET", "/api/dashboards")[0], 401)
        self.login()
        project = self.project()
        self.ingest(project, {"type": "request", "payload": {"duration": 10, "status": "ok"}})
        page = self.dashboard()
        panel = self.graph(page, project)
        path = f"/api/dashboards/{page['id']}/panels/{panel['id']}"
        for update in ({"chart_type": "unsupported"}, {"metric": "/unknown"}, {"bucket": True},
                       {"event_type": "unrelated"}, {"formula": '__import__("os").system("echo unsafe")'},
                       {"formula": 'metric("/unknown") + 1'}, {"formula": "value ** 1000"},
                       {"formula": "value.__class__"}, {"metric": "/status"}, {"color": "red"}):
            self.assertEqual(self.request("PATCH", path, update)[0], 400, update)
        self.assertEqual(self.request("PATCH", path, {"title": "Forbidden"}, {"X-CSRF-Token": ""})[0], 403)
        self.assertEqual(self.request("PATCH", f"/api/dashboards/{page['id']}",
                                      {"name": "Must roll back", "panel_order": []})[0], 400)
        self.assertEqual(self.request("GET", f"/api/dashboards/{page['id']}")[1]["name"], "Service health")
        with patch.object(dashboards, "MAX_QUERY_EVENTS", 0):
            self.assertEqual(self.graph_data(page, panel)[0], 422)
        self.request("DELETE", f"/api/projects/{project['id']}")
        self.assertEqual(self.request("GET", f"/api/dashboards/{page['id']}")[1]["panels"], [])


if __name__ == "__main__":
    unittest.main()
