"""Daily F&O Donchian screener using only Kite instruments and historical candles."""
from __future__ import annotations

import argparse
import csv
from datetime import date, datetime, timedelta
from decimal import Decimal
import gzip
import io
import json
import os
from pathlib import Path
import re
import time
from typing import Optional
from urllib.error import HTTPError, URLError
from urllib.parse import urlencode
from urllib.request import Request, urlopen
from zoneinfo import ZoneInfo

BASE = "https://api.kite.trade"
IST = ZoneInfo("Asia/Kolkata")

# NSE exchange holidays (market closed). Update annually from NSE circular.
# Source: https://www.nseindia.com/products-services/equity-market-holidays
_NSE_HOLIDAYS: frozenset[date] = frozenset({
    # 2025
    date(2025, 1, 26),   # Republic Day
    date(2025, 2, 26),   # Mahashivratri
    date(2025, 3, 14),   # Holi
    date(2025, 3, 31),   # Id-ul-Fitr
    date(2025, 4, 10),   # Shri Mahavir Jayanti
    date(2025, 4, 14),   # Dr. B.R. Ambedkar Jayanti
    date(2025, 4, 18),   # Good Friday
    date(2025, 5, 1),    # Maharashtra Day
    date(2025, 8, 15),   # Independence Day
    date(2025, 8, 27),   # Ganesh Chaturthi
    date(2025, 10, 2),   # Gandhi Jayanti / Dussehra
    date(2025, 10, 20),  # Diwali – Laxmi Puja (Muhurat trading day; full-day closure)
    date(2025, 10, 21),  # Diwali – Balipratipada
    date(2025, 11, 5),   # Prakash Gurpurab (Gurunanak Jayanti)
    date(2025, 12, 25),  # Christmas
    # 2026
    date(2026, 1, 26),   # Republic Day
    date(2026, 3, 3),    # Mahashivratri
    date(2026, 3, 20),   # Holi
    date(2026, 4, 2),    # Shri Ram Navami
    date(2026, 4, 3),    # Good Friday
    date(2026, 4, 14),   # Dr. B.R. Ambedkar Jayanti
    date(2026, 5, 1),    # Maharashtra Day
    date(2026, 8, 15),   # Independence Day
    date(2026, 10, 2),   # Gandhi Jayanti
    date(2026, 11, 9),   # Gurunanak Jayanti
    date(2026, 12, 25),  # Christmas
})


_NSE_HOLIDAY_MAX_YEAR: int = max(d.year for d in _NSE_HOLIDAYS)


def is_nse_trading_day(d: date) -> bool:
    """Return True only if d is a weekday that is not a known NSE exchange holiday.

    Returns True for years beyond _NSE_HOLIDAY_MAX_YEAR — the caller is responsible
    for handling this case (see the year-range check in main()).
    """
    return d.weekday() < 5 and d not in _NSE_HOLIDAYS


INDEX_NAMES = {
    "NIFTY": "NIFTY 50",
    "BANKNIFTY": "NIFTY BANK",
    "FINNIFTY": "NIFTY FIN SERVICE",
    "MIDCPNIFTY": "NIFTY MID SELECT",
    "NIFTYNXT50": "NIFTY NEXT 50",
    "NIFTYFPI": "NIFTY INDIA FPI 150",
}
FUTURE_SUFFIX = re.compile(r"\d{2}[A-Z]{3}FUT$")
HISTORY_DAYS = 370
def _token_file():
    """Return Path to the token file; DRACO_TOKEN_DIR overrides ~/.draco."""
    base = os.environ.get("DRACO_TOKEN_DIR")
    return Path(base) / "kite_token" if base else Path.home() / ".draco" / "kite_token"


def _read_token_file(api_key: str = "") -> Optional[str]:
    """Return access_token from the token file if present, unexpired, and key-matched."""
    try:
        import stat as _stat
        from datetime import timezone
        p = _token_file()
        if hasattr(os, "stat"):
            lst = p.lstat()  # do not follow symlinks
            if _stat.S_ISLNK(lst.st_mode):
                return None  # symlink — refuse
            if not _stat.S_ISREG(lst.st_mode):
                return None  # must be a regular file
            if lst.st_uid != os.getuid():
                return None  # must be owned by the current user
            if lst.st_mode & 0o077:
                return None  # group/other bits set — refuse
        data = json.loads(p.read_text())
        expires_str = data["expires_at"].replace("Z", "+00:00")
        if datetime.fromisoformat(expires_str) <= datetime.now(timezone.utc):
            return None
        # If the file carries an API key fingerprint, verify it matches
        stored_hash = data.get("api_key_hash", "")
        if stored_hash and api_key:
            import hashlib
            expected = hashlib.sha256(api_key.encode()).hexdigest()[:16]
            if stored_hash != expected:
                return None
        return data["access_token"]
    except Exception:
        return None


class Kite:
    def __init__(self, key, token):
        self.headers = {"X-Kite-Version": "3", "Authorization": f"token {key}:{token}"}
        self.next_request = 0.0

    def get(self, path):
        for attempt in range(3):
            time.sleep(max(0, self.next_request - time.monotonic()))
            self.next_request = time.monotonic() + 0.5
            try:
                with urlopen(Request(BASE + path, headers=self.headers), timeout=25) as response:
                    raw = response.read()
                    return gzip.decompress(raw) if raw.startswith(b"\x1f\x8b") else raw
            except HTTPError as error:
                if error.code == 403:
                    raise RuntimeError("Kite rejected the access token. Refresh the Kite login.") from None
                if error.code not in (429, 500, 502, 503, 504) or attempt == 2:
                    raise RuntimeError(f"Kite HTTP {error.code} for {path.split('?')[0]}") from None
            except (URLError, TimeoutError):
                if attempt == 2:
                    raise
            time.sleep(2 ** attempt)

    def instruments(self, exchange):
        return csv.DictReader(io.StringIO(self.get(f"/instruments/{exchange}").decode("utf-8-sig")))

    def daily(self, token, start, end):
        params = urlencode({"from": f"{start} 09:15:00", "to": f"{end} 15:30:00"})
        body = json.loads(self.get(f"/instruments/historical/{token}/day?{params}"),
                          parse_float=Decimal)
        candles = body["data"]["candles"]
        observed = {}
        for timestamp, _, high, low, close, *_ in candles:
            day = datetime.fromisoformat(timestamp).astimezone(IST).date()
            if not start <= day <= end or day in observed or not 0 < low <= high or close <= 0:
                raise ValueError(f"Unexpected Kite candle for token {token} on {day}")
            observed[day] = high, low, close
        return sorted(observed.items())


def universe(nse, nfo, session):
    cash = {row["tradingsymbol"]: row["instrument_token"] for row in nse
            if row["instrument_type"] == "EQ" or row["segment"] == "INDICES"}
    underlyings = set()
    for row in nfo:
        if row["instrument_type"] != "FUT" or date.fromisoformat(row["expiry"]) < session:
            continue
        symbol = FUTURE_SUFFIX.sub("", row["tradingsymbol"])
        if symbol != row["tradingsymbol"]:
            underlyings.add(symbol)
    if not underlyings or "NIFTY" not in underlyings:
        raise ValueError("Kite NFO master did not return the expected equity futures universe")
    members, unmapped = [], []
    for symbol in sorted(underlyings):
        name = INDEX_NAMES.get(symbol, symbol)
        if name not in cash:
            unmapped.append(symbol)
        else:
            members.append(("INDEX" if symbol in INDEX_NAMES else "STOCK", symbol, cash[name]))
    return members, unmapped


def crossover(bars):
    def fib(window):
        return (max(row[0] for _, row in window) + 3 * min(row[1] for _, row in window)) / 4

    previous_close, close = bars[-2][1][2], bars[-1][1][2]
    previous_fib, current_fib = fib(bars[:-1]), fib(bars[1:])
    crossed = previous_close - previous_fib <= Decimal("0.000000001") and (
        close - current_fib > Decimal("0.000000001")
    )
    return previous_close, previous_fib, close, current_fib, crossed


def run(db, client, session, today, comparison_date=None):
    start = session - timedelta(days=HISTORY_DAYS)
    if session == today and comparison_date is None:
        members, unmapped = universe(client.instruments("NSE"), client.instruments("NFO"), session)
    else:
        snapshot_date = comparison_date or session
        snapshot = db.execute(
            "SELECT member_count FROM kite_daily.universe_snapshots WHERE session=%s", (snapshot_date,)
        ).fetchone()
        if snapshot is None:
            raise ValueError(f"No Kite universe snapshot for {snapshot_date}.")
        members = db.execute("""
            SELECT instrument_type,symbol,instrument_id
            FROM kite_daily.fno_membership WHERE session=%s ORDER BY symbol
        """, (snapshot_date,)).fetchall()
        unmapped = []
        if comparison_date:
            print(f"Kite comparison: candles through {session}; "
                  f"F&O membership snapshot {snapshot_date}; read-only.", flush=True)
            if snapshot[0] != len(members):
                print(f"Kite comparison: {snapshot[0] - len(members)} unmapped members "
                      "in the recorded snapshot.", flush=True)
    benchmark = dict((symbol, token) for _, symbol, token in members)
    if "NIFTY" not in benchmark:
        raise ValueError("NIFTY is unavailable in the Kite instrument mapping")
    nifty = client.daily(benchmark["NIFTY"], start, session)
    calendar = [day for day, _ in nifty]
    if not calendar or calendar[-1] != session:
        raise ValueError(
            f"{session}: Kite returned no completed daily candle for this session. "
            "NSE may be closed or Kite data is unavailable."
        )
    if len(calendar) < 201:
        raise ValueError("Kite did not return 201 NIFTY sessions in the requested range")
    expected = set(calendar[-201:])
    rows, eligible, missing_history, comparison_matches = [], [], [], []
    for offset, (kind, symbol, token) in enumerate(members, 1):
        bars = nifty if symbol == "NIFTY" else client.daily(token, start, session)
        if not expected.issubset(day for day, _ in bars):
            missing_history.append(symbol)
        else:
            eligible.append((session, kind, symbol, token))
            if comparison_date:
                window = [(day, tuple(Decimal(value) for value in values))
                          for day, values in bars if day in expected]
                prev, prev_fib, close, fib, crossed = crossover(window)
                if crossed:
                    comparison_matches.append((symbol, kind, close, fib))
                if symbol == "HINDALCO":
                    print(f"Kite comparison HINDALCO: previous close={prev}, previous Fib={prev_fib}, "
                          f"close={close}, Fib={fib}, crossed={crossed}", flush=True)
        # Use a common NSE session calendar for every lookback.
        rows.extend((day, kind, token, symbol, *values) for day, values in bars if day in expected)
        if offset % 50 == 0:
            print(f"Kite candles checked: {offset}/{len(members)}", flush=True)

    if comparison_date:
        print(f"Kite comparison {session}: {len(comparison_matches)} fresh crossovers; "
              f"{len(eligible)} eligible; incomplete history: {', '.join(missing_history) or 'none'}.")
        for symbol, kind, close, fib in comparison_matches:
            print(f"Kite crossover: {symbol} ({kind}), close={close}, Fib 0.5={fib}")
        return

    with db.cursor() as cur:
        cur.execute("CREATE TEMP TABLE kite_incoming (LIKE kite_daily.candles)")
        with cur.copy("COPY kite_incoming FROM STDIN") as copy:
            for row in rows:
                copy.write_row(row)
        cur.execute("""
            INSERT INTO kite_daily.candles SELECT * FROM kite_incoming
            ON CONFLICT (instrument_type,instrument_id,session) DO UPDATE
            SET symbol=excluded.symbol,high=excluded.high,low=excluded.low,close=excluded.close
        """)
        if session == today:
            cur.execute("DELETE FROM kite_daily.fno_membership WHERE session=%s", (session,))
            with cur.copy("COPY kite_daily.fno_membership FROM STDIN") as copy:
                for kind, symbol, token in members:
                    copy.write_row((session, kind, symbol, token))
            cur.execute("""
                INSERT INTO kite_daily.universe_snapshots(session,member_count) VALUES (%s,%s)
                ON CONFLICT (session) DO UPDATE SET captured_at=now(), member_count=excluded.member_count
            """, (session, len(members) + len(unmapped)))
        cur.execute("CREATE TEMP TABLE kite_eligible (LIKE kite_daily.fno_membership)")
        with cur.copy("COPY kite_eligible FROM STDIN") as copy:
            for member in eligible:
                copy.write_row(member)
        cur.execute("DELETE FROM kite_daily.signals WHERE session=%s", (session,))
        cur.execute("""
            INSERT INTO kite_daily.signals
            SELECT f.* FROM kite_daily.fresh_crossovers f
            JOIN kite_eligible e USING (session,instrument_type,symbol)
            WHERE f.session=%s
        """, (session,))
        count = cur.rowcount
        matches = cur.execute("""
            SELECT symbol, instrument_type, close, fib FROM kite_daily.signals
            WHERE session=%s ORDER BY distance_above_pct DESC, symbol
        """, (session,)).fetchall()
        detail = f"Unmapped: {', '.join(unmapped) or 'none'}; incomplete history: {', '.join(missing_history) or 'none'}"
        cur.execute("""
            INSERT INTO kite_daily.scan_runs(session,status,match_count,detail)
            VALUES (%s,'success',%s,%s)
            ON CONFLICT (session) DO UPDATE SET status=excluded.status, completed_at=now(),
                match_count=excluded.match_count, detail=excluded.detail
        """, (session, count, detail))
        cur.execute("DELETE FROM kite_daily.candles WHERE session < %s", (start,))
    print(f"{session}: {count} Kite fresh crossovers; {len(eligible)} eligible. {detail}")
    for symbol, kind, close, fib in matches:
        print(f"Kite crossover: {symbol} ({kind}), close={close}, Fib 0.5={fib}")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--date", type=date.fromisoformat)
    parser.add_argument("--compare-universe", type=date.fromisoformat)
    parser.add_argument("--skip-complete", action="store_true")
    args = parser.parse_args()
    now = datetime.now(IST)
    session = args.date or now.date()
    if session > now.date() or (session == now.date() and (now.hour, now.minute) < (16, 0)):
        parser.exit(1, "Use a completed market session. Run today's scan after 4 PM IST.\n")
    if session.year > _NSE_HOLIDAY_MAX_YEAR:
        print(f"Warning: NSE holiday calendar covers up to {_NSE_HOLIDAY_MAX_YEAR}. "
              f"Holiday validation is skipped for {session.year}.", flush=True)
    elif not is_nse_trading_day(session):
        day_name = session.strftime("%A")
        if session.weekday() >= 5:
            parser.exit(1, f"{session} ({day_name}) is not a trading day. NSE is closed on weekends.\n")
        parser.exit(1, f"{session} ({day_name}) is an NSE exchange holiday. Use a trading-day session.\n")
    import psycopg
    key, token = os.environ.get("KITE_API_KEY"), os.environ.get("KITE_ACCESS_TOKEN")
    if not token:
        token = _read_token_file(key or "")
    if not key or not token:
        parser.exit(1, "Set KITE_API_KEY and KITE_ACCESS_TOKEN, or log in via DRACO to write the token file.\n")
    try:
        with psycopg.connect(host=os.environ["SUPABASE_DB_HOST"], user=os.environ["SUPABASE_DB_USER"],
                             password=os.environ["SUPABASE_DB_PASSWORD"], dbname="postgres",
                             port=5432, sslmode="require", connect_timeout=15) as db:
            if args.compare_universe:
                db.execute("SET TRANSACTION READ ONLY")
                run(db, Kite(key, token), session, now.date(), args.compare_universe)
                return
            db.execute(Path(__file__).with_name("schema_daily.sql").read_text())
            db.commit()
            if args.skip_complete and db.execute(
                "SELECT 1 FROM kite_daily.scan_runs WHERE session=%s AND status='success'", (session,)
            ).fetchone():
                print(f"{session}: Kite scan already completed")
                return
            run(db, Kite(key, token), session, now.date())
    except psycopg.OperationalError:
        parser.exit(1, "Supabase connection failed. Check its GitHub Actions settings.\n")
    except (RuntimeError, ValueError, OSError) as error:
        parser.exit(1, f"Kite daily scan stopped: {error}\n")


if __name__ == "__main__":
    main()
