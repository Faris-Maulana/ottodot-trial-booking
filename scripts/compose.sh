#!/usr/bin/env sh
# Dispatch to whichever Docker Compose is installed.
#
# Not a plain `docker compose ... || docker-compose ...` fallback: on a machine
# without the Compose v2 plugin, `docker compose down -v` parses `-v` as
# `--version`, prints the Docker version and exits 0. The fallback never fires
# and the command silently does nothing. `docker compose version` is the probe
# that actually reports the plugin's absence.
set -e

if docker compose version >/dev/null 2>&1; then
    exec docker compose "$@"
fi

if command -v docker-compose >/dev/null 2>&1; then
    exec docker-compose "$@"
fi

echo "Neither 'docker compose' nor 'docker-compose' is available." >&2
echo "" >&2
echo "Either install Docker, or point at your own Postgres and skip 'npm run db:up':" >&2
echo "  echo 'DATABASE_URL=postgres://user:pass@host:5432/db' > .env.local" >&2
echo "  npm run db:reset" >&2
exit 1
