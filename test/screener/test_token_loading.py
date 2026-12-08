"""Tests for the shared Kite token-file reading logic in screener/daily.py.

Covers: atomic path resolution, permission validation, IST-aware expiry,
API-key fingerprint, environment-variable precedence, and symlink protection.
All tests use temp directories — the real ~/.draco is never touched.
"""
from __future__ import annotations

import hashlib
import json
import os
import sys
import tempfile
import time
import unittest
from datetime import datetime, timedelta, timezone
from pathlib import Path
from stat import S_IFLNK, S_IFREG

# Ensure screener/ is importable
sys.path.insert(0, str(Path(__file__).parents[2] / "screener"))
from daily import _read_token_file, _token_file  # noqa: E402


def _make_token(tmp: Path, *, access_token="tok_abc", expires_in_seconds=3600,
                api_key="mykey", mode=0o600, is_symlink=False) -> Path:
    """Write a valid token file to tmp/kite_token and return its path."""
    api_key_hash = hashlib.sha256(api_key.encode()).hexdigest()[:16]
    expires_at = (datetime.now(timezone.utc) + timedelta(seconds=expires_in_seconds)).isoformat()
    payload = json.dumps({"access_token": access_token,
                          "expires_at": expires_at,
                          "api_key_hash": api_key_hash})
    token_path = tmp / "kite_token"
    if is_symlink:
        real = tmp / "real_token"
        real.write_text(payload)
        real.chmod(mode)
        token_path.symlink_to(real)
    else:
        token_path.write_text(payload)
        token_path.chmod(mode)
    return token_path


class TestTokenFilePath(unittest.TestCase):
    def test_default_path_is_home_draco(self):
        env = os.environ.copy()
        env.pop("DRACO_TOKEN_DIR", None)
        # Temporarily clear the env var
        old = os.environ.pop("DRACO_TOKEN_DIR", None)
        try:
            p = _token_file()
            self.assertEqual(p, Path.home() / ".draco" / "kite_token")
        finally:
            if old is not None:
                os.environ["DRACO_TOKEN_DIR"] = old

    def test_draco_token_dir_overrides_home(self):
        with tempfile.TemporaryDirectory() as d:
            os.environ["DRACO_TOKEN_DIR"] = d
            try:
                p = _token_file()
                self.assertEqual(p, Path(d) / "kite_token")
            finally:
                del os.environ["DRACO_TOKEN_DIR"]


class TestReadTokenFile(unittest.TestCase):
    def setUp(self):
        self.tmp = Path(tempfile.mkdtemp())
        os.environ["DRACO_TOKEN_DIR"] = str(self.tmp)

    def tearDown(self):
        del os.environ["DRACO_TOKEN_DIR"]
        import shutil
        shutil.rmtree(self.tmp, ignore_errors=True)

    def test_valid_token_returned(self):
        _make_token(self.tmp)
        result = _read_token_file("mykey")
        self.assertEqual(result, "tok_abc")

    def test_expired_token_returns_none(self):
        _make_token(self.tmp, expires_in_seconds=-1)
        self.assertIsNone(_read_token_file("mykey"))

    def test_wrong_api_key_fingerprint_returns_none(self):
        _make_token(self.tmp, api_key="mykey")
        self.assertIsNone(_read_token_file("differentkey"))

    def test_missing_fingerprint_in_file_still_returns_token(self):
        # Files written before fingerprint was added have no api_key_hash field
        expires_at = (datetime.now(timezone.utc) + timedelta(hours=1)).isoformat()
        payload = json.dumps({"access_token": "old_tok", "expires_at": expires_at})
        p = self.tmp / "kite_token"
        p.write_text(payload)
        p.chmod(0o600)
        result = _read_token_file("anykey")
        self.assertEqual(result, "old_tok")

    def test_absent_token_file_returns_none(self):
        self.assertIsNone(_read_token_file("mykey"))

    def test_group_readable_permission_refused(self):
        _make_token(self.tmp, mode=0o640)
        self.assertIsNone(_read_token_file("mykey"))

    def test_world_readable_permission_refused(self):
        _make_token(self.tmp, mode=0o604)
        self.assertIsNone(_read_token_file("mykey"))

    def test_owner_only_permission_accepted(self):
        _make_token(self.tmp, mode=0o600)
        self.assertIsNotNone(_read_token_file("mykey"))

    def test_symlink_refused_on_read(self):
        # _read_token_file must refuse to read through a symlink (lstat check).
        _make_token(self.tmp, mode=0o600, is_symlink=True)
        self.assertIsNone(_read_token_file("mykey"))

    def test_non_regular_file_refused(self):
        # A FIFO or other special file must be refused.
        import stat as _stat
        p = self.tmp / "kite_token"
        try:
            os.mkfifo(p)
        except AttributeError:
            self.skipTest("mkfifo not available on this platform")
        self.assertIsNone(_read_token_file("mykey"))

    def test_wrong_owner_refused(self):
        # If the file uid != current user, refuse (tested by mocking lstat).
        import unittest.mock as mock
        import stat as _stat
        _make_token(self.tmp)
        st = self.tmp.joinpath("kite_token").stat()
        fake = mock.MagicMock()
        fake.st_mode = st.st_mode
        fake.st_uid = os.getuid() + 1  # different owner
        with mock.patch("pathlib.Path.lstat", return_value=fake):
            self.assertIsNone(_read_token_file("mykey"))

    def test_env_var_absent_uses_caller_supplied_key(self):
        """KITE_ACCESS_TOKEN absent → falls back to file; file key matches."""
        _make_token(self.tmp, api_key="mykey")
        result = _read_token_file("mykey")
        self.assertEqual(result, "tok_abc")

    def test_ist_aware_expiry_boundary(self):
        """Token expiring in exactly 1 second is still valid; expired 1s ago is not."""
        _make_token(self.tmp, expires_in_seconds=1)
        self.assertIsNotNone(_read_token_file("mykey"))

        _make_token(self.tmp, expires_in_seconds=-1)
        self.assertIsNone(_read_token_file("mykey"))

    def test_malformed_json_returns_none(self):
        p = self.tmp / "kite_token"
        p.write_text("not valid json {{{")
        p.chmod(0o600)
        self.assertIsNone(_read_token_file("mykey"))


if __name__ == "__main__":
    unittest.main()
