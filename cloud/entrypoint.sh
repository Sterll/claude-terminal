#!/bin/sh
set -e
# The data folder is mounted from the host, usually owned by root.
mkdir -p /app/data
chown -R node:node /app/data
exec setpriv --reuid=node --regid=node --init-groups "$@"
