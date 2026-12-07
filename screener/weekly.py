"""Weekly F&O Donchian screener using Kite historical daily candles."""
import argparse
from datetime import date, datetime, timedelta
from decimal import Decimal
import os

from daily import IST, Kite, crossover, _read_token_file


def monday(day):
    return day - timedelta(days=day.weekday())


def weekly_bars(bars):
    weeks = {}
    for day, values in sorted(bars):
        high, low, close = map(Decimal, values)
        week = monday(day)
        previous_high, previous_low, _ = weeks.get(week, (high, low, close))
        weeks[week] = max(high, previous_high), min(low, previous_low), close
    return list(weeks.items())


def scan(db, kite, week_start, comparison):
    end = week_start + timedelta(days=6)
    start = week_start - timedelta(weeks=220)
    # The index token comes from the recorded Kite instrument mapping.
    reference = db.execute("""
        SELECT instrument_id FROM kite_daily.fno_membership
        WHERE symbol='NIFTY' ORDER BY session DESC LIMIT 1
    """).fetchone()
    if reference is None:
        raise ValueError("Capture a Kite daily F&O snapshot before running the weekly scan.")
    nifty = kite.daily(reference[0], start, end)
    calendar_weeks = [week for week, _ in weekly_bars(nifty)]
    if not calendar_weeks or calendar_weeks[-1] != week_start:
        raise ValueError(f"Kite returned no NIFTY candles for week starting {week_start}.")
    if len(calendar_weeks) < 201:
        raise ValueError("Kite returned fewer than 201 completed NIFTY trading weeks.")
    last_session = nifty[-1][0]
    snapshot_date = comparison or last_session
    snapshot = db.execute("""
        SELECT member_count FROM kite_daily.universe_snapshots WHERE session=%s
    """, (snapshot_date,)).fetchone()
    if snapshot is None:
        raise ValueError(f"No Kite F&O membership snapshot for {snapshot_date}.")
    members = db.execute("""
        SELECT instrument_type,symbol,instrument_id
        FROM kite_daily.fno_membership WHERE session=%s ORDER BY symbol
    """, (snapshot_date,)).fetchall()
    if not members:
        raise ValueError(f"Kite F&O membership snapshot for {snapshot_date} has no mapped instruments.")
    expected = {day for day, _ in nifty if day >= calendar_weeks[-201]}
    print(f"Kite weekly: week starting {week_start}; last session {last_session}; "
          f"F&O snapshot {snapshot_date}; {snapshot[0] - len(members)} unmapped.", flush=True)

    matches, missing = [], []
    for offset, (kind, symbol, token) in enumerate(members, 1):
        daily = nifty if token == reference[0] else kite.daily(token, min(expected), last_session)
        bars = [(day, values) for day, values in daily if day in expected]
        if len(bars) != len(expected):
            missing.append(symbol)
        else:
            previous_close, previous_fib, close, fib, crossed = crossover(weekly_bars(bars))
            if crossed:
                matches.append((kind, symbol, token, previous_close, previous_fib, close, fib))
        if offset % 50 == 0:
            print(f"Kite weekly candles checked: {offset}/{len(members)}", flush=True)

    eligible = len(members) - len(missing)
    if not eligible:
        raise ValueError("No mapped instruments had complete weekly history.")
    if not comparison:
        db.execute("""
            INSERT INTO kite_weekly.scan_runs
                (week_start,last_session,snapshot_date,eligible_count,match_count,missing_history,unmapped_count)
            VALUES (%s,%s,%s,%s,%s,%s,%s)
            ON CONFLICT (week_start) DO UPDATE SET last_session=excluded.last_session,
                snapshot_date=excluded.snapshot_date, eligible_count=excluded.eligible_count,
                match_count=excluded.match_count, missing_history=excluded.missing_history,
                unmapped_count=excluded.unmapped_count, completed_at=now()
        """, (week_start, last_session, snapshot_date, eligible, len(matches), missing, snapshot[0] - len(members)))
        db.execute("DELETE FROM kite_weekly.signals WHERE week_start=%s", (week_start,))
        with db.cursor() as cur, cur.copy("COPY kite_weekly.signals FROM STDIN") as copy:
            for match in matches:
                copy.write_row((week_start, *match))
        db.commit()
    print(f"Kite weekly: {len(matches)} fresh crossovers; {eligible}/{len(members)} eligible; "
          f"incomplete history: {', '.join(missing) or 'none'}.")
    for kind, symbol, _, previous_close, previous_fib, close, fib in matches:
        print(f"Weekly crossover: {symbol} ({kind}), previous close={previous_close}, "
              f"previous Fib={previous_fib}, close={close}, Fib 0.5={fib}")


def main():
    from pathlib import Path
    import psycopg

    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--week-start", type=date.fromisoformat)
    parser.add_argument("--compare-universe", type=date.fromisoformat,
                        help="Use this Kite snapshot for a read-only historical comparison.")
    args = parser.parse_args()
    current_week = monday(datetime.now(IST).date())
    week = args.week_start or current_week - timedelta(weeks=1)
    if week != monday(week) or week >= current_week:
        parser.error("--week-start must be the Monday of a completed week.")
    try:
        api_key = os.environ["KITE_API_KEY"]
        token = os.environ.get("KITE_ACCESS_TOKEN") or _read_token_file(api_key)
        if not token:
            parser.exit(1, "Set KITE_ACCESS_TOKEN, or log in via DRACO to write the token file.\n")
        kite = Kite(os.environ["KITE_API_KEY"], token)
        with psycopg.connect(host=os.environ["SUPABASE_DB_HOST"], user=os.environ["SUPABASE_DB_USER"],
                             password=os.environ["SUPABASE_DB_PASSWORD"], dbname="postgres",
                             port=5432, sslmode="require", connect_timeout=15) as db:
            if args.compare_universe:
                db.execute("SET TRANSACTION READ ONLY")
            else:
                db.execute(Path(__file__).with_name("schema_weekly.sql").read_text())
                db.commit()
            scan(db, kite, week, args.compare_universe)
    except KeyError as error:
        parser.exit(1, f"Missing required setting {error}.\n")
    except psycopg.OperationalError:
        parser.exit(1, "Supabase connection failed. Check its GitHub Actions settings.\n")
    except (ValueError, RuntimeError, OSError) as error:
        parser.exit(1, f"Kite weekly scan stopped: {error}\n")


if __name__ == "__main__":
    main()
