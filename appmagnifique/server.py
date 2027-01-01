import hashlib
import hmac
import ipaddress
import json
import logging
import math
import os
import re
import secrets
import socket
import sqlite3
import ssl
import sys
import threading
import time
from contextlib import contextmanager
from datetime import datetime, timezone
from http.cookies import SimpleCookie
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs, unquote, urlsplit

from . import __version__, dashboards, incoming
from .config import listen_port, load_project_configuration
from .storage import configure_container_storage


MAX_BODY = 256 * 1024
MAX_BATCH = 100
SESSION_TTL = 8 * 60 * 60
STATIC = Path(__file__).with_name("static")
VENDOR_ASSETS = {
    "/vendor/adminlte.min.css": ("adminlte.min.css", "text/css"),
    "/vendor/adminlte.min.js": ("adminlte.min.js", "text/javascript"),
    "/vendor/bootstrap.bundle.min.js": ("bootstrap.bundle.min.js", "text/javascript"),
    "/vendor/bootstrap-icons.min.css": ("bootstrap-icons.min.css", "text/css"),
    "/vendor/fonts/bootstrap-icons.woff2": (Path("fonts") / "bootstrap-icons.woff2", "font/woff2"),
    "/vendor/fonts/bootstrap-icons.woff": (Path("fonts") / "bootstrap-icons.woff", "font/woff"),
    "/vendor/LICENSES.txt": ("LICENSES.txt", "text/plain"),
}


def now():
    return datetime.now(timezone.utc).isoformat()


def secret_hash(value):
    return hashlib.sha256(value.encode("utf-8")).hexdigest()


def finite_number(value):
    number = float(value)
    if not math.isfinite(number):
        raise ValueError("JSON numbers must be finite.")
    return number


class Store:
    def __init__(self, path):
        self.path = str(path)
        Path(path).parent.mkdir(parents=True, exist_ok=True)
        with self.connect() as db:
            db.execute("PRAGMA journal_mode=WAL")
            db.executescript("""
                CREATE TABLE IF NOT EXISTS projects (
                    id TEXT PRIMARY KEY,
                    name TEXT NOT NULL,
                    secret_hash TEXT NOT NULL,
                    enabled INTEGER NOT NULL DEFAULT 1,
                    created_at TEXT NOT NULL
                );
                CREATE TABLE IF NOT EXISTS telemetry (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
                    type TEXT NOT NULL,
                    payload TEXT NOT NULL,
                    occurred_at TEXT NOT NULL,
                    received_at TEXT NOT NULL
                );
                CREATE INDEX IF NOT EXISTS projects_secret_hash ON projects(secret_hash);
                CREATE INDEX IF NOT EXISTS telemetry_project_id
                    ON telemetry(project_id, id DESC);
                CREATE INDEX IF NOT EXISTS telemetry_received_at
                    ON telemetry(received_at);
                CREATE TABLE IF NOT EXISTS client_bans (
                    client_id TEXT PRIMARY KEY,
                    banned_at TEXT NOT NULL
                );
            """)
            columns = {row["name"] for row in db.execute("PRAGMA table_info(telemetry)")}
            for column in ("client_id", "client_public_key", "distro_id"):
                if column not in columns:
                    db.execute(f"ALTER TABLE telemetry ADD COLUMN {column} TEXT")
            db.execute("""CREATE INDEX IF NOT EXISTS telemetry_client
                          ON telemetry(client_id, type, received_at)""")
            db.execute("""CREATE INDEX IF NOT EXISTS telemetry_project_client
                          ON telemetry(project_id, client_id)""")
            if "event_id" not in columns:
                db.execute("ALTER TABLE telemetry ADD COLUMN event_id TEXT")
            db.execute("""CREATE UNIQUE INDEX IF NOT EXISTS telemetry_event_id
                          ON telemetry(project_id, event_id) WHERE event_id IS NOT NULL""")
            project_columns = {row["name"] for row in db.execute("PRAGMA table_info(projects)")}
            if "allowed_event_types" not in project_columns:
                db.execute("ALTER TABLE projects ADD COLUMN allowed_event_types TEXT NOT NULL DEFAULT '[]'")
            dashboards.initialize(db)
            incoming.initialize(db)

    def sync_projects(self, projects):
        credentials = {}
        with self.connect() as db:
            db.execute("BEGIN IMMEDIATE")
            for name, secret in projects.items():
                rows = db.execute("SELECT id FROM projects WHERE name = ?", (name,)).fetchall()
                if len(rows) > 1:
                    raise ValueError("Existing project names are ambiguous. Give projects unique names before using environment onboarding.")
                collision = db.execute("SELECT id FROM projects WHERE id = ? AND name != ?", (name, name)).fetchone()
                if collision:
                    raise ValueError("A configured project name conflicts with another project's ID. Choose a different name.")
                project_id = rows[0]["id"] if rows else secrets.token_hex(16)
                digest = secret_hash(secret)
                db.execute("""INSERT INTO projects (id, name, secret_hash, enabled, created_at)
                    VALUES (?, ?, ?, 1, ?)
                    ON CONFLICT(id) DO UPDATE SET secret_hash = excluded.secret_hash, enabled = 1""",
                           (project_id, name, digest, now()))
                credentials[project_id] = digest
            for row in db.execute("SELECT id FROM projects").fetchall():
                if row["id"] not in credentials:
                    db.execute("UPDATE projects SET enabled = 0, secret_hash = '' WHERE id = ?", (row["id"],))
        return credentials

    @contextmanager
    def connect(self):
        db = sqlite3.connect(self.path, timeout=10)
        db.row_factory = sqlite3.Row
        db.execute("PRAGMA foreign_keys=ON")
        try:
            with db:
                yield db
        finally:
            db.close()


class Server(ThreadingHTTPServer):
    daemon_threads = True

    def __init__(self, address, store, password, secure_cookie=False, trusted_proxies=(), tls_context=None,
                 projects=None, trust_railway_proxy=False):
        self.trusted_proxies = {ipaddress.ip_address(value) for value in trusted_proxies}
        self.tls_context = tls_context
        self.trust_railway_proxy = trust_railway_proxy
        self.project_credentials = store.sync_projects(projects) if projects is not None else None
        super().__init__(address, Handler)
        self.store = store
        self.password_hash = secret_hash(password)
        self.secure_cookie = secure_cookie or tls_context is not None or trust_railway_proxy
        self.sessions = {}
        self.login_attempts = {}
        self.auth_lock = threading.Lock()

    def get_request(self):
        connection, address = super().get_request()
        if self.tls_context:
            try:
                connection = self.tls_context.wrap_socket(
                    connection, server_side=True, do_handshake_on_connect=False
                )
            except Exception:
                connection.close()
                raise
        return connection, address

    def handle_error(self, request, client_address):
        if isinstance(sys.exc_info()[1], (ssl.SSLError, ConnectionError, TimeoutError)):
            logging.debug("Client disconnected or TLS handshake failed.")
            return
        super().handle_error(request, client_address)


class APIError(Exception):
    def __init__(self, status, message):
        self.status = status
        self.message = message


class Handler(BaseHTTPRequestHandler):
    server_version = f"appmagnifique/{__version__}"

    def handle_one_request(self):
        self._request_received_at = time.time()
        self._request_status = None
        self._request_project = None
        self._request_error = ""
        try:
            super().handle_one_request()
        finally:
            if self._request_status is not None:
                try:
                    path = urlsplit(getattr(self, "path", "")).path
                except ValueError:
                    path = "[invalid path]"
                try:
                    # Route transactions must close before opening the history writer.
                    incoming.record(self.server.store, self._request_received_at,
                                    self.command or "", path, self._request_status,
                                    self._request_project, self._request_error)
                except sqlite3.Error:
                    logging.warning("Incoming request history could not be persisted.")

    def send_response(self, code, message=None):
        self._request_status = code
        if code >= 400 and not self._request_error:
            self._request_error = self.responses.get(code, ("Request failed",))[0]
        super().send_response(code, message)

    def setup(self):
        self.request.settimeout(15)
        if isinstance(self.request, ssl.SSLSocket):
            self.request.do_handshake()
        super().setup()

    def is_https(self):
        if isinstance(self.connection, ssl.SSLSocket) and self.connection.version():
            return True
        protocols = self.headers.get_all("X-Forwarded-Proto", [])
        return (
            (self.server.trust_railway_proxy or ipaddress.ip_address(self.client_address[0]) in self.server.trusted_proxies)
            and len(protocols) == 1
            and protocols[0].strip().lower() == "https"
        )

    def log_message(self, format, *args):
        # Request URLs may contain customer filters; keep access logs minimal.
        logging.info("%s %s", self.command, args[1] if len(args) > 1 else "")

    def reply(self, status, value, cookie=None, content_type="application/json"):
        body = json.dumps(value, allow_nan=False).encode() if content_type == "application/json" else value
        if content_type == "application/json" and isinstance(value, dict):
            if status >= 400:
                self._request_error = value.get("error", "")
            elif "results" in value:
                failures = {(item["status"], item["error"]) for item in value["results"] if "error" in item}
                self._request_error = "; ".join(f"{code}: {error}" for code, error in sorted(failures))
        self.send_response(status)
        self.send_header("Content-Type", content_type if content_type.startswith("font/") else content_type + "; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header("X-Frame-Options", "DENY")
        self.send_header("Referrer-Policy", "no-referrer")
        self.send_header("Content-Security-Policy", "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; base-uri 'none'; frame-ancestors 'none'; form-action 'self'")
        if self.is_https():
            self.send_header("Strict-Transport-Security", "max-age=31536000")
        if cookie:
            self.send_header("Set-Cookie", cookie)
        self.end_headers()
        self.wfile.write(body)
        self.wfile.flush()
        if self.close_connection:
            # Gracefully deliver early rejections even if the request body is unread.
            self.connection.shutdown(socket.SHUT_WR)
            if not getattr(self, "_body_read", False) and self.command != "GET":
                deadline = time.monotonic() + 1
                try:
                    while time.monotonic() < deadline:
                        self.connection.settimeout(max(0.01, deadline - time.monotonic()))
                        if not self.rfile.read1(65536):
                            break
                except (TimeoutError, ConnectionError):
                    pass

    def body(self):
        if self.headers.get("Transfer-Encoding"):
            raise APIError(400, "Transfer-Encoding is not supported.")
        try:
            size = int(self.headers.get("Content-Length", "0"))
        except ValueError:
            raise APIError(400, "Invalid Content-Length.")
        if size <= 0:
            raise APIError(400, "A JSON body is required.")
        if size > MAX_BODY:
            raise APIError(413, "Body exceeds 256 KiB.")
        if self.headers.get_content_type() != "application/json":
            raise APIError(415, "Use Content-Type: application/json.")
        raw = self.rfile.read(size)
        self._body_read = True
        if len(raw) != size:
            raise APIError(400, "Incomplete request body.")
        try:
            value = json.loads(raw, parse_constant=finite_number, parse_float=finite_number)
            json.dumps(value, ensure_ascii=False).encode("utf-8")
        except (ValueError, UnicodeError, RecursionError):
            raise APIError(400, "Invalid JSON.")
        if not isinstance(value, dict):
            raise APIError(400, "The JSON body must be an object.")
        return value

    def session(self, mutate=False):
        cookie = SimpleCookie()
        try:
            cookie.load(self.headers.get("Cookie", ""))
        except Exception:
            raise APIError(401, "Sign in to continue.")
        token = cookie.get("appmagnifique_session")
        token = token.value if token else ""
        with self.server.auth_lock:
            session = self.server.sessions.get(token)
            if not session or session["expires"] <= time.time():
                self.server.sessions.pop(token, None)
                raise APIError(401, "Sign in to continue.")
        if mutate and not hmac.compare_digest(self.headers.get("X-CSRF-Token", ""), session["csrf"]):
            raise APIError(403, "Invalid CSRF token.")
        return token, session

    def cookie(self, token, max_age=SESSION_TTL):
        secure = "; Secure" if self.server.secure_cookie else ""
        return f"appmagnifique_session={token}; HttpOnly; SameSite=Strict; Path=/; Max-Age={max_age}{secure}"

    def login(self):
        origin = self.headers.get("Origin")
        if origin and urlsplit(origin).netloc != self.headers.get("Host"):
            raise APIError(403, "Cross-origin login is not allowed.")
        data = self.body()
        password = data.get("password")
        if not isinstance(password, str):
            raise APIError(400, "Password is required.")
        current = time.time()
        ip = self.client_address[0]
        with self.server.auth_lock:
            self.server.login_attempts = {
                key: value for key, value in self.server.login_attempts.items() if value[1] > current
            }
            attempts, until = self.server.login_attempts.get(ip, (0, current + 60))
            if attempts >= 10:
                raise APIError(429, "Too many login attempts. Try again in a minute.")
            if not hmac.compare_digest(secret_hash(password), self.server.password_hash):
                self.server.login_attempts[ip] = (attempts + 1, until)
                raise APIError(401, "Incorrect password.")
            self.server.login_attempts.pop(ip, None)
            self.server.sessions = {
                key: value for key, value in self.server.sessions.items() if value["expires"] > current
            }
            token = secrets.token_urlsafe(32)
            csrf = secrets.token_urlsafe(32)
            self.server.sessions[token] = {"csrf": csrf, "expires": current + SESSION_TTL}
        self.reply(200, {"csrf": csrf}, self.cookie(token))

    def do_GET(self):
        self.dispatch()

    def do_POST(self):
        self.dispatch()

    def do_PATCH(self):
        self.dispatch()

    def do_DELETE(self):
        self.dispatch()

    def dispatch(self):
        try:
            self.route()
        except (APIError, dashboards.DashboardError) as error:
            self.reply(error.status, {"error": error.message})
        except (TimeoutError, ConnectionError):
            self.close_connection = True
        except Exception:
            logging.exception("Request failed")
            self.reply(500, {"error": "Internal server error."})

    def route(self):
        parsed = urlsplit(self.path)
        path = parsed.path
        method = self.command
        if method == "GET" and path == "/health":
            with self.server.store.connect() as db:
                db.execute("SELECT 1").fetchone()
            return self.reply(200, {"status": "ok"})
        if method == "GET" and path in VENDOR_ASSETS:
            file, content_type = VENDOR_ASSETS[path]
            return self.reply(200, (STATIC / "vendor" / file).read_bytes(), content_type=content_type)
        if method == "GET" and path in (
                "/", "/projects", "/dashboards", "/events", "/incoming-requests", "/moderation",
                "/app.js", "/filters.js", "/dashboards.js", "/incoming-requests.js", "/moderation.js", "/charts.js", "/theme.js", "/style.css",
                "/favicon.svg", "/icon.svg", "/logo.svg", "/logo-dark.svg", "/site.webmanifest"):
            file, content_type = {
                "/": ("index.html", "text/html"),
                "/projects": ("index.html", "text/html"),
                "/dashboards": ("index.html", "text/html"),
                "/events": ("index.html", "text/html"),
                "/incoming-requests": ("index.html", "text/html"),
                "/moderation": ("index.html", "text/html"),
                "/app.js": ("app.js", "text/javascript"),
                "/dashboards.js": ("dashboards.js", "text/javascript"),
                "/incoming-requests.js": ("incoming-requests.js", "text/javascript"),
                "/moderation.js": ("moderation.js", "text/javascript"),
                "/filters.js": ("filters.js", "text/javascript"),
                "/charts.js": ("charts.js", "text/javascript"),
                "/theme.js": ("theme.js", "text/javascript"),
                "/style.css": ("style.css", "text/css"),
                "/favicon.svg": ("favicon.svg", "image/svg+xml"),
                "/icon.svg": ("icon.svg", "image/svg+xml"),
                "/logo.svg": ("logo.svg", "image/svg+xml"),
                "/logo-dark.svg": ("logo-dark.svg", "image/svg+xml"),
                "/site.webmanifest": ("site.webmanifest", "application/manifest+json"),
            }[path]
            return self.reply(200, (STATIC / file).read_bytes(), content_type=content_type)
        if method == "POST" and path == "/api/login":
            return self.login()
        if path == "/v1/clients/status":
            if method != "GET":
                raise APIError(405, "Use GET to check client status.")
            return self.client_status(parse_qs(parsed.query))
        if method == "POST" and path == "/v1/telemetry":
            return self.ingest()
        if method == "POST" and path == "/v1/telemetry/batch":
            return self.ingest(batch=True)
        ingest = re.fullmatch(r"/v1/projects/([^/]+)/telemetry", path)
        if method == "POST" and ingest:
            return self.ingest(unquote(ingest[1]))
        if not path.startswith("/api/"):
            raise APIError(404, "Not found.")
        token, session = self.session(mutate=method != "GET")
        if method == "GET" and path == "/api/session":
            return self.reply(200, {"csrf": session["csrf"]})
        if method == "POST" and path == "/api/logout":
            with self.server.auth_lock:
                self.server.sessions.pop(token, None)
            return self.reply(200, {"ok": True}, self.cookie("", 0))
        if path in ("/api/moderation/clients", "/api/moderation/client"):
            return self.moderation_route(path, parse_qs(parsed.query))
        if method == "GET" and path == "/api/filter-options":
            with self.server.store.connect() as db:
                types = {row[0] for row in db.execute("SELECT DISTINCT type FROM telemetry")}
                for row in db.execute("SELECT allowed_event_types FROM projects"):
                    types.update(json.loads(row[0]))
                projects = db.execute("""SELECT r.project_id AS id,
                    COALESCE(p.name, MAX(r.project_name), r.project_id) AS name
                    FROM incoming_requests r LEFT JOIN projects p ON p.id = r.project_id
                    WHERE r.project_id IS NOT NULL GROUP BY r.project_id ORDER BY name, r.project_id""").fetchall()
                statuses = [row[0] for row in db.execute("SELECT DISTINCT status FROM incoming_requests ORDER BY status")]
            return self.reply(200, {"event_types": sorted(types),
                                    "incoming_projects": [dict(row) for row in projects], "statuses": statuses})
        if path == "/api/incoming-requests":
            if method != "GET":
                raise APIError(405, "Use GET to inspect incoming requests.")
            try:
                with self.server.store.connect() as db:
                    db.execute("BEGIN")
                    result = incoming.query(db, parse_qs(parsed.query))
            except ValueError as error:
                raise APIError(400, str(error)) from None
            return self.reply(200, result)
        if path == "/api/projects":
            if method == "GET":
                return self.projects()
            if method == "POST":
                return self.create_project()
        event_types = re.fullmatch(r"/api/projects/([a-f0-9]{32})/event-types", path)
        if method == "GET" and event_types:
            with self.server.store.connect() as db:
                result = dashboards.catalogue(db, event_types[1])
            return self.reply(200, result)
        if path == "/api/dashboards/order":
            if method != "PATCH":
                raise APIError(405, "Use PATCH to reorder dashboard pages and folders.")
            with self.server.store.connect() as db:
                db.execute("BEGIN IMMEDIATE")
                result = dashboards.reorder_library(db, self.body())
            return self.reply(200, result)
        if path == "/api/dashboards" or path.startswith("/api/dashboards/"):
            return self.dashboard_route(path)
        if path == "/api/dashboard-folders" or path.startswith("/api/dashboard-folders/"):
            return self.dashboard_folder_route(path)
        project = re.fullmatch(r"/api/projects/([a-f0-9]{32})(/secret)?", path)
        if project:
            return self.update_project(project[1], bool(project[2]))
        if method == "GET" and path == "/api/telemetry":
            return self.telemetry(parse_qs(parsed.query))
        raise APIError(404, "Not found.")

    def validate_client_id(self, value):
        if not isinstance(value, str) or not 1 <= len(value.strip()) <= 256:
            raise APIError(400, "client_id must contain 1-256 characters.")
        return value.strip()

    def moderation_route(self, path, query):
        method = self.command
        if method not in ("GET", "PATCH") or (path.endswith("/clients") and method != "GET"):
            raise APIError(405, "Use GET to list/view clients or PATCH to change a client's ban.")
        with self.server.store.connect() as db:
            db.execute("BEGIN IMMEDIATE" if method == "PATCH" else "BEGIN")
            project_params = list(dict.fromkeys(value for value in query.get("project_id", []) if value)) if method == "GET" else []
            for project_id in project_params:
                if not db.execute("SELECT 1 FROM projects WHERE id = ?", (project_id,)).fetchone():
                    raise APIError(404, "Project not found.")
            placeholders = ",".join("?" for _ in project_params)
            project_scope = f" AND project_id IN ({placeholders})" if project_params else ""
            project_id = project_params[0] if len(project_params) == 1 else None
            if method == "PATCH":
                data = self.body()
                if not isinstance(data, dict) or set(data) != {"client_id", "banned"} or type(data["banned"]) is not bool:
                    raise APIError(400, "Provide client_id and a boolean banned flag.")
                client_id = self.validate_client_id(data["client_id"])
                if data["banned"]:
                    db.execute("INSERT OR IGNORE INTO client_bans VALUES (?, ?)", (client_id, now()))
                else:
                    db.execute("DELETE FROM client_bans WHERE client_id = ?", (client_id,))
                result = {"client_id": client_id, "banned": data["banned"]}
            elif path.endswith("/clients"):
                search = query.get("search", [""])[0]
                try:
                    limit = int(query.get("limit", ["50"])[0])
                    offset = int(query.get("offset", ["0"])[0])
                    if not 1 <= limit <= 100 or not 0 <= offset <= 2147483647 or len(search) > 256:
                        raise ValueError()
                except ValueError:
                    raise APIError(400, "Limit must be 1-100, offset a nonnegative integer, and search at most 256 characters.")
                source = "SELECT DISTINCT client_id FROM telemetry WHERE client_id IS NOT NULL AND client_id != ''"
                source += project_scope
                if not project_params:
                    source += " UNION SELECT client_id FROM client_bans"
                clients = f"WITH clients AS ({source}) "
                total = db.execute(clients + "SELECT COUNT(*) FROM clients WHERE instr(client_id, ?) > 0",
                                   [*project_params, search]).fetchone()[0]
                join_scope = f" AND t.project_id IN ({placeholders})" if project_params else ""
                rows = db.execute(clients + f"""
                    SELECT c.client_id, COUNT(t.id) AS event_count,
                           MIN(t.received_at) AS first_received_at, MAX(t.received_at) AS last_received_at,
                           b.banned_at
                    FROM clients c LEFT JOIN telemetry t ON t.client_id = c.client_id {join_scope}
                    LEFT JOIN client_bans b ON b.client_id = c.client_id
                    WHERE instr(c.client_id, ?) > 0
                    GROUP BY c.client_id ORDER BY event_count DESC, c.client_id LIMIT ? OFFSET ?
                """, [*project_params, *project_params, search, limit, offset]).fetchall()
                projects = {row["client_id"]: [] for row in rows}
                if rows:
                    placeholders = ",".join("?" for _ in rows)
                    for project in db.execute(f"""SELECT DISTINCT t.client_id, p.id, p.name
                            FROM telemetry t JOIN projects p ON p.id = t.project_id
                            WHERE t.client_id IN ({placeholders}) {join_scope}
                            ORDER BY p.name, p.id""", [*projects, *project_params]):
                        projects[project["client_id"]].append({"id": project["id"], "name": project["name"]})
                result = {"clients": [{**dict(row), "banned": row["banned_at"] is not None,
                                       "projects": projects[row["client_id"]]} for row in rows],
                          "total": total, "limit": limit, "offset": offset, "project_id": project_id,
                          "project_ids": project_params}
            else:
                client_id = self.validate_client_id(query.get("client_id", [""])[0])
                row = db.execute(f"""SELECT COUNT(*) AS event_count, MIN(received_at) AS first_received_at,
                                    MAX(received_at) AS last_received_at FROM telemetry WHERE client_id = ? {project_scope}""",
                                 [client_id, *project_params]).fetchone()
                ban = db.execute("SELECT banned_at FROM client_bans WHERE client_id = ?", (client_id,)).fetchone()
                if not row["event_count"] and not ban and not (project_params and db.execute(
                        "SELECT 1 FROM telemetry WHERE client_id = ? LIMIT 1", (client_id,)).fetchone()):
                    raise APIError(404, "Client not found.")
                types = db.execute(f"""SELECT type, COUNT(*) AS event_count FROM telemetry
                                      WHERE client_id = ? {project_scope} GROUP BY type ORDER BY event_count DESC, type""",
                                   [client_id, *project_params]).fetchall()
                result = {"client_id": client_id, **dict(row), "banned": ban is not None,
                          "banned_at": ban["banned_at"] if ban else None, "event_types": [dict(item) for item in types],
                          "project_id": project_id, "project_ids": project_params}
        return self.reply(200, result)

    def dashboard_folder_route(self, path):
        match = re.fullmatch(r"/api/dashboard-folders(?:/([a-f0-9]{32}))?", path)
        if not match:
            raise APIError(404, "Not found.")
        folder_id = match[1]
        status = 200
        with self.server.store.connect() as db:
            if self.command != "GET":
                db.execute("BEGIN IMMEDIATE")
            if self.command == "GET":
                result = dashboards.folder(db, folder_id) if folder_id else {"folders": dashboards.folders(db)}
            elif self.command == "POST" and not folder_id:
                result, status = dashboards.create_folder(db, self.body()), 201
            elif self.command == "PATCH" and folder_id:
                result = dashboards.update_folder(db, folder_id, self.body())
            elif self.command == "DELETE" and folder_id:
                dashboards.delete_folder(db, folder_id)
                result = {"ok": True}
            else:
                raise APIError(405, "Use GET, POST, PATCH, or DELETE on the appropriate folder endpoint.")
        return self.reply(status, result)

    def dashboard_route(self, path):
        match = re.fullmatch(r"/api/dashboards(?:/([a-f0-9]{32})(?:/(panels)(?:/([a-f0-9]{32})(/data)?)?)?)?", path)
        if not match:
            raise APIError(404, "Not found.")
        dashboard_id, panels, panel_id, data_route = match.groups()
        method = self.command
        status = 200
        with self.server.store.connect() as db:
            if method != "GET":
                db.execute("BEGIN IMMEDIATE")
            if not dashboard_id:
                if method == "GET":
                    result = {"dashboards": [dict(row) for row in db.execute(
                        """SELECT d.*, COUNT(p.id) AS panel_count FROM dashboards d
                        LEFT JOIN dashboard_panels p ON p.dashboard_id = d.id
                        GROUP BY d.id ORDER BY d.position, d.id""")],
                              "folders": dashboards.folders(db)}
                elif method == "POST":
                    result, status = dashboards.create_page(db, self.body()), 201
                else:
                    raise APIError(405, "Use GET or POST.")
            elif not panels:
                if method == "GET":
                    result = dashboards.page(db, dashboard_id)
                elif method == "PATCH":
                    result = dashboards.update_page(db, dashboard_id, self.body())
                elif method == "DELETE":
                    dashboards.page(db, dashboard_id)
                    db.execute("DELETE FROM dashboards WHERE id = ?", (dashboard_id,))
                    result = {"ok": True}
                else:
                    raise APIError(405, "Use GET, PATCH, or DELETE.")
            elif not panel_id and method == "POST":
                result, status = dashboards.save_panel(db, dashboard_id, self.body()), 201
            elif panel_id and data_route and method == "GET":
                result = dashboards.query_panel(db, dashboard_id, panel_id)
            elif panel_id and not data_route:
                if method == "PATCH":
                    result = dashboards.save_panel(db, dashboard_id, self.body(), panel_id)
                elif method == "DELETE":
                    dashboards.page(db, dashboard_id)
                    deleted = db.execute("DELETE FROM dashboard_panels WHERE id = ? AND dashboard_id = ?",
                                         (panel_id, dashboard_id)).rowcount
                    if not deleted:
                        raise APIError(404, "Panel not found.")
                    result = {"ok": True}
                else:
                    raise APIError(405, "Use PATCH or DELETE.")
            else:
                raise APIError(405, "Unsupported dashboard operation.")
        return self.reply(status, result)

    def projects(self):
        with self.server.store.connect() as db:
            rows = db.execute("""
                SELECT p.id, p.name, p.enabled, p.created_at, p.allowed_event_types,
                    COUNT(t.id) AS event_count, MAX(t.received_at) AS last_received_at,
                    SUM(CASE WHEN t.received_at >= ? THEN 1 ELSE 0 END) AS events_today
                FROM projects p LEFT JOIN telemetry t ON t.project_id = p.id
                GROUP BY p.id ORDER BY p.created_at DESC, p.id
            """, (datetime.now(timezone.utc).date().isoformat(),)).fetchall()
        projects = [{**dict(row), "allowed_event_types": json.loads(row["allowed_event_types"])} for row in rows]
        self.reply(200, {"projects": projects,
                         "management": "environment" if self.server.project_credentials is not None else "portal"})

    def get_secret(self, data):
        value = data.get("secret")
        if value is None:
            return hashlib.sha256(secrets.token_bytes(32)).hexdigest()
        if not isinstance(value, str) or not 16 <= len(value) <= 256 or not value.isascii() or any(c.isspace() for c in value):
            raise APIError(400, "Secret must be 16–256 ASCII characters without whitespace.")
        return value

    def get_name(self, data):
        name = data.get("name")
        if not isinstance(name, str) or not 1 <= len(name.strip()) <= 100:
            raise APIError(400, "Project name must contain 1–100 characters.")
        return name.strip()

    def create_project(self):
        if self.server.project_credentials is not None:
            raise APIError(409, "Projects are managed through APPMAGNIFIQUE_PROJECTS. Update it and restart the service.")
        data = self.body()
        name, secret = self.get_name(data), self.get_secret(data)
        allowed_event_types = self.get_allowed_event_types(data.get("allowed_event_types", []))
        project_id = secrets.token_hex(16)
        with self.server.store.connect() as db:
            db.execute("BEGIN IMMEDIATE")
            digest = self.unique_secret_hash(db, secret)
            db.execute("""INSERT INTO projects (id, name, secret_hash, enabled, created_at, allowed_event_types)
                       VALUES (?, ?, ?, 1, ?, ?)""",
                       (project_id, name, digest, now(), json.dumps(allowed_event_types)))
        self.reply(201, {"id": project_id, "name": name, "secret": secret,
                         "allowed_event_types": allowed_event_types})

    def get_allowed_event_types(self, value):
        if not isinstance(value, list) or len(value) > 100:
            raise APIError(400, "allowed_event_types must be an array of at most 100 event names.")
        if any(not isinstance(item, str) or not 1 <= len(item.strip()) <= 100 for item in value):
            raise APIError(400, "Each allowed event type must contain 1–100 characters.")
        return sorted({item.strip() for item in value})

    def unique_secret_hash(self, db, secret, project_id=""):
        digest = secret_hash(secret)
        if db.execute("SELECT 1 FROM projects WHERE secret_hash = ? AND id != ? LIMIT 1",
                      (digest, project_id)).fetchone():
            raise APIError(409, "Secret is already assigned to another project. Use a unique secret.")
        return digest

    def update_project(self, project_id, rotate):
        managed = self.server.project_credentials is not None
        if managed and (rotate or self.command != "PATCH"):
            raise APIError(409, "Projects are managed through APPMAGNIFIQUE_PROJECTS. Update it and restart the service.")
        if rotate and self.command != "POST":
            raise APIError(405, "Use POST to rotate a secret.")
        if not rotate and self.command not in ("PATCH", "DELETE"):
            raise APIError(405, "Use PATCH or DELETE.")
        with self.server.store.connect() as db:
            db.execute("BEGIN IMMEDIATE")
            if not db.execute("SELECT 1 FROM projects WHERE id = ?", (project_id,)).fetchone():
                raise APIError(404, "Project not found.")
            if rotate:
                secret = self.get_secret(self.body())
                digest = self.unique_secret_hash(db, secret, project_id)
                db.execute("UPDATE projects SET secret_hash = ? WHERE id = ?", (digest, project_id))
                result = {"secret": secret}
            elif self.command == "DELETE":
                db.execute("DELETE FROM projects WHERE id = ?", (project_id,))
                result = {"ok": True}
            else:
                data = self.body()
                if managed and set(data) - {"allowed_event_types"}:
                    raise APIError(409, "Projects and secrets are managed through APPMAGNIFIQUE_PROJECTS. Only allowed_event_types can be edited here.")
                if not data or set(data) - {"name", "enabled", "allowed_event_types"}:
                    raise APIError(400, "Provide name, enabled, and/or allowed_event_types.")
                if "allowed_event_types" in data:
                    allowed = self.get_allowed_event_types(data["allowed_event_types"])
                    db.execute("UPDATE projects SET allowed_event_types = ? WHERE id = ?",
                               (json.dumps(allowed), project_id))
                if "name" in data:
                    db.execute("UPDATE projects SET name = ? WHERE id = ?", (self.get_name(data), project_id))
                if "enabled" in data:
                    if not isinstance(data["enabled"], bool):
                        raise APIError(400, "Enabled must be a boolean.")
                    db.execute("UPDATE projects SET enabled = ? WHERE id = ?", (data["enabled"], project_id))
                result = {"ok": True}
        self.reply(200, result)

    def authenticated_project(self, db, project_id=None):
        authorization = self.headers.get("Authorization", "")
        supplied = authorization[7:] if authorization.startswith("Bearer ") else ""
        digest = secret_hash(supplied)
        managed = self.server.project_credentials
        if project_id is None and managed is not None:
            matches = [key for key, expected in managed.items() if hmac.compare_digest(digest, expected)]
            project_id = matches[0] if len(matches) == 1 else ""
        if project_id is None:
            matches = db.execute("SELECT id, name, secret_hash, enabled FROM projects WHERE secret_hash = ? LIMIT 2",
                                 (digest,)).fetchall()
            project = matches[0] if len(matches) == 1 else None
        else:
            project = db.execute("SELECT id, name, secret_hash, enabled FROM projects WHERE id = ?", (project_id,)).fetchone()
            if project is None:
                matches = db.execute("SELECT id, name, secret_hash, enabled FROM projects WHERE name = ?", (project_id,)).fetchall()
                project = matches[0] if len(matches) == 1 else None
        expected = (managed.get(project["id"], "0" * 64) if managed is not None
                    else project["secret_hash"]) if project else "0" * 64
        valid = bool(supplied) and hmac.compare_digest(digest, expected)
        if project and valid:
            self._request_project = (project["id"], project["name"])
        if not project or not valid or not project["enabled"] or (managed is not None and project["id"] not in managed):
            raise APIError(401, "Unknown, disabled, or unauthorized project.")
        return project["id"]

    def client_status(self, query):
        if not self.is_https():
            raise APIError(403, "HTTPS is required for client status requests. Do not retry over HTTP.")
        with self.server.store.connect() as db:
            db.execute("BEGIN")
            project_id = self.authenticated_project(db)
            client_id = self.validate_client_id(query.get("client_id", [""])[0])
            if db.execute("SELECT 1 FROM client_bans WHERE client_id = ?", (client_id,)).fetchone():
                status, state, error = 403, "banned", "This client_id is banned from telemetry ingestion."
            elif db.execute("SELECT 1 FROM telemetry WHERE project_id = ? AND client_id = ? LIMIT 1",
                            (project_id, client_id)).fetchone():
                status, state, error = 200, "allowed", None
            else:
                status, state, error = 404, "not_found", "Client not found in this project."
        result = {"client_id": client_id, "status": state}
        if error:
            result["error"] = error
        self.reply(status, result)

    def ingest(self, project_id=None, *, batch=False):
        if not self.is_https():
            raise APIError(403, "HTTPS is required for telemetry ingestion. Do not retry over HTTP.")
        with self.server.store.connect() as db:
            # Hold a write transaction so disabling/deleting/rotating cannot race an insert.
            db.execute("BEGIN IMMEDIATE")
            project_id = self.authenticated_project(db, project_id)
            data = self.body()
            allowed = json.loads(db.execute("SELECT allowed_event_types FROM projects WHERE id = ?",
                                           (project_id,)).fetchone()["allowed_event_types"])
            if not batch:
                result = self.store_event(db, project_id, allowed, data)
            else:
                events = data.get("events")
                if not isinstance(events, list) or not 1 <= len(events) <= MAX_BATCH:
                    raise APIError(400, f"events must be an array containing 1–{MAX_BATCH} events.")
                results = []
                for event in events:
                    client_event_id = event.get("event_id") if isinstance(event, dict) else None
                    try:
                        receipt = self.store_event(db, project_id, allowed, event, require_id=True)
                        results.append({**receipt, "event_id": client_event_id, "status": 201})
                    except APIError as error:
                        results.append({"event_id": client_event_id, "status": error.status, "error": error.message})
                result = {"results": results}
        self.reply(200 if batch else 201, result)

    def store_event(self, db, project_id, allowed, data, *, require_id=False):
        if not isinstance(data, dict):
            raise APIError(400, "Each event must be a JSON object.")
        client_id = self.validate_client_id(data.get("client_id"))
        if db.execute("SELECT 1 FROM client_bans WHERE client_id = ?", (client_id,)).fetchone():
            raise APIError(403, "This client_id is banned from telemetry ingestion.")
        client_event_id = data.get("event_id")
        if require_id or "event_id" in data:
            if not isinstance(client_event_id, str) or not re.fullmatch(r"[A-Za-z0-9_-]{1,100}", client_event_id):
                raise APIError(400, "event_id must contain 1–100 ASCII letters, digits, underscores, or hyphens.")
        distro_id = data.get("distro_id")
        if not isinstance(distro_id, str) or not 1 <= len(distro_id.strip()) <= 256:
            raise APIError(400, "distro_id is required and must be a non-empty string of at most 256 characters.")
        event_type = data.get("event_type", data.get("type"))
        if "type" in data and "event_type" in data and data["type"] != data["event_type"]:
            raise APIError(400, "type and event_type must match when both are supplied.")
        payload = data.get("payload")
        if not isinstance(event_type, str) or not 1 <= len(event_type.strip()) <= 100:
            raise APIError(400, "Type must contain 1–100 characters.")
        if not isinstance(payload, dict):
            raise APIError(400, "Payload must be a JSON object.")
        metadata = {"client_id": client_id}
        for field, limit in (("client_public_key", 16384),):
            value = data.get(field)
            if not isinstance(value, str) or not 1 <= len(value.strip()) <= limit:
                raise APIError(400, f"{field} must contain 1-{limit} characters.")
            metadata[field] = value.strip()
        try:
            timestamp = datetime.fromisoformat(data.get("timestamp"))
            if timestamp.utcoffset() is None:
                raise ValueError()
            occurred = timestamp.astimezone(timezone.utc).isoformat()
        except (TypeError, ValueError, OverflowError):
            raise APIError(400, "Timestamp must be ISO 8601 with a timezone.")
        values = (event_type.strip(), json.dumps(payload, sort_keys=True, separators=(",", ":"), allow_nan=False),
                  occurred, metadata["client_id"], metadata["client_public_key"], distro_id.strip())
        if event_type.strip() not in allowed:
            raise APIError(403, "Event type is not accepted by this project. Configure allowed_event_types in the project settings.")
        if client_event_id is not None:
            existing = db.execute("""SELECT id, received_at, type, payload, occurred_at,
                                     client_id, client_public_key, distro_id FROM telemetry
                                     WHERE project_id = ? AND event_id = ?""",
                                  (project_id, client_event_id)).fetchone()
            if existing:
                saved = tuple(existing[key] for key in
                              ("type", "payload", "occurred_at", "client_id", "client_public_key", "distro_id"))
                if saved != values:
                    raise APIError(409, "event_id is already used by a different event in this project.")
                return {"id": existing["id"], "received_at": existing["received_at"], "event_id": client_event_id}
        received = now()
        cursor = db.execute("""INSERT INTO telemetry
            (project_id, event_id, received_at, type, payload, occurred_at, client_id, client_public_key, distro_id)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)""", (project_id, client_event_id, received, *values))
        dashboards.record_metrics(db, project_id, event_type.strip(), payload)
        receipt = {"id": cursor.lastrowid, "received_at": received}
        if client_event_id is not None:
            receipt["event_id"] = client_event_id
        return receipt

    def telemetry(self, query):
        clauses, params = [], []
        for key, column in (("project_id", "t.project_id"), ("type", "t.type")):
            values = list(dict.fromkeys(value for value in query.get(key, []) if value))
            if values:
                clauses.append(f"{column} IN ({','.join('?' for _ in values)})")
                params.extend(values)
        try:
            limit = int(query.get("limit", ["50"])[0])
            before = int(query.get("before", ["0"])[0])
            if not 1 <= limit <= 100 or before < 0:
                raise ValueError()
        except ValueError:
            raise APIError(400, "Limit must be 1–100; before must be a nonnegative event ID.")
        if before:
            clauses.append("t.id < ?")
            params.append(before)
        where = "WHERE " + " AND ".join(clauses) if clauses else ""
        with self.server.store.connect() as db:
            rows = db.execute(f"""
                SELECT t.*, p.name AS project_name FROM telemetry t
                JOIN projects p ON p.id = t.project_id
                {where} ORDER BY t.id DESC LIMIT ?
            """, [*params, limit + 1]).fetchall()
        events = []
        for row in rows[:limit]:
            event = dict(row)
            event["payload"] = json.loads(event["payload"])
            events.append(event)
        self.reply(200, {"events": events, "next_before": events[-1]["id"] if len(rows) > limit else None})


def main():
    password = os.environ.get("APPMAGNIFIQUE_ADMIN_PASSWORD", "")
    if len(password) < 16:
        raise SystemExit("Set APPMAGNIFIQUE_ADMIN_PASSWORD to at least 16 characters.")
    host = os.environ.get("APPMAGNIFIQUE_HOST", "0.0.0.0" if os.environ.get("RAILWAY_ENVIRONMENT_ID") else "127.0.0.1")
    port = listen_port()
    path = os.environ.get("APPMAGNIFIQUE_DB", "data/appmagnifique.sqlite3")
    secure = os.environ.get("APPMAGNIFIQUE_SECURE_COOKIE", "false").lower() == "true"
    proxies = [value.strip() for value in os.environ.get("APPMAGNIFIQUE_TRUSTED_PROXIES", "").split(",") if value.strip()]
    try:
        projects = load_project_configuration(
            os.environ.get("APPMAGNIFIQUE_PROJECT_MANAGEMENT", "environment"),
            os.environ.get("APPMAGNIFIQUE_PROJECTS", "[]"),
        )
    except ValueError as error:
        raise SystemExit(str(error)) from None
    railway_proxy = os.environ.get("APPMAGNIFIQUE_TRUST_RAILWAY_PROXY", "false").lower() == "true"
    if railway_proxy and not os.environ.get("RAILWAY_ENVIRONMENT_ID"):
        raise SystemExit("APPMAGNIFIQUE_TRUST_RAILWAY_PROXY requires a Railway deployment.")
    cert = os.environ.get("APPMAGNIFIQUE_TLS_CERT", "")
    key = os.environ.get("APPMAGNIFIQUE_TLS_KEY", "")
    context = None
    if bool(cert) != bool(key):
        raise SystemExit("Set both APPMAGNIFIQUE_TLS_CERT and APPMAGNIFIQUE_TLS_KEY.")
    if cert:
        context = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
        context.minimum_version = ssl.TLSVersion.TLSv1_2
        context.load_cert_chain(cert, key)
    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(message)s")
    try:
        if os.environ.get("APPMAGNIFIQUE_CONTAINER") == "true":
            configure_container_storage(path)
        store = Store(path)
    except (OSError, sqlite3.Error, ValueError) as error:
        raise SystemExit(
            f"Cannot initialize SQLite database at '{Path(path).absolute()}': {error}. "
            "APPMAGNIFIQUE_DB must point to a database file, not a directory. "
            "Its parent directory must be writable for SQLite and its WAL files. "
            "For Railway, mount the volume at /data and allow the container to start as root; "
            "it prepares database ownership and then runs as UID 10001. Do not delete the volume."
        ) from None
    server = Server((host, port), store, password, secure, proxies, context, projects, railway_proxy)
    logging.info("Listening on %s://%s:%s", "https" if context else "http", *server.server_address)
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        server.server_close()


if __name__ == "__main__":
    main()
