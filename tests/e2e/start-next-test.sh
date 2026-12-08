#!/bin/sh
# Start the Next.js test server on the configured port.
# Frees the port first so stale test servers never block a new run.
# This script is run by Playwright's webServer config.
NEXT_PORT="${NEXT_PORT:-3001}"
PIDS=$(lsof -ti:"$NEXT_PORT" -sTCP:LISTEN 2>/dev/null)
if [ -n "$PIDS" ]; then
  echo "[test-setup] freeing Next.js port $NEXT_PORT (pids: $PIDS)"
  kill -TERM $PIDS 2>/dev/null
  sleep 0.3
  STILL=$(lsof -ti:"$NEXT_PORT" -sTCP:LISTEN 2>/dev/null)
  [ -n "$STILL" ] && kill -KILL $STILL 2>/dev/null
fi
exec npm run dev -- --port "$NEXT_PORT"
