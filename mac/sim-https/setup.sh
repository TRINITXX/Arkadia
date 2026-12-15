#!/bin/zsh
# Installs the https relay of serve-sim (proxy.mjs) on the Mac, and starts it
# at login. Runs on the Mac, from the repo's mac/sim-https folder (over SSH
# from pc1: `ssh mac 'zsh "<this folder>/setup.sh"'`). Safe to run again: the
# certificate is kept, the relay restarted.
#
# Last step, by hand and once: trust the certificate. macOS asks Alexis for
# Touch ID or his password in a window of his session:
#   /usr/local/bin/in-gui-session security add-trusted-cert -r trustRoot \
#     -p ssl -k ~/Library/Keychains/login.keychain-db ~/builds/sim-https/cert.pem
set -euo pipefail

SRC=${0:A:h}
DIR="$HOME/builds/sim-https"
LABEL=fr.ariasolutions.sim-https
PLIST="$HOME/Library/LaunchAgents/$LABEL.plist"
NODE=/opt/homebrew/bin/node

mkdir -p "$DIR" "$HOME/Library/LaunchAgents"
cp "$SRC/proxy.mjs" "$SRC/policy.mjs" "$DIR/"

# localhost only, 825 days: the longest macOS accepts for a TLS server.
if [[ ! -f $DIR/cert.pem || ! -f $DIR/key.pem ]]; then
  # The key is never readable by others, not even while written.
  umask 077
  cfg=$(mktemp)
  cat >"$cfg" <<'EOF'
[req]
distinguished_name = dn
prompt = no
[dn]
CN = localhost
[v3]
subjectAltName = DNS:localhost, IP:127.0.0.1, IP:::1
extendedKeyUsage = serverAuth
basicConstraints = critical, CA:FALSE
keyUsage = critical, digitalSignature
EOF
  openssl req -x509 -newkey rsa:2048 -nodes \
    -keyout "$DIR/key.pem" -out "$DIR/cert.pem" -days 825 -sha256 \
    -config "$cfg" -extensions v3
  rm -f "$cfg"
  chmod 600 "$DIR/key.pem"
  echo "new certificate: trust it (see the head of this script)"
fi

cat >"$PLIST" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>$LABEL</string>
  <key>ProgramArguments</key>
  <array><string>$NODE</string><string>$DIR/proxy.mjs</string></array>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>ThrottleInterval</key><integer>10</integer>
  <key>StandardErrorPath</key><string>$DIR/proxy.log</string>
</dict>
</plist>
EOF

uid=$(id -u)
sudo launchctl bootout "gui/$uid/$LABEL" 2>/dev/null || true
# launchd refuses a bootstrap while the old relay is still unloading.
for _ in {1..20}; do
  sudo launchctl print "gui/$uid/$LABEL" >/dev/null 2>&1 || break
  sleep 0.5
done
sudo launchctl bootstrap "gui/$uid" "$PLIST"
echo "relay started: https://localhost:3201"
