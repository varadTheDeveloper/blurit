#!/bin/sh
# Removes a node that install.sh made. Started by: ~/.blurit-node/blurit uninstall
# It deletes only what the installer created, never other files in that folder.
set -eu

# Wrapped in a function, because this file deletes itself.
main() {
  DIR=${1:-}
  [ -n "$DIR" ] && [ -f "$DIR/app/blurit.js" ] || { echo "There is no Blurit node here." >&2; exit 1; }
  units="${XDG_CONFIG_HOME:-$HOME/.config}/systemd/user"
  mine() { [ -f "$units/$1.service" ] && grep -qF "\"$DIR/" "$units/$1.service"; }
  if ! mine blurit && "$DIR/blurit" status >/dev/null 2>&1; then
    echo "Your node is still running. Close its window first, then run this again." >&2
    exit 1
  fi
  echo "This deletes your Blurit node from this computer."
  echo "Its Tor address will be gone forever. Posts stay on other people's nodes."
  printf 'Type yes to delete it: '
  answer=
  read -r answer || true
  [ "$answer" = yes ] || { echo; echo "Nothing was deleted."; exit 1; }
  site=
  [ ! -f "$DIR/data/website" ] || site=$(cat "$DIR/data/website")
  for unit in blurit-web blurit; do
    mine $unit || continue
    systemctl --user disable --now $unit >/dev/null 2>&1 || true
    rm -f "$units/$unit.service"
  done
  systemctl --user daemon-reload >/dev/null 2>&1 || true
  cd /
  rm -rf "$DIR/app" "$DIR/app.old" "$DIR/data" "$DIR/web" "$DIR/blurit" \
    "$DIR"/node-v[0-9]* "$DIR"/tor-[0-9]* "$DIR"/caddy-[0-9]* "$DIR"/install.??????
  rmdir "$DIR" 2>/dev/null || echo "Other files in $DIR were kept."
  echo "Done. Blurit is gone from this computer."
  [ -z "$site" ] || echo "Your website $site is closed. You can now delete its DNS record where you bought the domain."
  exit 0
}
main "$@"
