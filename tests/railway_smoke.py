"""Run inside the Railway-style container with two configured projects."""
import http.client
import json
import os
import sqlite3
import sys
from contextlib import closing
from pathlib import Path
from urllib.parse import quote

from appmagnifique.config import listen_port, load_projects
from appmagnifique.server import Store


def prepare_root_volume():
    assert os.geteuid() == 0
    path = Path(os.environ["APPMAGNIFIQUE_DB"])
    Store(path)
    db = sqlite3.connect(path)
    db.execute("CREATE TABLE volume_fixture (value TEXT)")
    db.execute("INSERT INTO volume_fixture VALUES ('retained across deployment')")
    db.commit()
    assert Path(str(path) + "-wal").exists()
    unrelated = path.parent / "unrelated.txt"
    unrelated.write_text("do not change ownership")
    unrelated.chmod(0o600)
    path.parent.chmod(0o700)
    for suffix in ("", "-wal", "-shm"):
        Path(str(path) + suffix).chmod(0o600)
    print("Prepared root-only volume with existing database, WAL, and SHM files.", flush=True)
    # Keep the committed WAL files to reproduce an unclean shutdown of a root-run image.
    os._exit(0)


def request(method, path, body=None, headers=None):
    connection = http.client.HTTPConnection("127.0.0.1", listen_port(), timeout=10)
    outgoing = {"Content-Type": "application/json", "X-Forwarded-Proto": "https", **(headers or {})}
    connection.request(method, path, body=json.dumps(body) if body is not None else None, headers=outgoing)
    response = connection.getresponse()
    value = json.loads(response.read())
    status, response_headers = response.status, dict(response.getheaders())
    connection.close()
    return status, value, response_headers


def main():
    uid = next(line for line in Path("/proc/1/status").read_text().splitlines() if line.startswith("Uid:"))
    assert uid.split()[1:] == ["10001"] * 4, "The application must serve requests as non-root."
    if "--root-volume" in sys.argv:
        path = Path(os.environ["APPMAGNIFIQUE_DB"])
        assert path.stat().st_uid == 10001
        assert (path.parent / "unrelated.txt").stat().st_uid == 0
        with closing(sqlite3.connect(path)) as db:
            assert db.execute("SELECT value FROM volume_fixture").fetchone()[0] == "retained across deployment"
    projects = load_projects(os.environ["APPMAGNIFIQUE_PROJECTS"])
    first, second = list(projects.items())
    status, session, headers = request("POST", "/api/login", {"password": os.environ["APPMAGNIFIQUE_ADMIN_PASSWORD"]})
    assert status == 200
    assert "; Secure" in headers["Set-Cookie"]
    admin = {"Cookie": headers["Set-Cookie"].split(";")[0], "X-CSRF-Token": session["csrf"]}
    status, result, _ = request("GET", "/api/projects", headers=admin)
    assert status == 200 and result["management"] == "environment"
    assert len(result["projects"]) == 2
    if "--require-existing" in sys.argv:
        assert sum(project["event_count"] for project in result["projects"]) > 0
        assert all(project["allowed_event_types"] == ["deployment.smoke"] for project in result["projects"])
    for project in result["projects"]:
        assert request("PATCH", "/api/projects/" + project["id"],
                       {"allowed_event_types": ["deployment.smoke"]}, admin)[0] == 200
    assert request("POST", "/api/projects", {"name": "not-allowed"}, admin)[0] == 409
    body = {"event_type": "deployment.smoke", "payload": {"duration": 12}, "client_id": "ci", "distro_id": "ci-distro",
            "client_public_key": "test-public-key", "timestamp": "2026-12-27T08:00:00Z"}
    for name, secret in (first, second):
        assert request("POST", "/v1/telemetry", body, {"Authorization": "Bearer " + secret})[0] == 201
        status, rejected, _ = request("POST", "/v1/telemetry", {**body, "event_type": "unregistered"},
                                     {"Authorization": "Bearer " + secret})
        assert status == 403 and "not accepted" in rejected["error"]
        event = {**body, "event_id": "railway-batch-smoke"}
        batch = {"events": [event, event, {**event, "event_id": "rejected", "event_type": "unregistered"}]}
        status, receipts, _ = request("POST", "/v1/telemetry/batch", batch, {"Authorization": "Bearer " + secret})
        assert status == 200
        assert [result["status"] for result in receipts["results"]] == [201, 201, 403]
        assert receipts["results"][0] == receipts["results"][1]
        status, duplicate, _ = request("POST", "/v1/telemetry", event, {"Authorization": "Bearer " + secret})
        assert status == 201 and duplicate["id"] == receipts["results"][0]["id"]
    missing_distro = {key: value for key, value in body.items() if key != "distro_id"}
    status, rejected, _ = request("POST", "/v1/telemetry", missing_distro, {"Authorization": "Bearer " + first[1]})
    assert status == 400 and "distro_id is required" in rejected["error"]
    path = "/v1/projects/" + quote(second[0], safe="") + "/telemetry"
    assert request("POST", path, body, {"Authorization": "Bearer " + first[1]})[0] == 401
    assert request("POST", path, body, {"Authorization": "Bearer " + second[1]})[0] == 201
    assert request("POST", "/v1/telemetry", body, {"Authorization": "Bearer unknown-secret"})[0] == 401
    assert request("POST", "/v1/telemetry", body,
                   {"Authorization": "Bearer " + second[1], "X-Forwarded-Proto": "http"})[0] == 403
    assert request("POST", path, body, {"Authorization": "Bearer " + second[1], "X-Forwarded-Proto": "http"})[0] == 403
    print("Railway container smoke passed: PORT, environment projects, HTTPS proxy, tenant isolation, and persistence.")


if __name__ == "__main__":
    if "--prepare-root-volume" in sys.argv:
        prepare_root_volume()
    else:
        main()
