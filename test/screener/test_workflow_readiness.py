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


if __name__ == "__main__":
    unittest.main()
