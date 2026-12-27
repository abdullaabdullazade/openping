#!/usr/bin/env bash
# OpenPing on this server: ./manage.sh help
set -euo pipefail
cd "$(dirname "$0")"
umask 077

get() { sed -n "s/^$1=//p" .env 2>/dev/null | head -n 1; }
put() { # sets one value in .env
  touch .env
  if grep -q "^$1=" .env; then sed -i "s|^$1=.*|$1=$2|" .env; else echo "$1=$2" >> .env; fi
}
default() { [ -n "$(get "$1")" ] || put "$1" "$2"; }
random() { head -c 32 /dev/urandom | od -An -tx1 | tr -d ' \n'; }
fail() { echo "$1" >&2; exit 1; }

backup() { docker compose run --rm --no-deps -T backup now </dev/null; }

tools() { docker compose run --rm --no-deps -T --entrypoint sh backup -euc "$1" sh "${2:-}" </dev/null; } # where backups/ is /backups

restore() {
  local file="${1#backups/}" answer
  [ -n "$file" ] && tools 'pg_restore -l "/backups/$1" >/dev/null' "$file" || fail "Usage: ./manage.sh restore backups/FILE.dump"
  read -rp "Everything written after this backup is lost. Type RESTORE to continue: " answer
  [ "$answer" = RESTORE ] || fail "Nothing was changed."
  echo "The present state is saved first: $(backup)"
  # into a database of its own; the present one goes only when that worked
  tools 'dropdb --if-exists restored; createdb restored; pg_restore -d restored --no-owner --exit-on-error "/backups/$1"' "$file" ||
    fail "The backup could not be loaded. Nothing was changed."
  docker compose stop api
  tools 'dropdb --force openping; psql -qd postgres -c "ALTER DATABASE restored RENAME TO openping"'
  # files that are missing come back, owned by the server's user
  docker compose run --rm --no-deps -T -v openping_uploads:/to --entrypoint sh backup -euc \
    'for f in /backups/files/*; do to="/to/${f##*/}"; if [ -f "$f" ] && [ ! -e "$to" ]; then cp -p "$f" "$to"; chown 10001 "$to"; fi; done' </dev/null
  docker compose up -d --wait
  echo "Restored."
}

install() { # called by send-to-server.bat; the same for a first installation and an update
  local site="${1:-}" port="${2:-443}" ip="${3:-}" first="" name
  [[ "$site" =~ ^[A-Za-z0-9.-]+$ ]] || fail "Usage: ./manage.sh install NAME [PORT] [IP], with the name or address of the site"
  [[ "$port" =~ ^[0-9]{1,5}$ ]] || fail "The port must be a number."
  # the address at which this server was reached: calls go there, too
  if [ -z "$ip" ]; then ip=$(awk '{print $3}' <<<"${SSH_CONNECTION:-}"); fi
  [[ "$ip" =~ ^[0-9]+(\.[0-9]+){3}$ ]] || ip=$(ip -4 route get 1.1.1.1 2>/dev/null | sed -n 's/.* src \([0-9.]*\).*/\1/p')
  command -v docker >/dev/null || fail "Docker is not installed on this server: https://docs.docker.com/engine/install/"
  if ! docker info >/dev/null 2>&1; then
    [ "$(id -u)" != 0 ] && command -v sudo >/dev/null || fail "Docker does not answer. Try: systemctl start docker"
    echo "Docker needs administrator rights here; sudo asks for your password."
    exec sudo bash "$PWD/manage.sh" install "$site" "$port" "$ip"
  fi
  docker compose version >/dev/null 2>&1 || fail "The Compose plugin of Docker is missing (package docker-compose-plugin)."
  [ "$(uname -m)" = x86_64 ] || fail "The package is made for x86_64, this server is $(uname -m)."
  [ -f images.tar ] || fail "images.tar is missing; send the package again."
  mkdir -p backups certs
  if [ ! -f .env ]; then
    first=yes
    # an earlier database cannot be opened with a new password
    if docker volume inspect openping_db >/dev/null 2>&1; then
      fail "This server already has a database of OpenPing, but its .env is not in $PWD. Put it there first."
    fi
  fi
  if [ -z "$(docker compose ps -q front 2>/dev/null || true)" ] && command -v ss >/dev/null && ss -Hltn "sport = :$port" | grep -q .; then
    fail "Port $port is used by another program on this server. Choose another one, for example 8443."
  fi
  if [ -z "$first" ]; then
    docker compose up -d --no-build --no-recreate --wait db
    echo "Backup of before: $(backup)"
  fi
  echo "Loading the programs, this takes a minute."
  docker load -q -i images.tar >/dev/null
  rm -f images.tar

  default DB_PASSWORD "$(random)"
  default JWT_SECRET "$(random)"
  default LIVEKIT_SECRET "$(random)"
  default NODE_IP "$ip"
  default TZ "$(timedatectl show -p Timezone --value 2>/dev/null || echo UTC)"
  put SITE "$site"
  put HTTPS_PORT "$port"
  if [ "$port" = 443 ]; then put ADDRESS "$site"; else put ADDRESS "$site:$port"; fi
  if [ -f certs/site.crt ] && [ -f certs/site.key ]; then put TLS "/certs/site.crt /certs/site.key"; else put TLS internal; fi

  if ! docker compose up -d --no-build --remove-orphans --wait; then
    docker compose logs --tail 30 api web livekit front >&2 || true
    fail "OpenPing did not start. The reason is in the lines above."
  fi
  if [ "$(get TLS)" = internal ]; then
    for _ in $(seq 20); do
      docker compose exec -T front cat /data/caddy/pki/authorities/local/root.crt > certs/root.crt 2>/dev/null && break
      sleep 1
    done
    chmod 644 certs/root.crt
  fi
  for name in api web livekit front; do
    [ -n "$(docker compose ps -q --status running "$name")" ] || fail "$name does not run; see ./manage.sh logs"
  done

  echo
  echo "Ready: https://$(get ADDRESS)"
  echo "Calls: open UDP 7882 and TCP 7881 to $(get NODE_IP) in the firewall."
  if [ "$(get TLS)" = internal ]; then
    echo "Browsers warn about the certificate until $PWD/certs/root.crt is trusted on the computers,"
    echo "or a certificate of your company is put into certs/ as site.crt and site.key and this is run again."
  fi
  if [ -n "$first" ]; then
    echo "Open the site now and create the first account; whoever creates the workspace is its admin."
    echo "Keep a copy of $PWD/.env in a safe place."
  fi
}

case "${1:-help}" in
  install) install "${2:-}" "${3:-}" "${4:-}" ;;
  start) docker compose up -d --no-build --wait ;;
  stop) docker compose stop ;;
  status) docker compose ps ;;
  logs) docker compose logs --tail 100 -f ;;
  backup) backup ;;
  restore) restore "${2:-}" ;;
  *) cat <<'EOF'
./manage.sh start | stop     start or stop OpenPing
./manage.sh status | logs    what runs, and what it says
./manage.sh backup           write a backup into backups/ (one is written every night, too)
./manage.sh restore FILE     load a backup
./manage.sh install NAME [PORT] [IP]   used by send-to-server.bat
EOF
  ;;
esac
