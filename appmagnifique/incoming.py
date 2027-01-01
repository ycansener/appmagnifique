import math
import time
from datetime import datetime, timezone


RETENTION_SECONDS = 30 * 86400
MAX_REQUESTS = 100000
TIME_RANGES = {3600: 60, 86400: 300, 604800: 3600, 2592000: 21600}


def initialize(db):
    db.executescript("""
        CREATE TABLE IF NOT EXISTS incoming_requests (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            received_at REAL NOT NULL,
            method TEXT NOT NULL,
            path TEXT NOT NULL,
            status INTEGER NOT NULL,
            project_id TEXT,
            project_name TEXT,
            error_message TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS incoming_requests_received_at
            ON incoming_requests(received_at);
        CREATE INDEX IF NOT EXISTS incoming_requests_project_time
            ON incoming_requests(project_id, received_at);
    """)


def record(store, received_at, method, path, status, project, error_message):
    project_id, project_name = project or (None, None)
    with store.connect() as db:
        cursor = db.execute("""INSERT INTO incoming_requests
            (received_at, method, path, status, project_id, project_name, error_message)
            VALUES (?, ?, ?, ?, ?, ?, ?)""",
                            (received_at, method[:32], path[:2048], status, project_id,
                             project_name, error_message[:1024]))
        db.execute("DELETE FROM incoming_requests WHERE received_at < ?",
                   (time.time() - RETENTION_SECONDS,))
        db.execute("DELETE FROM incoming_requests WHERE id <= ?", (cursor.lastrowid - MAX_REQUESTS,))


def timestamp(value):
    return datetime.fromtimestamp(value, timezone.utc).isoformat()


def query(db, parameters):
    def integer(key, default, minimum, maximum):
        try:
            value = int(parameters.get(key, [str(default)])[0])
            if not minimum <= value <= maximum:
                raise ValueError()
            return value
        except ValueError:
            raise ValueError(f"{key} must be an integer from {minimum} to {maximum}.") from None

    time_range = integer("range", 86400, 3600, RETENTION_SECONDS)
    if time_range not in TIME_RANGES:
        raise ValueError("range must be 3600, 86400, 604800, or 2592000 seconds.")
    limit = integer("limit", 50, 1, 100)
    offset = integer("offset", 0, 0, 2**31 - 1)
    try:
        until = float(parameters.get("until", [str(time.time())])[0])
        if not math.isfinite(until) or not time_range <= until <= time.time() + 1:
            raise ValueError()
    except ValueError:
        raise ValueError("until must be a finite Unix timestamp no later than the current time.") from None
    snapshot = integer("snapshot", 2**63 - 1, 0, 2**63 - 1)
    snapshot = min(snapshot, db.execute("SELECT COALESCE(MAX(id), 0) FROM incoming_requests").fetchone()[0])
    start = until - time_range
    clauses = ["r.received_at >= ?", "r.received_at < ?", "r.id <= ?"]
    values = [start, until, snapshot]
    projects = list(dict.fromkeys(value for value in parameters.get("project_id", []) if value))
    project_ids = [value for value in projects if value != "none"]
    for project_id in project_ids:
        if len(project_id) != 32 or any(char not in "0123456789abcdef" for char in project_id):
            raise ValueError("project_id must be a project ID or 'none' for N/A.")
    if projects:
        scope = [f"r.project_id IN ({','.join('?' for _ in project_ids)})"] if project_ids else []
        if "none" in projects:
            scope.append("r.project_id IS NULL")
        clauses.append("(" + " OR ".join(scope) + ")")
        values.extend(project_ids)
    statuses = list(dict.fromkeys(value for value in parameters.get("status", []) if value))
    if statuses:
        try:
            statuses = [int(value) for value in statuses]
            if any(not 100 <= value <= 599 for value in statuses):
                raise ValueError()
        except ValueError:
            raise ValueError("status must be an integer from 100 to 599.") from None
        clauses.append(f"r.status IN ({','.join('?' for _ in statuses)})")
        values.extend(statuses)
    where = " AND ".join(clauses)
    source = f"""FROM incoming_requests r LEFT JOIN projects p ON p.id = r.project_id
                 WHERE {where}"""
    total = db.execute(f"SELECT COUNT(*) {source}", values).fetchone()[0]
    rows = db.execute(f"""SELECT r.id, r.received_at, r.method, r.path, r.status, r.project_id,
                         COALESCE(p.name, r.project_name, 'N/A') AS project_name, r.error_message
                         {source} ORDER BY r.received_at DESC, r.id DESC LIMIT ? OFFSET ?""",
                      (*values, limit, offset)).fetchall()
    interval = TIME_RANGES[time_range]
    buckets = list(range(int(start // interval) * interval, math.ceil(until / interval) * interval, interval))
    grouped = db.execute(f"""SELECT r.project_id, COALESCE(p.name, r.project_name, 'N/A') AS project_name,
                            r.status, CAST(r.received_at / ? AS INTEGER) * ? AS bucket, COUNT(*) AS count
                            {source} GROUP BY r.project_id, COALESCE(p.name, r.project_name, 'N/A'), r.status, bucket
                            ORDER BY project_name, r.project_id, r.status, bucket""",
                         (interval, interval, *values)).fetchall()
    series = {}
    for row in grouped:
        key = (row["project_id"], row["status"])
        if key not in series:
            series[key] = {"project_id": row["project_id"], "project_name": row["project_name"],
                           "status": row["status"], "values": [0] * len(buckets)}
        series[key]["values"][(row["bucket"] - buckets[0]) // interval] += row["count"]
    return {
        "requests": [{**dict(row), "received_at": timestamp(row["received_at"])} for row in rows],
        "total": total, "limit": limit, "offset": offset, "until": until, "snapshot": snapshot,
        "range": time_range, "bucket": interval,
        "chart": {"labels": [timestamp(value) for value in buckets], "series": list(series.values())},
    }
