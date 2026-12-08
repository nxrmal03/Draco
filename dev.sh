#!/usr/bin/env bash
set -euo pipefail

DRACO_PORT=${DRACO_PORT:-5180}
SCREENER_PORT=${SCREENER_PORT:-3000}

# Load root .env
if [[ -f .env ]]; then
  set -a; source .env; set +a
fi

# Validate required secrets
if [[ -z "${DRACO_INTERNAL_SECRET:-}" ]]; then
  echo "ERROR: DRACO_INTERNAL_SECRET is not set in .env" >&2
  exit 1
fi
if [[ -z "${SCREENER_UPSTREAM:-}" ]]; then
  echo "ERROR: SCREENER_UPSTREAM is not set in .env" >&2
  exit 1
fi

# Check ports are free
for port in "$DRACO_PORT" "$SCREENER_PORT"; do
  if lsof -iTCP:"$port" -sTCP:LISTEN -t &>/dev/null; then
    echo "ERROR: Port $port is already in use" >&2
    exit 1
  fi
done

# Clean shutdown on Ctrl-C
cleanup() {
  echo ""
  echo "Stopping services..."
  kill "$DRACO_PID" "$SCREENER_PID" 2>/dev/null || true
  wait "$DRACO_PID" "$SCREENER_PID" 2>/dev/null || true
  echo "Done."
}
trap cleanup INT TERM

# Start Next.js dashboard
echo "Starting screener dashboard on port $SCREENER_PORT..."
(cd dashboard && npm run dev -- --port "$SCREENER_PORT") &
SCREENER_PID=$!

# Wait for Next.js to be ready (up to 30s)
echo -n "Waiting for screener..."
for i in $(seq 1 30); do
  if curl -sf "http://127.0.0.1:${SCREENER_PORT}/screener" -o /dev/null 2>/dev/null; then
    echo " ready."
    break
  fi
  if ! kill -0 "$SCREENER_PID" 2>/dev/null; then
    echo ""
    echo "ERROR: screener process died" >&2
    exit 1
  fi
  sleep 1
  echo -n "."
done

# Start DRACO
echo "Starting DRACO on port $DRACO_PORT..."
PORT=$DRACO_PORT node server.js &
DRACO_PID=$!

echo ""
echo "DRACO:    http://127.0.0.1:${DRACO_PORT}"
echo "Screener: http://127.0.0.1:${DRACO_PORT}/screener"
echo ""
echo "Press Ctrl-C to stop."

# Wait for either process to exit
wait -n "$DRACO_PID" "$SCREENER_PID" 2>/dev/null || true
echo "A service exited unexpectedly. Shutting down."
cleanup
