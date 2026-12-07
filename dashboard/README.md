# Swing Trading Screener dashboard

Run the following once as database owner after both screener schemas exist. Set the role password privately using psql's interactive password prompt.

```sql
CREATE ROLE swing_reader LOGIN;
ALTER ROLE swing_reader SET default_transaction_read_only = on;
GRANT USAGE ON SCHEMA kite_daily,kite_weekly TO swing_reader;
GRANT SELECT ON kite_daily.signals,kite_daily.scan_runs,kite_daily.universe_snapshots,kite_daily.fno_membership,kite_weekly.signals,kite_weekly.scan_runs TO swing_reader;
\password swing_reader
```

Use Node 22 or newer. Copy .env.example to .env.local, replace the placeholders and configure the Supabase CA if required by your TLS trust store. Run npm install and npm run dev in dashboard. Sign in through the browser password prompt using nirmal and DASHBOARD_PASSWORD. For hosting, set dashboard as the app root, supply both server environment variables and require HTTPS. Use npm run build and npm start. All displayed dates come from saved runs. Historical comparison jobs only write to Actions logs.
