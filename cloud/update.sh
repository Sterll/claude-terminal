#!/bin/bash
# Moves the server to the latest release and restarts it. Run every night by cron.
set -euo pipefail
umask 022 # what is checked out here goes into the image, where another user reads it

DIR=/opt/ct-cloud
LOG=/var/log/ct-cloud-update.log
log() { echo "[$(date '+%F %T')] $*" | tee -a "$LOG"; }

cd "$DIR"
if [ "$(git rev-parse --is-shallow-repository)" = true ]; then git fetch -q --unshallow; fi
git fetch -q origin --tags --force
TAG=$(git tag -l 'v[0-9]*' --sort=-v:refname | head -1)
[ -n "$TAG" ] || { log "No release found"; exit 1; }
if [ "$(git rev-parse HEAD)" = "$(git rev-parse "$TAG^{commit}")" ] && [ -z "${CT_FORCE:-}" ]; then exit 0; fi

git checkout -q "$TAG"
cd cloud
docker compose up -d --build --remove-orphans
docker image prune -f >/dev/null
log "Running $TAG"
