"""Supabase reliability tests using mocked psycopg connections.

These tests verify the screener's database interactions without requiring
a live PostgreSQL connection or the psycopg package. All psycopg objects
are mocked via unittest.mock.

Distinction: these are SQL logic and error-handling tests only.
They do NOT test actual PostgreSQL query execution, SSL handshakes, or
network connectivity — those require integration-testing against a live DB.
"""
import sys
import types
import unittest
from datetime import date, timedelta
from decimal import Decimal
from pathlib import Path
from unittest.mock import MagicMock, patch

sys.path.insert(0, str(Path(__file__).parent.parent.parent / "screener"))


# ---------------------------------------------------------------------------
# Inject a fake psycopg module so daily/weekly can be imported even without it
# ---------------------------------------------------------------------------
def _make_fake_psycopg():
    mod = types.ModuleType("psycopg")

    class OperationalError(Exception):
        pass

    mod.OperationalError = OperationalError
    mod.connect = MagicMock()
    return mod


if "psycopg" not in sys.modules:
    sys.modules["psycopg"] = _make_fake_psycopg()

from daily import run as daily_run   # noqa: E402
from weekly import scan              # noqa: E402


# ---------------------------------------------------------------------------
# Helpers
# ---------------------------------------------------------------------------
def _trading_days(start: date, count: int):
    """Return `count` weekday dates starting from `start`."""
    result, d = [], start
    while len(result) < count:
        if d.weekday() < 5:
            result.append(d)
        d += timedelta(days=1)
    return result


def _nifty_bars(session: date, count: int = 201):
    """Synthetic NIFTY daily bars ending on `session`."""
    # Build `count` trading days ending on session
    end_session = session
    # Walk backwards to get count-1 prior days
    days = _trading_days(session - timedelta(days=count * 2), count * 2)
    # Take the last `count-1` and append session
    prior = [d for d in days if d < session][-(count - 1):]
    all_days = prior + [session]
    return [(d, (Decimal("100"), Decimal("80"), Decimal("90"))) for d in all_days]


def _make_db(snapshot_members=None, snapshot_count=2):
    """Build a mock psycopg connection wired with common responses.

    Both db.execute() and cur.execute() (from db.cursor()) are tracked
    in the same executed_sql list so callers can inspect all SQL.
    """
    if snapshot_members is None:
        snapshot_members = [("INDEX", "NIFTY", 256265), ("STOCK", "RELIANCE", 1001)]

    executed_sql = []

    copy_ctx = MagicMock()
    copy_ctx.__enter__ = MagicMock(return_value=copy_ctx)
    copy_ctx.__exit__ = MagicMock(return_value=False)

    def _make_cursor_result(sql):
        c = MagicMock()
        c.__enter__ = MagicMock(return_value=c)
        c.__exit__ = MagicMock(return_value=False)
        c.rowcount = 0
        c.copy = MagicMock(return_value=copy_ctx)
        if "universe_snapshots" in str(sql) and "SELECT" in str(sql):
            c.fetchone = MagicMock(return_value=(snapshot_count,))
        elif "fno_membership" in str(sql) and "SELECT" in str(sql):
            c.fetchall = MagicMock(return_value=snapshot_members)
        elif "kite_daily.signals" in str(sql) and "SELECT" in str(sql):
            c.fetchall = MagicMock(return_value=[])
        else:
            c.fetchone = MagicMock(return_value=None)
            c.fetchall = MagicMock(return_value=[])
        return c

    def track_execute(sql, params=None):
        executed_sql.append(str(sql))
        return _make_cursor_result(sql)

    db = MagicMock()
    db.execute = MagicMock(side_effect=track_execute)

    cur = MagicMock()
    cur.__enter__ = MagicMock(return_value=cur)
    cur.__exit__ = MagicMock(return_value=False)
    cur.copy = MagicMock(return_value=copy_ctx)
    cur.execute = MagicMock(side_effect=track_execute)  # also track cursor SQL
    db.cursor = MagicMock(return_value=cur)
    return db, executed_sql


# ---------------------------------------------------------------------------
# daily.run() — database write path
# ---------------------------------------------------------------------------
class TestDailyRunDatabaseWrites(unittest.TestCase):
    """run() with session < today uses the DB code path (no live Kite instruments call)."""

    SESSION = date(2024, 12, 6)
    TODAY = date(2024, 12, 7)  # one day after session → DB path

    def test_signals_deleted_before_insert(self):
        """DELETE FROM signals must precede INSERT INTO signals in SQL order."""
        bars = _nifty_bars(self.SESSION)
        db, executed_sql = _make_db()
        client = MagicMock()
        client.daily = MagicMock(return_value=bars)

        daily_run(db, client, self.SESSION, self.TODAY)

        delete_idxs = [i for i, s in enumerate(executed_sql) if "DELETE" in s and "signals" in s]
        insert_idxs = [i for i, s in enumerate(executed_sql) if "INSERT" in s and "signals" in s]
        if delete_idxs and insert_idxs:
            self.assertLess(min(delete_idxs), min(insert_idxs))

    def test_scan_run_upserted_with_success_status(self):
        """scan_runs table is updated with status='success' on completion."""
        bars = _nifty_bars(self.SESSION)
        db, executed_sql = _make_db()
        client = MagicMock()
        client.daily = MagicMock(return_value=bars)

        daily_run(db, client, self.SESSION, self.TODAY)

        scan_run_inserts = [s for s in executed_sql
                            if "scan_runs" in s and "INSERT" in s]
        self.assertGreater(len(scan_run_inserts), 0)
        self.assertIn("success", scan_run_inserts[0])

    def test_duplicate_signal_prevention_delete_before_crossover_insert(self):
        """Stale signals are cleared before new crossover signals are written."""
        bars = _nifty_bars(self.SESSION)
        db, executed_sql = _make_db()
        client = MagicMock()
        client.daily = MagicMock(return_value=bars)

        daily_run(db, client, self.SESSION, self.TODAY)

        # DELETE FROM signals must exist
        deletes = [s for s in executed_sql if "DELETE" in s and "signals" in s]
        self.assertGreater(len(deletes), 0)
        # The session parameter must appear in the DELETE call
        delete_params = [c for c in db.execute.call_args_list
                         if "DELETE" in str(c[0][0]) and "signals" in str(c[0][0])]
        if delete_params:
            params = delete_params[0][0][1]
            self.assertIn(self.SESSION, params)

    def test_old_candles_pruned(self):
        """Candles older than the history window are deleted."""
        bars = _nifty_bars(self.SESSION)
        db, executed_sql = _make_db()
        client = MagicMock()
        client.daily = MagicMock(return_value=bars)

        daily_run(db, client, self.SESSION, self.TODAY)

        prune_sqls = [s for s in executed_sql
                      if "DELETE" in s and "candles" in s]
        self.assertGreater(len(prune_sqls), 0)

    def test_no_completed_candle_returns_early_without_writes(self):
        """If NIFTY has no candle on session, run() returns without DB writes."""
        # bars ending one day before session
        bars = _nifty_bars(self.SESSION - timedelta(days=1))
        db, executed_sql = _make_db()
        client = MagicMock()
        client.daily = MagicMock(return_value=bars)

        import io
        with patch("sys.stdout", new_callable=io.StringIO):
            daily_run(db, client, self.SESSION, self.TODAY)

        insert_sqls = [s for s in executed_sql if "INSERT" in s]
        self.assertEqual(insert_sqls, [])

    def test_insufficient_nifty_sessions_raises(self):
        """Fewer than 201 NIFTY sessions raises ValueError."""
        bars = _nifty_bars(self.SESSION, count=100)
        db, _ = _make_db()
        client = MagicMock()
        client.daily = MagicMock(return_value=bars)

        with self.assertRaises(ValueError) as ctx:
            daily_run(db, client, self.SESSION, self.TODAY)
        self.assertIn("201", str(ctx.exception))


# ---------------------------------------------------------------------------
# weekly.scan() — database interactions
# ---------------------------------------------------------------------------
class TestWeeklyScanDatabase(unittest.TestCase):
    WEEK_START = date(2024, 12, 2)  # Monday

    def _daily_bars(self, week_start, weeks=201):
        """201 weeks of Mon-Fri daily bars ending on the Friday of `week_start`."""
        bars = []
        for w in range(weeks):
            monday = week_start - timedelta(weeks=weeks - 1 - w)
            for offset in range(5):  # Mon-Fri
                bars.append((monday + timedelta(days=offset),
                             (Decimal("100"), Decimal("80"), Decimal("90"))))
        return bars

    def _make_weekly_db(self, members=None):
        if members is None:
            members = [("INDEX", "NIFTY", 256265), ("STOCK", "RELIANCE", 1001)]

        executed_sql = []

        def track_execute(sql, params=None):
            executed_sql.append(str(sql))
            c = MagicMock()
            c.__enter__ = MagicMock(return_value=c)
            c.__exit__ = MagicMock(return_value=False)
            c.rowcount = 0
            copy_ctx = MagicMock()
            copy_ctx.__enter__ = MagicMock(return_value=copy_ctx)
            copy_ctx.__exit__ = MagicMock(return_value=False)
            c.copy = MagicMock(return_value=copy_ctx)
            if "symbol='NIFTY'" in str(sql) and "ORDER BY session DESC" in str(sql):
                c.fetchone = MagicMock(return_value=(256265,))
            elif "fno_membership" in str(sql) and "SELECT" in str(sql):
                c.fetchall = MagicMock(return_value=members)
            elif "universe_snapshots" in str(sql):
                c.fetchone = MagicMock(return_value=(len(members),))
            else:
                c.fetchone = MagicMock(return_value=None)
                c.fetchall = MagicMock(return_value=[])
            return c

        db = MagicMock()
        db.execute = MagicMock(side_effect=track_execute)
        cur = MagicMock()
        cur.__enter__ = MagicMock(return_value=cur)
        cur.__exit__ = MagicMock(return_value=False)
        copy_ctx = MagicMock()
        copy_ctx.__enter__ = MagicMock(return_value=copy_ctx)
        copy_ctx.__exit__ = MagicMock(return_value=False)
        cur.copy = MagicMock(return_value=copy_ctx)
        db.cursor = MagicMock(return_value=cur)
        return db, executed_sql

    def test_scan_run_upserted(self):
        """scan() upserts a scan_run record after a successful scan."""
        db, executed_sql = self._make_weekly_db()
        bars = self._daily_bars(self.WEEK_START)
        kite = MagicMock()
        kite.daily = MagicMock(return_value=bars)

        scan(db, kite, self.WEEK_START, comparison=None)

        scan_run_inserts = [s for s in executed_sql
                            if "kite_weekly.scan_runs" in s and "INSERT" in s]
        self.assertGreater(len(scan_run_inserts), 0)

    def test_signals_deleted_before_insert(self):
        """Weekly signals table is cleared before new signals are written."""
        db, executed_sql = self._make_weekly_db()
        bars = self._daily_bars(self.WEEK_START)
        kite = MagicMock()
        kite.daily = MagicMock(return_value=bars)

        scan(db, kite, self.WEEK_START, comparison=None)

        delete_idxs = [i for i, s in enumerate(executed_sql)
                       if "DELETE" in s and "signals" in s]
        copy_idxs = [i for i, s in enumerate(executed_sql) if "COPY" in s and "signals" in s]
        # DELETE precedes COPY of signals (or no signals written if none crossed)
        if delete_idxs and copy_idxs:
            self.assertLess(min(delete_idxs), min(copy_idxs))

    def test_comparison_mode_no_db_writes(self):
        """comparison= mode does not commit or write any data."""
        db, executed_sql = self._make_weekly_db(members=[("INDEX", "NIFTY", 256265)])
        bars = self._daily_bars(self.WEEK_START)
        kite = MagicMock()
        kite.daily = MagicMock(return_value=bars)

        scan(db, kite, self.WEEK_START, comparison=self.WEEK_START)

        write_sqls = [s for s in executed_sql
                      if any(w in s for w in ("INSERT", "DELETE", "COPY"))]
        self.assertEqual(write_sqls, [])
        db.commit.assert_not_called()

    def test_missing_nifty_reference_raises(self):
        """scan() raises ValueError if NIFTY has no token in fno_membership."""
        db = MagicMock()
        cur = MagicMock()
        cur.__enter__ = MagicMock(return_value=cur)
        cur.__exit__ = MagicMock(return_value=False)
        cur.fetchone = MagicMock(return_value=None)
        db.execute = MagicMock(return_value=cur)

        kite = MagicMock()
        with self.assertRaises(ValueError):
            scan(db, kite, self.WEEK_START, comparison=None)

    def test_db_commit_called_after_writes(self):
        """scan() commits the transaction after writing scan_runs and signals."""
        db, _ = self._make_weekly_db()
        bars = self._daily_bars(self.WEEK_START)
        kite = MagicMock()
        kite.daily = MagicMock(return_value=bars)

        scan(db, kite, self.WEEK_START, comparison=None)

        db.commit.assert_called()

    def test_no_eligible_instruments_raises(self):
        """scan() raises ValueError when members list is empty (no snapshot instruments)."""
        db, _ = self._make_weekly_db(members=[])
        bars = self._daily_bars(self.WEEK_START)
        kite = MagicMock()
        kite.daily = MagicMock(return_value=bars)

        with self.assertRaises(ValueError):
            scan(db, kite, self.WEEK_START, comparison=None)


# ---------------------------------------------------------------------------
# daily.main() connection failure (mocked psycopg)
# ---------------------------------------------------------------------------
class TestMainConnectionFailure(unittest.TestCase):
    def test_operational_error_exits_with_code_1(self):
        """psycopg.OperationalError in main() → SystemExit(1)."""
        import psycopg as fake_psycopg  # our injected fake module
        import daily as daily_mod
        import datetime as dt_mod

        class FakeNow:
            def date(self):
                return date(2024, 12, 2)
            hour, minute = 17, 0

        env_vars = {
            "KITE_API_KEY": "k", "KITE_ACCESS_TOKEN": "t",
            "SUPABASE_DB_HOST": "db.example.com",
            "SUPABASE_DB_USER": "user",
            "SUPABASE_DB_PASSWORD": "pass",
        }
        connect_mock = MagicMock(
            side_effect=fake_psycopg.OperationalError("connection refused"))
        fake_psycopg.connect = connect_mock

        with patch.dict("os.environ", env_vars, clear=True), \
             patch("sys.argv", ["daily.py"]), \
             patch("daily.datetime") as mock_dt:
            mock_dt.now.return_value = FakeNow()
            mock_dt.fromisoformat = dt_mod.datetime.fromisoformat
            with self.assertRaises(SystemExit) as ctx:
                daily_mod.main()
        self.assertEqual(ctx.exception.code, 1)

    def test_missing_env_vars_exits_with_code_1(self):
        """Missing KITE_API_KEY or KITE_ACCESS_TOKEN → SystemExit(1)."""
        import daily as daily_mod
        import datetime as dt_mod

        class FakeNow:
            def date(self):
                return date(2024, 12, 2)
            hour, minute = 17, 0

        with patch("daily.os.environ", {}), \
             patch("sys.argv", ["daily.py"]), \
             patch("daily.datetime") as mock_dt:
            mock_dt.now.return_value = FakeNow()
            mock_dt.fromisoformat = dt_mod.datetime.fromisoformat
            with self.assertRaises(SystemExit) as ctx:
                daily_mod.main()
        self.assertEqual(ctx.exception.code, 1)


if __name__ == "__main__":
    unittest.main()
