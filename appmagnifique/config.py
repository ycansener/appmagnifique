import json
import os


def load_projects(raw):
    def unique_object(pairs):
        result = {}
        for key, value in pairs:
            if key in result:
                raise ValueError()
            result[key] = value
        return result

    try:
        value = json.loads(raw, object_pairs_hook=unique_object)
        if isinstance(value, dict):
            entries = list(value.items())
        elif isinstance(value, list):
            entries = []
            for entry in value:
                if not isinstance(entry, dict) or len(entry) != 1:
                    raise ValueError()
                entries.extend(entry.items())
        else:
            raise ValueError()
        projects = {}
        used_secrets = set()
        for name, secret in entries:
            if (not isinstance(name, str) or not 1 <= len(name) <= 100
                    or name != name.strip() or any(ord(char) < 32 for char in name)
                    or name in projects):
                raise ValueError()
            name.encode("utf-8")
            if (not isinstance(secret, str) or not 16 <= len(secret) <= 256
                    or not secret.isascii() or any(char.isspace() or ord(char) < 33 or ord(char) > 126 for char in secret)
                    or secret in used_secrets):
                raise ValueError()
            projects[name] = secret
            used_secrets.add(secret)
        return projects
    except (ValueError, TypeError, RecursionError):
        raise ValueError(
            "APPMAGNIFIQUE_PROJECTS must be a JSON array of single-entry name/secret objects "
            '(or one JSON object). Names must be unique, trimmed, and 1-100 characters; '
            "secrets must be distinct, printable ASCII strings of 16-256 characters without whitespace."
        ) from None


def listen_port():
    return int(os.environ.get("APPMAGNIFIQUE_PORT") or os.environ.get("PORT") or "8080")


def load_project_configuration(mode, raw):
    if mode not in {"environment", "web"}:
        raise ValueError("APPMAGNIFIQUE_PROJECT_MANAGEMENT must be 'environment' or 'web'.")
    return None if mode == "web" else load_projects(raw)
