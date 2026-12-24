#!/usr/bin/env bash
# Disposable synthetic PostgreSQL 18 fixture. Never accepts a production URL.
set -euo pipefail
root=$(cd "$(dirname "$0")/../.." && pwd)
container="tf2-player-events-check-${UID}-$$"
cleanup() { docker rm -f "$container" >/dev/null 2>&1 || true; }
trap cleanup EXIT
docker run -d --name "$container" \
  --cgroup-parent=docker-batch.slice --cpus=1 --memory=1g --memory-swap=1g \
  --pids-limit=96 -e POSTGRES_PASSWORD=synthetic-player-events \
  -p 127.0.0.1::5432 postgres:18 >/dev/null
ready=false
for ((attempt=0; attempt<30; attempt++)); do
  if docker exec "$container" pg_isready -U postgres >/dev/null 2>&1; then ready=true; break; fi
  sleep 1
done
if [[ "$ready" != true ]]; then printf '%s\n' 'Disposable PostgreSQL did not become ready' >&2; exit 1; fi
address=$(docker port "$container" 5432)
port=${address##*:}
PLAYER_EVENTS_TEST_DATABASE_URL="postgres://postgres:synthetic-player-events@127.0.0.1:$port/postgres" \
  node --max-old-space-size=256 "$root/apps/publish/player-events.test.mjs"
