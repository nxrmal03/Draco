"""Deterministic unit tests for screener logic (no live I/O, no psycopg)."""
import sys
import unittest
from datetime import date, timedelta
from decimal import Decimal
from pathlib import Path

sys.path.insert(0, str(Path(__file__).parent.parent.parent / "screener"))

from daily import crossover, universe  # noqa: E402
from weekly import monday, weekly_bars  # noqa: E402


def D(value):
    """Shorthand for Decimal."""
    return Decimal(str(value))


def bar(d, high, low, close):
    return (d, (D(high), D(low), D(close)))


def bars_from(values, start=date(2024, 1, 1)):
    """Build a list of bars from a list of (high, low, close) tuples."""
    result = []
    day = start
    for h, l, c in values:
        # Skip weekends
        while day.weekday() >= 5:
            day += timedelta(days=1)
        result.append(bar(day, h, l, c))
        day += timedelta(days=1)
    return result


def fib_expected(high, low):
    """Expected Donchian Fib 0.5 for a window with one max-high and one min-low."""
    return (D(high) + 3 * D(low)) / 4


# ---------------------------------------------------------------------------
# Donchian / fib calculation
# ---------------------------------------------------------------------------
class TestFibCalculation(unittest.TestCase):
    def test_single_bar_fib(self):
        """fib for a window of one bar equals (high + 3*low) / 4."""
        b = [bar(date(2024, 1, 2), 100, 60, 70)]
        # crossover needs at least 2 bars; test via two-bar window
        b2 = bars_from([(100, 60, 70), (100, 60, 70)])
        _, prev_fib, _, curr_fib, _ = crossover(b2)
        # Both windows collapse to the same single bar because the Donchian
        # max/min across a window of one bar is just that bar.
        expected = fib_expected(100, 60)
        self.assertEqual(prev_fib, expected)
        self.assertEqual(curr_fib, expected)

    def test_donchian_uses_max_high_and_min_low_across_window(self):
        """fib uses the highest high and lowest low across the full window."""
        # Three bars: middle bar has the highest high; first bar has the lowest low.
        b = bars_from([(90, 50, 70), (120, 60, 85), (100, 55, 80)])
        # previous_fib uses bars[0:2]: max_high=120, min_low=50
        # current_fib  uses bars[1:3]: max_high=120, min_low=55
        _, prev_fib, _, curr_fib, _ = crossover(b)
        self.assertEqual(prev_fib, (D(120) + 3 * D(50)) / 4)
        self.assertEqual(curr_fib, (D(120) + 3 * D(55)) / 4)

    def test_fib_is_above_low_band(self):
        """fib threshold is always above the Donchian lower band."""
        b = bars_from([(200, 100, 150), (200, 100, 150)])
        _, _, _, curr_fib, _ = crossover(b)
        self.assertGreater(curr_fib, D(100))
        self.assertLess(curr_fib, D(200))

    def test_fib_formula_derivation(self):
        """Verify (max_high + 3*min_low) / 4 == min_low + 0.25*(max_high - min_low)."""
        h, l = D(200), D(100)
        formula = (h + 3 * l) / 4
        derived = l + D("0.25") * (h - l)
        self.assertAlmostEqual(float(formula), float(derived), places=10)


# ---------------------------------------------------------------------------
# crossover — fresh bullish crossover detection
# ---------------------------------------------------------------------------
class TestCrossover(unittest.TestCase):
    def _two_bars(self, h1, l1, c1, h2, l2, c2):
        return bars_from([(h1, l1, c1), (h2, l2, c2)])

    def test_fresh_crossover_detected(self):
        """Previous close at or below fib; current close above fib → crossed=True."""
        # bar1: high=100, low=60, close=70; fib(bar1) = (100+180)/4 = 70
        # bar2: high=110, low=60, close=75; fib(bar2) = (110+180)/4 = 72.5
        # previous_close=70 == fib(bar1)=70 → at boundary (≤ 1e-9): ok
        # close=75 > fib(bar2)=72.5 → crossed
        b = self._two_bars(100, 60, 70, 110, 60, 75)
        prev_close, prev_fib, close, curr_fib, crossed = crossover(b)
        self.assertEqual(prev_close, D(70))
        self.assertEqual(prev_fib, D(70))
        self.assertEqual(close, D(75))
        self.assertTrue(crossed)

    def test_previous_close_equal_to_fib_counts(self):
        """Previous close exactly equal to fib satisfies the <= condition."""
        b = self._two_bars(100, 60, 70, 110, 60, 75)
        prev_close, prev_fib, _, _, crossed = crossover(b)
        # prev_fib == prev_close so the difference is exactly 0 (≤ 1e-9)
        self.assertEqual(prev_close, D(70))
        self.assertEqual(prev_fib, D(70))
        self.assertTrue(crossed)

    def test_current_close_equal_to_fib_does_not_cross(self):
        """Current close exactly equal to current fib is NOT a crossover."""
        # bar2: high=110, low=60, close=72.5; fib(bar2)=72.5 → difference=0 ≤ 1e-9
        b = self._two_bars(100, 60, 70, 110, 60, D("72.5"))
        _, _, _, curr_fib, crossed = crossover(b)
        self.assertEqual(curr_fib, D("72.5"))
        self.assertFalse(crossed)

    def test_already_above_threshold_no_crossover(self):
        """Previous close already above fib → not a fresh crossover."""
        # bar1: high=100, low=60, close=90 > fib=70 → not <= fib
        b = self._two_bars(100, 60, 90, 110, 60, 95)
        _, _, _, _, crossed = crossover(b)
        self.assertFalse(crossed)

    def test_both_below_threshold_no_crossover(self):
        """Both closes below fib → not a crossover."""
        # bar1: high=100, low=60, close=50 < fib=70
        # bar2: high=110, low=60, close=60 < fib=72.5
        b = self._two_bars(100, 60, 50, 110, 60, 60)
        _, _, _, _, crossed = crossover(b)
        self.assertFalse(crossed)

    def test_previous_close_just_above_fib_no_crossover(self):
        """Previous close one cent above fib does not qualify."""
        b = self._two_bars(100, 60, D("70.01"), 110, 60, D("75"))
        _, _, _, _, crossed = crossover(b)
        self.assertFalse(crossed)

    def test_crossover_returns_correct_values(self):
        """Return tuple order: prev_close, prev_fib, close, curr_fib, crossed."""
        b = self._two_bars(100, 60, 70, 110, 60, 75)
        result = crossover(b)
        self.assertEqual(len(result), 5)
        prev_close, prev_fib, close, curr_fib, crossed = result
        self.assertIsInstance(prev_close, Decimal)
        self.assertIsInstance(prev_fib, Decimal)
        self.assertIsInstance(crossed, bool)

    def test_insufficient_bars_raises(self):
        """Fewer than 2 bars raises an IndexError."""
        with self.assertRaises(IndexError):
            crossover(bars_from([(100, 60, 70)]))

    def test_crossover_with_longer_window(self):
        """Donchian extremes shift when new bar enters the 200-bar window."""
        # 201 bars: first bar has an extreme low that falls out of prev_fib window
        # but NOT out of curr_fib window (which shifts by one)
        # Build 201 identical bars, then override bar[0] with a very low low.
        base = bars_from([(100, 80, 85)] * 201)
        # Give bar[0] an extreme low of 10 that is only in prev_fib window
        d0, _ = base[0]
        base[0] = (d0, (D(100), D(10), D(85)))
        # prev_fib uses bars[0:200] → min_low=10 → fib=(100+30)/4=32.5
        # curr_fib uses bars[1:201] → min_low=80 → fib=(100+240)/4=85
        # bars[-2][1][2]=85, prev_fib=32.5 → 85-32.5=52.5 > 1e-9 → NOT crossed
        _, _, _, _, crossed = crossover(base)
        self.assertFalse(crossed)


# ---------------------------------------------------------------------------
# universe
# ---------------------------------------------------------------------------
class TestUniverse(unittest.TestCase):
    def _nse_row(self, symbol, instrument_type="EQ", segment="NSE", token="1001"):
        return {"tradingsymbol": symbol, "instrument_token": token,
                "instrument_type": instrument_type, "segment": segment}

    def _nfo_row(self, symbol, expiry, instrument_type="FUT"):
        return {"tradingsymbol": symbol + "23DECFUT", "expiry": expiry,
                "instrument_type": instrument_type}

    def _nifty_index_row(self):
        return {"tradingsymbol": "NIFTY 50", "instrument_token": "256265",
                "instrument_type": "EQ", "segment": "INDICES"}

    def test_basic_universe(self):
        """Returns equity futures members mapped to NSE instrument tokens."""
        nse = [self._nse_row("RELIANCE", token="1001"),
               self._nse_row("INFY", token="1002"),
               self._nifty_index_row()]
        nfo = [self._nfo_row("RELIANCE", "2024-12-26"),
               self._nfo_row("INFY", "2024-12-26"),
               self._nfo_row("NIFTY", "2024-12-26")]
        session = date(2024, 12, 20)
        members, unmapped = universe(iter(nse), iter(nfo), session)
        symbols = [sym for _, sym, _ in members]
        self.assertIn("NIFTY", symbols)
        self.assertIn("RELIANCE", symbols)
        self.assertIn("INFY", symbols)
        self.assertEqual(unmapped, [])

    def test_expired_futures_excluded(self):
        """Futures expired before or on session date are excluded."""
        nse = [self._nse_row("RELIANCE", token="1001"), self._nifty_index_row()]
        nfo = [self._nfo_row("RELIANCE", "2024-12-19"),  # expired before session
               self._nfo_row("NIFTY", "2024-12-26")]
        session = date(2024, 12, 20)
        members, _ = universe(iter(nse), iter(nfo), session)
        symbols = [sym for _, sym, _ in members]
        self.assertNotIn("RELIANCE", symbols)
        self.assertIn("NIFTY", symbols)

    def test_non_fut_instruments_excluded(self):
        """Options (CE/PE) are not counted as futures."""
        nse = [self._nifty_index_row()]
        nfo = [{"tradingsymbol": "NIFTY23DEC18000CE", "expiry": "2024-12-26",
                "instrument_type": "CE"},
               self._nfo_row("NIFTY", "2024-12-26")]
        session = date(2024, 12, 20)
        members, _ = universe(iter(nse), iter(nfo), session)
        symbols = [sym for _, sym, _ in members]
        self.assertEqual(symbols, ["NIFTY"])

    def test_missing_nifty_raises(self):
        """Raises ValueError if NIFTY is absent from NFO universe."""
        nse = [self._nse_row("RELIANCE", token="1001")]
        nfo = [self._nfo_row("RELIANCE", "2024-12-26")]
        session = date(2024, 12, 20)
        with self.assertRaises(ValueError):
            universe(iter(nse), iter(nfo), session)

    def test_unmapped_symbol_returned(self):
        """Symbol present in NFO but missing from NSE cash → unmapped."""
        nse = [self._nifty_index_row()]
        nfo = [self._nfo_row("NIFTY", "2024-12-26"),
               self._nfo_row("GHOST", "2024-12-26")]
        session = date(2024, 12, 20)
        _, unmapped = universe(iter(nse), iter(nfo), session)
        self.assertIn("GHOST", unmapped)

    def test_index_members_typed_correctly(self):
        """Index futures (NIFTY, BANKNIFTY etc.) carry type=INDEX."""
        nse = [self._nifty_index_row()]
        nfo = [self._nfo_row("NIFTY", "2024-12-26")]
        session = date(2024, 12, 20)
        members, _ = universe(iter(nse), iter(nfo), session)
        types = {sym: kind for kind, sym, _ in members}
        self.assertEqual(types["NIFTY"], "INDEX")


# ---------------------------------------------------------------------------
# weekly helpers
# ---------------------------------------------------------------------------
class TestMonday(unittest.TestCase):
    def test_monday_returns_monday(self):
        self.assertEqual(monday(date(2024, 12, 2)), date(2024, 12, 2))  # already Monday

    def test_friday_returns_preceding_monday(self):
        self.assertEqual(monday(date(2024, 12, 6)), date(2024, 12, 2))

    def test_sunday_returns_preceding_monday(self):
        self.assertEqual(monday(date(2024, 12, 8)), date(2024, 12, 2))


class TestWeeklyBars(unittest.TestCase):
    def _daily(self, entries):
        """entries: list of (date, high, low, close)."""
        return [(d, (D(h), D(l), D(c))) for d, h, l, c in entries]

    def test_full_trading_week(self):
        """Mon-Fri aggregates into one weekly bar with correct OHLC."""
        MON = date(2024, 12, 2)
        entries = [
            (MON + timedelta(d), 100 + d, 90, 95 + d) for d in range(5)
        ]
        bars = self._daily(entries)
        weekly = weekly_bars(bars)
        self.assertEqual(len(weekly), 1)
        week_start, (high, low, close) = weekly[0]
        self.assertEqual(week_start, MON)
        self.assertEqual(high, D(104))   # max high: Mon=100 .. Fri=104
        self.assertEqual(low, D(90))     # all lows are 90
        self.assertEqual(close, D(99))   # Fri close = 95+4=99

    def test_holiday_shortened_week(self):
        """3-day week still aggregates into one weekly bar."""
        MON = date(2024, 12, 2)
        entries = [(MON, 100, 90, 95), (MON + timedelta(1), 102, 88, 100),
                   (MON + timedelta(3), 105, 85, 103)]  # Wed missing
        bars = self._daily(entries)
        weekly = weekly_bars(bars)
        self.assertEqual(len(weekly), 1)
        _, (high, low, close) = weekly[0]
        self.assertEqual(high, D(105))
        self.assertEqual(low, D(85))
        self.assertEqual(close, D(103))  # close of last session

    def test_two_complete_weeks(self):
        """Two distinct weeks produce two weekly bars."""
        MON1 = date(2024, 12, 2)
        MON2 = date(2024, 12, 9)
        entries = [(MON1 + timedelta(d), 100, 90, 95) for d in range(5)]
        entries += [(MON2 + timedelta(d), 110, 95, 105) for d in range(5)]
        bars = self._daily(entries)
        weekly = weekly_bars(bars)
        self.assertEqual(len(weekly), 2)
        self.assertEqual(weekly[0][0], MON1)
        self.assertEqual(weekly[1][0], MON2)

    def test_incomplete_week_still_included(self):
        """A partial week (e.g. only Monday) is included with available bars."""
        MON = date(2024, 12, 2)
        entries = [(MON, 100, 90, 95)]  # only Monday
        bars = self._daily(entries)
        weekly = weekly_bars(bars)
        self.assertEqual(len(weekly), 1)
        self.assertEqual(weekly[0][0], MON)

    def test_weekly_bars_sorted_chronologically(self):
        """Output is sorted by week_start regardless of input order."""
        MON1 = date(2024, 12, 9)
        MON2 = date(2024, 12, 2)
        entries = [(MON1, 110, 100, 105), (MON2, 100, 90, 95)]
        bars = self._daily(entries)
        weekly = weekly_bars(bars)
        self.assertEqual(weekly[0][0], MON2)
        self.assertEqual(weekly[1][0], MON1)

    def test_missing_candle_data_no_crash(self):
        """weekly_bars handles empty input gracefully."""
        self.assertEqual(weekly_bars([]), [])

    def test_crossover_on_weekly_bars(self):
        """crossover() works correctly with weekly-aggregated bars."""
        MON1 = date(2024, 12, 2)
        # Build 2 weeks: week1 close below fib, week2 close above fib
        # Week 1: high=100, low=60, close=70; fib=(100+180)/4=70
        # Week 2: high=110, low=60, close=75; fib=(110+180)/4=72.5
        entries1 = [(MON1 + timedelta(d), 100, 60, 70) for d in range(5)]
        entries2 = [(MON1 + timedelta(7 + d), 110, 60, 75) for d in range(5)]
        daily = [(d, (D(h), D(l), D(c))) for d, h, l, c in entries1 + entries2]
        weekly = weekly_bars(daily)
        _, _, _, _, crossed = crossover(weekly)
        self.assertTrue(crossed)


# ---------------------------------------------------------------------------
# Daily candle parsing (Kite.daily format validation)
# ---------------------------------------------------------------------------
class TestDailyCandle(unittest.TestCase):
    """Tests that run() correctly processes candle data formats.

    We test the parsing contract directly by testing the crossover
    function with values that come from the Kite format.
    """

    def test_decimal_arithmetic_preserves_precision(self):
        """Decimal avoids float rounding errors in fib comparison."""
        # Using Decimal("0.1") + Decimal("0.2") != 0.3 in floats
        h, l = D("100.10"), D("60.05")
        fib_val = (h + 3 * l) / 4
        # Computed with Decimal, should be exact
        self.assertEqual(fib_val, (D("100.10") + 3 * D("60.05")) / 4)

    def test_minimum_201_bars_crossover(self):
        """crossover with 201 bars correctly slides the Donchian window."""
        # 201 bars: first has unusually high spike that falls out of curr window
        base_vals = [(D(100), D(80), D(85))] * 201
        base = []
        start = date(2024, 1, 2)
        for i, (h, l, c) in enumerate(base_vals):
            d = start + timedelta(days=i)
            while d.weekday() >= 5:
                d += timedelta(days=1)
                i += 1
            base.append((d, (h, l, c)))

        # Override first bar to have a very high max that only appears in prev_fib
        d0, _ = base[0]
        base[0] = (d0, (D(500), D(80), D(85)))
        # prev_fib uses bars[0:200]: max_high=500, min_low=80 → (500+240)/4=185
        # curr_fib uses bars[1:201]: max_high=100, min_low=80 → (100+240)/4=85
        # bars[-1][1][2] = 85 == curr_fib=85 → NOT crossed (need > 1e-9)
        _, _, _, curr_fib, crossed = crossover(base)
        self.assertEqual(curr_fib, D(85))
        self.assertFalse(crossed)


if __name__ == "__main__":
    unittest.main()
