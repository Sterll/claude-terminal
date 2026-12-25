#!/bin/bash
# Claude Terminal server: installs it, or updates it when it is already here.
#   curl -fsSL https://raw.githubusercontent.com/Sterll/claude-terminal/main/cloud/install.sh | sudo bash
#   ... | sudo DOMAIN=sync.example.com bash      (no question asked)
set -euo pipefail

DIR=/opt/ct-cloud
REPO=https://github.com/Sterll/claude-terminal.git
say() { printf '  %s\n' "$*"; }
fail() { printf '  Error: %s\n' "$*" >&2; exit 1; }

[ "$(id -u)" = 0 ] || fail "run it as root (sudo)."
command -v curl >/dev/null || fail "curl is missing."
if ! command -v git >/dev/null; then
  if command -v apt-get >/dev/null; then apt-get update -qq && apt-get install -y -qq git
  elif command -v dnf >/dev/null; then dnf install -y -q git
  elif command -v apk >/dev/null; then apk add --quiet git
  else fail "git is missing."; fi
fi

# This file comes from the main branch, the server from the latest release. When
# that release still carries the version 1 server, its own installer goes with it.
RAW=https://raw.githubusercontent.com/Sterll/claude-terminal
TAG=$(git ls-remote --tags --refs --sort=-v:refname "$REPO" 'v[0-9]*' | sed -n '1s|.*refs/tags/||p')
[ -n "$TAG" ] || fail "GitHub does not answer. Try again later."
if [ ! -f "$DIR/cloud/src/accounts.ts" ] && [ "$(curl -s -o /dev/null -w '%{http_code}' "$RAW/$TAG/cloud/src/accounts.ts")" = 404 ]; then
  OLD=$(mktemp) && curl -fsSL "$RAW/$TAG/cloud/install.sh" -o "$OLD"
  exec bash "$OLD" </dev/tty
fi

if ! command -v docker >/dev/null; then say "Installing Docker..."; curl -fsSL https://get.docker.com | sh >/dev/null; fi
docker compose version >/dev/null 2>&1 || fail "the Docker Compose plugin is missing (https://docs.docker.com/compose/install/linux/)."

if [ ! -d "$DIR/.git" ]; then
  say "Downloading..."
  git clone -q --filter=blob:none --sparse "$REPO" "$DIR"
  git -C "$DIR" sparse-checkout set cloud remote-ui
fi

if [ ! -f "$DIR/cloud/.env" ]; then
  # Piped into bash, stdin is this script: the answer comes from the terminal.
  if [ -z "${DOMAIN:-}" ]; then
    { exec 3</dev/tty; } 2>/dev/null || fail "no terminal to ask in. Run it again with DOMAIN=sync.example.com."
    say "Which domain name points to this machine? (example: sync.example.com)"
    read -r -u 3 -p "  > " DOMAIN
  fi
  printf '%s' "$DOMAIN" | grep -Eq '^([a-zA-Z0-9]([a-zA-Z0-9-]*[a-zA-Z0-9])?\.)+[a-zA-Z]{2,}$' || fail "\"$DOMAIN\" is not a domain name."
  (
  umask 077 # for this file alone: update.sh checks files out that the image must be able to read
  {
    echo "PUBLIC_URL=https://$DOMAIN"
    echo "SIGNUPS=first"
    echo "BIND=127.0.0.1"
    echo "PORT=3800"
    echo "TRUST_PROXY=true"
  } > "$DIR/cloud/.env"
  )
  if command -v ss >/dev/null && ss -ltnH '( sport = :80 or sport = :443 )' | grep -q .; then
    say "Ports 80 and 443 are already used, so HTTPS stays with your own proxy."
    say "Point $DOMAIN to 127.0.0.1:3800 there, with WebSocket allowed."
  else
    { echo "COMPOSE_PROFILES=https"; echo "DOMAIN=$DOMAIN"; } >> "$DIR/cloud/.env"
  fi
fi

# From version 1, whose settings say nothing about accounts. Whoever runs this
# as root owns the machine, so the first account can be theirs.
grep -q '^SIGNUPS=' "$DIR/cloud/.env" || printf '\nSIGNUPS=first\n' >> "$DIR/cloud/.env"

CT_FORCE=1 bash "$DIR/cloud/update.sh"

CRON="17 4 * * * bash $DIR/cloud/update.sh >/dev/null 2>&1"
if command -v crontab >/dev/null; then
  { crontab -l 2>/dev/null | grep -v 'ct-cloud/cloud/update.sh' || true; echo "$CRON"; } | crontab -
fi

URL=$(sed -n 's/^PUBLIC_URL=//p' "$DIR/cloud/.env")
echo
say "Ready: $URL"
say "In Claude Terminal: Devices, \"Use my own server\", paste this address, then create your account."
say "Do it now: the first account created owns the server."
