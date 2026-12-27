import os
import sqlite3
import stat
import tempfile
import unittest
from pathlib import Path
from unittest.mock import Mock, call, patch

from appmagnifique import storage
from appmagnifique.server import main


@unittest.skipUnless(os.name == "posix", "Unix ownership and process credentials")
class StoragePermissionTests(unittest.TestCase):
    def test_existing_database_and_journals_are_writable_without_touching_other_files(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            directory = root / "volume" / "nested"
            directory.mkdir(parents=True)
            database = directory / "telemetry.sqlite3"
            for suffix in ("", "-wal", "-shm", "-journal"):
                file = Path(str(database) + suffix)
                file.write_bytes(b"existing data")
                file.chmod(0o400)
            unrelated = directory / "unrelated.txt"
            unrelated.write_text("unchanged")
            unrelated.chmod(0o400)
            (root / "volume").chmod(0o500)
            directory.chmod(0o500)
            with patch.dict(os.environ, {"RAILWAY_VOLUME_MOUNT_PATH": str(root / "volume")}):
                storage.prepare_database_directory(database, os.getuid(), os.getgid())
            for suffix in ("", "-wal", "-shm", "-journal"):
                file = Path(str(database) + suffix)
                self.assertEqual(file.read_bytes(), b"existing data")
                self.assertEqual(stat.S_IMODE(file.stat().st_mode) & 0o600, 0o600)
            self.assertEqual(stat.S_IMODE(directory.stat().st_mode) & 0o700, 0o700)
            self.assertEqual(stat.S_IMODE((root / "volume").stat().st_mode) & 0o700, 0o700)
            self.assertEqual(stat.S_IMODE(unrelated.stat().st_mode), 0o400)

    def test_database_symlinks_are_not_followed(self):
        with tempfile.TemporaryDirectory() as temp:
            target = Path(temp) / "target"
            target.write_bytes(b"must remain unchanged")
            database = Path(temp) / "database.sqlite3"
            database.symlink_to(target)
            with self.assertRaisesRegex(ValueError, "regular files"):
                storage.prepare_database_directory(database, os.getuid(), os.getgid())
            self.assertEqual(target.read_bytes(), b"must remain unchanged")

    def test_mount_is_prepared_before_supplementary_groups_and_privileges_are_dropped(self):
        with patch.object(storage.os, "geteuid", return_value=0), \
                patch.object(storage, "prepare_database_directory") as prepare, \
                patch.object(storage.os, "setgroups") as groups, \
                patch.object(storage.os, "setgid") as gid, \
                patch.object(storage.os, "setuid") as uid:
            order = Mock()
            for label, mock in (("prepare", prepare), ("groups", groups), ("gid", gid), ("uid", uid)):
                order.attach_mock(mock, label)
            storage.configure_container_storage("/data/database.sqlite3")
            self.assertEqual(order.mock_calls, [
                call.prepare("/data/database.sqlite3", storage.APP_UID, storage.APP_GID),
                call.groups([]), call.gid(storage.APP_GID), call.uid(storage.APP_UID),
            ])

    def test_explicit_non_root_user_does_not_attempt_privileged_changes(self):
        with patch.object(storage.os, "geteuid", return_value=10001), \
                patch.object(storage, "prepare_database_directory") as prepare:
            storage.configure_container_storage("/data/database.sqlite3")
            prepare.assert_not_called()


class StorageStartupTests(unittest.TestCase):
    def test_database_failure_explains_permissions_without_selecting_another_database(self):
        with tempfile.TemporaryDirectory() as temp:
            database = str(Path(temp) / "database.sqlite3")
            with patch.dict(os.environ, {"APPMAGNIFIQUE_ADMIN_PASSWORD": "test-admin-password-123",
                                         "APPMAGNIFIQUE_DB": database}, clear=True), \
                    patch("appmagnifique.server.Store", side_effect=sqlite3.OperationalError("unable to open database file")) as store:
                with self.assertRaises(SystemExit) as error:
                    main()
            self.assertIn(database, str(error.exception))
            self.assertIn("parent directory must be writable", str(error.exception))
            self.assertIn("Do not delete the volume", str(error.exception))
            store.assert_called_once_with(database)
