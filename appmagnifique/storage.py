import os
import stat
from pathlib import Path


APP_UID = 10001
APP_GID = 10001


def prepare_database_directory(path, uid, gid):
    database = Path(os.path.abspath(path))
    mount = Path(os.path.abspath(os.environ.get("RAILWAY_VOLUME_MOUNT_PATH") or "/data"))
    if mount == Path(mount.anchor):
        raise ValueError("The volume must use a dedicated mount directory, such as /data.")
    parent = database.parent
    if parent == Path(parent.anchor) or parent == Path("/app"):
        raise ValueError("Use a dedicated database directory, such as /data.")
    directories = [parent]
    if parent.is_relative_to(mount):
        directories.extend(parent.parents[:len(parent.parts) - len(mount.parts)])
    for directory in reversed(directories):
        if directory.is_symlink():
            raise ValueError("The database directory must not be a symbolic link.")
        directory.mkdir(parents=True, exist_ok=True)
        os.chown(directory, uid, gid)
        directory.chmod(stat.S_IMODE(directory.stat().st_mode) | stat.S_IRWXU)
    for suffix in ("", "-wal", "-shm", "-journal"):
        file = Path(str(database) + suffix)
        try:
            mode = file.lstat().st_mode
        except FileNotFoundError:
            continue
        if not stat.S_ISREG(mode):
            raise ValueError("The database and its journal files must be regular files.")
        os.chown(file, uid, gid)
        file.chmod(stat.S_IMODE(mode) | stat.S_IRUSR | stat.S_IWUSR)


def configure_container_storage(path):
    if os.geteuid() != 0:
        return
    prepare_database_directory(path, APP_UID, APP_GID)
    os.setgroups([])
    os.setgid(APP_GID)
    os.setuid(APP_UID)
