import ast
import json
import math
import secrets
from datetime import datetime, timedelta, timezone


CHART_TYPES = ("bar", "line", "area", "pie", "table", "stat")
AGGREGATIONS = ("raw", "count", "sum", "avg", "min", "max", "latest")
BUCKETS = (60, 300, 3600, 86400)
TIME_RANGES = (0, 3600, 86400, 604800, 2592000)
MAX_QUERY_EVENTS = 50000
MAX_POINTS = 1000


class DashboardError(Exception):
    def __init__(self, status, message):
        self.status, self.message = status, message


def timestamp():
    return datetime.now(timezone.utc).isoformat()


def kind(value):
    if value is None:
        return "null"
    if isinstance(value, bool):
        return "boolean"
    if isinstance(value, (int, float)):
        return "number"
    if isinstance(value, str):
        return "string"
    return "array" if isinstance(value, list) else "object"


def metrics(payload):
    result = {}
    stack = [("", payload)]
    while stack:
        path, value = stack.pop()
        if isinstance(value, dict) and value:
            for key, child in value.items():
                escaped = key.replace("~", "~0").replace("/", "~1")
                stack.append((path + "/" + escaped, child))
        elif path:
            result[path] = value
    return result


def record_metrics(db, project_id, event_type, payload):
    db.executemany("INSERT OR IGNORE INTO metric_catalogue VALUES (?, ?, ?, ?)",
                   ((project_id, event_type, path, kind(value)) for path, value in metrics(payload).items()))


def initialize(db):
    db.executescript("""
        CREATE TABLE IF NOT EXISTS schema_migrations (name TEXT PRIMARY KEY);
        CREATE TABLE IF NOT EXISTS metric_catalogue (
            project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
            event_type TEXT NOT NULL,
            path TEXT NOT NULL,
            kind TEXT NOT NULL,
            PRIMARY KEY (project_id, event_type, path, kind)
        );
        CREATE TABLE IF NOT EXISTS dashboards (
            id TEXT PRIMARY KEY, name TEXT NOT NULL, created_at TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS dashboard_panels (
            id TEXT PRIMARY KEY,
            dashboard_id TEXT NOT NULL REFERENCES dashboards(id) ON DELETE CASCADE,
            project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
            position INTEGER NOT NULL,
            config TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS telemetry_chart_query
            ON telemetry(project_id, type, occurred_at, id);
    """)
    if not db.execute("SELECT 1 FROM schema_migrations WHERE name = 'metric_catalogue_v1'").fetchone():
        for row in db.execute("SELECT project_id, type, payload FROM telemetry"):
            record_metrics(db, row["project_id"], row["type"], json.loads(row["payload"]))
        db.execute("INSERT INTO schema_migrations VALUES ('metric_catalogue_v1')")


def number(value):
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        return None
    try:
        value = float(value)
        return value if math.isfinite(value) else None
    except OverflowError:
        return None


def parse_formula(expression):
    if not isinstance(expression, str) or len(expression) > 500:
        raise DashboardError(400, "Formula must be a string of at most 500 characters.")
    if not expression.strip():
        return None, set()
    try:
        tree = ast.parse(expression.strip(), mode="eval")
    except (SyntaxError, RecursionError):
        raise DashboardError(400, "Invalid arithmetic formula.")
    nodes = list(ast.walk(tree))
    if len(nodes) > 80:
        raise DashboardError(400, "Formula is too complex.")
    references = set()
    string_arguments = {id(node.args[0]) for node in nodes if isinstance(node, ast.Call) and len(node.args) == 1}
    function_names = {id(node.func) for node in nodes if isinstance(node, ast.Call)}
    for node in nodes:
        if isinstance(node, ast.Call):
            if not (isinstance(node.func, ast.Name) and node.func.id == "metric"
                    and len(node.args) == 1 and not node.keywords
                    and isinstance(node.args[0], ast.Constant) and isinstance(node.args[0].value, str)):
                raise DashboardError(400, 'Only metric("/path") calls are allowed.')
            references.add(node.args[0].value)
        elif isinstance(node, ast.Name):
            if node.id != "value" and not (node.id == "metric" and id(node) in function_names):
                raise DashboardError(400, 'Use value or metric("/path") in formulas.')
        elif isinstance(node, ast.Constant):
            if (isinstance(node.value, str) and id(node) not in string_arguments) or (
                    not isinstance(node.value, str) and number(node.value) is None):
                raise DashboardError(400, "Formula constants must be finite numbers.")
        elif not isinstance(node, (ast.Expression, ast.BinOp, ast.UnaryOp, ast.Add, ast.Sub,
                                   ast.Mult, ast.Div, ast.Mod, ast.UAdd, ast.USub, ast.Load)):
            raise DashboardError(400, "Only +, -, *, /, %, and parentheses are allowed.")
    return tree.body, references


def calculate(tree, values, selected):
    if tree is None:
        return selected
    if isinstance(tree, ast.Constant):
        return number(tree.value)
    if isinstance(tree, ast.Name):
        return number(selected) if tree.id == "value" else None
    if isinstance(tree, ast.Call):
        return number(values.get(tree.args[0].value))
    if isinstance(tree, ast.UnaryOp):
        value = calculate(tree.operand, values, selected)
        return None if value is None else (-value if isinstance(tree.op, ast.USub) else value)
    left = calculate(tree.left, values, selected)
    right = calculate(tree.right, values, selected)
    if left is None or right is None:
        return None
    try:
        operation = {
            ast.Add: lambda: left + right, ast.Sub: lambda: left - right,
            ast.Mult: lambda: left * right, ast.Div: lambda: left / right,
            ast.Mod: lambda: left % right,
        }[type(tree.op)]
        return number(operation())
    except (ZeroDivisionError, OverflowError):
        return None


def catalogue(db, project_id):
    if not db.execute("SELECT 1 FROM projects WHERE id = ?", (project_id,)).fetchone():
        raise DashboardError(404, "Project not found.")
    result = {}
    for row in db.execute("SELECT DISTINCT type FROM telemetry WHERE project_id = ? ORDER BY type", (project_id,)):
        result[row["type"]] = {}
    for row in db.execute("SELECT event_type, path, kind FROM metric_catalogue WHERE project_id = ? ORDER BY event_type, path, kind", (project_id,)):
        result.setdefault(row["event_type"], {}).setdefault(row["path"], []).append(row["kind"])
    return {"event_types": [
        {"type": event_type, "metrics": [{"path": "$events", "kinds": ["number"], "numeric": True},
                                       *[{"path": path, "kinds": kinds, "numeric": "number" in kinds}
                                         for path, kinds in fields.items()]]}
        for event_type, fields in result.items()
    ]}


def name(value):
    if not isinstance(value, str) or not 1 <= len(value.strip()) <= 100:
        raise DashboardError(400, "Name must contain 1-100 characters.")
    return value.strip()


def validate_panel(db, data):
    defaults = {"formula": "", "group_by": "time", "group_metric": "", "bucket": 3600,
                "time_range": 86400, "width": "half", "color": "#086f68"}
    required = {"title", "chart_type", "project_id", "event_type", "metric", "aggregation"}
    if not isinstance(data, dict) or required - data.keys() or data.keys() - (required | defaults.keys()):
        raise DashboardError(400, "Provide a title, chart_type, project_id, event_type, metric, and aggregation.")
    config = {**defaults, **data}
    config["title"] = name(config["title"])
    for field, choices in (("chart_type", CHART_TYPES), ("aggregation", AGGREGATIONS),
                           ("group_by", ("time", "client", "metric", "all")),
                           ("width", ("half", "full"))):
        if config[field] not in choices:
            raise DashboardError(400, f"Unsupported {field}.")
    for field, choices in (("bucket", BUCKETS), ("time_range", TIME_RANGES)):
        if type(config[field]) is not int or config[field] not in choices:
            raise DashboardError(400, f"Unsupported {field}.")
    if not isinstance(config["color"], str) or len(config["color"]) != 7 or config["color"][0] != "#" or any(c not in "0123456789abcdefABCDEF" for c in config["color"][1:]):
        raise DashboardError(400, "Color must be a six-digit hex color.")
    if not isinstance(config["project_id"], str) or not isinstance(config["event_type"], str):
        raise DashboardError(400, "Project and event type must be strings.")
    types = catalogue(db, config["project_id"])["event_types"]
    fields = next((item["metrics"] for item in types if item["type"] == config["event_type"]), None)
    if fields is None:
        raise DashboardError(400, "Choose an event type received by this project.")
    available = {field["path"]: field for field in fields}
    if not isinstance(config["metric"], str) or config["metric"] not in available:
        raise DashboardError(400, "Choose an available metric.")
    tree, references = parse_formula(config["formula"])
    if any(path not in available for path in references):
        raise DashboardError(400, "Formula references an unknown metric.")
    if config["group_by"] == "metric":
        if not isinstance(config["group_metric"], str) or config["group_metric"] not in available:
            raise DashboardError(400, "Choose an available grouping metric.")
    elif not isinstance(config["group_metric"], str):
        raise DashboardError(400, "Grouping metric must be a string.")
    numeric = available[config["metric"]]["numeric"]
    if tree is None and not numeric:
        if config["aggregation"] in ("sum", "avg", "min", "max") or (
                config["chart_type"] not in ("table", "stat") and config["aggregation"] != "count"):
            raise DashboardError(400, "This chart/calculation requires a numeric metric or formula.")
    return config


def panel_dict(row):
    return {"id": row["id"], "position": row["position"], **json.loads(row["config"])}


def page(db, dashboard_id):
    row = db.execute("SELECT * FROM dashboards WHERE id = ?", (dashboard_id,)).fetchone()
    if not row:
        raise DashboardError(404, "Dashboard page not found.")
    return {**dict(row), "panels": [panel_dict(panel) for panel in db.execute(
        "SELECT * FROM dashboard_panels WHERE dashboard_id = ? ORDER BY position, id", (dashboard_id,))]}


def create_page(db, data):
    dashboard_id = secrets.token_hex(16)
    db.execute("INSERT INTO dashboards VALUES (?, ?, ?)", (dashboard_id, name(data.get("name")), timestamp()))
    return page(db, dashboard_id)


def update_page(db, dashboard_id, data):
    current = page(db, dashboard_id)
    if not data or set(data) - {"name", "panel_order"}:
        raise DashboardError(400, "Provide name and/or panel_order.")
    if "name" in data:
        db.execute("UPDATE dashboards SET name = ? WHERE id = ?", (name(data["name"]), dashboard_id))
    if "panel_order" in data:
        order = data["panel_order"]
        expected = [panel["id"] for panel in current["panels"]]
        if not isinstance(order, list) or any(not isinstance(value, str) for value in order) or len(order) != len(expected) or set(order) != set(expected):
            raise DashboardError(400, "panel_order must contain every panel ID exactly once.")
        db.executemany("UPDATE dashboard_panels SET position = ? WHERE id = ? AND dashboard_id = ?",
                       ((position, panel_id, dashboard_id) for position, panel_id in enumerate(order)))
    return page(db, dashboard_id)


def save_panel(db, dashboard_id, data, panel_id=None):
    current = page(db, dashboard_id)
    if panel_id:
        row = db.execute("SELECT * FROM dashboard_panels WHERE id = ? AND dashboard_id = ?",
                         (panel_id, dashboard_id)).fetchone()
        if not row:
            raise DashboardError(404, "Panel not found.")
        config = validate_panel(db, {**json.loads(row["config"]), **data})
        db.execute("UPDATE dashboard_panels SET project_id = ?, config = ? WHERE id = ?",
                   (config["project_id"], json.dumps(config), panel_id))
    else:
        config = validate_panel(db, data)
        panel_id = secrets.token_hex(16)
        position = max((panel["position"] for panel in current["panels"]), default=-1) + 1
        db.execute("INSERT INTO dashboard_panels VALUES (?, ?, ?, ?, ?)",
                   (panel_id, dashboard_id, config["project_id"], position, json.dumps(config)))
    return panel_dict(db.execute("SELECT * FROM dashboard_panels WHERE id = ?", (panel_id,)).fetchone())


def aggregate(values, operation):
    if operation == "count":
        return len(values)
    if operation == "latest":
        return values[-1]
    numbers = [value for value in (number(value) for value in values) if value is not None]
    if not numbers:
        return None
    try:
        if operation == "min":
            return min(numbers)
        if operation == "max":
            return max(numbers)
        total = math.fsum(numbers)
        return number(total / len(numbers) if operation == "avg" else total)
    except OverflowError:
        return None


def query_panel(db, dashboard_id, panel_id, current_time=None):
    page(db, dashboard_id)
    row = db.execute("SELECT * FROM dashboard_panels WHERE id = ? AND dashboard_id = ?",
                     (panel_id, dashboard_id)).fetchone()
    if not row:
        raise DashboardError(404, "Panel not found.")
    config = json.loads(row["config"])
    tree, _ = parse_formula(config["formula"])
    current_time = current_time or datetime.now(timezone.utc)
    params = [config["project_id"], config["event_type"]]
    where = ""
    if config["time_range"]:
        where = " AND occurred_at >= ? AND occurred_at <= ?"
        params += [(current_time - timedelta(seconds=config["time_range"])).isoformat(), current_time.isoformat()]
    rows = db.execute(f"""SELECT id, payload, occurred_at, client_id FROM telemetry
        WHERE project_id = ? AND type = ? {where} ORDER BY occurred_at, id LIMIT ?""",
                      [*params, MAX_QUERY_EVENTS + 1])
    groups, points = {}, []
    scanned, skipped = 0, 0
    epoch = datetime(1970, 1, 1, tzinfo=timezone.utc)
    for event in rows:
        scanned += 1
        if scanned > MAX_QUERY_EVENTS:
            raise DashboardError(422, "Too many events for this panel. Select a narrower time range.")
        values = metrics(json.loads(event["payload"]))
        values["$events"] = 1
        value = calculate(tree, values, values.get(config["metric"]))
        needs_numeric = config["aggregation"] in ("sum", "avg", "min", "max") or (
            config["chart_type"] not in ("table", "stat") and config["aggregation"] != "count")
        if value is None or (needs_numeric and number(value) is None):
            skipped += 1
            continue
        occurred = datetime.fromisoformat(event["occurred_at"])
        if config["group_by"] == "time":
            if config["aggregation"] == "raw":
                label = event["occurred_at"]
            else:
                seconds = (occurred - epoch).total_seconds()
                label = (epoch + timedelta(seconds=(seconds // config["bucket"]) * config["bucket"])).isoformat()
        elif config["group_by"] == "client":
            label = event["client_id"] or "(unknown client)"
        elif config["group_by"] == "metric":
            grouping = values.get(config["group_metric"])
            label = grouping if isinstance(grouping, str) else json.dumps(grouping, sort_keys=True)
        else:
            label = "All events"
        if config["aggregation"] == "raw":
            points.append({"label": label, "value": value, "timestamp": event["occurred_at"],
                           "client_id": event["client_id"], "event_id": event["id"]})
            if len(points) > MAX_POINTS:
                raise DashboardError(422, "Too many raw points. Narrow the time range or choose an aggregation.")
        else:
            groups.setdefault(label, []).append(value)
            if len(groups) > MAX_POINTS:
                raise DashboardError(422, "Too many groups. Use a larger time bucket or another grouping.")
    if config["aggregation"] != "raw":
        points = [{"label": label, "value": aggregate(values, config["aggregation"])}
                  for label, values in groups.items()]
    return {"points": points, "scanned": scanned, "skipped": skipped}
