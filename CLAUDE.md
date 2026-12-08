# DRACO — Project Conventions

## Stack
- Node server: **zero production npm dependencies** (Node ≥ 18 built-ins only)
- Run Node tests: `node --test test/` (baseline: 131 tests, 0 failures)
- Run Python tests: `python3 -m pytest test/screener/` (baseline: 138 tests, 0 failures)
- Run E2E tests: `npx playwright test` (baseline: 77 tests, ports 5181/3001; dev ports 5180/3000 unaffected)
- Run everything locally: `./dev.sh`
- Working directory (primary): `/Users/nirmal/DracoWorkspace/Draco`
- Integration branch: `feature/screener-integration`

## Code Conventions
- `server.js`: CommonJS (`'use strict'`), no new prod deps, all errors via `ApiError`
- Tests: `node:test` + `node:assert/strict`, mock fetch with `globalThis.fetch`
- Python (screener): stdlib + `psycopg` only, `Decimal` for price arithmetic, IST via `zoneinfo`
- Never log access tokens, API secrets, or the internal shared secret

## Secrets — Never Commit
- `.env`
- `dashboard/.env.local`
- Any file containing `KITE_`, `SUPABASE_`, or `DRACO_INTERNAL_SECRET`

## Token File (~/.draco/kite_token)
- Written atomically after OAuth with `SERVERLESS` guard (no-op on Vercel)
- 0o700 directory, 0o600 file, symlink-safe (lstat before write)
- API key fingerprint: `sha256(KITE_API_KEY)[:16]` stored as `api_key_hash`
- `DRACO_TOKEN_DIR` env var overrides `~/.draco` (used by tests; never set in prod)
- Python screeners read token from env var first, then fall back to file
- Tests use isolated temp dirs — `~/.draco/kite_token` is never touched

## E2E Test Ports
- DRACO test server: port **5181** (dev: 5180)
- Next.js test server: port **3001** (dev: 3000)
- `reuseExistingServer: false` — stale servers are cleared by shell scripts
- `globalSetup` is a no-op (Playwright 1.65 runs it in parallel with webServers)

## Constraints
- Never push to `nxrmal03/swing-trading-screener`
- Never force-push to Draco `main`
- Never activate GitHub Actions `schedule:` triggers without explicit approval
- Never modify the production Supabase database schema
- All development occurs locally on this MacBook
