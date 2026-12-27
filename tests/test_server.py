import http.client
import json
import tempfile
import threading
import time
import unittest
from pathlib import Path

from appmagnifique.server import MAX_BODY, Server, Store


class ServerTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.path = Path(self.temp.name) / "telemetry.sqlite3"
        self.store = Store(self.path)
        self.server = Server(("127.0.0.1", 0), self.store, "test-admin-password-long")
        self.thread = threading.Thread(target=self.server.serve_forever, daemon=True)
        self.thread.start()
        self.cookie = ""
        self.csrf = ""

    def tearDown(self):
        self.server.shutdown()
        self.server.server_close()
        self.thread.join()
        self.temp.cleanup()

    def request(self, method, path, body=None, headers=None, raw=None):
        connection = http.client.HTTPConnection(*self.server.server_address, timeout=5)
        all_headers = {"Cookie": self.cookie, "X-CSRF-Token": self.csrf}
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
        body = {"name": name}
        if secret is not None:
            body["secret"] = secret
        status, value, _ = self.request("POST", "/api/projects", body)
        self.assertEqual(status, 201)
        return value

    def ingest(self, project, body=None, secret=None):
        return self.request("POST", f"/v1/projects/{project['id']}/telemetry",
                            body if body is not None else {"type": "request", "payload": {"duration": 42}},
                            {"Authorization": "Bearer " + (secret if secret is not None else project["secret"])})

    def test_static_portal_and_health(self):
        self.assertEqual(self.request("GET", "/health")[1], {"status": "ok"})
        for path, marker in (("/", b"Telemetry dashboard"), ("/app.js", b"loadEvents"), ("/style.css", b":root")):
            status, body, headers = self.request("GET", path)
            self.assertEqual(status, 200)
            self.assertIn(marker, body)
            self.assertEqual(headers["X-Content-Type-Options"], "nosniff")
            self.assertIn("script-src 'self'", headers["Content-Security-Policy"])
        self.assertEqual(self.request("GET", "/missing")[0], 404)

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
        for body in ({}, {"payload": []}, {"payload": {}, "type": ""},
                     {"payload": {}, "timestamp": "invalid"}, {"payload": {}, "timestamp": None},
                     {"payload": {}, "timestamp": "2026-12-27T08:00:00"}):
            self.assertEqual(self.ingest(project, body)[0], 400)
        status, _, _ = self.ingest(project, {"payload": {"nested": [1, True, None]},
                                            "timestamp": "2026-12-27T09:00:00+01:00"})
        self.assertEqual(status, 201)
        event = self.request("GET", "/api/telemetry")[1]["events"][0]
        self.assertEqual(event["occurred_at"], "2026-12-27T08:00:00+00:00")
        self.assertEqual(event["type"], "event")
        self.assertEqual(event["payload"], {"nested": [1, True, None]})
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


if __name__ == "__main__":
    unittest.main()
