#!/usr/bin/env bash
set -euo pipefail
umask 077

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
HOST="${HOST:-127.0.0.1}"
PORT="${PORT:-12345}"
PID_FILE="$ROOT_DIR/.server.pid"
LOG_FILE="$ROOT_DIR/server.log"

_is_bridge_pid() {
  local pid="$1"
  local cmdline=""
  if [[ -r "/proc/${pid}/cmdline" ]]; then
    cmdline="$(tr '\0' ' ' < "/proc/${pid}/cmdline" 2>/dev/null || true)"
  elif command -v ps >/dev/null 2>&1; then
    cmdline="$(ps -p "$pid" -o args= 2>/dev/null || true)"
  fi
  [[ -n "$cmdline" ]] && [[ "$cmdline" == *"node"* && "$cmdline" == *"$ROOT_DIR/server/dist/cli.js"* ]]
}

is_running() {
  if [[ -f "$PID_FILE" ]]; then
    local pid
    pid="$(tr -d '[:space:]' < "$PID_FILE" 2>/dev/null || true)"
    if [[ -n "$pid" && "$pid" =~ ^[0-9]+$ ]] && kill -0 "$pid" 2>/dev/null && _is_bridge_pid "$pid"; then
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
  install -m 600 /dev/null "$LOG_FILE"
  local pid=""
  if command -v setsid >/dev/null 2>&1; then
    setsid env HOST="$HOST" PORT="$PORT" node "$ROOT_DIR/server/dist/cli.js" </dev/null >"$LOG_FILE" 2>&1 &
    pid=$!
  else
    nohup env HOST="$HOST" PORT="$PORT" node "$ROOT_DIR/server/dist/cli.js" </dev/null >"$LOG_FILE" 2>&1 &
    pid=$!
  fi
  sleep 1
  if [[ -n "$pid" ]] && kill -0 "$pid" 2>/dev/null; then
    printf '%s\n' "$pid" >"$PID_FILE"
    echo "✅ 启动成功 (PID=$pid)"
    echo "   Web UI : http://${HOST}:${PORT}"
    echo "   日志   : $LOG_FILE"
    grep -E "Token|SSH|WARN|allowedCwds|迁移警告" "$LOG_FILE" || true
  else
    rm -f "$PID_FILE"
    echo "❌ 启动失败，查看日志："
    cat "$LOG_FILE"
    exit 1
  fi
}

stop() {
  local pid=""
  if [[ -f "$PID_FILE" ]]; then
    pid="$(tr -d '[:space:]' < "$PID_FILE" 2>/dev/null || true)"
  fi

  if [[ -n "$pid" && "$pid" =~ ^[0-9]+$ ]] && kill -0 "$pid" 2>/dev/null; then
    if ! _is_bridge_pid "$pid"; then
      echo "⚠️  PID=$pid 并非 acp-bridge-server 进程（疑似 PID 复用），拒绝发送终止信号并清理陈旧 PID 文件"
      rm -f "$PID_FILE"
      return 0
    fi
    echo "🛑 正在停止 acp-bridge-server (PID=$pid)..."
    kill "$pid" 2>/dev/null || true
    local i=0
    while (( i < 25 )); do
      if ! kill -0 "$pid" 2>/dev/null || ! _is_bridge_pid "$pid"; then
        break
      fi
      sleep 0.2
      i=$((i + 1))
    done

    if kill -0 "$pid" 2>/dev/null && _is_bridge_pid "$pid"; then
      echo "⚠️  优雅停止超时，发送 SIGKILL 强制终止 (PID=$pid)..."
      kill -9 "$pid" 2>/dev/null || true
      i=0
      while (( i < 15 )); do
        if ! kill -0 "$pid" 2>/dev/null || ! _is_bridge_pid "$pid"; then
          break
        fi
        sleep 0.2
        i=$((i + 1))
      done
    fi

    if kill -0 "$pid" 2>/dev/null && _is_bridge_pid "$pid"; then
      echo "❌ 无法终止进程 PID=$pid，保留 PID 文件以便人工排查"
      exit 1
    fi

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
