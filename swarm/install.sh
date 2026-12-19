#!/bin/sh
# Installs a Blurit node for the current user on Linux or macOS, then starts it.
# No administrator rights, no Docker and no domain. Run it again to update.
#
#   curl -fsSL https://raw.githubusercontent.com/varadTheDeveloper/blurit/swarm-v5/swarm/install.sh | sh
#
# Everything lives in ~/.blurit-node. To uninstall, stop the node and delete
# that folder.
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
  command -v curl >/dev/null || fail "please install curl first"
  command -v tar >/dev/null || fail "please install tar first"
  umask 077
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
export PATH="$DIR/node-$NODE/bin:\$PATH"
export TOR_BIN="$DIR/tor-$TOR/tor/tor"
export LD_LIBRARY_PATH="$DIR/tor-$TOR/tor\${LD_LIBRARY_PATH:+:\$LD_LIBRARY_PATH}"
case "\${1:-}" in status|flagged|hide|audit|page|fingerprint) set -- "\$@" ;; *) set -- --tor --open "\$@" ;; esac
exec node "$DIR/app/blurit.js" --data "$DIR/data" "\$@"
START
  chmod 700 "$DIR/blurit"
  rm -rf "${W:?}"
  trap - EXIT
  echo
  echo "Installed. Start it any time with: $DIR/blurit"
  [ -n "${BLURIT_NO_START:-}" ] || exec "$DIR/blurit"
}
main
