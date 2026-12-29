#!/usr/bin/env bash
set -euo pipefail

mkdir -p "${XIANYU_MONITOR_DATA_DIR:-/data}"

PIDS=()

cleanup() {
  for pid in "${PIDS[@]:-}"; do
    if kill -0 "$pid" 2>/dev/null; then
      kill -TERM "$pid" 2>/dev/null || true
    fi
  done
  wait 2>/dev/null || true
}
trap cleanup SIGINT SIGTERM EXIT

if [ "${ENABLE_NOVNC:-false}" = "true" ]; then
  export DISPLAY=":99"
  rm -f /tmp/.X99-lock /tmp/.X11-unix/X99 || true

  Xvfb :99 -screen 0 1366x900x24 -ac +extension RANDR >/tmp/xvfb.log 2>&1 &
  PIDS+=("$!")
  for _ in $(seq 1 30); do
    if [ -S /tmp/.X11-unix/X99 ]; then break; fi
    sleep 0.2
  done

  fluxbox >/tmp/fluxbox.log 2>&1 &
  PIDS+=("$!")

  VNC_ARGS=(-display :99 -forever -shared -localhost -rfbport 5900 -noxdamage)
  if [ -n "${NOVNC_PASSWORD:-}" ]; then
    PASS_FILE="/tmp/x11vnc.pass"
    x11vnc -storepasswd "${NOVNC_PASSWORD}" "${PASS_FILE}" >/dev/null 2>&1
    chmod 600 "${PASS_FILE}"
    VNC_ARGS+=(-rfbauth "${PASS_FILE}")
  else
    echo "[warn] NOVNC_PASSWORD is empty; starting x11vnc without password on localhost:5900."
    VNC_ARGS+=(-nopw)
  fi

  x11vnc "${VNC_ARGS[@]}" >/tmp/x11vnc.log 2>&1 &
  PIDS+=("$!")

  websockify --web /usr/share/novnc 0.0.0.0:6080 127.0.0.1:5900 >/tmp/novnc.log 2>&1 &
  PIDS+=("$!")
  echo "[info] noVNC ready on port 6080 (DISPLAY=:99)"
fi

node /app/server.mjs &
NODE_PID=$!
PIDS+=("$NODE_PID")

set +e
wait "$NODE_PID"
EXIT_CODE=$?
set -e
exit "$EXIT_CODE"
