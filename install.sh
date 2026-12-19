#!/usr/bin/env bash
set -Eeuo pipefail
umask 022
export PATH=/usr/sbin:/usr/bin:/sbin:/bin LC_ALL=C
unset CDPATH NODE_OPTIONS NODE_PATH NPM_CONFIG_PREFIX npm_config_prefix
unset PGHOST PGPORT PGUSER PGDATABASE PGPASSWORD PGSERVICE PGPASSFILE PGOPTIONS

readonly APP=/opt/blurit
readonly NODE=node-v26.15.1-linux-x64
readonly NODE_URL="https://nodejs.org/dist/v26.15.1/$NODE.tar.xz"
readonly NODE_SHA=382e7f8a496c242fcfa2063d23d7904cb5b0629a6cb059e26548f047511e41ae
readonly CADDY_URL=https://github.com/caddyserver/caddy/releases/download/v2.11.9/caddy_2.11.9_linux_amd64.deb
readonly CADDY_SHA=bbea4aeaadc86b233c168cc33bad9daa1cbce756dc08949b783b45398f8e65cb
readonly BUILDER=blurit-build
readonly PG=/etc/postgresql/16/main
readonly -a SERVICES=(blurit@publisher.service blurit@entry.service caddy.service)
WORK= STEP=preflight DATABASE=sqlite SEED=off
MASKED=0 BUILD_CREATED=0

say() { printf '%s\n' "$*"; }
die() { printf '\nStopped. %s\n' "$*" >&2; exit 1; }
ask() { IFS= read -r -p "$1 " REPLY || die "Input closed."; }
fresh() { [[ ! -e "$1" && ! -L "$1" ]] || die "Found $1. Existing files will not be replaced."; }

cleanup() {
    local result=$?
    trap - EXIT ERR INT TERM HUP
    set +e
    if (( MASKED )); then
        systemctl unmask --runtime caddy.service || say "Run sudo systemctl unmask --runtime caddy.service"
    fi
    if (( BUILD_CREATED )); then
        userdel "$BUILDER" || say "Check the temporary $BUILDER account."
    fi
    [[ "$WORK" == /var/tmp/blurit-install.???????? ]] && rm -rf -- "$WORK"
    if (( result != 0 )) && [[ -n "$WORK" ]]; then
        say "Some steps may have completed. Preserve existing configuration and keys."
    fi
    exit "$result"
}
trap cleanup EXIT
trap 'die "Failed during $STEP (line $LINENO). Check the preceding message."' ERR
trap 'exit 130' INT
trap 'exit 143' TERM
trap 'exit 129' HUP

health() {
    [[ -f "$APP/deploy/health.mjs" && -d /etc/blurit ]] || die "No configured Blurit installation found."
    cd "$APP"
    env -i PATH="$PATH" HOME=/root LC_ALL=C /usr/bin/node deploy/health.mjs "$@"
}

(( $# <= 1 )) || die "Use ./install.sh --help"
case "${1:-}" in
    --help|-h) say "Usage: sudo ./install.sh | ./install.sh --plan | sudo ./install.sh --status"; exit 0 ;;
    --plan)
        cat <<'EOF'
Blurit installation preview — no changes
Use a fresh Ubuntu 24.04 amd64 VPS with systemd and a domain you control.
1. Check existing sites, accounts, files, ports and committed relay code.
2. Choose a domain, SQLite (default) or new local PostgreSQL, and federation.
3. Verify two direct public IPv4 records and ask for final confirmation.
4. Install Ubuntu dependencies, verified Node.js 26.15.1 and Caddy 2.11.9.
5. Install production dependencies under a temporary unprivileged account.
6. Create separate service accounts, private state, keys and configuration.
7. Validate offline, start both services and Caddy, then test HTTPS and the board.
Locations include /opt/blurit, /opt/node-v26.15.1-linux-x64, /usr/bin/node,
 /etc/blurit, /etc/caddy, /etc/systemd/system and /var/lib/blurit-{entry,publisher}.
Allow inbound TCP 80 and 443. Firewall rules remain unchanged.
Federation shares public posts in both directions. Copies may persist permanently.
One server can correlate entry and publisher activity. Use this setup for testing.
EOF
        exit 0 ;;
    --status) (( EUID == 0 )) || die "Run sudo ./install.sh --status"; health --status; exit 0 ;;
    "") ;;
    *) die "Unknown option. Use ./install.sh --help." ;;
esac

(( EUID == 0 )) || die "Run sudo ./install.sh"
[[ -t 0 && -t 1 ]] || die "Open an interactive terminal to run setup."
grep -qx 'ID=ubuntu' /etc/os-release && grep -Eq '^VERSION_ID="?24\.04"?$' /etc/os-release &&
    [[ $(dpkg --print-architecture) == amd64 && $(cat /proc/1/comm) == systemd ]] ||
    die "Use Ubuntu 24.04 amd64 running systemd."
for command in git python3 ss flock runuser getent systemctl tar sha256sum; do
    command -v "$command" >/dev/null || die "Missing $command. Install it before continuing."
done
REPO=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)
OWNER=$(stat -c %U "$REPO/.git") || die "Run from a Git clone of Blurit."
repo() {
    runuser -u "$OWNER" -- env -i PATH="$PATH" HOME=/nonexistent GIT_CONFIG_NOSYSTEM=1 \
        GIT_CONFIG_GLOBAL=/dev/null GIT_OPTIONAL_LOCKS=0 git -C "$REPO" -c core.fsmonitor=false "$@"
}
COMMIT=$(repo rev-parse --verify 'HEAD^{commit}') || die "Cannot read the committed release."
[[ -z $(repo status --porcelain --untracked-files=no -- relay) ]] || die "Commit or restore changes to tracked relay files."
for file in package.json package-lock.json server.js entry-server.js open-operator.js network-client.js \
    deploy/{configure.mjs,health.mjs,check.js,Caddyfile,blurit@.service}; do
    repo cat-file -e "$COMMIT:relay/$file" || die "Missing committed relay/$file."
done
repo ls-tree -r "$COMMIT" -- relay | awk '$1 !~ /^100(644|755)$/ {bad=1} END {exit bad}' ||
    die "The relay contains symbolic links or submodules."

conflicts() {
    local path account port packages
    local -a accounts=(blurit-entry blurit-publisher "$BUILDER" caddy) ports=(80 443 8787 8790)
    for path in "$APP" /etc/blurit /var/lib/blurit-* /opt/"$NODE" /usr/bin/node \
        /etc/{caddy,nginx,apache2,lighttpd,traefik,haproxy} /var/{lib,log}/caddy /var/www/html \
        /usr/{local/,}bin/caddy /{etc,run,usr/lib}/systemd/system/{blurit,caddy}*; do fresh "$path"; done
    packages=$(dpkg-query -W -f='${Package} ${db:Status-Abbrev}\n')
    if grep -Eq '^(caddy|nginx|apache2|lighttpd|haproxy|nodejs) [^pu]' <<<"$packages"; then
        die "An existing web server or Node.js package was found. Use a fresh VPS."
    fi
    if [[ "$DATABASE" == postgres ]]; then
        for path in /etc/postgresql* /var/lib/postgresql /run/postgresql /usr/lib/postgresql \
            /{etc,run,usr/lib}/systemd/system/postgresql*; do fresh "$path"; done
        if grep -Eq '^postgresql[^ ]* [^pu]' <<<"$packages"; then die "PostgreSQL is already installed."; fi
        accounts+=(postgres); ports+=(5432)
    fi
    for account in "${accounts[@]}"; do
        if getent passwd "$account" >/dev/null || getent group "$account" >/dev/null; then
            die "Account or group $account already exists. Use a fresh VPS."
        fi
    done
    for port in "${ports[@]}"; do
        [[ -z $(ss -H -ltn "sport = :$port") ]] || die "TCP port $port is already in use."
    done
    [[ -z $(ss -H -lun 'sport = :443') ]] || die "UDP port 443 is already in use."
}
conflicts
hostname_valid() {
    [[ ${#1} -le 253 && "$1" =~ ^([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$ &&
       ! "$1" =~ \.(localhost|onion|local|internal|invalid|test|example|arpa|home|lan|alt)$ &&
       ! "$1" =~ (^|\.)example\.(com|net|org)$ && "$1" != *replace* ]]
}
say "Welcome to Blurit. Use a dedicated VPS and a domain you control."
say "This single-server setup is for testing. Its operator can correlate both services."
while :; do
    ask "Board domain (for example board.example.com):"; DOMAIN=${REPLY,,}
    hostname_valid "$DOMAIN" && hostname_valid "publisher.$DOMAIN" && break
    say "Enter an ASCII domain without a protocol, port or path."
done
PUBLISHER="publisher.$DOMAIN"
while :; do
    ask "Database: 1 SQLite, 2 new local PostgreSQL [1]"
    case "$REPLY" in ""|1) break ;; 2) DATABASE=postgres; break ;; *) say "Choose 1 or 2." ;; esac
done
conflicts
say "Federation automatically exchanges public posts in both directions."
say "Other operators may retain copies permanently."
say "1. Standalone: only show posts from your board (default)."
say "2. Join Blurit: connect to blurit.space automatically."
say "3. Custom publisher: connect to a board you choose."
say "4. Accept connections: let others join you without joining another board first."
say "Options 2–4 let any verified publisher connect and show posts here without manual approval."
while :; do
    ask "Choose a network option [1]:"
    case "$REPLY" in
        ""|1) SEED=off; break ;;
        2) SEED=https://publisher.blurit.space ;;
        3) ask "Publisher origin (https://publisher.example.com):"; SEED=$REPLY ;;
        4) SEED=accept; break ;;
        *) say "Choose 1, 2, 3 or 4."; continue ;;
    esac
    if [[ "$SEED" == https://* && "$SEED" != "https://$DOMAIN" && "$SEED" != "https://$PUBLISHER" ]] &&
        hostname_valid "${SEED#https://}"; then break; fi
    say "Use another public lowercase HTTPS hostname without credentials, port, path or trailing slash."
done

dns() {
    python3 -I - "$IP" "$DOMAIN" "$PUBLISHER" "$SEED" "$1" <<'PY'
import ipaddress, socket, sys
ip, board, publisher, seed, mode = sys.argv[1:]
def public(value):
    a = ipaddress.ip_address(value)
    return (a.is_global and not a.is_multicast and not a.is_reserved
            and not value.startswith(("192.0.0.", "192.88.99.")))
try:
    if str(ipaddress.IPv4Address(ip)) != ip or not public(ip):
        raise ValueError
except ValueError:
    sys.exit("Enter a valid public IPv4 address.")
if mode == "ip": sys.exit(0)
for host in [board, publisher] + ([seed[8:]] if seed.startswith("https://") else []):
    try:
        # Our outbound link client uses IPv4. DNS64 can synthesize a reserved
        # IPv6 address even for an IPv4-only remote publisher.
        family = socket.AF_UNSPEC if host in (board, publisher) else socket.AF_INET
        rows = socket.getaddrinfo(host + ".", None, family, socket.SOCK_STREAM, 0, socket.AI_CANONNAME)
        addresses = {row[4][0] for row in rows}
        if not addresses or not all(map(public, addresses)):
            sys.exit(f"{host} must resolve exclusively to public addresses.")
        if host in (board, publisher):
            if addresses != {ip} or any(r[3] and r[3].rstrip(".").lower() != host for r in rows):
                sys.exit(f"{host} needs one direct A record for {ip} and no AAAA record.")
    except socket.gaierror:
        sys.exit(f"DNS is not ready for {host}.")
PY
}
while :; do ask "Public IPv4 from your VPS dashboard:"; IP=$REPLY; dns ip && break; done
while :; do
    printf '\nCreate these DNS records:\n  A  %-40s %s\n  A  %-40s %s\n' "$DOMAIN" "$IP" "$PUBLISHER" "$IP"
    say "If your provider adds the zone automatically, enter only the relative names (@ for the apex)."
    say "Use DNS-only mode, disable CDN proxying and remove conflicting A, AAAA and CNAME records."
    say "Allow incoming TCP 80 and 443. Keep 8787, 8790 and 5432 private."
    ask "Press Enter to check DNS, w to wait 30 seconds, or q to quit."
    case "$REPLY" in q|Q) exit 0 ;; w|W) sleep 30 ;; esac
    dns check && break
    say "DNS propagation can take time. Review the records and retry."
done
say "Board https://$DOMAIN | Publisher https://$PUBLISHER | Database $DATABASE"
case "$SEED" in
    off) say "Standalone: no automatic connections." ;;
    accept) say "Accepting connections from other publishers." ;;
    *) say "Connecting to $SEED and accepting other publishers." ;;
esac
say "Release ${COMMIT:0:12}. Its deployment helpers run as root. Continue only if you trust it."
ask "Confirm both names point directly to this VPS. Type yes to install:"
[[ "$REPLY" == yes ]] || exit 0
exec 9</run
flock -n 9 || die "Another installation is running."
conflicts
dns check || die "DNS changed. Review the records before installing."
WORK=$(mktemp -d /var/tmp/blurit-install.XXXXXXXX)
chmod 0711 "$WORK"
cd /
export DEBIAN_FRONTEND=noninteractive NEEDRESTART_MODE=l
apt_install() { apt-get -y --no-install-recommends --no-remove install "$@"; }
download() {
    curl -q -fsSL --proto '=https' --proto-redir '=https' --retry 3 --connect-timeout 20 --max-time 600 -o "$WORK/$3" "$1"
    printf '%s  %s\n' "$2" "$WORK/$3" | sha256sum -c --status || die "$3 failed checksum verification."
}
STEP="installing Ubuntu dependencies"
apt-get update
apt_install ca-certificates curl xz-utils libatomic1
STEP="downloading and verifying Node.js and Caddy"
download "$NODE_URL" "$NODE_SHA" node.tar.xz
download "$CADDY_URL" "$CADDY_SHA" caddy.deb
mkdir "/opt/$NODE"
tar -xJf "$WORK/node.tar.xz" --strip-components=1 --no-same-owner -C "/opt/$NODE"
ln -s "/opt/$NODE/bin/node" /usr/bin/node
[[ $(node --version) == v26.15.1 ]] || die "Unexpected Node.js version."
STEP="installing Caddy"
MASKED=1
systemctl mask --runtime caddy.service
apt_install "$WORK/caddy.deb"
systemctl unmask --runtime caddy.service
MASKED=0
systemctl is-active --quiet caddy.service && die "Caddy started unexpectedly."
[[ $(caddy version) == v2.11.9* ]] || die "Unexpected Caddy version."

account() { useradd --system --user-group --no-create-home --home-dir /nonexistent --shell /usr/sbin/nologin "$1"; }
STEP="preparing the isolated production build"
account "$BUILDER"
BUILD_CREATED=1
install -d -m 0700 -o "$BUILDER" -g "$BUILDER" "$WORK/build" "$WORK/build/relay" "$WORK/build/tmp"
build() {
    runuser -u "$BUILDER" -- env -i HOME="$WORK/build" TMPDIR="$WORK/build/tmp" PATH="/opt/$NODE/bin:$PATH" \
        npm_config_cache="$WORK/build/cache" npm_config_userconfig=/dev/null npm_config_update_notifier=false "$@"
}
repo archive --format=tar "$COMMIT:relay" | build tar -xf - -C "$WORK/build/relay" \
    --exclude=node_modules --exclude=.npmrc --exclude='.env*' --exclude='*.pem' --exclude='*.private.json' --exclude='*.sqlite*'
cd "$WORK/build/relay"
build npm ci --omit=dev --include=optional --ignore-scripts --no-fund --no-audit >/dev/null 2>&1 ||
    die "Production dependency installation failed. Check npm connectivity and the committed lockfile."
build node -e 'require("esbuild").transformSync("const ready = true")' >/dev/null 2>&1 || die "esbuild verification failed."
for file in server.js entry-server.js deploy/{configure.mjs,health.mjs,check.js}; do build node --check "$file"; done
cd /
userdel "$BUILDER"
BUILD_CREATED=0
mkdir "$APP"
cp -R --no-preserve=ownership "$WORK/build/relay/." "$APP/"
chmod -R u=rwX,go=rX "$APP"
STEP="creating private service accounts and state"
for role in entry publisher; do
    account "blurit-$role"
    install -d -m 0700 -o "blurit-$role" -g "blurit-$role" "/var/lib/blurit-$role"
done

if [[ "$DATABASE" == postgres ]]; then
    STEP="setting up a new local PostgreSQL 16 database"
    apt_install postgresql-common
    install -d -m 0755 /etc/postgresql-common/createcluster.d
    printf 'create_main_cluster = false\n' > /etc/postgresql-common/createcluster.d/blurit.conf
    apt_install postgresql-16
    pg_createcluster 16 main -- --auth-local=peer --auth-host=scram-sha-256
    printf "\nlisten_addresses = ''\n" >> "$PG/postgresql.conf"
    sed -i '1i local blurit_board blurit-publisher peer\nlocal all blurit-publisher reject\nlocal blurit_board postgres peer\nlocal blurit_board all reject' "$PG/pg_hba.conf"
    systemctl enable --now postgresql.service
    systemctl start postgresql@16-main.service
    psql_as() { runuser -u "$1" -- env -i PATH="$PATH" psql -XwqAt -v ON_ERROR_STOP=1 -h /var/run/postgresql -p 5432 -d "$2" -c "$3"; }
    [[ $(psql_as postgres postgres 'SHOW listen_addresses') == "" ]] || die "PostgreSQL must use Unix sockets only."
    psql_as postgres postgres 'CREATE ROLE "blurit-publisher" LOGIN NOINHERIT PASSWORD NULL'
    psql_as postgres postgres 'CREATE DATABASE blurit_board OWNER "blurit-publisher"'
    psql_as postgres postgres 'REVOKE ALL ON DATABASE blurit_board FROM PUBLIC'
    [[ $(psql_as blurit-publisher blurit_board 'SELECT current_user') == blurit-publisher ]] || die "Peer authentication failed."
fi

STEP="generating protected configuration and keys"
cd "$APP"
fresh /etc/blurit
(umask 077; env -i PATH="$PATH" HOME=/root LC_ALL=C node deploy/configure.mjs "$DOMAIN" "$DATABASE" "$SEED")
STEP="checking the generated configuration offline"
for role in publisher entry; do
    runuser -u "blurit-$role" -- env -i PATH="$PATH" HOME=/nonexistent node deploy/check.js "$role" "/etc/blurit/$role.env" \
        >/dev/null 2>&1 || die "Offline $role check failed. Preserve the generated keys."
done
runuser -u caddy -- env -i PATH="$PATH" HOME=/var/lib/caddy caddy validate --config /etc/caddy/Caddyfile \
    --adapter caddyfile >/dev/null 2>&1 || die "Caddy configuration validation failed."
STEP="starting Blurit and HTTPS"
systemctl daemon-reload
systemctl enable "${SERVICES[@]}"
for service in "${SERVICES[@]}"; do systemctl start "$service"; done
STEP="checking HTTPS and the encrypted board"
health
say "Blurit is ready at https://$DOMAIN"
if [[ "$SEED" != off ]]; then
    say "Other operators can choose Custom publisher and enter https://$PUBLISHER"
fi
say "Check your installation with sudo ./install.sh --status"
say "Back up /etc/blurit and both private state directories securely before accepting posts."
