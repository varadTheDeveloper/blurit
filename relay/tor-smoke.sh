#!/usr/bin/env bash
set -euo pipefail
umask 077

if [[ $# -ne 1 || ( $1 != --local && $1 != --live ) ]]; then
  printf '%s\n' 'Usage: bash tor-smoke.sh --local | --live' >&2
  exit 2
fi

mode=$1
script_dir=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)

if ! command -v node >/dev/null 2>&1; then
  printf '%s\n' 'FAIL: Node.js is required.' >&2
  exit 1
fi

tor_bin=
if [[ $mode == --live ]]; then
  if [[ $(uname -s) != Linux ]]; then
    printf '%s\n' 'FAIL: live verification requires Linux.' >&2
    exit 1
  fi
  if ! tor_bin=$(type -P -- "${TOR_BIN:-tor}") || [[ ! -x $tor_bin ]]; then
    printf '%s\n' 'FAIL: Tor is required. Install Tor or set TOR_BIN.' >&2
    exit 1
  fi
  if [[ $tor_bin != /* ]]; then
    tor_bin=$PWD/$tor_bin
  fi
  if ! type -P curl >/dev/null 2>&1; then
    printf '%s\n' 'FAIL: curl is required for live verification.' >&2
    exit 1
  fi
fi

work=$(mktemp -d /tmp/blurit-smoke.XXXXXXXXXX)
pid=

cleanup() {
  local status=$?
  trap - EXIT INT TERM HUP
  if [[ -n $pid ]]; then
    kill -TERM "$pid" 2>/dev/null || true
    wait "$pid" 2>/dev/null || true
  fi
  if [[ $work == /tmp/blurit-smoke.?????????? ]]; then
    rm -rf -- "$work" || status=1
  else
    status=1
  fi
  exit "$status"
}

trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
trap 'exit 129' HUP

env -i \
  PATH="$PATH" \
  HOME="$work" \
  TMPDIR="$work" \
  LC_ALL=C \
  TOR_BIN="$tor_bin" \
  node "$script_dir/tor-smoke.js" "$mode" &
pid=$!

status=0
wait "$pid" || status=$?
pid=
exit "$status"
