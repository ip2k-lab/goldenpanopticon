#!/bin/sh
set -eu
: "${SCREENPLAY_CONTEXT_SCHEMA_DIR:?Supply the reviewed db directory containing migrations001..009}"
root=$(CDPATH= cd -- "$(dirname "$0")/.." && pwd)
container_id=
cleanup() {
  if [ -n "$container_id" ]; then docker rm -fv "$container_id" >/dev/null 2>&1 || true; fi
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
container_id=$(docker run -d --rm --name "tf2-screenplay-context-$(date -u +%Y%m%d%H%M%S)-$$" \
  --label project=tf2-voice-archive --label lane=screenplay-map-context-api \
  --cgroup-parent=docker-batch.slice --cpus=1 --memory=512m --memory-swap=512m --pids-limit=128 \
  -e POSTGRES_PASSWORD=synthetic-only -p 127.0.0.1::5432 "${SCREENPLAY_CONTEXT_PG_IMAGE:-postgres:18}")
ready=false
for attempt in $(seq 1 60); do
  if docker exec "$container_id" pg_isready -U postgres >/dev/null 2>&1; then ready=true; break; fi
  sleep 1
done
if [ "$ready" != true ]; then echo 'Disposable PostgreSQL did not become ready' >&2; exit 1; fi
port=$(docker port "$container_id" 5432/tcp | sed 's/.*://')
docker exec "$container_id" createdb -U postgres screenplay_context
cd "$root"
SCREENPLAY_CONTEXT_TEST_DATABASE_URL="postgresql://postgres:synthetic-only@127.0.0.1:$port/screenplay_context" \
  node --import tsx --test test/screenplay-map-context-postgres.test.ts
