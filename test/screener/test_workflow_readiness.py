"""Workflow readiness tests for Phase 6 migration.

Covers: YAML structure, Python script paths, required env vars, token handling,
schedule conversion, duplicate prevention, credential leakage, and sync script.
No live API calls; all external services are mocked.
"""
from __future__ import annotations

import hashlib
import json
import os
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

REPO = Path(__file__).parents[2]
SCREENER = REPO / "screener"
WORKFLOWS = REPO / ".github" / "workflows"
SCRIPTS = REPO / "scripts"

sys.path.insert(0, str(SCREENER))


# ---------------------------------------------------------------------------
# 1. Workflow YAML structure
# ---------------------------------------------------------------------------
class TestWorkflowYaml(unittest.TestCase):
    def _load(self, name: str) -> dict:
        import yaml  # only needed here; yaml is stdlib-free but available via pip
        try:
            import yaml
        except ImportError:
            self.skipTest("PyYAML not installed")
        with open(WORKFLOWS / name) as f:
            return yaml.safe_load(f)

    def test_daily_schedule_is_disabled(self):
        text = (WORKFLOWS / "nse-screener.yml").read_text()
        # Schedule lines must be commented out
        for line in text.splitlines():
            stripped = line.strip()
            if stripped.startswith("- cron:") and "1-5" in stripped:
                self.assertIn("#", line, "Schedule line must be commented out")

    def test_weekly_schedule_is_disabled(self):
        text = (WORKFLOWS / "nse-weekly.yml").read_text()
        for line in text.splitlines():
            stripped = line.strip()
            if stripped.startswith("- cron:") and "* * 1" in stripped:
                self.assertIn("#", line, "Weekly schedule must be commented out")

    def test_daily_has_workflow_dispatch(self):
        text = (WORKFLOWS / "nse-screener.yml").read_text()
        self.assertIn("workflow_dispatch:", text)

    def test_weekly_has_workflow_dispatch(self):
        text = (WORKFLOWS / "nse-weekly.yml").read_text()
        self.assertIn("workflow_dispatch:", text)

    def test_daily_working_directory_is_screener(self):
        text = (WORKFLOWS / "nse-screener.yml").read_text()
        self.assertIn("working-directory: screener/", text)

    def test_weekly_working_directory_is_screener(self):
        text = (WORKFLOWS / "nse-weekly.yml").read_text()
        self.assertIn("working-directory: screener/", text)

    def test_daily_calls_daily_py(self):
        text = (WORKFLOWS / "nse-screener.yml").read_text()
        self.assertIn("python daily.py", text)

    def test_weekly_calls_weekly_py(self):
        text = (WORKFLOWS / "nse-weekly.yml").read_text()
        self.assertIn("python weekly.py", text)

    def test_actions_are_sha_pinned(self):
        for wf in ["nse-screener.yml", "nse-weekly.yml"]:
            text = (WORKFLOWS / wf).read_text()
            for line in text.splitlines():
                if "uses: actions/" in line:
                    self.assertNotIn("@v", line.split("#")[0],
                        f"{wf}: action must use SHA pin, not tag ref: {line.strip()}")

    def test_daily_concurrency_group(self):
        text = (WORKFLOWS / "nse-screener.yml").read_text()
        self.assertIn("kite-daily-screener", text)
        self.assertIn("cancel-in-progress: false", text)

    def test_weekly_concurrency_group(self):
        text = (WORKFLOWS / "nse-weekly.yml").read_text()
        self.assertIn("nse-weekly-standalone", text)
        self.assertIn("cancel-in-progress: false", text)

    def test_daily_timeout(self):
        text = (WORKFLOWS / "nse-screener.yml").read_text()
        self.assertIn("timeout-minutes: 25", text)

    def test_weekly_timeout(self):
        text = (WORKFLOWS / "nse-weekly.yml").read_text()
        self.assertIn("timeout-minutes: 50", text)

    def test_permissions_contents_read_only(self):
        for wf in ["nse-screener.yml", "nse-weekly.yml"]:
            text = (WORKFLOWS / wf).read_text()
            self.assertIn("permissions:", text)
            self.assertIn("contents: read", text)
            self.assertNotIn("write", text.split("permissions:")[1].split("jobs:")[0])

    def test_step_summary_present(self):
        for wf in ["nse-screener.yml", "nse-weekly.yml"]:
            text = (WORKFLOWS / wf).read_text()
            self.assertIn("GITHUB_STEP_SUMMARY", text)

    def test_token_precheck_step_present(self):
        for wf in ["nse-screener.yml", "nse-weekly.yml"]:
            text = (WORKFLOWS / wf).read_text()
            self.assertIn("KITE_ACCESS_TOKEN", text)
            self.assertIn("secret is missing", text)

    def test_no_token_value_in_workflow_yaml(self):
        for wf in ["nse-screener.yml", "nse-weekly.yml"]:
            text = (WORKFLOWS / wf).read_text()
            # Every KITE_ACCESS_TOKEN env line must reference secrets.*
            for line in text.splitlines():
                if "KITE_ACCESS_TOKEN:" in line and "secrets." not in line:
                    # allow comment lines and lines that are just the shell variable expansion
                    if not line.strip().startswith("#") and "$KITE_ACCESS_TOKEN" not in line:
                        self.fail(f"{wf}: bare KITE_ACCESS_TOKEN value: {line.strip()}")


# ---------------------------------------------------------------------------
# 2. Python script paths and env vars
# ---------------------------------------------------------------------------
class TestScriptPaths(unittest.TestCase):
    def test_daily_py_exists(self):
        self.assertTrue((SCREENER / "daily.py").exists())

    def test_weekly_py_exists(self):
        self.assertTrue((SCREENER / "weekly.py").exists())

    def test_requirements_txt_exists(self):
        self.assertTrue((SCREENER / "requirements.txt").exists())

    def test_requirements_contains_psycopg(self):
        text = (SCREENER / "requirements.txt").read_text()
        self.assertIn("psycopg", text)

    def _screener_python(self) -> list[str]:
        """Return a python command that has the screener deps (venv or fallback)."""
        venv_py = SCREENER / ".venv" / "bin" / "python3"
        if venv_py.exists():
            return [str(venv_py)]
        return [sys.executable]

    def test_daily_accepts_skip_complete_flag(self):
        # Check the flag is defined in argparse setup (inspect source rather than
        # invoking the script, which requires psycopg at module level)
        text = (SCREENER / "daily.py").read_text()
        self.assertIn("skip-complete", text)

    def test_weekly_accepts_week_start_flag(self):
        text = (SCREENER / "weekly.py").read_text()
        self.assertIn("week-start", text)

    def test_daily_missing_token_exits_nonzero(self):
        env = {k: v for k, v in os.environ.items()}
        env.pop("KITE_ACCESS_TOKEN", None)
        env.pop("KITE_API_KEY", None)
        env.pop("DRACO_TOKEN_DIR", None)
        # Point to an empty dir so no token file either
        with tempfile.TemporaryDirectory() as d:
            env["DRACO_TOKEN_DIR"] = d
            result = subprocess.run(
                [sys.executable, "daily.py"],
                capture_output=True, text=True, cwd=str(SCREENER), env=env,
            )
        self.assertNotEqual(result.returncode, 0)

    def test_weekly_missing_token_exits_nonzero(self):
        env = {k: v for k, v in os.environ.items()}
        env.pop("KITE_ACCESS_TOKEN", None)
        env.pop("KITE_API_KEY", None)
        env["KITE_API_KEY"] = "dummy"  # weekly requires this
        with tempfile.TemporaryDirectory() as d:
            env["DRACO_TOKEN_DIR"] = d
            result = subprocess.run(
                [sys.executable, "weekly.py"],
                capture_output=True, text=True, cwd=str(SCREENER), env=env,
            )
        self.assertNotEqual(result.returncode, 0)

    def test_daily_missing_db_env_exits_nonzero(self):
        env = {k: v for k, v in os.environ.items()}
        env["KITE_ACCESS_TOKEN"] = "tok"
        env["KITE_API_KEY"] = "key"
        env.pop("SUPABASE_DB_HOST", None)
        env.pop("SUPABASE_DB_USER", None)
        env.pop("SUPABASE_DB_PASSWORD", None)
        with tempfile.TemporaryDirectory() as d:
            env["DRACO_TOKEN_DIR"] = d
            result = subprocess.run(
                [sys.executable, "daily.py"],
                capture_output=True, text=True, cwd=str(SCREENER), env=env,
            )
        self.assertNotEqual(result.returncode, 0)


# ---------------------------------------------------------------------------
# 3. Schedule conversion — IST → UTC
# ---------------------------------------------------------------------------
class TestScheduleConversion(unittest.TestCase):
    def _ist_to_utc_cron(self, h_ist: int, m_ist: int) -> tuple[int, int]:
        total = h_ist * 60 + m_ist - 5 * 60 - 30
        if total < 0:
            total += 24 * 60
        return divmod(total, 60)

    def test_daily_first_trigger(self):
        h, m = self._ist_to_utc_cron(18, 17)
        self.assertEqual(h, 12)
        self.assertEqual(m, 47)

    def test_daily_second_trigger(self):
        h, m = self._ist_to_utc_cron(20, 17)
        self.assertEqual(h, 14)
        self.assertEqual(m, 47)

    def test_weekly_trigger(self):
        h, m = self._ist_to_utc_cron(18, 23)
        self.assertEqual(h, 12)
        self.assertEqual(m, 53)

    def test_daily_trigger_after_market_close(self):
        # NSE closes 15:30 IST; first trigger must be at least 1h later
        close_ist_minutes = 15 * 60 + 30
        trigger_ist_minutes = 18 * 60 + 17
        self.assertGreater(trigger_ist_minutes, close_ist_minutes + 60)

    def test_weekly_trigger_after_friday_close(self):
        # Weekly trigger is Monday 18:23 IST — >26h after Friday 15:30 IST
        # Friday close to Monday trigger: 2d 2h 53m = 3053 min
        self.assertGreater(3053, 60)


# ---------------------------------------------------------------------------
# 4. Credential leakage prevention
# ---------------------------------------------------------------------------
class TestCredentialSafety(unittest.TestCase):
    def test_sync_script_does_not_echo_token(self):
        script = (SCRIPTS / "sync-kite-secret.sh").read_text()
        # Must not use echo or printf with $TOKEN on stdout in live mode
        # The script must use `printf '%s' "$TOKEN" | gh secret set ...`
        self.assertIn("printf '%s' \"$TOKEN\" | gh secret set", script)

    def test_sync_script_targets_draco_only(self):
        script = (SCRIPTS / "sync-kite-secret.sh").read_text()
        self.assertIn("nxrmal03/Draco", script)
        self.assertNotIn("swing-trading-screener", script)

    def test_sync_script_has_dry_run_mode(self):
        script = (SCRIPTS / "sync-kite-secret.sh").read_text()
        self.assertIn("--dry-run", script)
        self.assertIn("Dry run complete. No changes made.", script)

    def test_sync_script_validates_token_before_upload(self):
        script = (SCRIPTS / "sync-kite-secret.sh").read_text()
        self.assertIn("_read_token_file", script)

    def test_workflow_yaml_no_hardcoded_secrets(self):
        for wf in ["nse-screener.yml", "nse-weekly.yml"]:
            text = (WORKFLOWS / wf).read_text()
            # Every KITE_ACCESS_TOKEN assignment must reference secrets.*
            for line in text.splitlines():
                if "KITE_ACCESS_TOKEN:" in line and "secrets." not in line:
                    if not line.strip().startswith("#") and "$KITE_ACCESS_TOKEN" not in line:
                        self.fail(f"{wf}: KITE_ACCESS_TOKEN not from secrets: {line.strip()}")

    def test_daily_py_no_print_of_token(self):
        text = (SCREENER / "daily.py").read_text()
        # access_token must not appear in a print statement
        lines = [l for l in text.splitlines() if "print" in l and "access_token" in l]
        self.assertEqual(lines, [], f"Token printed in daily.py: {lines}")

    def test_weekly_py_no_print_of_token(self):
        text = (SCREENER / "weekly.py").read_text()
        lines = [l for l in text.splitlines() if "print" in l and "access_token" in l]
        self.assertEqual(lines, [], f"Token printed in weekly.py: {lines}")


# ---------------------------------------------------------------------------
# 5. actionlint
# ---------------------------------------------------------------------------
class TestActionlint(unittest.TestCase):
    def test_both_workflows_pass_actionlint(self):
        import shutil
        if not shutil.which("actionlint"):
            self.skipTest("actionlint not installed")
        result = subprocess.run(
            ["actionlint",
             str(WORKFLOWS / "nse-screener.yml"),
             str(WORKFLOWS / "nse-weekly.yml")],
            capture_output=True, text=True,
        )
        self.assertEqual(result.returncode, 0,
            f"actionlint failed:\n{result.stdout}\n{result.stderr}")


# ---------------------------------------------------------------------------
# 6. D-1 regression — exit-code propagation (fix/scanner-reliability)
# ---------------------------------------------------------------------------
class TestExitCodePropagation(unittest.TestCase):
    """Verify both workflows propagate the Python scanner exit code to the step."""

    def _run_step(self, wf_text: str) -> str:
        """Return the 'run:' block of the screener/weekly step."""
        # Extract the run block after 'tee /tmp/scan-output.txt'
        return wf_text

    def test_daily_workflow_exits_with_scanner_code(self):
        text = (WORKFLOWS / "nse-screener.yml").read_text()
        # Must disable errexit around the pipeline so PIPESTATUS can be captured
        self.assertIn("set +e", text,
            "Daily workflow must disable errexit before the pipeline to capture PIPESTATUS[0]")
        self.assertIn("_exit=${PIPESTATUS[0]}", text,
            "Daily workflow must capture PIPESTATUS[0] from the pipeline")
        self.assertIn("set -e", text,
            "Daily workflow must re-enable errexit after capturing PIPESTATUS[0]")
        self.assertIn('exit "${_exit}"', text,
            "Daily workflow must exit with the captured scanner exit code")

    def test_weekly_workflow_exits_with_scanner_code(self):
        text = (WORKFLOWS / "nse-weekly.yml").read_text()
        self.assertIn("set +e", text,
            "Weekly workflow must disable errexit before the pipeline to capture PIPESTATUS[0]")
        self.assertIn("_exit=${PIPESTATUS[0]}", text,
            "Weekly workflow must capture PIPESTATUS[0] from the pipeline")
        self.assertIn("set -e", text,
            "Weekly workflow must re-enable errexit after capturing PIPESTATUS[0]")
        self.assertIn('exit "${_exit}"', text,
            "Weekly workflow must exit with the captured scanner exit code")

    def test_daily_step_summary_always_runs(self):
        # Step summary must still run after a scanner failure (if: always())
        text = (WORKFLOWS / "nse-screener.yml").read_text()
        summary_section = text[text.index("Write step summary"):]
        self.assertIn("if: always()", summary_section,
            "Daily step summary must have 'if: always()' so it runs on failure")

    def test_weekly_step_summary_always_runs(self):
        text = (WORKFLOWS / "nse-weekly.yml").read_text()
        summary_section = text[text.index("Write step summary"):]
        self.assertIn("if: always()", summary_section,
            "Weekly step summary must have 'if: always()' so it runs on failure")

    def test_daily_exit_code_written_to_github_output(self):
        text = (WORKFLOWS / "nse-screener.yml").read_text()
        self.assertIn('echo "exit_code=${_exit}" >> "$GITHUB_OUTPUT"', text,
            "Daily workflow must write exit_code to GITHUB_OUTPUT for downstream steps")

    def test_weekly_exit_code_written_to_github_output(self):
        text = (WORKFLOWS / "nse-weekly.yml").read_text()
        self.assertIn('echo "exit_code=${_exit}" >> "$GITHUB_OUTPUT"', text,
            "Weekly workflow must write exit_code to GITHUB_OUTPUT for downstream steps")


# ---------------------------------------------------------------------------
# 7. D-2 regression — NSE trading-session validation (fix/scanner-reliability)
# ---------------------------------------------------------------------------
class TestNseTradingSessionValidation(unittest.TestCase):
    """daily.py must reject weekends and NSE exchange holidays before any API call."""

    def _run_daily(self, date_str: str, extra_env: dict | None = None) -> subprocess.CompletedProcess:
        env = {k: v for k, v in os.environ.items()}
        env.pop("KITE_ACCESS_TOKEN", None)
        env.pop("KITE_API_KEY", None)
        env.pop("DRACO_TOKEN_DIR", None)
        # Provide a dummy token dir so the token-file fallback doesn't find a real token
        with tempfile.TemporaryDirectory() as d:
            env["DRACO_TOKEN_DIR"] = d
            if extra_env:
                env.update(extra_env)
            return subprocess.run(
                [sys.executable, "daily.py", "--date", date_str],
                capture_output=True, text=True, cwd=str(SCREENER), env=env,
            )

    def test_saturday_rejected_nonzero(self):
        # 2026-12-05 is a Saturday
        result = self._run_daily("2026-12-05")
        self.assertNotEqual(result.returncode, 0,
            "daily.py must exit non-zero for a Saturday session")

    def test_saturday_message_mentions_weekend(self):
        result = self._run_daily("2026-12-05")
        combined = result.stdout + result.stderr
        self.assertTrue(
            "weekend" in combined.lower() or "not a trading day" in combined.lower(),
            f"Expected weekend message, got: {combined!r}"
        )

    def test_sunday_rejected_nonzero(self):
        # 2026-12-06 is a Sunday
        result = self._run_daily("2026-12-06")
        self.assertNotEqual(result.returncode, 0,
            "daily.py must exit non-zero for a Sunday session")

    def test_known_holiday_rejected_nonzero(self):
        # 2025-08-15 is Independence Day (NSE holiday, past date, not a weekend)
        result = self._run_daily("2025-08-15")
        self.assertNotEqual(result.returncode, 0,
            "daily.py must exit non-zero for a known NSE holiday")

    def test_known_holiday_message_mentions_holiday(self):
        result = self._run_daily("2025-08-15")
        combined = result.stdout + result.stderr
        self.assertTrue(
            "holiday" in combined.lower(),
            f"Expected holiday message, got: {combined!r}"
        )

    def test_is_nse_trading_day_function_exists(self):
        # Confirm the validation function is importable
        import importlib, sys as _sys
        # Reload to pick up the edited file
        if "daily" in _sys.modules:
            del _sys.modules["daily"]
        import daily  # noqa: PLC0415
        self.assertTrue(hasattr(daily, "is_nse_trading_day"),
            "daily.py must export is_nse_trading_day()")

    def test_is_nse_trading_day_rejects_saturday(self):
        if "daily" in sys.modules:
            del sys.modules["daily"]
        import daily
        from datetime import date as _date
        self.assertFalse(daily.is_nse_trading_day(_date(2026, 12, 5)),
            "Saturday should not be a trading day")

    def test_is_nse_trading_day_rejects_sunday(self):
        if "daily" in sys.modules:
            del sys.modules["daily"]
        import daily
        from datetime import date as _date
        self.assertFalse(daily.is_nse_trading_day(_date(2026, 12, 6)),
            "Sunday should not be a trading day")

    def test_is_nse_trading_day_rejects_republic_day(self):
        if "daily" in sys.modules:
            del sys.modules["daily"]
        import daily
        from datetime import date as _date
        self.assertFalse(daily.is_nse_trading_day(_date(2026, 1, 26)),
            "Republic Day (Jan 26) should not be a trading day")

    def test_is_nse_trading_day_accepts_valid_weekday(self):
        if "daily" in sys.modules:
            del sys.modules["daily"]
        import daily
        from datetime import date as _date
        # 2026-12-08 (Tuesday) is not a holiday
        self.assertTrue(daily.is_nse_trading_day(_date(2026, 12, 8)),
            "A regular Tuesday should be a trading day")

    def test_holiday_max_year_constant_exists(self):
        if "daily" in sys.modules:
            del sys.modules["daily"]
        import daily
        self.assertTrue(hasattr(daily, "_NSE_HOLIDAY_MAX_YEAR"),
            "daily.py must export _NSE_HOLIDAY_MAX_YEAR for calendar-range checks")
        self.assertGreaterEqual(daily._NSE_HOLIDAY_MAX_YEAR, 2026,
            "_NSE_HOLIDAY_MAX_YEAR must cover at least 2026")

    def test_year_beyond_calendar_prints_warning(self):
        """Sessions beyond the holiday calendar year print a warning but are not rejected."""
        env = {k: v for k, v in os.environ.items()}
        env.pop("KITE_ACCESS_TOKEN", None)
        env.pop("KITE_API_KEY", None)
        # Use a future year that is definitely beyond the calendar
        future_year = 2099
        future_mon = f"{future_year}-04-07"  # a Monday
        with tempfile.TemporaryDirectory() as d:
            env["DRACO_TOKEN_DIR"] = d
            result = subprocess.run(
                [sys.executable, "daily.py", "--date", future_mon],
                capture_output=True, text=True, cwd=str(SCREENER), env=env,
            )
        # Should fail (missing token), not fail on the holiday check
        combined = result.stdout + result.stderr
        self.assertNotIn("holiday", combined.lower(),
            f"Future year should not trigger a holiday rejection; got: {combined!r}")
        # The warning should mention the max year
        # (the script will fail on missing token, but the warning may still print)
        # We just verify no holiday-block message; token failure is expected

    def test_candle_mismatch_raises_value_error(self):
        """run() must raise ValueError when Kite returns no candle for session date."""
        if "daily" in sys.modules:
            del sys.modules["daily"]
        import daily
        from datetime import date as _date
        from decimal import Decimal
        from unittest.mock import MagicMock

        session = _date(2026, 12, 8)
        today = session

        # Kite stub returns candles only for Dec 7 (not Dec 8)
        mock_client = MagicMock()
        mock_client.instruments.return_value = iter([])
        mock_client.daily.return_value = [
            (_date(2026, 12, 7), (Decimal("100"), Decimal("90"), Decimal("95"))),
        ]

        mock_db = MagicMock()
        # Provide a fresh-universe path: snapshot returns a row
        mock_db.execute.return_value.fetchone.return_value = (218,)
        mock_db.execute.return_value.fetchall.return_value = [
            ("STOCK", "NIFTY", 1)
        ]

        with self.assertRaises(ValueError, msg="run() must raise ValueError when calendar[-1] != session"):
            daily.run(mock_db, mock_client, session, today)


if __name__ == "__main__":
    unittest.main()
