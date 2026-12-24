#!/bin/sh
set -eu
# Disposable PG database on an existing Docker host. The test runner's dependency
# installation is separate; neither production credentials nor corpus are used.
root=$(CDPATH= cd -- "$(dirname "$0")/.." && pwd)
name=tf2-sessions-current-v1-proof-$$
created=false
cleanup() { if [ "$created" = true ]; then docker rm -f "$name" >/dev/null 2>&1 || true; fi; }
trap cleanup EXIT INT TERM
docker run -d --rm --name "$name" --network=none --cgroup-parent=docker-batch.slice --label project=tf2-voice-archive --label session=event-only-sessions --cpus=.75 --memory=512m --memory-swap=512m -e POSTGRES_PASSWORD=synthetic-only -e POSTGRES_DB=sessions postgres:18 >/dev/null
created=true
for attempt in $(seq 1 45); do
  if docker exec "$name" pg_isready -U postgres >/dev/null 2>&1; then break; fi
  sleep 1
done
docker run --rm --network="container:$name" --cgroup-parent=docker-batch.slice --label project=tf2-voice-archive --label session=event-only-sessions --cpus=.25 --memory=512m --memory-swap=512m -v "$root:/work:ro" -w /work -e SESSIONS_TEST_DATABASE_URL=postgresql://postgres:synthetic-only@127.0.0.1:5432/sessions node:24-bookworm-slim node_modules/.bin/tsx --test test/sessions.pg.test.ts
