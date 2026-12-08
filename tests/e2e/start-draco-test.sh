#!/bin/sh
# Start the DRACO test server on the configured port.
# Frees the port first so stale test servers never block a new run.
# This script is run by Playwright's webServer config.
PORT="${PORT:-5181}"
# Identify and terminate any process already bound to the test port.
PIDS=$(lsof -ti:"$PORT" -sTCP:LISTEN 2>/dev/null)
if [ -n "$PIDS" ]; then
  echo "[test-setup] freeing port $PORT (pids: $PIDS)"
  kill -TERM $PIDS 2>/dev/null
  sleep 0.3
  STILL=$(lsof -ti:"$PORT" -sTCP:LISTEN 2>/dev/null)
  [ -n "$STILL" ] && kill -KILL $STILL 2>/dev/null
fi
# Change to the project root (two directories above this script)
SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
PROJECT_ROOT="$(cd "$SCRIPT_DIR/../.." && pwd)"
cd "$PROJECT_ROOT"
exec node server.js
