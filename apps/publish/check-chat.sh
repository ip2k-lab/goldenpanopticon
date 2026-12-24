#!/usr/bin/env bash
# Disposable synthetic PostgreSQL only. No production connections.
set -euo pipefail
root=$(cd "$(dirname "$0")/../.." && pwd)
container="tf2-chat-check-${UID}-$$"
cleanup() { docker rm -fv "$container" >/dev/null 2>&1 || true; }
trap cleanup EXIT
docker run --rm -d --name "$container" --label project=tf2-voice-archive --label "session=$container" \
  --cgroup-parent=docker-batch.slice --cpus=1 --memory=1g --memory-swap=1g \
  --pids-limit=128 -e POSTGRES_PASSWORD=synthetic-chat \
  -p 127.0.0.1::5432 postgres:18 >/dev/null
ready=false
for ((attempt=0; attempt<30; attempt++)); do
  if docker exec "$container" pg_isready -h 127.0.0.1 -U postgres >/dev/null 2>&1; then ready=true; break; fi
  sleep 1
done
if [[ "$ready" != true ]]; then printf '%s\n' 'Disposable PostgreSQL did not become ready' >&2; exit 1; fi
address=$(docker port "$container" 5432); port=${address##*:}
for migration in "$root"/db/[0-9][0-9][0-9]_*.sql; do
  docker exec -i "$container" psql -U postgres -v ON_ERROR_STOP=1 < "$migration" >/dev/null
done
CHAT_PUBLISH_TEST_DATABASE_URL="postgres://postgres:synthetic-chat@127.0.0.1:$port/postgres" node "$root/apps/publish/chat.test.mjs"
