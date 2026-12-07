# DRACO — Project Conventions

## Stack
- Node server: **zero production npm dependencies** (Node ≥ 18 built-ins only)
- Run tests: `node --test test/` (must pass before every commit — baseline: 72 tests, 0 failures)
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

## Constraints
- Never push to `nxrmal03/swing-trading-screener`
- Never force-push to Draco `main`
- Never activate GitHub Actions `schedule:` triggers without explicit approval
- Never modify the production Supabase database schema
- All development occurs locally on this MacBook
