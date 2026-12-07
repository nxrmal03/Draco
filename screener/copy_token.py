"""Complete the user's Kite login and copy the session token to the Mac clipboard."""
from getpass import getpass
import subprocess
import sys

from kite_login import login


def main():
    key = getpass("Kite API key: ").strip()
    secret = getpass("Kite API secret: ").strip()
    if not key or not secret:
        raise SystemExit("Both fields are required.")
    try:
        token = login(key, secret)
        subprocess.run(["pbcopy"], input=token, text=True, check=True)
    except (OSError, RuntimeError, KeyError, ValueError, subprocess.SubprocessError) as error:
        print(f"Kite login stopped: {error}", file=sys.stderr)
        raise SystemExit(1) from None
    print("Access token copied. Paste it into the GitHub Actions KITE_ACCESS_TOKEN secret.")


if __name__ == "__main__":
    main()
