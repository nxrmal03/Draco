"""Interactive Kite login and access token exchange."""
from hashlib import sha256
from http.server import BaseHTTPRequestHandler, HTTPServer
import json
import time
from urllib.error import HTTPError
from urllib.parse import parse_qs, urlencode, urlsplit
from urllib.request import Request, urlopen
import webbrowser


BASE = "https://api.kite.trade"


def fetch(path, *, form=None, authorization=None):
    headers = {"X-Kite-Version": "3"}
    if authorization:
        headers["Authorization"] = authorization
    try:
        with urlopen(Request(BASE + path, data=form, headers=headers), timeout=25) as response:
            return response.read().decode("utf-8-sig")
    except HTTPError as error:
        raise RuntimeError(
            f"Kite returned HTTP {error.code} for {path.split('?')[0]}. "
            "Check the app credentials, active Connect plan, or login session."
        ) from None


def login(key, secret):
    class Callback(BaseHTTPRequestHandler):
        def log_message(self, *_):
            pass

        def do_GET(self):
            parsed = urlsplit(self.path)
            token = parse_qs(parsed.query).get("request_token", [None])[0]
            if parsed.path != "/kite/callback" or not token:
                self.send_error(400, "Missing login token")
                return
            self.server.request_token = token
            self.send_response(200)
            self.send_header("Content-Type", "text/plain; charset=utf-8")
            self.end_headers()
            self.wfile.write(b"Kite login received. Close this tab and return to Terminal.")

    url = "https://kite.zerodha.com/connect/login?" + urlencode({"v": 3, "api_key": key})
    with HTTPServer(("127.0.0.1", 8000), Callback) as server:
        server.timeout = 1
        server.request_token = None
        print("Sign in to Kite in your browser. Callback: http://127.0.0.1:8000/kite/callback")
        if not webbrowser.open(url):
            print("Could not open the browser. Check your default browser and retry.")
            raise RuntimeError("Unable to open Kite login")
        deadline = time.monotonic() + 180
        while not server.request_token and time.monotonic() < deadline:
            server.handle_request()
        token = server.request_token
    if not token:
        raise RuntimeError("Kite login did not return within three minutes. Check the app redirect URL.")
    checksum = sha256((key + token + secret).encode()).hexdigest()
    form = urlencode({"api_key": key, "request_token": token, "checksum": checksum}).encode()
    response = json.loads(fetch("/session/token", form=form))
    return response["data"]["access_token"]
