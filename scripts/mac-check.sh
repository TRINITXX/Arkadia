#!/usr/bin/env bash
# Runs this working tree on the Mac (Arkadia is one app for Windows and macOS,
# docs/portage-mac.md). Copies the tracked and new files over `ssh mac` into
# ~/builds/arkadia-port-check, then runs one step there:
#
#   scripts/mac-check.sh check          cargo check of the app (fast)
#   scripts/mac-check.sh test [filter]  cargo test of the app's library
#   scripts/mac-check.sh build          page (tsc + vite), chat server, debug app
#   scripts/mac-check.sh run            (re)start the debug app on the Mac screen, no Touch ID
#   scripts/mac-check.sh run-touchid    (re)start it asking for Touch ID (manual check)
#   scripts/mac-check.sh stop           quit the debug app
#   scripts/mac-check.sh log [n]        last n lines of the app's output
#   scripts/mac-check.sh eval '<js>'    run JS in the debug app's page, print {ok,value}
#   scripts/mac-check.sh shot <name>    the debug app's window into .screenshots/<name>.png
#
# `run` skips the Touch ID sheet of the launch (ARKADIA_MAC_SKIP_TOUCH_ID=1,
# read by debug builds only, src-tauri/src/mac_auth.rs): the Mac is often
# locked, nobody can answer it, and the window would stay hidden. `run-touchid`
# starts the same app with the sheet, for Alexis's finger; `stop` it after the
# check so no sheet stays on screen.
#
# eval and shot drive the page without the screen (the Mac is often locked):
# `eval` posts the JS to the debug-only bridge of the app (src-tauri/src/
# debug_bridge.rs, 127.0.0.1:47690 on the Mac, absent from release builds).
# The JS is an expression (`document.title`) or a function body with `return`
# (`const b = [...document.querySelectorAll('button')].find(b => b.textContent
# .includes('Terminal')); b.click(); return !!b`); async code may `await`.
# `shot` captures only that window (`screencapture -x -o -l<window number>`,
# which works on a locked screen) to /tmp/<name>.png on the Mac, then copies
# it here. The number comes from the bridge's /windows, else from CuaDriver's
# list_windows (the layer-0 window of the app's pid with the largest width).
#
# The copy keeps its own node_modules and target. The debug app is not a
# separate install: it has the installed app's identifier (com.trinitx.arkadia),
# so it shares its data. `store.json` (settings, projects, tabs to restore) is
# the same file, in ~/Library/Application Support/com.trinitx.arkadia, and the
# files in ~/Library/Application Support/Arkadia (accounts, credits, reminders,
# Claude's Chrome...) keep the same names. What is kept apart: its dates in
# `store.json` (`projectSyncDebug`), its server port and link file, and the
# debug mark that stops it exchanging settings or projects with a release build.
set -euo pipefail
cd "$(git rev-parse --show-toplevel)"

DEST='builds/arkadia-port-check'
STEP="${1:-check}"
shift || true

if [[ "$STEP" == eval ]]; then
  # The JS travels base64-encoded: it would not survive ssh's re-quoting.
  [[ -n "${1:-}" ]] || { echo "usage: $0 eval '<js>'"; exit 2; }
  set -- "$(printf '%s' "$1" | base64 | tr -d '\n')"
elif [[ "$STEP" == shot ]]; then
  NAME="${1:-}"
  [[ "$NAME" =~ ^[A-Za-z0-9._-]+$ ]] || { echo "usage: $0 shot <name> (letters, digits, . _ -)"; exit 2; }
  set -- "$NAME"   # nothing else reaches the Mac's shell
fi

if [[ "$STEP" != run && "$STEP" != run-touchid && "$STEP" != stop && "$STEP" != log && "$STEP" != eval && "$STEP" != shot ]]; then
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
  run|run-touchid)
    skip='ARKADIA_MAC_SKIP_TOUCH_ID=1'
    [ "$STEP" = run-touchid ] && skip=''
    pkill -f "$APP" 2>/dev/null; sleep 1
    /usr/local/bin/in-gui-session /bin/zsh -c "cd ~/builds/arkadia-port-check && $skip nohup '$APP' > '$LOG' 2>&1 &"
    sleep 6; pgrep -f "$APP" > /dev/null && echo "running" || { echo "not running"; tail -20 "$LOG"; } ;;
  stop)
    pkill -f "$APP" && echo "stopped" || echo "was not running" ;;
  log)
    grep -v '^\s*at ' "$LOG" | tail -n "${1:-40}" | cut -c1-300 ;;
  eval)
    printf '%s' "$1" | base64 -D | curl -sS --max-time 20 -X POST --data-binary @- http://127.0.0.1:47690/eval; echo ;;
  shot)
    pid=$(pgrep -f "$APP" | head -1)
    [ -n "$pid" ] || { echo "debug app not running"; exit 1; }
    # Only if the bridge's answer is this very app (another debug Arkadia may hold the port).
    win=$(curl -sS --max-time 5 http://127.0.0.1:47690/windows | jq -r --argjson pid "$pid" 'select(.pid == $pid) | .windows[] | select(.label == "main") | .windowNumber // empty' 2>/dev/null)
    if [ -z "$win" ]; then
      win=$(/Applications/CuaDriver.app/Contents/MacOS/cua-driver call list_windows "{\"pid\":$pid}" |
        jq -r '[.. | objects | select(has("layer") and .layer == 0)] | sort_by(-(.bounds.width // .width // 0)) | .[0] | (.window_id // .id // .windowNumber) // empty')
    fi
    [ -n "$win" ] || { echo "no window number for pid $pid"; exit 1; }
    /usr/local/bin/in-gui-session /usr/sbin/screencapture -x -o -l"$win" "/tmp/$1.png" || { echo "screencapture failed"; exit 1; }
    echo "window $win -> /tmp/$1.png" ;;
  *) echo "unknown step: $STEP"; exit 2 ;;
esac
REMOTE

if [[ "$STEP" == shot ]]; then
  mkdir -p .screenshots
  scp -q -o ConnectTimeout=20 "mac:/tmp/$NAME.png" ".screenshots/$NAME.png" && echo ".screenshots/$NAME.png"
fi
