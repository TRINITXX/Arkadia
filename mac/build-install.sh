#!/bin/zsh
# Builds Arkadia for the Mac and installs it as /Applications/Arkadia.app.
# Runs on the Mac (over SSH from pc1: `ssh mac ~/builds/bin/arkadia-mac-build.sh`).
#
# Sources: the repo's mac/ folder as Syncthing brings it from pc1, copied to
# ~/builds/arkadia-mac/src first, so no build output lands in ~/Projets (it
# syncs back to pc1). With --no-sync, builds what src already holds (pushed
# there by pc1 with tar, when Syncthing has not caught up yet).
# pc1's terminal emulator files the app includes by #[path]
# (src-tauri/src/main.rs) are copied to ~/builds/arkadia-mac/src-tauri/src,
# where the same relative path finds them.
# With --open, opens the app once installed (Touch ID is asked).
#
# Signature: "Arkadia Local Signing", a self-signed identity in a keychain of
# its own (~/builds/arkadia-mac/signing). It stays the same from one build to
# the next, so macOS keeps the app's permissions. Without it: ad hoc.
set -euo pipefail

ORIGIN="$HOME/Projets/Claude Desktop/Arkadia/mac"
WORK="$HOME/builds/arkadia-mac"
SRC="$WORK/src"
SHARED_FROM="$ORIGIN/../src-tauri/src"
SHARED_TO="$WORK/src-tauri/src"
SHARED=(render_payload.rs terminal_state.rs)
SIGNING="$WORK/signing"
KEYCHAIN="$SIGNING/arkadia-signing.keychain-db"
IDENTITY="Arkadia Local Signing"
APP_NAME="Arkadia.app"
DEST="/Applications/$APP_NAME"

export PATH="/opt/homebrew/opt/rustup/bin:/opt/homebrew/bin:/usr/bin:/bin:/usr/sbin:/sbin"
export CARGO_TARGET_DIR="$WORK/target"

sync=1
open_after=0
for arg in "$@"; do
  case $arg in
    --no-sync) sync=0 ;;
    --open) open_after=1 ;;
    *) echo "usage: $0 [--no-sync] [--open]" >&2; exit 2 ;;
  esac
done

mkdir -p "$SRC"
if (( sync )); then
  rsync -a --delete --exclude target --exclude gen "$ORIGIN/" "$SRC/"
  mkdir -p "$SHARED_TO"
  for file in $SHARED; do
    cp "$SHARED_FROM/$file" "$SHARED_TO/$file"
  done
fi

cd "$SRC/src-tauri"
npx --yes @tauri-apps/cli@2 build --bundles app --ci
APP="$CARGO_TARGET_DIR/release/bundle/macos/$APP_NAME"

if [[ -f $KEYCHAIN ]]; then
  security unlock-keychain -p "$(<"$SIGNING/keychain-pass")" "$KEYCHAIN"
  codesign --force --sign "$IDENTITY" --keychain "$KEYCHAIN" --timestamp=none "$APP"
else
  echo "warning: no $KEYCHAIN, ad hoc signature (macOS forgets the app's permissions at each build)" >&2
  codesign --force --sign - "$APP"
fi
codesign --verify --strict "$APP"

# A running copy is quit first (its window place since launch is then not saved).
if pkill -f "^$DEST/Contents/MacOS/"; then
  echo "Arkadia was running: quit, reopen it to use the new build."
  sleep 1
fi
# A leftover of an interrupted run would be merged into: start from nothing.
rm -rf "$DEST.new"
ditto "$APP" "$DEST.new"
rm -rf "$DEST"
mv "$DEST.new" "$DEST"
codesign --verify --strict "$DEST"
# The Dock and Finder pick up the new icon and version.
/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister -f "$DEST"
echo "installed $DEST"

if (( open_after )); then
  open "$DEST"
fi
