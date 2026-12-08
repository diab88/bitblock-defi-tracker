#!/bin/sh
# Hosting platforms (Fly.io, Render, Railway) mount a fresh, root-owned disk at /data. Hand it to the
# unprivileged "node" user, then run the app as that user. The app itself never runs as root.
set -e
if [ "$(id -u)" = "0" ]; then
  mkdir -p "${DATA_DIR:-/data}"
  chown -R node:node "${DATA_DIR:-/data}"
  exec su-exec node "$@"
fi
exec "$@"
