# DRACO × Screener Integration Design (Revised)

**Date:** 2026-12-07  
**Revision:** 3 — targeted corrections to Revision 2 (9 issues resolved)  
**Status:** Approved (Revision 2); Revision 3 applies correction patches only  
**Scope:** Integrate swing-trading-screener into Draco as a proxied sub-app at `/screener`

---

## 1. Intent and Why

DRACO is a charting dashboard for basket trading on Zerodha Kite Connect. The swing-trading-screener is a scheduled pipeline that finds Donchian/Fibonacci 0.5 crossover signals across the entire NSE F&O universe and stores them in Supabase. They share the same Kite data source and the same user. The goal is a single URL and a single password prompt that surfaces both the charting dashboard and historical screener signals, without breaking either application or merging their codebases into one build system.

---

## 2. Goals

- One URL (`http://127.0.0.1:5180`), one password prompt — DRACO's gate cookie grants access to both
- Screener dashboard (Next.js) is reachable at `/screener` and works identically to its standalone form
- Python scanner scripts and GitHub Actions workflows move into the Draco repo with original git history preserved
- Draco's zero-npm-dependency constraint on its own Node server is preserved (no new production dependencies)
- No secrets are exposed to the browser; server-to-server communication is authenticated with a shared secret
- All development, testing and validation occurs locally on the developer's MacBook

---

## 3. Non-Goals

- Porting the screener frontend to vanilla JS
- Porting the Python scanners to Node
- Merging the two Supabase auth models
- Real-time signal push
- Changing the screener scan logic or SQL schema
- Activating production GitHub Actions workflows before local validation is complete

---

## 4. Anti-Goals

- Relying on obscuring the Next.js upstream URL as a security mechanism
- Leaking Supabase credentials or the internal shared secret to the browser
- Requiring a local Next.js build to develop Draco's charting features
- Introducing a local database — the existing hosted Supabase remains the only database

---

## 5. Approach Chosen: Reverse Proxy at `/screener/*` with Server-to-Server Authentication

Three approaches were evaluated:

| | A — Two deployments, two URLs | **B — Proxy at /screener (chosen)** | C — Port to vanilla JS |
|---|---|---|---|
| Single URL | ✗ | ✓ | ✓ |
| Keeps Next.js | ✓ | ✓ | ✗ |
| Auth unified | ✗ | ✓ | ✓ |
| Build complexity | Low | Low | High |

Option B chosen. The original design's flaw — relying on URL secrecy — is corrected by a shared-secret header validated by Next.js middleware on every request.

---

## 6. Feature Preservation Matrix

| Feature | Draco | Screener | Status after integration |
|---|---|---|---|
| Kite OAuth login flow (UI + callback + CSRF) | ✅ | ❌ | Preserved — unchanged |
| Password gate (HMAC cookie, brute-force limiter) | ✅ | ✅ (Basic Auth) | Merged — screener's Basic Auth removed; Draco's gate is the perimeter |
| F&O universe build (top 50% by ADV) | ✅ | ❌ | Preserved |
| Full F&O universe scan (all stocks) | ❌ | ✅ | Preserved — Python scripts unchanged |
| Donchian/Fib 0.786 backtest on basket | ✅ | ❌ | Preserved |
| Donchian/Fib 0.5 live crossover scan | ❌ | ✅ | Preserved |
| Candle history fetch (all intervals, chunked) | ✅ | ✅ (day only) | Both preserved; no shared code |
| NSE instrument token resolution | ✅ | ✅ | Both preserved; independent implementations |
| MCX continuous futures back-adjustment | ✅ | ❌ | Preserved |
| Commodity basket (MCX) | ✅ | ❌ | Preserved |
| Futuristic basket (25 stocks) | ✅ | ❌ | Preserved |
| NIFTY 50 benchmark charting + analytics | ✅ | ✅ (calendar ref) | Both preserved |
| RSI pane + RSI Momentum Breakout strategy | ✅ | ❌ | Preserved |
| Relative-strength rotation engine | ✅ | ❌ | Preserved |
| Position drawing tool | ✅ | ❌ | Preserved |
| Expected-move bands (crude/NatGas) | ✅ | ❌ | Preserved |
| Weekly timeframe aggregation (client-side) | ✅ | ❌ | Preserved — `app.js` fetches day candles and aggregates |
| Persistent signal storage (Supabase) | ❌ | ✅ | Added to Draco via proxied dashboard |
| Daily/weekly scan history browse | ❌ | ✅ | Added via proxied `/screener` page |
| Scheduled automation (GitHub Actions) | ❌ | ✅ | Migrated into Draco repo |
| Vercel deployment | ✅ | ❌ | Preserved; screener Vercel project separate |
| Heikin Ashi candle style | ✅ | ❌ | Preserved |
| `kite_login.py` token helper | N/A | Exists on disk (added in `aa1a088`) | Renamed to `screener/login.py`; kept as fallback; `/internal/token` endpoint used instead for local dev |

---

## 7. Architecture

### 7.1 Request Flow

```
Browser (single URL: http://127.0.0.1:5180)
  │
  ▼
DRACO Node server  (port 5180 / Vercel function)
  ├── /                 → public/index.html + JS/CSS  (CDN on Vercel)
  ├── /api/*            → Kite + universe routes       (gate-protected)
  ├── /auth/*           → Kite OAuth routes            (gate-protected)
  ├── /gate/*           → password gate
  └── /screener/*       → reverse proxy                (gate-protected)
                               │
                               │  X-Draco-Internal: <shared-secret>
                               │  X-Forwarded-For: <client-ip>
                               │  X-Forwarded-Proto: http|https
                               ▼
                        Next.js dashboard (port 3000 locally / Vercel project in prod)
                               │  middleware validates X-Draco-Internal
                               │  basePath: '/screener'
                               ▼
                        Supabase PostgreSQL (swing_reader role, read-only)
```

### 7.2 Auth Flow

1. User POSTs password to `/gate/login` → Draco sets HMAC cookie (unchanged, 30-day, HttpOnly, SameSite=Lax).
2. Any request to `/screener/*` calls the existing `gateOk()` function. If unlocked, Draco proxies; if not, returns 401 as for `/api/*` routes.
3. Draco adds `X-Draco-Internal: <DRACO_INTERNAL_SECRET>` to every proxied request.
4. Next.js middleware validates the header on every route using `timingSafeEqual`. On failure: 403. The middleware replaces the existing `proxy.ts` Basic Auth.
5. The Next.js upstream must only bind to `127.0.0.1` locally. Its Vercel deployment URL is never published.

### 7.3 `kite_login.py` — Status and Resolution

**Current status (confirmed 2026-12-07):** `kite_login.py` **currently exists on disk** at `/Users/nirmal/DracoWorkspace/swing-trading-screener/kite_login.py`. Commit `aa1a088` added the file (its parent did not contain it). No git history recovery is needed.

**What it does:** Opens a local HTTP server on `http://127.0.0.1:8000/kite/callback`, launches a browser to the Kite login URL, waits for the callback, exchanges the `request_token` for an `access_token` using the SHA-256 checksum.

**Conflict with Draco:** Kite Connect apps support only **one redirect URL**. Draco's server uses `http://127.0.0.1:5180/auth/callback`. The screener's `kite_login.py` uses `http://127.0.0.1:8000/kite/callback`. Both cannot be active simultaneously on the same Kite app. Switching the redirect URL manually between flows is avoided.

**Resolution — no redirect URL switching required for routine use:**

- **For GitHub Actions:** `KITE_ACCESS_TOKEN` is a GitHub Actions secret. It is a pre-issued daily access token copied from the active Draco session. The token expires at ~06:00 IST daily; refresh it by running `kite_copy_token.py` (or `screener/copy_token.py` after rename) while Draco's OAuth flow is active — it reads the in-memory token from Draco. Redirect URL stays at `5180/auth/callback` during this step.
- **For local dev (Python scripts):** Draco's Node server exposes a loopback-only `/internal/token` endpoint (bound to `127.0.0.1`, never reachable from outside the machine) that returns the current in-memory Kite access token. Python scripts call `http://127.0.0.1:5180/internal/token` with the `X-Draco-Internal` shared secret to obtain the token. This eliminates the need to switch the Kite app redirect URL.
- **`kite_login.py` kept in `screener/login.py`** as a fallback for standalone use (e.g. if a second Kite app credential pair is added later). It is not used in the normal integrated workflow.
- **Preferred long-term:** A second Kite app credential pair dedicated to the screener. Deferred — not in this integration.

**Token expiry note:** Kite access tokens expire at ~06:00 IST. The `/internal/token` endpoint returns whatever token is currently loaded in Draco's session. If Draco has not been logged in that day, Python scripts will receive an empty or stale token and must handle the resulting 403 from Kite gracefully (see §11.3 `test_kite_failures.py`).

### 7.4 Week Interval — Not a Bug

`server.js` does not list `week` in its `INTERVALS` object — this is intentional. The frontend (`app.js:458`) translates `week` to `day` before the API call and aggregates daily candles into weekly candles client-side. The server correctly rejects `interval=week` with 400. No action needed.

---

## 8. Security Architecture

### 8.1 Threat Model

| Threat | Mitigation |
|---|---|
| Unauthenticated browser access to `/screener/*` | Draco's `gateOk()` gate — same as `/api/*` |
| Direct access to Next.js upstream URL (bypassing gate) | `X-Draco-Internal` shared-secret header validated by middleware using `timingSafeEqual` |
| Path traversal via proxy (`/screener/../../api/`) | `path.posix.normalize()` validation; reject if normalized path doesn't start with `/screener` |
| Internal secret leaking to browser | Secret only added server-side in `proxyToScreener()`; never in any public file or response |
| Supabase credentials reaching browser | Next.js uses `server-only` import guard (`lib/data.ts:1`); credentials only in server env vars |
| Cookie forwarding leaking Draco gate cookie | Proxy strips `Cookie` header before forwarding |
| Response headers leaking internal details | Proxy strips `X-Powered-By`, `Server`, hop-by-hop headers from upstream response |
| Redirect to external host | Proxy rewrites `Location` headers; rejects redirects pointing outside the upstream origin |
| Sensitive data in proxy error messages | On upstream failure, return a generic `{ error: { code, message } }` JSON; never forward raw upstream error body |
| Brute-force on gate | Existing 10-attempt / 15-minute lockout — unchanged |

### 8.2 Shared Secret Implementation

**Generation (once, per environment):**
```bash
node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"
```

**Draco `server.js` — proxy sends the secret:**
```js
const INTERNAL_SECRET = process.env.DRACO_INTERNAL_SECRET || '';
// Added to every proxied request; never logged, never sent to browser
proxyReq.setHeader('X-Draco-Internal', INTERNAL_SECRET);
```

**Next.js `proxy.ts` — validates the secret:**

> **Next.js 16 naming (confirmed via Context7 / official docs):** Next.js 16 **renamed** `middleware.ts` → `proxy.ts` and `export function middleware` → `export function proxy`. The convention is `proxy.ts` at the project root (same level as `app/`) with a named `proxy` export. The existing `dashboard/proxy.ts` with `export function proxy(...)` is **already correct** for Next.js 16 and must NOT be renamed. Revision 3 of this document incorrectly stated that `proxy.ts` must be renamed to `middleware.ts` — that correction is superseded by this note.
>
> **Next.js version:** `^16.5.0` (from `dashboard/package.json`). Node.js 26.13.0 confirmed compatible.

```ts
import { timingSafeEqual } from 'node:crypto';
import { NextRequest, NextResponse } from 'next/server';

export function middleware(req: NextRequest) {
  const secret = process.env.DRACO_INTERNAL_SECRET ?? '';
  const received = req.headers.get('x-draco-internal') ?? '';
  // Pad to equal length before comparison to avoid length-leak
  const maxLen = Math.max(secret.length, received.length, 1);
  const a = Buffer.alloc(maxLen); Buffer.from(secret).copy(a);
  const b = Buffer.alloc(maxLen); Buffer.from(received).copy(b);
  if (!secret || !timingSafeEqual(a, b)) {
    return new NextResponse('Forbidden', { status: 403 });
  }
  return NextResponse.next();
}

export const config = {
  matcher: ['/((?!_next/static|_next/image|favicon.ico).*)'],
};
```

### 8.3 Proxy Header Policy

| Header direction | Action |
|---|---|
| **Forwarded from browser → upstream** | Forward: `accept`, `accept-encoding`, `accept-language`, `content-type`, `content-length`, `cache-control`, `range` |
| **Stripped from browser → upstream** | `host` (set to upstream), `cookie` (gate cookie must not reach Next.js), `authorization`, `connection`, `keep-alive`, `transfer-encoding`, `upgrade`, hop-by-hop headers |
| **Added by proxy → upstream** | `x-draco-internal`, `x-forwarded-for`, `x-forwarded-proto` |
| **Forwarded from upstream → browser** | `content-type`, `content-length`, `etag`, `last-modified` |
| **Stripped from upstream → browser** | `x-powered-by`, `server`, `set-cookie` (Next.js cookies must not leak), hop-by-hop headers |
| **Rewritten from upstream → browser** | `location` (redirect targets rewritten to `/screener/...` prefix) |
| **Added to upstream → browser** | `cache-control: private, no-store` (override any Next.js caching) |

### 8.4 Proxy Validation

```js
// Path validation — called before any proxy action
function validateProxyPath(rawPath) {
  // Decode first to catch encoded traversal attempts (e.g. %2F%2E%2E%2F)
  let decoded;
  try { decoded = decodeURIComponent(rawPath); }
  catch { throw new ApiError(400, 'BAD_INPUT', 'Invalid proxy path encoding'); }
  const clean = require('node:path').posix.normalize(decoded);
  if (!clean.startsWith('/screener')) throw new ApiError(400, 'BAD_INPUT', 'Invalid proxy path');
  return clean;
}
```

**Query parameter preservation:** The proxy must forward the full query string from the incoming request URL to the upstream. Parse `req.url` with `new URL(req.url, 'http://localhost')`, extract `.search`, and append it to the upstream path.

**App Router `basePath` interaction:** With `basePath: '/screener'` in `next.config.mjs`, Next.js serves all routes under `/screener` and `_next/static` assets at `/_next/static` (without the basePath prefix). The proxy must handle both: requests to `/screener/*` are forwarded as-is; requests to `/_next/static/*` from the screener page must also be forwarded to the upstream (or served from Next.js directly — the cleaner option is to let Next.js serve static assets at their canonical `/_next/` paths and not rewrite those through the proxy).

**Timeout:** 30-second timeout on the upstream request. On timeout: 504 with `{ error: { code: 'UPSTREAM_TIMEOUT', message: 'Screener is not responding.' } }`.

**Upstream unreachable:** 502 with `{ error: { code: 'UPSTREAM_DOWN', message: 'Screener is currently unavailable.' } }`. Core charting is unaffected.

---

## 9. Git History Preservation Strategy

### 9.1 Approach: `git subtree add`

**Pre-flight checks (run before creating the branch):**
```bash
cd /Users/nirmal/DracoWorkspace/Draco
git status          # must be clean; stash or commit any uncommitted work first
git branch -a | grep integration  # must NOT exist yet
```

```bash
# On integration branch in Draco repo (use local path — no network needed)
git checkout -b feature/screener-integration
git subtree add \
  --prefix=screener/ \
  /Users/nirmal/DracoWorkspace/swing-trading-screener \
  main \
  --squash
```

`--squash` collapses the screener's history into a single merge commit in Draco (keeps `git log` readable). Full screener history is still accessible via the original screener repo. Use `--squash` to avoid 100+ commits appearing in Draco's log. If full history preservation in Draco is preferred, omit `--squash` and note the log will grow by the screener's full commit count.

**Credential scan (run immediately after `git subtree add`):**
```bash
# Scan the imported history for accidentally committed secrets
git log --all -p -- screener/ | \
  grep -iE '(password|secret|token|api_key|access_token|kite_api|supabase)' | \
  head -40
```
If any hits appear, review them manually. Expected benign hits: variable names like `KITE_API_KEY=` in example files and `.env.example` templates (these are placeholders, not real values). Abort and investigate before proceeding if any line contains what appears to be a real credential value.

This merges the screener's content into Draco's history under the `screener/` prefix. The original screener repo is unchanged.

After import, the Next.js dashboard (at `screener/dashboard/`) is moved to `dashboard/` at the Draco root:
```bash
git mv screener/dashboard/ dashboard/
git mv screener/kite_daily.sql screener/schema_daily.sql
git mv screener/kite_weekly.sql screener/schema_weekly.sql
git mv screener/kite_daily_scan.py screener/daily.py
git mv screener/kite_weekly_scan.py screener/weekly.py
git mv screener/kite_copy_token.py screener/copy_token.py
git commit -m "Move screener files to canonical Draco layout"
```

History is traceable with `git log --follow`.

### 9.2 `kite_login.py` — No Recovery Required

`kite_login.py` **currently exists on disk** at `/Users/nirmal/DracoWorkspace/swing-trading-screener/kite_login.py` (confirmed 2026-12-07). After `git subtree add`, it will be present at `screener/kite_login.py`. The `git mv` step renames it to `screener/login.py`:

```bash
git mv screener/kite_login.py screener/login.py
```

**Import dependency:** `kite_weekly_scan.py` imports from `kite_daily_scan.py`:
```python
from kite_daily_scan import IST, Kite, crossover
```
After renaming `kite_daily_scan.py` → `daily.py` and `kite_weekly_scan.py` → `weekly.py`, update the import in `weekly.py`:
```python
from daily import IST, Kite, crossover
```
This change must be made before committing the file renames.

### 9.3 Constraints

- Never push to `nxrmal03/swing-trading-screener`
- Never force-push to Draco `main`
- All work on `integration/screener-import` branch until validated locally

---

## 10. GitHub Actions Migration Plan

### 10.1 Current State

The screener repo has two active workflows:
- `nse-screener.yml` — daily at 18:17 and 20:17 IST weekdays
- `nse-weekly.yml` — weekly at 18:23 IST Mondays

Both use `concurrency` groups (`kite-daily-screener`, `nse-weekly-standalone`) to prevent duplicate runs within the same repo. They do **not** prevent duplication across repos.

### 10.2 Migration Steps (require approval before each)

**Step 1 — Add workflows to Draco repo (disabled):**
Copy workflows into `Draco/.github/workflows/`. Add `on: workflow_dispatch` only (no schedule trigger). Update `working-directory` to `screener/`. Do not set GitHub Actions secrets yet.

**Step 2 — Validate locally:**
Run `python screener/daily.py --compare-universe <date>` manually. This mode is read-only (does not write to Supabase). Confirm output matches existing scan history.

**Step 3 — Disable screener repo workflows (requires approval):**
In `nxrmal03/swing-trading-screener` → Actions → disable both workflows. This prevents duplicate production runs.

**Step 4 — Enable schedules in Draco (requires approval):**
Add `schedule` trigger back to Draco's workflow files. Migrate GitHub Actions secrets and vars to the Draco repo. Run one manual dispatch to confirm end-to-end.

**Step 5 — Monitor for one week before treating screener repo as archived.**

### 10.3 Rollback Strategy

If Step 4 fails:
1. Remove `schedule` trigger from Draco workflows (immediate)
2. Re-enable screener repo workflows (immediate)
3. No data loss — Supabase is append-only for signals; no duplicate signal insertion (primary key on `session, instrument_type, symbol`)

### 10.4 Working Directory Changes

```yaml
# nse-screener.yml in Draco repo
jobs:
  scan:
    defaults:
      run:
        working-directory: screener/
    steps:
      - uses: actions/checkout@v4
      - run: python kite_daily_scan.py ...  # was python kite_daily_scan.py at repo root
```

Workflow files reference scripts by relative path within `working-directory: screener/`.

---

## 11. Automated Testing Strategy

### 11.1 Existing Baseline (run before any migration work)

```bash
cd /Users/nirmal/DracoWorkspace/Draco && node --test test/
# Expected: 72 tests, 0 failures (confirmed 2026-12-07 pre-migration)
```

This baseline must pass at every phase boundary. The confirmed pre-migration baseline is **72 tests, 0 failures, ~6.3 s**.

### 11.2 New Node Tests (`node:test`, zero new prod dependencies)

**`test/screener-proxy.test.js`** — covers the proxy route in `server.js`:

| Test | What it checks |
|---|---|
| Gate-locked request to `/screener/*` | Returns 401, does not forward to upstream |
| Valid gate cookie, upstream unreachable | Returns 502 JSON with `UPSTREAM_DOWN` code |
| Valid gate cookie, upstream timeout | Returns 504 JSON with `UPSTREAM_TIMEOUT` code |
| Path traversal attempt `/screener/../../api/status` | Returns 400 |
| Valid request → upstream 200 | Strips `set-cookie`, `x-powered-by`; adds `cache-control: private, no-store` |
| Upstream redirect with internal `Location` | Rewrites Location to `/screener/...` |
| `X-Draco-Internal` header NOT forwarded to browser | Response does not contain the secret |
| `Cookie` header NOT forwarded to upstream | Upstream request log does not contain gate cookie |

Tests follow the existing pattern: fake HTTP server, `globalThis.fetch` mock for upstream, no new test dependencies.

### 11.3 New Python Tests (`unittest`, zero new pip dependencies)

**`screener/test_crossover.py`** — covers signal detection logic:

| Test | What it checks |
|---|---|
| `crossover()` with known fixture bars | Returns expected `(prev_close, prev_fib, close, fib, True)` |
| `crossover()` where close is exactly at fib | `crossed = False` (strict `>`) |
| `crossover()` where both closes are above fib | `crossed = False` (requires prev below) |
| `weekly_bars()` with 5 days in one week | Correct high, low, Friday close |
| `weekly_bars()` with partial week | Does not emit incomplete week |
| `fib()` calculation against hand-computed value | 200-bar rolling Donchian/Fib |

Fixtures: hand-computed bar arrays using `Decimal` to match the production code.

**`screener/test_duplicate_prevention.py`**:
| Test | What it checks |
|---|---|
| Re-running daily scan for same session | `ON CONFLICT DO UPDATE` — no duplicate signals |
| Re-running weekly scan for same week | `ON CONFLICT DO UPDATE` on `week_start` |

**Mocked vs actual PostgreSQL:** These tests run with the DB cursor mocked using `unittest.mock.MagicMock` — **not** against the production Supabase and not against a local PostgreSQL instance. The SQL is PostgreSQL-specific (views, `COPY`, CTEs with `RETURNING`) and cannot be run against SQLite. The logic under test is the Python-side crossover detection and upsert path; the cursor mock verifies that `execute()` is called with the expected SQL and parameters. Never connect to the production `DASHBOARD_DATABASE_URL` from unit tests.

**`screener/test_supabase_failures.py`** — Supabase/PostgreSQL failure modes:
| Test | What it checks |
|---|---|
| Connection refused (Supabase unreachable) | Raises `RuntimeError` with actionable message; no partial write |
| SSL certificate error | Raises `RuntimeError`; suggests checking `sslrootcert` path |
| `swing_reader` role permission denied on write | Raises `psycopg.errors.InsufficientPrivilege`; not silently swallowed |
| Query timeout | Raises after configured timeout; not stuck indefinitely |

All Supabase failure tests use `unittest.mock.patch('psycopg.connect')` to simulate the failure — no live Supabase connection required.

**`screener/test_auth_bypass.py`** — Next.js middleware auth bypass attempts (Node `node:test` or Python `unittest`):
| Test | What it checks |
|---|---|
| Request to Next.js with no `X-Draco-Internal` header | Returns 403 |
| Request with wrong secret value | Returns 403 (timingSafeEqual rejects it) |
| Request with correct secret | Returns 200 / passes through |
| Request with empty string secret and empty string received | Returns 403 (middleware rejects when `!secret`) |
| Request with header value padded to match length | Returns 403 (content mismatch detected) |

These tests instantiate the middleware logic in isolation using a mock `NextRequest`.

**`screener/test_kite_failures.py`**:
| Test | What it checks |
|---|---|
| HTTP 403 from Kite | `RuntimeError("Kite rejected the access token")` |
| HTTP 429 → retry | Retries up to 3 times with exponential backoff |
| HTTP 500 → retry | Same |
| Timeout | Raises after attempt 2 |
| Empty candle response | Does not crash; `missing_history` includes symbol |
| Malformed candle (non-numeric) | Skipped; `missing_history` includes symbol |

Mock `urllib.request.urlopen` using `unittest.mock.patch`.

### 11.4 Playwright Tests (dev dependency)

Installed as a devDependency in Draco root (`npm install --save-dev @playwright/test playwright`). Tests in `test/e2e/`.

| Test | What it checks |
|---|---|
| Gate page renders when no cookie | Password input visible; submit with wrong password → error message |
| Gate login → redirect to main dashboard | DRACO chart renders |
| Navigate to `/screener` while unlocked | Screener page title visible |
| Screener signal table renders with mock data | At least one signal row visible |
| Screener filter by symbol | Table filters correctly |
| Navigate back to `/` from screener | DRACO chart still renders (regression) |
| Auth bypass: direct request to `/screener` with no cookie | Returns 401, does not render screener content |

Playwright tests run against the local dev server (`http://127.0.0.1:5180`) with the Next.js upstream mocked or running. They are run with `npx playwright test` and not included in `npm test` (too slow for CI-style runs). They are the final acceptance check before each phase is marked complete.

### 11.5 Existing DRACO Regression Tests

The existing `test/calc.test.js`, `test/strategy.test.js`, `test/rotation.test.js`, `test/rsistrategy.test.js`, `test/gate.test.js`, `test/vercel.test.js`, `test/expectedmove.test.js` are the regression suite. They run on every commit to the integration branch.

The Donchian channel tests in `test/calc.test.js` already cover the formula used by both Draco's backtest and the screener's signal detection. No duplication needed — the Python crossover tests use the same mathematical specification.

---

## 12. Local Development Startup Plan

### 12.1 Requirements

- Draco Node server: `node server.js` on port 5180, bound to 127.0.0.1
- Next.js dashboard: `next dev` on port 3000, bound to 127.0.0.1 (default for Next.js dev)
- Both start and stop together
- No local PostgreSQL — the existing hosted Supabase is used directly
- `SCREENER_UPSTREAM=http://127.0.0.1:3000` in `.env`

### 12.2 Startup Script

**`dev.sh`** (Draco root, no new dependencies):

```bash
#!/usr/bin/env bash
set -euo pipefail
# DRACO + Screener dashboard — local development
# Usage: ./dev.sh
# Requires: .env (Draco) and dashboard/.env.local (Next.js)
REPO="$(cd "$(dirname "$0")" && pwd)"

# --- Validate required env vars ---
if [ ! -f "$REPO/.env" ]; then
  echo "ERROR: $REPO/.env not found. Copy .env.example and fill in values." >&2; exit 1
fi
# shellcheck disable=SC1091
set -a; source "$REPO/.env"; set +a
for var in KITE_API_KEY KITE_API_SECRET DRACO_INTERNAL_SECRET SCREENER_UPSTREAM; do
  if [ -z "${!var:-}" ]; then
    echo "ERROR: $var is not set in .env" >&2; exit 1
  fi
done
if [ ! -f "$REPO/dashboard/.env.local" ]; then
  echo "ERROR: $REPO/dashboard/.env.local not found. Create it with DASHBOARD_DATABASE_URL and DRACO_INTERNAL_SECRET." >&2; exit 1
fi

# --- Check port availability ---
for port in 3000 5180; do
  if lsof -iTCP:"$port" -sTCP:LISTEN -t >/dev/null 2>&1; then
    echo "ERROR: Port $port is already in use." >&2; exit 1
  fi
done

PIDS=()
cleanup() {
  echo "Stopping processes..."
  for pid in "${PIDS[@]:-}"; do
    kill "$pid" 2>/dev/null && wait "$pid" 2>/dev/null || true
  done
  echo "Stopped."
}
trap cleanup EXIT INT TERM

echo "Starting Next.js dashboard on :3000..."
(cd "$REPO/dashboard" && npm run dev -- --hostname 127.0.0.1) &
PIDS+=($!)

echo "Starting DRACO on :5180..."
(cd "$REPO" && node server.js) &
PIDS+=($!)

echo "DRACO: http://127.0.0.1:5180"
echo "Screener (via proxy): http://127.0.0.1:5180/screener"
echo "Press Ctrl+C to stop both."
wait "${PIDS[@]}"
```

```bash
chmod +x dev.sh
# Start everything:
./dev.sh
# Stop: Ctrl+C (kills both child processes via trap)
```

### 12.3 Environment Files

**`Draco/.env`** (extend existing):
```bash
# Existing
KITE_API_KEY=
KITE_API_SECRET=
APP_PASSWORD=
PORT=5180
HOST=127.0.0.1
# Optional: Upstash (Vercel/remote only)
# KV_REST_API_URL=
# KV_REST_API_TOKEN=

# New: screener proxy
SCREENER_UPSTREAM=http://127.0.0.1:3000
# Generate once: node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"
DRACO_INTERNAL_SECRET=
```

**`Draco/dashboard/.env.local`** (Next.js, git-ignored):
```bash
# Supabase read-only connection (swing_reader role)
DASHBOARD_DATABASE_URL=postgresql://swing_reader...?sslmode=verify-full&sslrootcert=supabase-root-2021.crt
# Shared secret — same value as DRACO_INTERNAL_SECRET
DRACO_INTERNAL_SECRET=
# DASHBOARD_PASSWORD removed — gate handled by Draco
```

---

## 13. Repository Layout After Integration

```
Draco/
├── .env.example               ← extended with SCREENER_UPSTREAM, DRACO_INTERNAL_SECRET
├── .gitignore                 ← add dashboard/.env.local, dashboard/node_modules/
├── .github/
│   └── workflows/
│       ├── nse-screener.yml   ← migrated; schedule trigger disabled until approved
│       └── nse-weekly.yml     ← migrated; schedule trigger disabled until approved
├── dashboard/                 ← Next.js app (moved from screener/dashboard via git mv)
│   ├── app/
│   │   ├── layout.tsx
│   │   ├── page.tsx
│   │   └── style.css
│   ├── lib/data.ts
│   ├── proxy.ts                ← Next.js 16 convention; replaces Basic Auth with X-Draco-Internal check
│   ├── next.config.mjs        ← add basePath: '/screener', hostname binding
│   ├── package.json
│   ├── supabase-root-2021.crt
│   └── ...
├── screener/                  ← Python scanner (via git subtree)
│   ├── daily.py               ← renamed from kite_daily_scan.py
│   ├── weekly.py              ← renamed from kite_weekly_scan.py
│   ├── login.py               ← renamed from kite_login.py (file exists on disk; no recovery needed)
│   ├── copy_token.py          ← renamed from kite_copy_token.py
│   ├── requirements.txt
│   ├── schema_daily.sql       ← renamed from kite_daily.sql
│   ├── schema_weekly.sql      ← renamed from kite_weekly.sql
│   ├── test_crossover.py      ← NEW
│   ├── test_duplicate_prevention.py ← NEW
│   └── test_kite_failures.py  ← NEW
├── server.js                  ← add proxyToScreener() handler
├── lib/
│   └── store.js               ← unchanged
├── public/                    ← unchanged
├── test/
│   ├── calc.test.js           ← unchanged
│   ├── strategy.test.js       ← unchanged
│   ├── rotation.test.js       ← unchanged
│   ├── rsistrategy.test.js    ← unchanged
│   ├── gate.test.js           ← unchanged
│   ├── vercel.test.js         ← unchanged
│   ├── expectedmove.test.js   ← unchanged
│   └── screener-proxy.test.js ← NEW
├── test/e2e/
│   └── screener.spec.ts       ← NEW (Playwright)
├── dev.sh                     ← NEW startup script
├── package.json               ← add devDependencies: @playwright/test
├── CLAUDE.md                  ← project conventions
└── vercel.json                ← add /screener/* route to function
```

---

## 14. Incremental Implementation Roadmap

### Phase 0 — Baseline and Branch Setup

**Deliverable:** Integration branch with both repos' history merged, all existing tests passing.

**Steps:**
1. `cd /Users/nirmal/DracoWorkspace/Draco && node --test test/` — confirm **72 tests, 0 failures** (pre-migration baseline confirmed).
2. Configure `CLAUDE.md` and `.claude/settings.json` hooks (see §15.1, §15.3).
3. Pre-flight: `git status` (must be clean), `git branch -a | grep feature/screener` (must not exist).
4. Create branch: `git checkout -b feature/screener-integration` in Draco.
5. Run `git subtree add --prefix=screener/ /Users/nirmal/DracoWorkspace/swing-trading-screener main --squash` (local path — no network required).
6. Scan imported history: `git log --all -p -- screener/ | grep -iE '(password|secret|token|api_key|access_token)' | head -40` — review hits; abort on real credential values.
7. Reorganise files with `git mv` (see §13 layout). Update `weekly.py` import from `kite_daily_scan` → `daily` (see §9.2).
8. Copy `.github/workflows/nse-screener.yml` and `nse-weekly.yml` from `screener/.github/workflows/` to `Draco/.github/workflows/`. Comment out `schedule:` triggers. Update `working-directory: screener/`.
9. `node --test test/` — still 72 tests, 0 failures.
10. `git commit -m "Phase 0: import screener repo, reorganise layout"`.

**Acceptance criteria:** `node --test test/` passes (72/72), `git log --oneline -- screener/ | head` shows at least the squash merge commit, branch `feature/screener-integration` exists locally.

**Risk:** `git subtree add` with a large local repo can be slow. Using local path avoids network; `--squash` limits the history merge size. Supabase cloud database is not touched.

**Blockers:** None.

---

### Phase 1 — Next.js basePath and Middleware

**Deliverable:** Next.js dashboard runs at `localhost:3000/screener`, protected by shared-secret middleware.

**Steps:**
1. Install Next.js dependencies: `cd dashboard && npm install`.
2. Update `dashboard/next.config.mjs`:
   ```js
   export default {
     serverExternalPackages: ['pg'],
     basePath: '/screener',
   };
   ```
3. Update `dashboard/proxy.ts` (§8.2): replace Basic Auth with `X-Draco-Internal` shared-secret check using `timingSafeEqual`. The file and export name `proxy` are already correct for Next.js 16.
4. Add `DRACO_INTERNAL_SECRET` to `dashboard/.env.local`.
5. Run `cd dashboard && npm run dev -- --hostname 127.0.0.1`.
6. Navigate to `http://127.0.0.1:3000/screener` — confirm it loads (middleware passes with correct secret in header; this is tested via Next.js dev with the env var set).
7. Confirm `http://127.0.0.1:3000/screener` without the secret returns 403.

**Acceptance criteria:** Dashboard serves at `/screener`; direct access without secret is 403; `npm test` in Draco root still passes.

**Risk:** `basePath` changes may affect `_next/static` asset paths in the proxy. Mitigation: tested in Phase 2 proxy integration.

**Blockers:** `DASHBOARD_DATABASE_URL` must be in `dashboard/.env.local` (requires Supabase credentials from the user).

---

### Phase 2 — Proxy in `server.js`

**Deliverable:** DRACO proxies `/screener/*` to Next.js with full security controls. All proxy tests pass.

**Steps:**
1. Add `proxyToScreener()` function to `server.js` (pure Node `http`/`https`, no new prod deps):
   - `validateProxyPath()` check
   - Strip/add headers per §8.3
   - Add `X-Draco-Internal` header
   - 30-second timeout
   - Redirect Location rewriting
   - On failure: `{ error: { code, message } }` JSON
2. Add `/screener/*` to the route dispatch in `handler()` (after gate check).
3. Add `SCREENER_UPSTREAM` and `DRACO_INTERNAL_SECRET` to `.env`.
4. Update `.env.example`.
5. Update `vercel.json` to route `/screener/*` to the function.
6. Write `test/screener-proxy.test.js` (all 8 cases from §11.2).
7. `npm test` — all tests pass including new proxy tests.

**Acceptance criteria:** `npm test` passes (including proxy tests); running `./dev.sh` and visiting `http://127.0.0.1:5180/screener` shows the screener dashboard after gate login.

**Risk:** WebSocket (Next.js HMR) does not proxy through `http.request()`. **Mitigation:** Dev is done directly at `localhost:3000/screener`; the proxy is for integration testing. During development of screener UI, use port 3000 directly. The proxy does not need to support WebSockets for the finished product (Next.js production build has no HMR).

**Blockers:** `DRACO_INTERNAL_SECRET` must be set consistently in both `.env` and `dashboard/.env.local`.

---

### Phase 3 — Python Tests

**Deliverable:** Python screener logic is covered by deterministic unit tests.

**Steps:**
1. Write `screener/test_crossover.py`, `test_duplicate_prevention.py`, `test_kite_failures.py` (§11.3).
2. Run: `cd screener && python -m pytest` or `python -m unittest discover`.
3. Confirm all pass with no live Kite or Supabase connections.
4. Run `python screener/daily.py --compare-universe <recent-date>` manually against Supabase (read-only). Confirm output matches existing scan history.

**Acceptance criteria:** All Python unit tests pass offline; manual `--compare-universe` run matches expected output.

**Risk:** `psycopg` `COPY` protocol cannot easily be mocked. Mitigation: mock at the cursor level using `unittest.mock.MagicMock`; the crossover logic under test does not depend on the COPY path.

**Blockers:** None — tests are offline.

---

### Phase 4 — Playwright E2E Tests

**Deliverable:** End-to-end browser tests covering both DRACO charting and the screener tab.

**Steps:**
1. `npm install --save-dev @playwright/test && npx playwright install chromium`.
2. Add `playwright.config.ts` pointing at `http://127.0.0.1:5180`.
3. Write `test/e2e/screener.spec.ts` (§11.4).
4. `./dev.sh` in background; `npx playwright test` — all pass.
5. Confirm DRACO charting features (basket switcher, interval buttons, RSI pane toggle) still work (regression).

**Acceptance criteria:** All Playwright tests pass; zero console errors on the screener page.

**Risk:** Next.js cold start may cause flakiness. Mitigation: `waitForLoadState('networkidle')` in Playwright before assertions; add `--headed` mode for debugging.

**Blockers:** Supabase must have at least one scan run to populate signal table.

---

### Phase 5 — Navigation Integration

**Deliverable:** DRACO's top bar has a Screener link; screener page uses DRACO's visual identity.

**Steps:**
1. Add a Screener link/tab to `public/index.html` top bar linking to `/screener`.
2. The Next.js dashboard retains its own minimal design; no visual rewrite. Add a "← DRACO" back-link in `dashboard/app/layout.tsx`.
3. Confirm navigation round-trip in browser and in Playwright tests.

**Acceptance criteria:** User can navigate between DRACO and screener without re-authentication; Playwright regression tests still pass.

**Blockers:** None.

---

### Phase 6 — GitHub Actions Migration (requires explicit approval)

**Deliverable:** Screener workflows running from Draco repo; screener repo workflows disabled.

**Steps (each requires approval):**
1. Add GitHub Actions secrets/vars to Draco repo (`KITE_API_KEY`, `KITE_ACCESS_TOKEN`, `SUPABASE_DB_PASSWORD`, `SUPABASE_DB_HOST`, `SUPABASE_DB_USER`).
2. Run one manual dispatch of `nse-screener.yml` from Draco repo → confirm Supabase write.
3. **[Approval required]** Disable both workflows in `nxrmal03/swing-trading-screener`.
4. **[Approval required]** Add `schedule` trigger to Draco's workflow files; commit and push.
5. Monitor for one full week.

**Rollback:** Remove `schedule` triggers from Draco workflows; re-enable screener repo workflows. Data is safe (upsert, no loss).

**Blockers:** User must manually set GitHub secrets and approve each step.

---

## 15. Claude Code Productivity Configuration

### 15.1 CLAUDE.md Instructions

The `CLAUDE.md` at Draco root should include:

```markdown
## Project: DRACO
- Node server: zero production npm dependencies (Node >= 18 built-ins only)
- Run tests: `npm test` (must pass before every commit)
- Run all locally: `./dev.sh`
- Never commit .env, dashboard/.env.local, any file with KITE_, SUPABASE_, DRACO_INTERNAL_SECRET
- Never push to nxrmal03/swing-trading-screener
- Never activate GitHub Actions schedules without explicit approval
- Working directory: /Users/nirmal/DracoWorkspace/Draco
- Integration branch: integration/screener-import

## Conventions
- server.js: CommonJS ('use strict'), no new prod deps, all errors via ApiError
- Tests: node:test + node:assert/strict, mock fetch with globalThis.fetch
- Python: stdlib + psycopg only, Decimal for price arithmetic, IST via zoneinfo
- Never log access tokens, API secrets, or the internal shared secret
```

### 15.2 Recommended Skills

| Skill | When to invoke |
|---|---|
| `superpowers:test-driven-development` | Before writing proxy handler and new API routes |
| `superpowers:verification-before-completion` | Before marking each phase done |
| `superpowers:systematic-debugging` | When Kite API errors, Supabase connection failures, or proxy 502s appear |
| `engineering:code-review` | Before merging each phase into main |
| `engineering:security-review` | After Phase 2 (proxy implementation) |
| `superpowers:writing-plans` | At the start of each phase |

### 15.3 Recommended Hooks

Add to `/Users/nirmal/DracoWorkspace/.claude/settings.json` (workspace-level, applies to all sessions in this workspace):

```json
{
  "hooks": {
    "Stop": [
      {
        "hooks": [
          {
            "type": "command",
            "command": "cd /Users/nirmal/DracoWorkspace/Draco && node --test test/ 2>&1 | tail -5",
            "timeout": 120,
            "async": true
          }
        ]
      }
    ]
  }
}
```

**Why `Stop` and not `PostToolUse` on `Edit|Write`:** `PostToolUse` fires after **every individual file edit**, which means a 5-step refactor runs the full 72-test suite 5 times (~30 s wasted). `Stop` fires **once per Claude turn**, after all edits in that turn are complete — giving a single test run per logical change. `async: true` lets Claude proceed while tests run in the background. The `timeout: 120` prevents the hook from hanging if the test runner stalls.

### 15.4 Installed Plugins Already Covering This Project

| Plugin/Skill | Coverage | Action |
|---|---|---|
| `security-review` | Will cover the proxy implementation | Invoke after Phase 2 |
| `engineering:architecture` | Used for ADR format | Already applied here |
| `code-review` | Per-phase review | Invoke before each merge |
| `superpowers:brainstorming` | Architecture decisions | Already applied |
| Context7 | Library docs (Next.js middleware, Playwright) | Invoke before writing middleware.ts and playwright.config.ts |
| `feature-dev:code-reviewer` | Implementation correctness | Invoke on proxy code |

No duplication with installed plugins identified. Playwright is not covered by any installed plugin — treat as a standard devDependency.

---

## 16. Risks, Blockers and Acceptance Criteria per Phase

| Phase | Key Risk | Blocker | Acceptance Criteria |
|---|---|---|---|
| 0 — Baseline | `git subtree` slow on large history | None | `npm test` passes; screener git history visible |
| 1 — basePath | `_next/static` path changes break assets | `DASHBOARD_DATABASE_URL` needed | Dashboard serves at `/screener`; direct access is 403 |
| 2 — Proxy | HMR WebSocket not proxied (dev-only) | `DRACO_INTERNAL_SECRET` consistent | `npm test` passes; `./dev.sh` → screener visible at `:5180/screener` |
| 3 — Python tests | COPY protocol hard to mock | None | All Python tests pass offline |
| 4 — Playwright | Flakiness on Next.js cold start | Supabase must have ≥1 scan run | All e2e tests pass |
| 5 — Navigation | None | None | Round-trip navigation works; no re-auth required |
| 6 — GH Actions | Duplicate scan runs during cutover | Explicit approval required | One week of clean automated scans from Draco repo |

---

## 17. Assumptions and Contradictions Resolved

| Original assumption | Resolution |
|---|---|
| "Screener URL kept private = security" | Replaced by shared-secret header authentication |
| "kite_login.py is missing" | File exists on disk (added in `aa1a088`); renamed to `screener/login.py` via `git mv` |
| "No new npm dependencies" | Clarified: zero new **production** dependencies; `@playwright/test` is a devDependency |
| "week interval not in server.js is a bug" | Not a bug — frontend translates to `day` and aggregates client-side |
| "Remove Next.js Basic Auth middleware" | Replaced with shared-secret middleware; not simply removed |
| "DASHBOARD_PASSWORD removed" | Correct — Draco's gate handles the perimeter; Next.js middleware validates internal secret instead |
| "Supabase credentials in server.js" | Not needed — Supabase is only accessed by Next.js (dashboard) and Python scripts, never by Draco's Node server |
