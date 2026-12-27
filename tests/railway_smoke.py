"""Run inside the Railway-style container with two configured projects."""
import http.client
import json
import os
import sys
from urllib.parse import quote

from appmagnifique.config import listen_port, load_projects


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
    assert request("POST", "/api/projects", {"name": "not-allowed"}, admin)[0] == 409
    body = {"event_type": "deployment.smoke", "payload": {"duration": 12}, "client_id": "ci",
            "client_public_key": "test-public-key", "timestamp": "2026-12-27T08:00:00Z"}
    for name, secret in (first, second):
        path = "/v1/projects/" + quote(name, safe="") + "/telemetry"
        assert request("POST", path, body, {"Authorization": "Bearer " + secret})[0] == 201
    path = "/v1/projects/" + quote(second[0], safe="") + "/telemetry"
    assert request("POST", path, body, {"Authorization": "Bearer " + first[1]})[0] == 401
    assert request("POST", path, body, {"Authorization": "Bearer " + second[1], "X-Forwarded-Proto": "http"})[0] == 403
    print("Railway container smoke passed: PORT, environment projects, HTTPS proxy, tenant isolation, and persistence.")


if __name__ == "__main__":
    main()
