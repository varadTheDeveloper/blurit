#!/bin/sh
# Installs a Blurit node for the current user on Linux or macOS, then starts it.
# No administrator rights, no Docker and no domain. Run it again to update.
#
#   curl -fsSL https://raw.githubusercontent.com/varadTheDeveloper/blurit/swarm-v5/swarm/install.sh | sh
#
# Everything lives in ~/.blurit-node. To uninstall: ~/.blurit-node/blurit uninstall
# On a server without a screen the node runs in the background as
# a service of your own user: ~/.config/systemd/user/blurit.service
set -eu

RELEASE_KEY=dDe0H9ome3HOonWDKrAp9RBw6dUq9C40x8ofKerWmmk
SOURCE=${BLURIT_SOURCE:-https://codeload.github.com/varadTheDeveloper/blurit/tar.gz/refs/heads/swarm-v5}
DIR=${BLURIT_HOME:-$HOME/.blurit-node}
NODE=v24.24.0
TOR=16.0.4

fail() { echo "Blurit: $1" >&2; exit 1; }

# Wrapped in a function so that a download cut off halfway runs nothing.
main() {
  case "$(uname -s)-$(uname -m)" in
    Linux-x86_64)
      P=linux-x64 NH=dde10a3a9dc4b3a942ecd0aef322dd9ed3ad869eebe7988cfba8101efd6ea937
      T=linux-x86_64 TH=a5ac5838df392c793e98170ff86b4de01d85e9ac11a6471e5c8b6b60c83fc6c7 ;;
    Linux-aarch64|Linux-arm64)
      P=linux-arm64 NH=b6f6681e3560e4d61ffbcd6686e25640624276f4b6b28015647bbeee0fb9a5a8
      T=linux-aarch64 TH=e0d3c391e5e94a9052e2a88c3d37548923b6f4a1b6011645d399a0ee7932ce98 ;;
    Darwin-x86_64)
      P=darwin-x64 NH=584e8ea7a28ae61bd74d550c23883026b6febf7c0def35588a0ff62128875272
      T=macos-x86_64 TH=ef8d2b4e251b4649816caccac4b1006c0b44aa1d61ee7f08f3e10bb7724a6fd0 ;;
    Darwin-arm64)
      P=darwin-arm64 NH=a729e07b7a04780eaf657544ab0a6d6c25a64a06f835cbc4caf50d9fe4126e14
      T=macos-aarch64 TH=cad68d130daeaa24a10a6dd3c42174f5c20cbc0a91e84a9e0a88422fafebf0c8 ;;
    *) fail "this computer is not supported yet" ;;
  esac
  missing=
  for tool in curl tar gzip; do command -v "$tool" >/dev/null || missing="$missing $tool"; done
  if [ -n "$missing" ]; then
    how="Install$missing"
    if command -v dnf >/dev/null; then how="Run: sudo dnf install -y$missing"
    elif command -v apt-get >/dev/null; then how="Run: sudo apt-get install -y$missing"; fi
    fail "this computer is missing:$missing. $how. Then run the Blurit command again."
  fi
  umask 077
  # Shown to people, who may share a screenshot. Leave the user name out.
  case "$DIR" in "$HOME"/*) SHOWN="~${DIR#"$HOME"}" ;; *) SHOWN=$DIR ;; esac
  mkdir -p "$DIR"
  W=$(mktemp -d "$DIR/install.XXXXXX")
  trap 'rm -rf "${W:?}"' EXIT

  fetch() { # address, file, SHA-256
    curl -fsSL --proto '=https' --retry 3 -o "$W/$2" "$1" || fail "could not download $1"
    if command -v sha256sum >/dev/null; then got=$(sha256sum "$W/$2"); else got=$(shasum -a 256 "$W/$2"); fi
    [ "${got%% *}" = "$3" ] || fail "$2 does not match its known checksum. Nothing was installed."
  }

  if [ ! -x "$DIR/node-$NODE/bin/node" ]; then
    echo "Downloading Node.js..."
    fetch "https://nodejs.org/dist/$NODE/node-$NODE-$P.tar.gz" node.tgz "$NH"
    mkdir "$W/node" && tar xzf "$W/node.tgz" -C "$W/node" --strip-components=1
    "$W/node/bin/node" --version >/dev/null 2>&1 ||
      fail "Node.js cannot start here. On Debian or Ubuntu run: sudo apt install libatomic1"
    mv "$W/node" "$DIR/node-$NODE"
  fi
  if [ ! -x "$DIR/tor-$TOR/tor/tor" ]; then
    echo "Downloading Tor..."
    fetch "https://archive.torproject.org/tor-package-archive/torbrowser/$TOR/tor-expert-bundle-$T-$TOR.tar.gz" tor.tgz "$TH"
    mkdir "$W/tor" && tar xzf "$W/tor.tgz" -C "$W/tor"
    mv "$W/tor" "$DIR/tor-$TOR"
  fi

  echo "Downloading Blurit..."
  case "$SOURCE" in
    https://*) curl -fsSL --proto '=https' --retry 3 -o "$W/src.tgz" "$SOURCE" || fail "could not download Blurit" ;;
    *) cp "$SOURCE" "$W/src.tgz" ;;
  esac
  mkdir "$W/src" && tar xzf "$W/src.tgz" -C "$W/src" --strip-components=1
  [ -f "$W/src/swarm/RELEASE.json" ] || fail "the download is incomplete"
  PATH="$DIR/node-$NODE/bin:$PATH"
  export PATH
  # This check comes from the installer, not from the code it is checking.
  node - "$W/src/swarm" "$RELEASE_KEY" <<'CHECK' || fail "this copy is not a genuine release. Nothing was installed."
const c = require('crypto'), f = require('fs'), p = require('path'), [dir, key] = process.argv.slice(2);
const r = JSON.parse(f.readFileSync(p.join(dir, 'RELEASE.json'), 'utf8'));
const body = JSON.stringify(['blurit/5/release', r.version, Object.entries(r.files), Object.entries(r.page)]);
const pub = { key: { kty: 'OKP', crv: 'Ed25519', x: key }, format: 'jwk' };
if (!c.verify(null, Buffer.from(body), pub, Buffer.from(r.sig, 'base64url'))) { console.error('Bad signature'); process.exit(1); }
const list = (d, b = '') => f.readdirSync(d, { withFileTypes: true }).flatMap(e => {
  if (!e.isFile() && !e.isDirectory()) { console.error('Unexpected link: ' + b + e.name); process.exit(1); }
  return e.isDirectory() ? list(p.join(d, e.name), b + e.name + '/') : [b + e.name];
});
const have = list(dir).filter(n => n !== 'RELEASE.json'), want = Object.keys(r.files);
const bad = [...new Set([...have, ...want])].filter(n => !have.includes(n) || !want.includes(n) ||
  c.createHash('sha256').update(f.readFileSync(p.join(dir, n))).digest('hex') !== r.files[n]);
if (bad.length) { console.error('Changed: ' + bad.join(', ')); process.exit(1); }
console.log('Genuine Blurit ' + r.version);
CHECK
  (cd "$W/src/swarm" && npm_config_cache="$W/npm" npm ci --ignore-scripts --omit=dev --no-fund --no-audit --loglevel=error >"$W/log" 2>&1) ||
    { tail -5 "$W/log" >&2; fail "could not install the libraries"; }
  # Swap in the new version only after everything above worked.
  rm -rf "${DIR:?}/app.old"
  [ ! -d "$DIR/app" ] || mv "$DIR/app" "$DIR/app.old"
  mv "$W/src/swarm" "$DIR/app"

  cat > "$DIR/blurit" <<START
#!/bin/sh
# Starts your node. Any extra options are passed on, for example: blurit status
export BLURIT_DIR="$DIR"
export PATH="$DIR/node-$NODE/bin:\$PATH"
export TOR_BIN="$DIR/tor-$TOR/tor/tor"
export LD_LIBRARY_PATH="$DIR/tor-$TOR/tor\${LD_LIBRARY_PATH:+:\$LD_LIBRARY_PATH}"
case "\${1:-}" in
  start|stop|restart) exec systemctl --user "\$1" blurit ;;
  log) exec journalctl --user -u blurit -n 50 --no-pager ;;
  uninstall) exec sh "$DIR/app/uninstall.sh" "$DIR" ;;
  address) exec sed 's|^|http://|' "$DIR/data/tor/onion/hostname" ;;
esac
case "\${1:-}" in status|flagged|hide|website|audit|page|fingerprint) set -- "\$@" ;; *) set -- --tor --open "\$@" ;; esac
exec node "$DIR/app/blurit.js" --data "$DIR/data" "\$@"
START
  chmod 700 "$DIR/blurit"
  rm -rf "${W:?}"
  trap - EXIT
  echo
  if [ -n "${BLURIT_NO_START:-}" ]; then echo "Installed. Start it any time with: $SHOWN/blurit"; return; fi
  if background; then service; return; fi
  echo "Installed. Your node starts now, and the board opens in your browser."
  echo
  echo "Start it again: $SHOWN/blurit"
  echo "More commands, for a second terminal window:"
  everyday
  if grep -qi microsoft /proc/version 2>/dev/null; then
    echo
    echo "This is Linux inside Windows. Run Blurit once per computer: here or in Windows, not both."
  fi
  echo
  exec "$DIR/blurit"
}

everyday() {
  echo "Check it:       $SHOWN/blurit status"
  echo "See reports:    $SHOWN/blurit flagged"
  echo "Hide a post:    $SHOWN/blurit hide KEY"
  echo "Delete Blurit:  $SHOWN/blurit uninstall"
}

# A server has no screen and its terminal closes when you log out.
background() {
  [ "$(uname -s)" = Linux ] && [ -z "${DISPLAY:-}${WAYLAND_DISPLAY:-}" ] &&
    command -v systemctl >/dev/null && systemctl --user show-environment >/dev/null 2>&1
}

service() {
  units="${XDG_CONFIG_HOME:-$HOME/.config}/systemd/user"
  mkdir -p "$units"
  cat > "$units/blurit.service" <<UNIT
[Unit]
Description=Blurit node

[Service]
ExecStart="$DIR/blurit" --no-open ${BLURIT_ARGS:-}
Restart=always
RestartSec=30
KillMode=mixed

[Install]
WantedBy=default.target
UNIT
  systemctl --user daemon-reload
  systemctl --user enable blurit >/dev/null 2>&1
  systemctl --user restart blurit
  stays=yes
  loginctl enable-linger "$(id -un)" 2>/dev/null || stays=no
  echo "No screen found, so your node runs in the background. Connecting to Tor..."
  i=0
  until curl -fsS -m 3 -o /dev/null http://127.0.0.1:8800/v5/node 2>/dev/null; do
    i=$((i + 1))
    [ "$i" -lt 240 ] || fail "the node did not start. See: $SHOWN/blurit log"
    sleep 1
  done
  echo
  echo "Your node is running. Open this address in Tor Browser on any computer:"
  echo "  $("$DIR/blurit" address)"
  echo
  echo "Stop it:        $SHOWN/blurit stop"
  echo "Start it:       $SHOWN/blurit start"
  everyday
  if [ -f "$DIR/data/website" ]; then echo; "$DIR/blurit" website || true
  else echo "Have a domain? Open your node to normal browsers: $SHOWN/blurit website DOMAIN"; fi
  [ "$stays" = yes ] || echo "To keep it running after you log out, run: sudo loginctl enable-linger $(id -un)"
}
main
