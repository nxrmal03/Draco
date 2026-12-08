# DRACO

A dark, charting‑platform‑style dashboard for weighted stock and commodity baskets (F&O liquidity basket, Futuristic theme basket, MCX commodity basket), built on **Zerodha Kite Connect** data. Zero npm dependencies (Node ≥ 18). The chart library (lightweight‑charts 4.1.3) loads from unpkg.

## Local setup (full stack)

DRACO runs as two services behind one URL and one password.

| Service | Port | Command |
|---|---|---|
| DRACO (Node server) | 5180 | `source .env && PORT=5180 node server.js` |
| Screener (Next.js dashboard) | 3000 | `cd dashboard && npm run dev` |

**Environment files:**

`Draco/.env`:
```
SCREENER_UPSTREAM=http://127.0.0.1:3000
DRACO_INTERNAL_SECRET=<random-secret>
APP_PASSWORD=<your-local-password>
KITE_API_KEY=<from-developers.kite.trade>
KITE_API_SECRET=<from-developers.kite.trade>
```

`Draco/dashboard/.env.local`:
```
DRACO_INTERNAL_SECRET=<same-secret-as-above>
DASHBOARD_DATABASE_URL=postgresql://postgres.<ref>:<password>@<host>:5432/postgres
```

The `DASHBOARD_DATABASE_URL` is a Supabase PostgreSQL connection string — get it from **Supabase Dashboard → Settings → Database → URI**.

Once both servers are running, open <http://127.0.0.1:5180>, enter your `APP_PASSWORD`, and both modules are accessible under one authenticated session:
- Trading dashboard: `http://127.0.0.1:5180`
- Daily screener: `http://127.0.0.1:5180/screener?view=Daily`
- Weekly screener: `http://127.0.0.1:5180/screener?view=Weekly`

**Run automated tests:**
```bash
node --test test/          # 131 Node.js tests (includes 7 token-security tests)
python3 -m pytest test/screener/ -q   # 80 Python tests (includes 14 token-loading tests)
npx playwright test        # 77 E2E tests (starts both servers automatically)
```

The Playwright suite uses fixture data (no live credentials required). It starts DRACO on port **5181** and Next.js on port **3001** — the normal dev ports (5180 / 3000) are never touched. Set `DRACO_TEST_FIXTURE=1` only via Playwright's webServer config — never in production.

## Configure credentials

1. Create an app at <https://developers.kite.trade/apps>. Set its **Redirect URL** to `http://127.0.0.1:5180/auth/callback`.
2. Historical candles need the **historical data add‑on** on your Kite Connect plan. Without it you'll see a "Permission denied" banner.
3. `cp .env.example .env` and fill in `KITE_API_KEY` and `KITE_API_SECRET`. `.env` is git‑ignored. You can also set these as environment variables, or pull them from a secrets manager.
4. Start the server, open <http://127.0.0.1:5180>, and click **Connect Zerodha**.

```bash
npm start
```

### Security model
- The API key, API secret and access token stay on the server. The browser only gets chart data.
- Login uses Kite's official flow: `kite.zerodha.com/connect/login` → `request_token` → `POST /session/token` with a SHA‑256 checksum. A random `state` (passed through `redirect_params`) guards the callback against CSRF.
- After a successful OAuth login, the access token is written to `~/.draco/kite_token` (directory 0o700, file 0o600, atomic rename, symlink-safe). The Python screeners can read this file so a single login session is shared — no separate token for cron jobs. The `DRACO_TOKEN_DIR` env var overrides the directory (used by the test suite to write to an isolated temp dir; never set in production).
- Restarting the server or pressing Disconnect clears both the in-memory session and the token file. Kite tokens expire every day around 06:00 IST.
- The server binds to `127.0.0.1` by default. Anywhere else it must sit behind HTTPS and the password gate (below), because whoever can reach it can use your Kite session.
- **Password gate**: when `APP_PASSWORD` is set, every `/api`, `/auth` and `/gate` request needs a signed, HttpOnly, SameSite=Lax cookie (30 days) that `POST /gate/login` sets after a constant‑time password check. 10 wrong passwords from one IP lock that IP out for 15 minutes. Changing `APP_PASSWORD` signs every browser out. **Lock** in the top bar clears the cookie. The page shell (HTML/JS/CSS) is public; it holds no data or secrets.

## Deploy to Vercel

The same handler runs as one Vercel function (`api/index.js`). Static files in `public/` come from Vercel's CDN. `vercel.json` uses explicit `builds` + `routes` (so Vercel's framework auto‑detection is off; it otherwise mistook `public/app.js` for a server) and routes `/api`, `/auth` and `/gate` to the function. Serverless instances don't share memory, so the Kite session, the login `state`, the F&O universe and the login‑attempt counters live in **Upstash Redis**, called over its REST API (still zero npm dependencies). On Vercel the server refuses to run without both a Redis store and `APP_PASSWORD`.

1. Push this repo to GitHub, then in Vercel: **Add New → Project → import the repo**. Framework preset: **Other**. No build command.
2. In the project: **Storage → Upstash for Redis → create (free plan, region Mumbai / ap-south-1) and connect** to the project. The function runs in Mumbai (`bom1`, near Kite's servers), so keep Redis there too. That adds `KV_REST_API_URL` / `KV_REST_API_TOKEN` (or set `UPSTASH_REDIS_REST_URL` / `UPSTASH_REDIS_REST_TOKEN` yourself).
3. **Settings → Environment Variables**: add `KITE_API_KEY`, `KITE_API_SECRET` and `APP_PASSWORD` (a long passphrase). Enter them yourself; never commit them.
4. Redeploy. Open `https://<project>.vercel.app`, unlock with the password, then **Connect Zerodha**.
5. On <https://developers.kite.trade/apps>, set the app's **Redirect URL** to `https://<project>.vercel.app/auth/callback`. A Kite app has one redirect URL, so while it points at Vercel, local login at `127.0.0.1:5180` won't work (switch it back to use the local server).

Notes:
- Function time limit: with Fluid Compute (on by default for new projects; **Settings → Functions**) Hobby functions get 300 s. A 1‑year F&O basket load is ~100 history requests at Kite's 3/s, so ~35 s. Without Fluid Compute the Hobby default is 10 s and long loads time out.
- The F&O universe build (~70 s) runs in 25 s slices: each `/api/universe` poll from the page runs one slice and saves progress to Redis, so it never needs one long request.
- Kite Connect is for your own use. Keep the deployment password‑protected and don't share the data.

## Kite endpoints & limits used
| Endpoint | Use | Limit honoured |
|---|---|---|
| `GET /instruments/NSE` | map symbols → instrument tokens (cached daily) | 1 req/s |
| `GET /instruments/historical/{token}/{interval}` | OHLCV candles | 3 req/s; per‑request ranges of 60/100/200/400/2000 days for minute/5m/15m/60m/day (ranges are chunked) |
| `GET /quote/ohlc` | LTP + previous close (every 30 s) | 1 req/s |

Error states: not configured, disconnected, session expired (`TokenException`), permission (`PermissionException`), rate limit (HTTP 429), data unavailable per stock, and generic API errors. The app never makes up a price. When data is missing, it shows an empty or explanatory state.

## Calculations
See `public/calc.js` (tested in `test/calc.test.js`, run with `npm test`) and the in‑app Methodology panel:
- Rebase: `close / close_on_start × 100`.
- Basket: `w_i = nifty_w_i / Σ selected`. The basket return is `Σ w_i r_i`, chain‑linked from 100.
- Contribution view: raw Nifty weights (Σ = 28.12%). This is a partial estimate of these stocks' contribution to Nifty's return.
- Alignment: the basket uses only timestamps where every selected stock has a candle. Skipped timestamps are counted in the footer, never filled with a zero return.

Weights are a frozen **16 Nov 2026 snapshot**. You can edit them in the UI; edits are saved in localStorage. Not investment advice.

## NIFTY 50 benchmark
The actual **NIFTY 50 index** (Kite `INDICES` segment, never NIFTYBEES) is fetched with the same interval and range as the stocks. It is rebased to 100 at the basket's start candle, the same method as the basket. The line view shows **one combined basket line** (the selected stocks, weight‑normalized) against a red NIFTY 50 line. The comparison panel shows rebased values and prices (at the cursor or the latest candle), period returns, out/under‑performance in pp, Pearson correlation of returns, directional agreement, a divergence pane (basket − NIFTY, green/red, ± threshold) and a trailing rolling correlation (default 20 candles). Everything is computed over the full loaded period, so zooming or panning doesn't change any value.

## Relative-strength rotation (basket vs NIFTY 50)
The engine is `public/rotation.js` (tested in `test/rotation.test.js`) and the panel is `public/rotation-ui.js`. The strategy holds the Top‑3 basket while the basket ÷ NIFTY ratio is above its SMA (with an optional hysteresis band), and otherwise holds NIFTY 50 or cash.
- **Timing:** the signal is taken at a close and executed at the next close, so there is no look‑ahead.
- **Costs:** a cost % per side is charged on every switch.
- **Comparison:** results are shown against buy & hold basket and buy & hold NIFTY (total return, CAGR, max drawdown, volatility, Sharpe, switches, time in basket). An optional in‑sample / out‑of‑sample split is available. Simulation only.

## Strategy backtest: Donchian Fib 0.786 – Bullish Crossover
Simulation only. It never sends orders to Zerodha. Open **⚑ Strategy**, tick *Enable strategy*, and pick an instrument. To test the full history, load a long range (e.g. **Max**).

- **Engine:** `public/strategy.js`. It is pure and tested in `test/strategy.test.js`, and reuses `Calc.donchianSeries` / `Calc.fibLevels`.
- **Entry:** `prev_close <= prev_fib && close > fib`, using closed candles only. The entry price is the signal close plus slippage. Only one position at a time, long only.
- **Stop-loss:** signal-candle low (default), Donchian lower band, fixed %, or ATR (Wilder). The stop is frozen at entry, and trades with zero or negative risk are skipped. Target = entry + R:R × risk.
- **Exits:** checked from the candle after entry. If the open gaps through the stop or target, the fill is at the open. If one candle touches both, the stop is assumed to fill first.
- **Sizing and costs:** quantity = ⌊equity × risk% / risk⌋, capped by cash. Brokerage and slippage are charged on both entry and exit. A position still open at the end of the window is marked to market and not counted as a trade.
- **Trend filter (optional):** *Donchian basis rising* (basis now > basis N candles ago) or *close above EMA(N)*. It is evaluated at the signal candle using past data only, and blocked crossovers are counted.
- **Volume confirmation (optional):** a crossover is taken only if relative volume (RVOL) at the signal candle is at least the multiplier (default 20 candles, 1.5×). RVOL is candle volume ÷ the average of the previous N candles. The basket uses the weight-averaged RVOL of its stocks, because raw volumes of different stocks can't be added. Blocked crossovers are counted. The chart's basket volume bars show turnover (Σ close × volume); bright bars are volume confirmed.
- **In-sample / out-of-sample:** set a split date (or click **70 / 30**). The two segments run independently from the same capital, and the dashboard compares them side by side. Tune on in-sample only, then judge on out-of-sample.
- **Not implemented:** trailing stop-loss and live order execution.

## RSI

The pane under the chart shows Wilder RSI (default 14, editable in the legend) for the basket, or for the selected stock in candle view. It matches TradingView's ta.rsi: average gain and loss start as the simple mean of the first N changes, then use Wilder smoothing. Lines at 70 and 30 mark overbought and oversold. The pane shares the chart's time axis and crosshair.

## RSI Momentum Breakout strategy

Pick it in **⚑ Strategy → Strategy**. The Donchian Fib strategy is unchanged and still selectable.

- **Signals** come from closed candles only. Long when RSI crosses above 70 (`prev ≤ 70 and now > 70`); short when it crosses below 30 (`prev ≥ 30 and now < 30`). Every entry needs a fresh crossover.
- **Entry** is at the signal close, or at the next candle's open (optional mode).
- **Stop and target:**
  - Stop is the signal candle's low (long) or high (short), an ATR multiple, or a fixed %.
  - Target = entry ± R:R × risk (default 1:2).
  - Stop and target stay fixed after entry.
  - Trades with zero or negative risk are skipped, including next-open fills that gap past the stop.
- **Positions:** one at a time. Signals that arrive while a position is open are counted as ignored.
- **Exits:**
  - Exits start on the candle after entry. Next-open entries can also exit on the entry candle.
  - If one candle touches both stop and target, the stop counts first. Gaps fill at the open.
  - Slippage and brokerage are charged on both sides, and shorts are fully cash-covered.
- **Settings:** RSI period, long and short levels, R:R, direction (long only, short only or both), stop method, execution mode, capital, risk per trade, costs, date range, in-sample/out-of-sample split, and signal source (Top-3 combined, a single stock, or NIFTY 50).
- **Results:**
  - Long and short trade counts and win rates, net P&L, average holding period, the usual metrics, equity and drawdown curves, monthly and yearly returns, trade history and CSV export.
  - A comparison table runs both strategies on the same data.
- **Synthetic series:** results for the Top-3 combined series and NIFTY 50 are labelled as synthetic signal performance, because neither is directly tradable. RSI and % moves don't change with rebasing (a constant factor), and z-scores are not used.

## Heikin Ashi candles

The chart-type buttons are **Line | Candles | Heikin Ashi**. Heikin Ashi uses HA close = (O+H+L+C)/4 and HA open = the average of the previous HA open and close (the first is (O+C)/2). HA high and low are the real high and low, extended to include the HA body. It changes only how candles are drawn (basket candles or the selected stock / commodity). Donchian, Fibonacci, EMA, RSI, both strategies, position drawings and the expected-move band keep using the real OHLC, because HA prices are averages and cannot be traded.

## Position drawing tool

Use **▲ Long** / **▼ Short** in the toolbar, then click the chart to place an entry. It starts with a 3% stop and a 2R target, 20 candles wide. Drag the target, stop or entry line to change it, drag the right end of the entry line to change the width, and drag inside the box to move it. Press Delete to remove the selected drawing and Esc to cancel. The label shows R:R and what happened on the loaded candles (target hit, stopped, or open with P&L). If one candle touches both levels, it counts as stopped. Drawings are saved in the browser per instrument and stored relative to the anchor candle's close, so they survive rebasing. This is only a drawing; no orders are placed.

## Crude oil / natural gas: expected move, US hours, EIA

In the commodity basket, the **Crude oil** and **Natural gas** buttons open that future's candles with three extra layers (legend: **Exp. move**, lookback, σ multiplier, and **US hrs · EIA** on intraday):

- **Expected-move band**: each candle's band is the previous session close ± k × σ, where σ is the sample standard deviation of the last N session returns (default 20 sessions, k = 1). σ uses only sessions before that candle. Intraday candles are grouped into IST calendar-day sessions. Daily data are back-adjusted (below), so contract switches are not counted as moves. The readout shows today's band (while the session is open) or the next session's band in ₹ at ±1σ and ±2σ. It also shows how often past sessions stayed inside ±1σ and ±2σ. On 2011–2026 natural gas data, about 68% of sessions closed inside ±1σ and 93% inside ±2σ.
- **Back-adjusted daily history**: Kite's continuous daily series jumps when it switches to the next contract. Every commodity series, crude oil and natural gas included, is ratio back-adjusted when loaded. Kite switches on the expiry day or the next day, so at each expiry the code picks whichever of those two candles has the bigger overnight gap. Every earlier candle (OHLC) is multiplied by open ÷ previous close. The latest prices are then the current contract's, % moves are unchanged apart from the removed gaps, and Donchian, EMA, RSI and the strategy backtest see the real move. Expiry rules: natural gas = 4 business days before the 1st of the next month; crude oil = 1 business day before the NYMEX WTI last trading day (3 business days before the 25th, or 4 if the 25th is not a business day). This matches Kite's CRUDEOIL26DECFUT (2026-12-18) and the April 2020 contract (2020-04-20). Holidays other than Christmas are ignored. Both futures are usually in contango, so the adjusted history starts much higher than the raw prices: natural gas ≈ −98% since 2011 when rolled, against +79% on the raw series. That is what a rolled long futures position actually earned. The commodity basket uses the adjusted series for every member: gold and silver on the 5th of their contract months (gold Feb/Apr/Jun/Aug/Oct/Dec, silver Mar/May/Jul/Sep/Dec), and zinc, aluminium and copper on the last business day of the month (copper Feb/Apr/Jun/Aug/Nov until mid-2019). Each rule matches Kite's current contract expiries and the roll gaps in the 2010–2026 daily data. If the latest candle is an expiry day, the roll is applied once the next candle arrives. Because the basket now earns what rolled futures earned, its long history is lower than on raw prices: about 300 instead of 505 since Nov 2010. The last year moved the other way, +19.5% instead of +16.3%.
- **US hours** (intraday): 7:30–11:30 AM US Eastern is shaded. That is 5–9 PM IST during US daylight saving and 6–10 PM IST otherwise. This window covers US data releases, the NYMEX open and the EIA report. On natural gas 60-minute candles (Aug–Dec 2026), hourly moves here were about 2× the Indian morning hours.
- **EIA** (intraday): a dashed line marks the weekly EIA report candle. For natural gas this is the storage report, Thursday 10:30 AM ET (Wednesday 12:00 PM ET in Thanksgiving week). For crude oil it is the petroleum status report, Wednesday 10:30 AM ET. Other holiday shifts are not modelled, so check EIA's release schedule in holiday weeks.

This is a volatility view, not a direction signal. Walk-forward tests on 2011–2026 natural gas daily data found no repeatable up/down edge. Volatility clustering did repeat: high-σ periods were followed by bigger moves. Option prices (IV) already reflect this, so the band alone is not an edge.
