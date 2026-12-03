#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
NODE_BIN="${NODE_BIN:-$(command -v node 2>/dev/null || ls -d "$HOME/.nvm/versions/node/"*/bin/node 2>/dev/null | sort -V | tail -n 1 || true)}"
PY_BIN="${PY_BIN:-$( ([ -x "$ROOT_DIR/.venv/bin/python" ] && echo "$ROOT_DIR/.venv/bin/python") || ([ -x "$ROOT_DIR/venv/bin/python" ] && echo "$ROOT_DIR/venv/bin/python") || command -v radp-worker 2>/dev/null || command -v python3 2>/dev/null || true)}"
if [[ -z "$NODE_BIN" || ! -x "$NODE_BIN" ]]; then
  echo "❌ Node.js tidak ditemukan! Install Node.js v20+ atau set NODE_BIN."
  exit 1
fi
if [[ -z "$PY_BIN" || ! -x "$PY_BIN" ]]; then
  echo "❌ Python 3 tidak ditemukan! Install python3 atau set PY_BIN."
  exit 1
fi

cd "$ROOT_DIR"

# Load WORKER_PORT from .env if set
WORKER_HOST="127.0.0.1"
WORKER_PORT="18765"
if [[ -f "$ROOT_DIR/.env" ]]; then
  while IFS='=' read -r k v; do
    [[ "$k" == "WORKER_HOST" && -n "$v" ]] && WORKER_HOST="$v"
    [[ "$k" == "WORKER_PORT" && -n "$v" ]] && WORKER_PORT="$v"
  done < <(grep -E '^(WORKER_HOST|WORKER_PORT)=' "$ROOT_DIR/.env" || true)
fi

if [[ ! -f "$ROOT_DIR/auth_info/creds.json" && "${1:-}" != "--allow-unpaired" ]]; then
  echo "⚠️  WhatsApp belum di-pair (auth_info/creds.json belum ada)."
  echo "👉 Jalankan pairing 8-digit dulu: cd $ROOT_DIR && ./pair.sh 628xxxxxxxxxx"
  exit 1
fi

PY_PID=""
NODE_PID=""

cleanup() {
  trap - SIGTERM SIGINT EXIT
  if [[ -n "$NODE_PID" ]] && kill -0 "$NODE_PID" 2>/dev/null; then
    kill -TERM "$NODE_PID" 2>/dev/null || true
    wait "$NODE_PID" 2>/dev/null || true
  fi
  if [[ -n "$PY_PID" ]] && kill -0 "$PY_PID" 2>/dev/null; then
    kill -TERM "$PY_PID" 2>/dev/null || true
    wait "$PY_PID" 2>/dev/null || true
  fi
}
trap cleanup SIGTERM SIGINT EXIT

if curl -fsS --max-time 1 "http://${WORKER_HOST}:${WORKER_PORT}/health" >/dev/null 2>&1; then
  echo "⚡ Reusing standalone Plendes WA Python Engine on http://${WORKER_HOST}:${WORKER_PORT}"
else
  echo "⚡ Starting Plendes WA Python Engine on http://${WORKER_HOST}:${WORKER_PORT}..."
  "$PY_BIN" "$ROOT_DIR/py_worker/server.py" &
  PY_PID=$!

  # Wait until Python worker /health responds
  READY=0
  for _ in $(seq 1 50); do
    if ! kill -0 "$PY_PID" 2>/dev/null; then
      echo "❌ Python worker exited unexpectedly during startup."
      exit 1
    fi
    if curl -fsS --max-time 1 "http://${WORKER_HOST}:${WORKER_PORT}/health" >/dev/null 2>&1; then
      READY=1
      break
    fi
    sleep 0.4
  done

  if [[ "$READY" -ne 1 ]]; then
    echo "❌ Python worker timed out waiting for /health."
    exit 1
  fi
fi

echo "🚀 Starting Plendes WA Node.js Baileys Bot..."
"$NODE_BIN" "$ROOT_DIR/src/index.js" "$@" &
NODE_PID=$!

# Exit cleanly (letting systemd restart) if either managed child dies
if [[ -n "$PY_PID" ]]; then
  wait -n "$PY_PID" "$NODE_PID"
else
  wait "$NODE_PID"
fi
EXIT_CODE=$?
cleanup
exit "$EXIT_CODE"
