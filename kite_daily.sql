CREATE SCHEMA IF NOT EXISTS kite_daily;
REVOKE ALL ON SCHEMA kite_daily FROM PUBLIC;

CREATE TABLE IF NOT EXISTS kite_daily.candles (
    session date NOT NULL,
    instrument_type text NOT NULL CHECK (instrument_type IN ('STOCK', 'INDEX')),
    instrument_id text NOT NULL,
    symbol text NOT NULL,
    high numeric NOT NULL,
    low numeric NOT NULL CHECK (low > 0),
    close numeric NOT NULL CHECK (close > 0),
    CHECK (high >= low),
    PRIMARY KEY (instrument_type, instrument_id, session)
);

CREATE INDEX IF NOT EXISTS candles_session_idx ON kite_daily.candles (session);

CREATE TABLE IF NOT EXISTS kite_daily.fno_membership (
    session date NOT NULL,
    instrument_type text NOT NULL CHECK (instrument_type IN ('STOCK', 'INDEX')),
    symbol text NOT NULL,
    instrument_id text NOT NULL,
    PRIMARY KEY (session, instrument_type, symbol)
);

CREATE INDEX IF NOT EXISTS fno_membership_symbol_session_idx
    ON kite_daily.fno_membership (symbol, session DESC) INCLUDE (instrument_id);

CREATE OR REPLACE VIEW kite_daily.fresh_crossovers AS
WITH rolling AS (
    SELECT session, instrument_type, instrument_id, symbol, close,
           COUNT(*) OVER w AS bar_count,
           (MAX(high) OVER w + 3 * MIN(low) OVER w) / 4 AS fib
    FROM kite_daily.candles
    WINDOW w AS (
        PARTITION BY instrument_type, instrument_id ORDER BY session
        ROWS BETWEEN 199 PRECEDING AND CURRENT ROW
    )
), comparisons AS (
    SELECT *,
           LAG(close) OVER w AS previous_close,
           LAG(fib) OVER w AS previous_fib,
           LAG(bar_count) OVER w AS previous_bar_count
    FROM rolling
    WINDOW w AS (PARTITION BY instrument_type, instrument_id ORDER BY session)
)
SELECT c.session, c.instrument_type, c.symbol, c.previous_close, c.previous_fib,
       c.close, c.fib, 100 * (c.close - c.fib) / c.fib AS distance_above_pct
FROM comparisons AS c
JOIN kite_daily.fno_membership AS f
  ON f.session = c.session AND f.instrument_type = c.instrument_type AND f.symbol = c.symbol AND f.instrument_id = c.instrument_id
WHERE c.bar_count = 200 AND c.previous_bar_count = 200
  AND c.previous_close - c.previous_fib <= 0.000000001
  AND c.close - c.fib > 0.000000001;

CREATE TABLE IF NOT EXISTS kite_daily.scan_runs (
    session date PRIMARY KEY,
    status text NOT NULL CHECK (status IN ('success', 'failed')),
    completed_at timestamptz NOT NULL DEFAULT now(),
    match_count integer,
    detail text
);

CREATE TABLE IF NOT EXISTS kite_daily.signals (
    session date NOT NULL,
    instrument_type text NOT NULL,
    symbol text NOT NULL,
    previous_close numeric NOT NULL,
    previous_fib numeric NOT NULL,
    close numeric NOT NULL,
    fib numeric NOT NULL,
    distance_above_pct numeric NOT NULL,
    PRIMARY KEY (session, instrument_type, symbol)
);

CREATE TABLE IF NOT EXISTS kite_daily.universe_snapshots (
    session date PRIMARY KEY,
    captured_at timestamptz NOT NULL DEFAULT now(),
    member_count integer NOT NULL CHECK (member_count > 0)
);
