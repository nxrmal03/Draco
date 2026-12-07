#!/usr/bin/env bash
# sync-kite-secret.sh — push the locally stored Kite access token to the
# DRACO GitHub Actions secret, explicitly targeting nxrmal03/Draco only.
#
# Usage:
#   ./scripts/sync-kite-secret.sh            # live update (requires gh auth)
#   ./scripts/sync-kite-secret.sh --dry-run  # validate token only; never touches GitHub
#
# Requirements:
#   - gh CLI authenticated (gh auth login)
#   - KITE_API_KEY must be set (from .env or the environment)
#
# Security:
#   - Token is never printed, logged, or passed as a command-line argument.
#   - gh secret set reads the token from stdin, not argv.
#   - Shell history never sees the token value.
set -euo pipefail

REPO="nxrmal03/Draco"
SECRET_NAME="KITE_ACCESS_TOKEN"
DRY_RUN=false

for arg in "$@"; do
  case "$arg" in
    --dry-run) DRY_RUN=true ;;
    *) echo "Unknown argument: $arg" >&2; exit 1 ;;
  esac
done

# ---- locate gh CLI ----
if ! command -v gh >/dev/null 2>&1; then
  echo "Error: gh CLI not found. Install with: brew install gh" >&2
  exit 1
fi

# ---- read and validate the local token ----
SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
PROJECT_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"

TOKEN=$(python3 -c "
import sys, os
sys.path.insert(0, '$PROJECT_ROOT/screener')
api_key = os.environ.get('KITE_API_KEY', '')
if not api_key:
    # Try loading from .env
    env_file = '$PROJECT_ROOT/.env'
    try:
        for line in open(env_file):
            line = line.strip()
            if line.startswith('KITE_API_KEY='):
                api_key = line.split('=', 1)[1].strip().strip(\"'\\\"\")
    except FileNotFoundError:
        pass
os.environ['KITE_API_KEY'] = api_key
from daily import _read_token_file
token = _read_token_file(api_key)
if not token:
    print('ERROR: no valid token found in ~/.draco/kite_token', file=sys.stderr)
    print('  - File may not exist, be expired, have wrong permissions, or fail fingerprint check.', file=sys.stderr)
    print('  - Log in at http://127.0.0.1:5180 to refresh the token.', file=sys.stderr)
    sys.exit(1)
print(token, end='')
" 2>&1)

# Check if the Python call failed (error lines start with 'ERROR:' or end with exit code != 0)
if echo "$TOKEN" | grep -q '^ERROR:'; then
  echo "$TOKEN" >&2
  exit 1
fi

TOKEN_LEN=${#TOKEN}
if [[ $TOKEN_LEN -lt 8 ]]; then
  echo "Error: token read returned unexpectedly short value (len=$TOKEN_LEN)" >&2
  exit 1
fi

echo "Token validation: OK (len=$TOKEN_LEN)"

if $DRY_RUN; then
  echo "Dry run: would set secret $SECRET_NAME on $REPO"
  echo "Dry run: gh secret set $SECRET_NAME --repo $REPO < <token>"
  echo "Dry run complete. No changes made."
  exit 0
fi

# ---- push to GitHub (token via stdin only) ----
echo "Updating $SECRET_NAME on $REPO ..."
printf '%s' "$TOKEN" | gh secret set "$SECRET_NAME" --repo "$REPO"

echo "Secret update: OK — $SECRET_NAME set on $REPO"
echo "Warning: the new token expires at the next 06:00 IST. Re-run after each daily login."
