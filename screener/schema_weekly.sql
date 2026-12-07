CREATE SCHEMA IF NOT EXISTS kite_weekly;
REVOKE ALL ON SCHEMA kite_weekly FROM PUBLIC;

CREATE TABLE IF NOT EXISTS kite_weekly.scan_runs (
    week_start date PRIMARY KEY,
    last_session date NOT NULL,
    snapshot_date date NOT NULL,
    eligible_count integer NOT NULL,
    match_count integer NOT NULL,
    missing_history text[] NOT NULL,
    unmapped_count integer NOT NULL,
    completed_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS kite_weekly.signals (
    week_start date REFERENCES kite_weekly.scan_runs(week_start),
    instrument_type text NOT NULL,
    symbol text NOT NULL,
    instrument_id bigint NOT NULL,
    previous_close numeric NOT NULL,
    previous_fib numeric NOT NULL,
    close numeric NOT NULL,
    fib numeric NOT NULL,
    PRIMARY KEY (week_start, instrument_type, instrument_id)
);
