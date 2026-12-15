#!/usr/bin/env bash
# Runs this working tree on the Mac (Arkadia is one app for Windows and macOS,
# docs/portage-mac.md). Copies the tracked and new files over `ssh mac` into
# ~/builds/arkadia-port-check, then runs one step there:
#
#   scripts/mac-check.sh check          cargo check of the app (fast)
#   scripts/mac-check.sh test [filter]  cargo test of the app's library
#   scripts/mac-check.sh build          page (tsc + vite), chat server, debug app
#   scripts/mac-check.sh run            (re)start the debug app on the Mac screen
#   scripts/mac-check.sh stop           quit the debug app
#   scripts/mac-check.sh log [n]        last n lines of the app's output
#
# The copy keeps its own node_modules and target. The debug app never touches
# the Mac's installed Arkadia (other identifier), but shares
# ~/Library/Application Support/Arkadia with it (distinct file names).
set -euo pipefail
cd "$(git rev-parse --show-toplevel)"

DEST='builds/arkadia-port-check'
STEP="${1:-check}"
shift || true

if [[ "$STEP" != run && "$STEP" != stop && "$STEP" != log ]]; then
  { git ls-files -z; git ls-files -z -o --exclude-standard; } |
    tar --null --ignore-failed-read -T - -cf - 2>/dev/null |
    ssh -o ConnectTimeout=20 mac "mkdir -p ~/$DEST && tar -xf - -C ~/$DEST"
fi

# shellcheck disable=SC2087 # expanded here on purpose: the step and its args
ssh -o ConnectTimeout=20 mac /bin/zsh -s -- "$STEP" "$@" <<'REMOTE'
set -u
export PATH=/opt/homebrew/opt/rustup/bin:/opt/homebrew/bin:/usr/local/bin:$PATH
cd ~/builds/arkadia-port-check
STEP="$1"; shift
APP="$HOME/builds/arkadia-port-check/target/debug/arkadia"
LOG="$HOME/builds/port-run.log"
case "$STEP" in
  check)
    cd src-tauri && cargo check --all-targets 2>&1 | grep -E '^(error|warning)|^\s+-->|Finished|could not compile' | head -80 ;;
  test)
    cd src-tauri && cargo test --lib -- "${1:-}" 2>&1 | grep -E '^test |^error|panicked|test result|could not compile|^\s+-->' | head -120 ;;
  build)
    pnpm install --frozen-lockfile > /dev/null 2>&1 || true
    npx tsc 2>&1 | tail -30 || exit 1
    npx vite build > /dev/null 2>&1 || { echo "vite build failed"; exit 1; }
    (cd chat-server && npm ci --no-audit --no-fund > /dev/null 2>&1) || { echo "chat-server npm ci failed"; exit 1; }
    cd src-tauri && cargo build --features tauri/custom-protocol 2>&1 | grep -E '^error|^\s+-->|Finished|could not compile' | head -60 ;;
  run)
    pkill -f "$APP" 2>/dev/null; sleep 1
    /usr/local/bin/in-gui-session /bin/zsh -c "cd ~/builds/arkadia-port-check && nohup '$APP' > '$LOG' 2>&1 &"
    sleep 6; pgrep -f "$APP" > /dev/null && echo "running" || { echo "not running"; tail -20 "$LOG"; } ;;
  stop)
    pkill -f "$APP" && echo "stopped" || echo "was not running" ;;
  log)
    grep -v '^\s*at ' "$LOG" | tail -n "${1:-40}" | cut -c1-300 ;;
  *) echo "unknown step: $STEP"; exit 2 ;;
esac
REMOTE
