#!/usr/bin/env bash
# Builds the release Arkadia.app on the Mac from the last commit (never from
# uncommitted work), signs it with the stable identity and stages it for the
# in-app « Mettre à jour » button (docs/portage-mac.md, « Bouton « Mettre à
# jour » »). Run from pc1:
#
#   scripts/mac-release.sh              send HEAD, build it, wait (log tail on failure)
#   scripts/mac-release.sh --detach     send HEAD and return at once, the Mac builds alone
#   scripts/mac-release.sh --force      rebuild even if HEAD is the staged version
#   scripts/mac-release.sh status       staged version, build running or not
#   scripts/mac-release.sh log [n]      last n lines of the Mac's build log
#
# The Mac half is scripts/mac-release-builder.zsh, copied there at each run.
# On the Mac, ~/builds/arkadia-release holds:
#   src/          the tree of the last build, with its node_modules and cargo
#                 target kept for incremental builds (files gone from the repo
#                 are deleted, unchanged files keep their date)
#   pending.tar   the commit waiting to be built (`git archive HEAD`; with
#                 --force, it holds a .arkadia-release-force file too)
#   build.log     every build's output; lock: shlock file of the running build
# A request during a build replaces pending.tar and returns: the running build
# then builds it (only the newest commit sent, never one per request).
#
# The built app is signed with "Arkadia Local Signing" (scripts/mac-signing-
# setup.sh), then staged in ~/Library/Application Support/Arkadia/updates/
# ready/ (Arkadia.app + ready.json: commit, version, build time). The folder
# is assembled under another name and renamed: it is complete or absent.
#
# The installed app keeps running the chat server from src/ (chat.rs points at
# the build tree): a later build updates it before the app is updated.
set -euo pipefail
cd "$(git rev-parse --show-toplevel)"

REMOTE_DIR='builds/arkadia-release'
MODE=wait
FORCE=0
case "${1:-}" in
  status|log)
    STEP="$1"; shift
    if [[ $STEP == log ]]; then
      N="${1:-60}"
      [[ "$N" =~ ^[0-9]+$ ]] || { echo "usage: $0 log [lines]"; exit 2; }
      exec ssh -o ConnectTimeout=20 mac "tail -n $N ~/$REMOTE_DIR/build.log"
    fi
    exec ssh -o ConnectTimeout=20 mac /bin/zsh -s <<'REMOTE'
R=~/builds/arkadia-release
READY="$HOME/Library/Application Support/Arkadia/updates/ready/ready.json"
if [[ -f $READY ]]; then echo "staged: $(<"$READY")"; else echo "staged: none"; fi
pid=$(cat "$R/lock" 2> /dev/null)
if [[ -n $pid ]] && ps -p "$pid" > /dev/null 2>&1; then echo "building (pid $pid)"; else echo "no build running"; fi
[[ -f $R/pending.tar ]] && echo "queued: $(git get-tar-commit-id < "$R/pending.tar")"
true
REMOTE
    ;;
esac
for arg in "$@"; do
  case "$arg" in
    --detach) MODE=detach ;;
    --force) FORCE=1 ;;
    *) echo "usage: $0 [--detach] [--force] | status | log [lines]"; exit 2 ;;
  esac
done

SHA=$(git rev-parse HEAD)

# Sends a local file to ~/<path> on the Mac, under that name only once whole:
# written to a unique name, checked against pc1's sha256, then renamed (a
# dropped connection or a concurrent run never leaves a cut file there).
send() {
  local sum
  sum=$(sha256sum "$1" | cut -c1-64)
  ssh -o ConnectTimeout=20 mac "mkdir -p ~/$REMOTE_DIR && f=\$(mktemp ~/$2.XXXXXX) && cat > \"\$f\" &&
    [ \"\$(shasum -a 256 < \"\$f\" | cut -c1-64)\" = $sum ] && chmod 644 \"\$f\" && mv \"\$f\" ~/$2 ||
    { rm -f \"\$f\"; echo 'upload to the Mac incomplete' >&2; exit 1; }" < "$1"
}
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT

# The builder first (a running build keeps reading its own copy), then the
# commit. autocrlf off: the Mac gets the repo's bytes, not Windows line
# endings. --force travels inside the archive, with its commit.
tr -d '\r' < scripts/mac-release-builder.zsh > "$tmp/builder.zsh"
send "$tmp/builder.zsh" "$REMOTE_DIR/builder.zsh"
extra=()
[[ $FORCE == 1 ]] && extra=(--add-virtual-file=.arkadia-release-force:1)
git -c core.autocrlf=false archive --format=tar "${extra[@]}" -o "$tmp/commit.tar" "$SHA"
send "$tmp/commit.tar" "$REMOTE_DIR/pending.tar"
echo "sent ${SHA:0:10} to the Mac"

if [[ $MODE == detach ]]; then
  ssh -o ConnectTimeout=20 mac "nohup /bin/zsh ~/$REMOTE_DIR/builder.zsh < /dev/null > /dev/null 2>&1 &"
  echo "building in the background on the Mac ($0 status, $0 log)"
  exit 0
fi
# The build goes on if this connection drops (the builder ignores HUP and
# PIPE): `status` and `log` follow it then.
ssh -o ConnectTimeout=20 mac "/bin/zsh ~/$REMOTE_DIR/builder.zsh"
