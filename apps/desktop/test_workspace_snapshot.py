import fcntl
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch
import shutil

from workspace_snapshot import backup, restore, verify


class OfflineSnapshot(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        root = Path(temp.name)
        self.source = root / "assistant"
        self.snapshot = root / "snapshot"
        self.output = root / "restored"
        (self.source / "postgres").mkdir(parents=True)
        (self.source / "runtime.lock").touch()
        (self.source / "device.sqlite3").write_bytes(b"before")

    def save(self):
        return backup(self.source, self.snapshot, "0.2.27")

    def test_rollback_preserves_new_data(self):
        self.save()
        (self.source / "device.sqlite3").write_bytes(b"after")
        self.assertEqual(restore(self.snapshot, self.output)["version"], "0.2.27")
        self.assertEqual((self.output / "device.sqlite3").read_bytes(), b"before")
        with self.assertRaises(FileExistsError):
            restore(self.snapshot, self.source)
        self.assertEqual((self.source / "device.sqlite3").read_bytes(), b"after")
        with self.assertRaises(FileExistsError):
            self.save()
        verify(self.snapshot)

    def test_source_changed_during_copy(self):
        original = shutil.copytree

        def copy(*args, **kwargs):
            result = original(*args, **kwargs)
            (self.source / "late-write").touch()
            return result

        with patch("workspace_snapshot.shutil.copytree", copy):
            with self.assertRaisesRegex(ValueError, "发生变化"):
                self.save()
        self.assertFalse(self.snapshot.exists())

    def test_locked(self):
        with (self.source / "runtime.lock").open("rb") as lock:
            fcntl.flock(lock, fcntl.LOCK_EX)
            with self.assertRaisesRegex(ValueError, "退出"):
                self.save()
        self.assertFalse(self.snapshot.exists())

    def test_corrupt(self):
        self.save()
        (self.snapshot / "assistant/device.sqlite3").write_bytes(b"changed")
        with self.assertRaisesRegex(ValueError, "校验"):
            restore(self.snapshot, self.output)
        self.assertFalse(self.output.exists())

    def test_link_and_nested_output(self):
        with self.assertRaises(ValueError):
            backup(self.source, self.source / "copy", "0.2.27")
        (self.source / "postgres/link").symlink_to(self.source)
        with self.assertRaises(ValueError):
            self.save()
        self.assertFalse(self.snapshot.exists())


if __name__ == "__main__":
    unittest.main()
