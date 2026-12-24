#!/usr/bin/env bash
# Disposable integration runner. Requires Docker; never uses a production URL.
set -euo pipefail
root=$(cd "$(dirname "$0")/../.." && pwd)
container="tf2-context-check-${UID}-$$"
cleanup() { docker rm -f "$container" >/dev/null 2>&1 || true; }
trap cleanup EXIT
# Synthetic password belongs only to this short-lived isolated instance.
docker run -d --name "$container" \
  --cgroup-parent=docker-batch.slice --cpus=2 --memory=1g --memory-swap=1g \
  --pids-limit=128 -e POSTGRES_PASSWORD=synthetic-context \
  -p 127.0.0.1::5432 postgres:18 >/dev/null
ready=false
for ((attempt=0; attempt<30; attempt++)); do
  if docker exec "$container" pg_isready -U postgres >/dev/null 2>&1; then ready=true; break; fi
  sleep 1
done
if [[ "$ready" != true ]]; then printf '%s\n' 'Disposable PostgreSQL did not become ready' >&2; exit 1; fi
address=$(docker port "$container" 5432)
port=${address##*:}
for suite in gameplay map-context gameplay-producer; do
  if [[ "$suite" == gameplay-producer && -z "${TEST_GAMEPLAY_SIDECAR:-}" ]]; then
    printf '%s\n' 'Private producer fixture suite not configured; skipped'
    continue
  fi
  database=${suite//-/_}
  docker exec "$container" createdb -U postgres "$database"
  for migration in "$root"/db/[0-9][0-9][0-9]_*.sql; do
    docker exec -i "$container" psql -U postgres -d "$database" -v ON_ERROR_STOP=1 < "$migration" >/dev/null
  done
  TEST_DATABASE_URL="postgres://postgres:synthetic-context@127.0.0.1:$port/$database" \
    node "$root/apps/publish/$suite.test.mjs"
done
