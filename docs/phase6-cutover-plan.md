# Phase 6 Cutover Plan — GitHub Actions Scheduled Scanner

## Prerequisites (verify before cutover)

- [ ] All local tests green: 131 Node, 121 Python, 77 Playwright
- [ ] Next.js dashboard production build succeeds (`cd dashboard && npm run build`)
- [ ] actionlint passes on both workflow files
- [ ] `gh auth status` shows active session for `nxrmal03`
- [ ] Kite token is fresh (re-authenticate via DRACO UI if needed)
- [ ] `scripts/sync-kite-secret.sh --dry-run` outputs "Token validation: OK"

## Step 1 — Back up Supabase state

```bash
# Record current row counts before any workflow runs
psql "$SUPABASE_DB_URL" -c "SELECT count(*) FROM kite_daily.scan_runs;"
psql "$SUPABASE_DB_URL" -c "SELECT count(*) FROM kite_weekly.scan_runs;"
```

## Step 2 — Configure GitHub Secrets and Variables

```bash
# Push Kite token (never via argv)
./scripts/sync-kite-secret.sh

# Set remaining secrets (run once; values from .env / dashboard/.env.local)
gh secret set KITE_API_KEY       --repo nxrmal03/Draco
gh secret set SUPABASE_DB_PASSWORD --repo nxrmal03/Draco

# Set non-secret variables
gh variable set SUPABASE_DB_HOST --repo nxrmal03/Draco --body "<host>"
gh variable set SUPABASE_DB_USER --repo nxrmal03/Draco --body "<user>"
```

## Step 3 — Merge Draco branch to main

```bash
git checkout main
git merge feature/screener-integration --no-ff -m "Phase 6: GitHub Actions migration"
# Do NOT push yet
```

## Step 4 — Manual validation run (workflow_dispatch)

Trigger a manual run before enabling the schedule:

```bash
gh workflow run nse-screener.yml \
  --repo nxrmal03/Draco \
  --ref main \
  --field session="$(date -v-1d +%Y-%m-%d)"   # yesterday's session date
```

Watch the run:
```bash
gh run watch --repo nxrmal03/Draco
```

Expected outcome:
- Exit 0 (or exit 1 with "already complete" message if `--skip-complete` path hit)
- Step summary appears in Actions UI
- `kite_daily.scan_runs` row count increases by 1

## Step 5 — Weekly validation run

```bash
gh workflow run nse-weekly.yml \
  --repo nxrmal03/Draco \
  --ref main
```

Expected: `kite_weekly.scan_runs` row count increases by 1.

## Step 6 — Historical comparison (optional)

```bash
gh workflow run nse-screener.yml \
  --repo nxrmal03/Draco \
  --ref main \
  --field compare_universe="2026-12-03"
```

Verify the comparison output appears in the step summary without errors.

## Step 7 — Enable schedules

Edit `.github/workflows/nse-screener.yml` and `.github/workflows/nse-weekly.yml`:
uncomment the `schedule:` block and both `cron:` entries in each file.

```bash
# After editing, commit and push
git add .github/workflows/nse-screener.yml .github/workflows/nse-weekly.yml
git commit -m "Enable scheduled runs (Phase 6 cutover)"
git push origin main
```

**Do not push until step 4 and 5 validation runs both succeed.**

## Step 8 — Verify first scheduled run

The first scheduled daily run fires at **12:47 UTC on the next weekday** (18:17 IST).

```bash
# Watch for the run to appear
gh run list --repo nxrmal03/Draco --workflow nse-screener.yml --limit 5
```

Verify:
- Run triggered by `schedule` (not `workflow_dispatch`)
- Exit 0
- New row in `kite_daily.scan_runs`

## Step 9 — Disable original swing-trading-screener workflows (optional)

Only after two consecutive successful scheduled runs:

```bash
# Disable, do not delete
gh workflow disable "NSE Screener" --repo nxrmal03/swing-trading-screener
gh workflow disable "NSE Weekly"   --repo nxrmal03/swing-trading-screener
```

## Rollback

If a scheduled run fails after cutover:

1. Disable the schedule immediately: comment out `schedule:` in both workflow files, commit, push
2. Check the run log: `gh run view <run-id> --log --repo nxrmal03/Draco`
3. Common causes:
   - Expired Kite token → re-run `./scripts/sync-kite-secret.sh`
   - DB connection failure → verify `SUPABASE_DB_HOST` variable is set correctly
   - Import error in screener → run `python3 -m pytest test/screener/ -x` locally
4. Fix, re-validate with `workflow_dispatch`, then re-enable schedule

## Daily token refresh (ongoing)

The Kite access token expires at **06:00 IST daily**. Before the 18:17 IST trigger:

1. Log in to DRACO UI (`http://localhost:5180`) → authenticate with Kite
2. Run `./scripts/sync-kite-secret.sh`
3. Verify: `gh secret list --repo nxrmal03/Draco` shows `KITE_ACCESS_TOKEN` updated today

A future automation improvement could POST a token-refresh webhook, but that is out of scope for Phase 6.
