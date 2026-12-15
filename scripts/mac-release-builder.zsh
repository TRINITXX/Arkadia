#!/bin/zsh
# The Mac half of scripts/mac-release.sh, which copies it to
# ~/builds/arkadia-release/builder.zsh and runs it there: builds every commit
# left in pending.tar, one at a time, newest only. See mac-release.sh.
set -u
setopt pipefail
export PATH=/opt/homebrew/opt/rustup/bin:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin
R="$HOME/builds/arkadia-release"
SRC="$R/src"
LOG="$R/build.log"
LOCK="$R/lock"
UPDATES="$HOME/Library/Application Support/Arkadia/updates"
SIGNING="$HOME/builds/arkadia-mac/signing"
KEYCHAIN="$SIGNING/arkadia-signing.keychain-db"
IDENTITY="Arkadia Local Signing"
APP_NAME="Arkadia.app"

# pc1 may be gone (dropped connection): the build goes on, its output is in
# the log anyway. HUP and PIPE stay ignored in the tools it starts.
trap '' HUP PIPE
say() { print -r -- "$*" 2> /dev/null; print -r -- "[$(date '+%F %T')] $*" >> "$LOG"; }

# The commit in building.tar: copy, dependencies, build, signature, staging.
# 0 when staged (or already staged), 1 on failure.
build_one() {
  local force=0
  tar -tf "$R/building.tar" .arkadia-release-force > /dev/null 2>&1 && force=1
  local sha
  sha=$(git get-tar-commit-id < "$R/building.tar")
  [[ -n $sha ]] || { say "no commit id in the archive"; return 1; }
  local ready="$UPDATES/ready"
  if (( ! force )) && [[ -d $ready/$APP_NAME ]] &&
     [[ "$(jq -r .commit "$ready/ready.json" 2> /dev/null)" == "$sha" ]]; then
    say "${sha:0:10} is already staged"
    rm -f "$R/building.tar"
    return 0
  fi
  local started=$SECONDS
  say "build ${sha:0:10} started"

  # Only the committed tree: extracted aside, then copied over src/ by
  # content (-c), so unchanged files keep their date and cargo and vite redo
  # only what changed. Build outputs and dependencies are not in the archive
  # and are kept.
  rm -rf "$R/incoming" && mkdir -p "$R/incoming" "$SRC"
  tar -xf "$R/building.tar" -C "$R/incoming" || { say "extraction failed"; return 1; }
  rm -f "$R/building.tar" "$R/incoming/.arkadia-release-force"
  rsync -rlc --delete --exclude node_modules --exclude /target --exclude /dist \
    --exclude /crates/terminal-renderer/pkg --exclude /src-tauri/gen \
    "$R/incoming/" "$SRC/" >> "$LOG" 2>&1 || { say "copy failed"; return 1; }
  rm -rf "$R/incoming"
  cd "$SRC" || return 1

  # Dependencies only when their lockfile changed.
  local stamp
  stamp=$(shasum -a 256 package.json pnpm-lock.yaml | shasum -a 256 | cut -c1-64)
  if [[ ! -d node_modules || "$(cat "$R/deps-page.stamp" 2> /dev/null)" != "$stamp" ]]; then
    say "pnpm install"
    # The Mac's pnpm (12) stops on dependencies' unapproved build scripts
    # (esbuild's, which vite does not need); pc1's pnpm 9 only skips them.
    pnpm install --frozen-lockfile --config.strict-dep-builds=false >> "$LOG" 2>&1 || { say "pnpm install failed"; return 1; }
    print -r -- "$stamp" > "$R/deps-page.stamp"
  fi
  # The page's tsc needs Node's types (chat-server/visualHtml.ts) that
  # package.json does not list: on pc1 they come from a parent folder
  # (C:\Users\TRINITX\node_modules\@types\node). Same here, a parent folder
  # of src/, with the lockfile's copy, until package.json lists @types/node.
  mkdir -p "$R/node_modules/@types"
  ln -sfn "$SRC/node_modules/.pnpm/node_modules/@types/node" "$R/node_modules/@types/node"
  stamp=$(shasum -a 256 chat-server/package.json chat-server/package-lock.json | shasum -a 256 | cut -c1-64)
  if [[ ! -d chat-server/node_modules || "$(cat "$R/deps-chat.stamp" 2> /dev/null)" != "$stamp" ]]; then
    say "chat-server npm ci"
    (cd chat-server && npm ci --no-audit --no-fund) >> "$LOG" 2>&1 || { say "chat-server npm ci failed"; return 1; }
    print -r -- "$stamp" > "$R/deps-chat.stamp"
  fi

  # The page (`pnpm build`: renderer wasm, tsc, vite) runs as tauri's
  # beforeBuildCommand. The app bundle only: no dmg.
  pnpm tauri build --bundles app --ci >> "$LOG" 2>&1 || { say "tauri build failed"; return 1; }
  local app="$SRC/target/release/bundle/macos/$APP_NAME"
  [[ -d $app ]] || { say "no $app after the build"; return 1; }

  # The stable identity, so the designated requirement names its certificate
  # (not a cdhash that changes at each build) and macOS keeps the app's
  # permissions. Entitlements, if the bundle ever has some, are kept.
  [[ -f $KEYCHAIN ]] || { say "no $KEYCHAIN: run scripts/mac-signing-setup.sh from pc1"; return 1; }
  security unlock-keychain -p "$(<"$SIGNING/keychain-pass")" "$KEYCHAIN" >> "$LOG" 2>&1 ||
    { say "keychain unlock failed"; return 1; }
  codesign --force --sign "$IDENTITY" --keychain "$KEYCHAIN" --timestamp=none \
    --preserve-metadata=entitlements "$app" >> "$LOG" 2>&1 || { say "codesign failed"; return 1; }
  codesign --verify --strict --deep "$app" >> "$LOG" 2>&1 || { say "signature check failed"; return 1; }
  local req
  req=$(codesign -dr - "$app" 2>&1 | grep '^designated')
  print -r -- "$req" >> "$LOG"
  [[ $req == *'certificate leaf = H"'* && $req != *cdhash* ]] ||
    { say "unexpected designated requirement: $req"; return 1; }

  # Staging: assembled in a hidden folder, then renamed to ready/.
  mkdir -p "$UPDATES"
  local tmp
  tmp=$(mktemp -d "$UPDATES/.staging.XXXXXX") || return 1
  ditto "$app" "$tmp/$APP_NAME" && codesign --verify --strict --deep "$tmp/$APP_NAME" ||
    { rm -rf "$tmp"; say "staging copy failed"; return 1; }
  local version identifier
  version=$(jq -r .version src-tauri/tauri.conf.json)
  identifier=$(defaults read "$tmp/$APP_NAME/Contents/Info.plist" CFBundleIdentifier)
  [[ -n $version && -n $identifier ]] || { rm -rf "$tmp"; say "no version or identifier"; return 1; }
  jq -n --arg commit "$sha" --arg version "$version" --arg identifier "$identifier" \
    --arg builtAt "$(date -u +%Y-%m-%dT%H:%M:%SZ)" \
    '{commit: $commit, version: $version, identifier: $identifier, builtAt: $builtAt}' \
    > "$tmp/ready.json" || { rm -rf "$tmp"; say "ready.json failed"; return 1; }
  chmod 755 "$tmp"
  local old="$UPDATES/.old.$$"
  if [[ -e $ready ]]; then
    mv "$ready" "$old" || { rm -rf "$tmp"; say "could not move the previous version aside"; return 1; }
  fi
  if ! mv "$tmp" "$ready"; then
    [[ -e $old ]] && mv "$old" "$ready"
    rm -rf "$tmp"
    say "staging rename failed"
    return 1
  fi
  rm -rf "$old"
  say "built ${sha:0:10} in $((SECONDS - started)) s, staged in $ready"
}

mkdir -p "$R"
rc=0
while true; do
  if ! shlock -f "$LOCK" -p $$; then
    say "a build is running: it will build the newest commit sent after it"
    exit 0
  fi
  trap 'rm -f "$LOCK"' EXIT
  trap 'exit 1' INT TERM
  # The log keeps its last 20000 lines (trimmed under the lock: no build
  # is writing to it).
  if [[ -f $LOG ]] && (( $(wc -l < "$LOG") > 20000 )); then
    tail -n 10000 "$LOG" > "$LOG.new" && mv "$LOG.new" "$LOG"
  fi
  # Leftovers of a build killed while staging. Killed between its two
  # renames: the previous version goes back to ready/.
  olds=("$UPDATES"/.old.*(N))
  if [[ ! -e $UPDATES/ready && ${#olds} -gt 0 ]]; then mv "${olds[1]}" "$UPDATES/ready"; fi
  rm -rf "$UPDATES"/.staging.*(N) "$UPDATES"/.old.*(N)
  if [[ -f $R/pending.tar ]]; then
    # Claimed: a commit sent from now on is a new pending.tar.
    if ! mv "$R/pending.tar" "$R/building.tar"; then
      say "cannot take $R/pending.tar"
      exit 1
    fi
    log_start=$(( $(cat "$LOG" 2> /dev/null | wc -l) + 1 ))
    if ! build_one; then
      rc=1
      print -r -- "errors of this build (full output: $LOG):" 2> /dev/null
      tail -n "+$log_start" "$LOG" | grep -E '^error|error\[|Error:|failed|-->' | tail -n 15 2> /dev/null
    fi
    rm -rf "$R/building.tar" "$R/incoming"
  fi
  rm -f "$LOCK"
  trap - EXIT
  # A commit sent while the lock was held: build it now.
  [[ -f $R/pending.tar ]] || break
done
exit $rc
