"""Kite HTTP reliability tests — all network calls are mocked."""
import sys
import unittest
from datetime import date
from decimal import Decimal
from io import StringIO
from pathlib import Path
from unittest.mock import MagicMock, call, patch
from urllib.error import HTTPError, URLError

sys.path.insert(0, str(Path(__file__).parent.parent.parent / "screener"))

from daily import Kite  # noqa: E402


def _http_error(code):
    """Build a urllib HTTPError for a given status code."""
    return HTTPError(url="http://x", code=code, msg="", hdrs=None, fp=None)


def _mock_response(body: bytes):
    """Mock context manager returned by urlopen."""
    m = MagicMock()
    m.__enter__ = MagicMock(return_value=m)
    m.__exit__ = MagicMock(return_value=False)
    m.read = MagicMock(return_value=body)
    return m


INSTRUMENTS_CSV = "instrument_token,tradingsymbol,instrument_type,expiry,segment\n1001,RELIANCE,EQ,,NSE\n"
HISTORY_JSON = b'{"data":{"candles":[["2024-12-02 09:15:00+05:30",100,110,95,105,0]]}}'


class TestKiteGet(unittest.TestCase):
    def setUp(self):
        self.kite = Kite("testkey", "testtoken")

    @patch("daily.time.sleep")
    @patch("daily.urlopen")
    def test_success_returns_body(self, mock_urlopen, mock_sleep):
        """Successful request returns response body bytes."""
        mock_urlopen.return_value = _mock_response(b"hello")
        result = self.kite.get("/test")
        self.assertEqual(result, b"hello")
        # Only the rate-limiter sleep(0) is allowed; no retry sleeps
        for c in mock_sleep.call_args_list:
            self.assertEqual(c, call(0))

    @patch("daily.time.sleep")
    @patch("daily.urlopen")
    def test_gzip_body_decompressed(self, mock_urlopen, mock_sleep):
        """Response bodies starting with gzip magic bytes are decompressed."""
        import gzip
        compressed = gzip.compress(b"decompressed content")
        mock_urlopen.return_value = _mock_response(compressed)
        result = self.kite.get("/test")
        self.assertEqual(result, b"decompressed content")

    @patch("daily.time.sleep")
    @patch("daily.urlopen")
    def test_http_403_raises_immediately_no_retry(self, mock_urlopen, mock_sleep):
        """HTTP 403 raises RuntimeError with token-refresh message on first attempt."""
        mock_urlopen.side_effect = _http_error(403)
        with self.assertRaises(RuntimeError) as ctx:
            self.kite.get("/test")
        self.assertIn("access token", str(ctx.exception))
        self.assertEqual(mock_urlopen.call_count, 1)  # no retry

    @patch("daily.time.sleep")
    @patch("daily.urlopen")
    def test_http_404_raises_immediately(self, mock_urlopen, mock_sleep):
        """HTTP 404 (not in retry list) raises RuntimeError immediately."""
        mock_urlopen.side_effect = _http_error(404)
        with self.assertRaises(RuntimeError) as ctx:
            self.kite.get("/test")
        self.assertIn("404", str(ctx.exception))
        self.assertEqual(mock_urlopen.call_count, 1)

    @patch("daily.time.sleep")
    @patch("daily.urlopen")
    def test_http_429_retries_then_raises(self, mock_urlopen, mock_sleep):
        """HTTP 429 is retried up to 3 times then raises RuntimeError."""
        mock_urlopen.side_effect = _http_error(429)
        with self.assertRaises(RuntimeError) as ctx:
            self.kite.get("/test")
        self.assertIn("429", str(ctx.exception))
        self.assertEqual(mock_urlopen.call_count, 3)
        # sleep is called with 1 (2^0) and 2 (2^1) between retries
        self.assertIn(call(1), mock_sleep.call_args_list)
        self.assertIn(call(2), mock_sleep.call_args_list)

    @patch("daily.time.sleep")
    @patch("daily.urlopen")
    def test_http_500_retries_then_raises(self, mock_urlopen, mock_sleep):
        """HTTP 500 is retried up to 3 times."""
        mock_urlopen.side_effect = _http_error(500)
        with self.assertRaises(RuntimeError):
            self.kite.get("/test")
        self.assertEqual(mock_urlopen.call_count, 3)

    @patch("daily.time.sleep")
    @patch("daily.urlopen")
    def test_http_502_retries(self, mock_urlopen, mock_sleep):
        mock_urlopen.side_effect = _http_error(502)
        with self.assertRaises(RuntimeError):
            self.kite.get("/test")
        self.assertEqual(mock_urlopen.call_count, 3)

    @patch("daily.time.sleep")
    @patch("daily.urlopen")
    def test_http_503_retries(self, mock_urlopen, mock_sleep):
        mock_urlopen.side_effect = _http_error(503)
        with self.assertRaises(RuntimeError):
            self.kite.get("/test")
        self.assertEqual(mock_urlopen.call_count, 3)

    @patch("daily.time.sleep")
    @patch("daily.urlopen")
    def test_http_504_retries(self, mock_urlopen, mock_sleep):
        mock_urlopen.side_effect = _http_error(504)
        with self.assertRaises(RuntimeError):
            self.kite.get("/test")
        self.assertEqual(mock_urlopen.call_count, 3)

    @patch("daily.time.sleep")
    @patch("daily.urlopen")
    def test_url_error_retries_then_raises(self, mock_urlopen, mock_sleep):
        """URLError is retried 3 times then propagates."""
        mock_urlopen.side_effect = URLError("network unreachable")
        with self.assertRaises(URLError):
            self.kite.get("/test")
        self.assertEqual(mock_urlopen.call_count, 3)

    @patch("daily.time.sleep")
    @patch("daily.urlopen")
    def test_timeout_error_retries_then_raises(self, mock_urlopen, mock_sleep):
        """TimeoutError is retried 3 times then propagates."""
        mock_urlopen.side_effect = TimeoutError("timed out")
        with self.assertRaises((TimeoutError, URLError)):
            self.kite.get("/test")
        self.assertEqual(mock_urlopen.call_count, 3)

    @patch("daily.time.sleep")
    @patch("daily.urlopen")
    def test_retry_succeeds_on_second_attempt(self, mock_urlopen, mock_sleep):
        """429 on first attempt then success on second returns the body."""
        mock_urlopen.side_effect = [_http_error(429), _mock_response(b"ok")]
        result = self.kite.get("/test")
        self.assertEqual(result, b"ok")
        self.assertEqual(mock_urlopen.call_count, 2)

    @patch("daily.time.sleep")
    @patch("daily.urlopen")
    def test_error_message_does_not_include_full_path(self, mock_urlopen, mock_sleep):
        """RuntimeError message strips query string from path (no token leakage)."""
        mock_urlopen.side_effect = _http_error(404)
        with self.assertRaises(RuntimeError) as ctx:
            self.kite.get("/instruments/historical/1234?from=2024-01-01&to=2024-12-01")
        # The path after '?' should not appear in the error message
        self.assertNotIn("from=2024", str(ctx.exception))
        self.assertIn("/instruments/historical/1234", str(ctx.exception))

    @patch("daily.time.sleep")
    @patch("daily.urlopen")
    def test_authorization_header_set(self, mock_urlopen, mock_sleep):
        """Every request includes the correct Authorization header."""
        mock_urlopen.return_value = _mock_response(b"data")
        self.kite.get("/test")
        req = mock_urlopen.call_args[0][0]
        self.assertEqual(req.get_header("Authorization"), "token testkey:testtoken")


class TestKiteInstruments(unittest.TestCase):
    @patch("daily.time.sleep")
    @patch("daily.urlopen")
    def test_instruments_parses_csv(self, mock_urlopen, mock_sleep):
        """instruments() returns a CSV DictReader over the response."""
        csv_body = INSTRUMENTS_CSV.encode("utf-8")
        mock_urlopen.return_value = _mock_response(csv_body)
        kite = Kite("k", "t")
        rows = list(kite.instruments("NSE"))
        self.assertEqual(len(rows), 1)
        self.assertEqual(rows[0]["tradingsymbol"], "RELIANCE")


class TestKiteDaily(unittest.TestCase):
    @patch("daily.time.sleep")
    @patch("daily.urlopen")
    def test_daily_parses_candles(self, mock_urlopen, mock_sleep):
        """daily() returns sorted (date, (high, low, close)) list."""
        kite = Kite("k", "t")
        mock_urlopen.return_value = _mock_response(HISTORY_JSON)
        result = kite.daily(1001, date(2024, 12, 2), date(2024, 12, 2))
        self.assertEqual(len(result), 1)
        d, (high, low, close) = result[0]
        self.assertEqual(d, date(2024, 12, 2))
        self.assertEqual(high, Decimal("110"))
        self.assertEqual(low, Decimal("95"))
        self.assertEqual(close, Decimal("105"))

    @patch("daily.time.sleep")
    @patch("daily.urlopen")
    def test_empty_historical_data_returns_empty_list(self, mock_urlopen, mock_sleep):
        """Empty candles array from Kite returns an empty list."""
        kite = Kite("k", "t")
        mock_urlopen.return_value = _mock_response(b'{"data":{"candles":[]}}')
        result = kite.daily(1001, date(2024, 12, 2), date(2024, 12, 2))
        self.assertEqual(result, [])

    @patch("daily.time.sleep")
    @patch("daily.urlopen")
    def test_malformed_candle_raises_value_error(self, mock_urlopen, mock_sleep):
        """Candle with zero low raises ValueError."""
        kite = Kite("k", "t")
        # low=0 → not 0 < low, so raises ValueError
        body = b'{"data":{"candles":[["2024-12-02 09:15:00+05:30",100,110,0,105,0]]}}'
        mock_urlopen.return_value = _mock_response(body)
        with self.assertRaises(ValueError):
            kite.daily(1001, date(2024, 12, 2), date(2024, 12, 2))

    @patch("daily.time.sleep")
    @patch("daily.urlopen")
    def test_candle_outside_date_range_raises(self, mock_urlopen, mock_sleep):
        """Candle with date outside the requested range raises ValueError."""
        kite = Kite("k", "t")
        # candle is on Dec 5 but we only asked for Dec 2
        body = b'{"data":{"candles":[["2024-12-05 09:15:00+05:30",100,110,95,105,0]]}}'
        mock_urlopen.return_value = _mock_response(body)
        with self.assertRaises(ValueError):
            kite.daily(1001, date(2024, 12, 2), date(2024, 12, 2))

    @patch("daily.time.sleep")
    @patch("daily.urlopen")
    def test_duplicate_candle_raises(self, mock_urlopen, mock_sleep):
        """Two candles on the same date raise ValueError."""
        kite = Kite("k", "t")
        body = (b'{"data":{"candles":['
                b'["2024-12-02 09:15:00+05:30",100,110,95,105,0],'
                b'["2024-12-02 12:00:00+05:30",101,111,96,106,0]'
                b']}}')
        mock_urlopen.return_value = _mock_response(body)
        with self.assertRaises(ValueError):
            kite.daily(1001, date(2024, 12, 2), date(2024, 12, 2))

    @patch("daily.time.sleep")
    @patch("daily.urlopen")
    def test_instrument_token_in_url(self, mock_urlopen, mock_sleep):
        """daily() includes the instrument token in the request URL."""
        kite = Kite("k", "t")
        mock_urlopen.return_value = _mock_response(b'{"data":{"candles":[]}}')
        kite.daily(99999, date(2024, 12, 2), date(2024, 12, 2))
        url = mock_urlopen.call_args[0][0].full_url
        self.assertIn("99999", url)


if __name__ == "__main__":
    unittest.main()
