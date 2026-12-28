#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
HOST="${HOST:-127.0.0.1}"
PORT="${PORT:-8787}"
PID_FILE="$ROOT_DIR/.server.pid"
LOG_FILE="$ROOT_DIR/server.log"

is_running() {
  if [[ -f "$PID_FILE" ]]; then
    local pid
    pid="$(cat "$PID_FILE" 2>/dev/null || true)"
    if [[ -n "$pid" ]] && kill -0 "$pid" 2>/dev/null; then
      return 0
    fi
  fi
  return 1
}

start() {
  if is_running; then
    echo "✅ acp-bridge-server 已在运行 (PID=$(cat "$PID_FILE"), http://${HOST}:${PORT})"
    return 0
  fi
  if [[ ! -f "$ROOT_DIR/server/dist/cli.js" || ! -f "$ROOT_DIR/web/dist/index.html" ]]; then
    echo "📦 正在构建 server 与 web..."
    pnpm --dir "$ROOT_DIR" build
  fi
  echo "🚀 正在启动 acp-bridge-server (${HOST}:${PORT})..."
  if command -v setsid >/dev/null 2>&1; then
    setsid -f env HOST="$HOST" PORT="$PORT" node "$ROOT_DIR/server/dist/cli.js" </dev/null >"$LOG_FILE" 2>&1
    sleep 1
    local pid
    pid="$(pgrep -n -f "$ROOT_DIR/server/dist/cli.js" || true)"
  else
    nohup env HOST="$HOST" PORT="$PORT" node "$ROOT_DIR/server/dist/cli.js" </dev/null >"$LOG_FILE" 2>&1 &
    local pid=$!
    sleep 1
  fi
  echo "$pid" >"$PID_FILE"
  if [[ -n "$pid" ]] && kill -0 "$pid" 2>/dev/null; then
    echo "✅ 启动成功 (PID=$pid)"
    echo "   Web UI : http://${HOST}:${PORT}"
    echo "   日志   : $LOG_FILE"
    grep -E "Token|SSH" "$LOG_FILE" || true
  else
    echo "❌ 启动失败，查看日志："
    cat "$LOG_FILE"
    exit 1
  fi
}

stop() {
  local pid=""
  if is_running; then
    pid="$(cat "$PID_FILE")"
  else
    pid="$(pgrep -n -f "$ROOT_DIR/server/dist/cli.js" || true)"
  fi

  if [[ -n "$pid" ]] && kill -0 "$pid" 2>/dev/null; then
    echo "🛑 正在停止 acp-bridge-server (PID=$pid)..."
    kill "$pid" 2>/dev/null || true
    for _ in $(seq 1 25); do
      kill -0 "$pid" 2>/dev/null || break
      sleep 0.2
    done
    rm -f "$PID_FILE"
    echo "✅ 已停止"
  else
    echo "ℹ️  服务未运行"
    rm -f "$PID_FILE"
  fi
}

status() {
  if is_running; then
    echo "✅ 运行中 (PID=$(cat "$PID_FILE"), http://${HOST}:${PORT})"
  else
    echo "⏹ 未运行"
  fi
}

case "${1:-status}" in
  start) start ;;
  stop) stop ;;
  restart) stop; start ;;
  status) status ;;
  *) echo "Usage: $0 {start|stop|restart|status}"; exit 1 ;;
esac
