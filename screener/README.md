# Kite F&O swing screener

Two GitHub Actions workflows use Zerodha Kite for candle data and the F&O
universe. Both detect a fresh close above the 0.5 Fibonacci level between
the lower Donchian band and basis. Each candle is compared with its own
rolling 200-bar level.

| Workflow | Schedule (IST) | Supabase schema |
| --- | --- | --- |
| Kite F&O daily screener | Weekdays at 6:17 PM and 8:17 PM | `kite_daily` |
| Kite F&O weekly screener | Mondays at 6:23 PM | `kite_weekly` |

## Database

Use one Supabase PostgreSQL database. The daily schema retains rolling
candle history and stores signals, run status, and dated F&O membership.
The weekly schema stores its own signals and run status and reads the
shared membership from the daily schema. Weekly candles are built from
Kite daily history in memory for each scan.

```sql
SELECT * FROM kite_daily.scan_runs ORDER BY session DESC LIMIT 5;
SELECT * FROM kite_daily.signals ORDER BY session DESC, distance_above_pct DESC LIMIT 20;
SELECT * FROM kite_weekly.scan_runs ORDER BY week_start DESC LIMIT 5;
SELECT * FROM kite_weekly.signals ORDER BY week_start DESC, symbol LIMIT 20;
```

## Configuration and manual runs

- GitHub Actions secrets are `KITE_API_KEY`, `KITE_ACCESS_TOKEN`, and
  `SUPABASE_DB_PASSWORD`. Repository variables are `SUPABASE_DB_HOST` and
  `SUPABASE_DB_USER` from the Supabase session pooler.
- Refresh the access token with `python3 kite_copy_token.py`. The Kite app
  redirect URL is `http://127.0.0.1:8000/kite/callback`. Paste the copied
  token into `KITE_ACCESS_TOKEN` before scanning.
- For a daily run, leave `session` blank to scan today after 4 PM IST, or
  supply a date with a captured membership snapshot.
- For a weekly run, leave `week_start` blank to scan the previous completed
  Monday–Sunday week, or supply the Monday explicitly. The scan needs the
  daily F&O membership snapshot from that week's last Kite trading session.
- Either workflow accepts `compare_universe` for a historical comparison
  using the specified snapshot. Comparison results appear in the logs.
  This mode does not write to Supabase.
