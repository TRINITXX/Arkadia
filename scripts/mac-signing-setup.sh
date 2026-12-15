#!/usr/bin/env bash
# Makes sure the Mac has Arkadia's stable code-signing identity, then proves
# codesign can use it over SSH without any dialog. Run from pc1, as often as
# wanted: an identity already there is kept (a new one would change the apps'
# designated requirement and macOS would forget their permissions: microphone,
# Accessibility, Screen Recording).
#
#   scripts/mac-signing-setup.sh
#
# The identity: "Arkadia Local Signing", a self-signed certificate (code
# signing only, 20 years) and its key, alone in a keychain of their own,
# ~/builds/arkadia-mac/signing/arkadia-signing.keychain-db on the Mac. Its
# random password is in keychain-pass next to it (mode 600, never printed). The
# Mac shell's build (mac/build-install.sh) and the unified app's release build
# (scripts/mac-release.sh) sign with it.
#
# Neither the user's keychain search list nor the system trust settings are
# touched: codesign finds the identity with --keychain, signs with an
# untrusted self-signed certificate, and the designated requirement it writes
# pins the certificate (`certificate leaf = H"…"`), trusted or not. A locked
# keychain in the search list could make other apps ask for its password
# after a restart.
set -euo pipefail

ssh -o ConnectTimeout=20 mac /bin/zsh -s <<'REMOTE'
set -euo pipefail
DIR="$HOME/builds/arkadia-mac/signing"
KEYCHAIN="$DIR/arkadia-signing.keychain-db"
PASS_FILE="$DIR/keychain-pass"
IDENTITY="Arkadia Local Signing"
OPENSSL=/usr/bin/openssl   # LibreSSL: its PKCS#12 algorithms are the ones `security import` reads

umask 077
mkdir -p "$DIR"
chmod 700 "$DIR"

if [[ ! -f $KEYCHAIN ]]; then
  [[ -s $PASS_FILE ]] || "$OPENSSL" rand -base64 36 | tr -d '\n' > "$PASS_FILE"
  chmod 600 "$PASS_FILE"
  # Everything is made in a work folder and moved in place only once the
  # identity is in the keychain: a failed run leaves nothing to "keep".
  # create-keychain also adds the keychain to the search list: the list is put
  # back, failure included.
  work=$(mktemp -d "$DIR/new.XXXXXX")
  search=("${(@f)$(security list-keychains -d user | sed -e 's/^ *"//' -e 's/"$//')}")
  trap '[[ -s $work/err ]] && cat "$work/err" >&2
    security list-keychains -d user -s "${search[@]}"; rm -rf "$work"' EXIT
  cat > "$work/req.cnf" <<CNF
[req]
distinguished_name = dn
x509_extensions = ext
prompt = no
[dn]
CN = $IDENTITY
[ext]
basicConstraints = critical, CA:false
keyUsage = critical, digitalSignature
extendedKeyUsage = critical, codeSigning
subjectKeyIdentifier = hash
CNF
  "$OPENSSL" req -x509 -newkey rsa:2048 -nodes -days 7300 -config "$work/req.cnf" \
    -keyout "$work/key.pem" -out "$work/cert.pem" 2> "$work/err"
  "$OPENSSL" rand -hex 24 > "$work/p12-pass"
  "$OPENSSL" pkcs12 -export -inkey "$work/key.pem" -in "$work/cert.pem" -name "$IDENTITY" \
    -passout "file:$work/p12-pass" -out "$work/identity.p12" 2> "$work/err"
  new_keychain="$work/arkadia-signing.keychain-db"
  security create-keychain -p "$(<"$PASS_FILE")" "$new_keychain" 2> "$work/err"
  security list-keychains -d user -s "${search[@]}"
  security unlock-keychain -p "$(<"$PASS_FILE")" "$new_keychain" 2> "$work/err"
  security import "$work/identity.p12" -k "$new_keychain" -f pkcs12 \
    -P "$(<"$work/p12-pass")" -T /usr/bin/codesign > /dev/null 2> "$work/err"
  security lock-keychain "$new_keychain"
  mv "$work/cert.pem" "$DIR/cert.pem"
  mv "$new_keychain" "$KEYCHAIN"
  : > "$work/err"
  rm -rf "$work"
  trap - EXIT
  echo "created the identity \"$IDENTITY\" in $KEYCHAIN"
else
  echo "identity keychain already there: $KEYCHAIN (kept)"
fi
chmod 600 "$PASS_FILE" "$KEYCHAIN"

# No lock after a delay or on sleep: a build started at night must not find it
# locked (it is unlocked again before each signature anyway). Settings change
# only on an unlocked keychain.
security unlock-keychain -p "$(<"$PASS_FILE")" "$KEYCHAIN"
security set-keychain-settings "$KEYCHAIN"
# codesign may use the key without the "allow access" dialog, which nobody can
# answer over SSH.
security set-key-partition-list -S apple-tool:,apple:,codesign: -s \
  -k "$(<"$PASS_FILE")" "$KEYCHAIN" > /dev/null

hash=$(security find-identity -p codesigning "$KEYCHAIN" |
  awk -v id="\"$IDENTITY\"" 'index($0, id) { print $2; exit }')
[[ -n $hash ]] || { echo "no \"$IDENTITY\" identity in $KEYCHAIN" >&2; exit 1; }
echo "identity: $hash \"$IDENTITY\""

# Proof: sign a throwaway binary the way the builds do, over this very SSH.
probe=$(mktemp -d)
trap 'rm -rf "$probe"' EXIT
cp /usr/bin/true "$probe/arkadia-signing-probe"
codesign --force --sign "$hash" --keychain "$KEYCHAIN" --timestamp=none \
  -i com.trinitx.arkadia.signing-probe "$probe/arkadia-signing-probe" 2> "$probe/err" ||
  { cat "$probe/err" >&2; exit 1; }
codesign --verify --strict "$probe/arkadia-signing-probe"
codesign -dr - "$probe/arkadia-signing-probe" 2>&1 | grep '^designated'
REMOTE
