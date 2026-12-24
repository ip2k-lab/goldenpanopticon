#!/bin/sh
set -eu
# Default to a disposable local Docker database. Set CACHE_ACCEPTANCE_SSH_HOST
# for an SSH-accessible Docker host; CACHE_ACCEPTANCE_CGROUP is optional.
ssh_host=${CACHE_ACCEPTANCE_SSH_HOST:-}
cgroup=${CACHE_ACCEPTANCE_CGROUP:-}
case "$ssh_host" in -*|*[!A-Za-z0-9._@-]*) echo 'Invalid SSH host' >&2; exit 1;; esac
case "$cgroup" in *[!A-Za-z0-9._/-]*) echo 'Invalid cgroup' >&2; exit 1;; esac
root=$(CDPATH= cd -- "$(dirname "$0")/.." && pwd)
container_id=
forward=
run_docker() {
 if [ -n "$ssh_host" ]; then ssh -o BatchMode=yes -o StrictHostKeyChecking=yes "$ssh_host" docker "$@"; else docker "$@"; fi
}
cleanup() {
 if [ -n "$forward" ]; then kill "$forward" 2>/dev/null || true; wait "$forward" 2>/dev/null || true; fi
 if [ -n "$container_id" ]; then run_docker rm -fv "$container_id" >/dev/null 2>&1 || true; fi
}
trap cleanup EXIT INT TERM
set -- -d --rm --label project=tf2-voice-archive --label session=prepared-store-proof --memory=512m --memory-swap=512m --cpus=1 -e POSTGRES_PASSWORD=synthetic-only -e POSTGRES_DB=cache_acceptance -p 127.0.0.1::5432
if [ -n "$cgroup" ]; then set -- "$@" "--cgroup-parent=$cgroup"; fi
container_id=$(run_docker run "$@" postgres:16)
case "$container_id" in ''|*[!a-f0-9]*) echo 'Invalid container ID' >&2; exit 1;; esac
remote_port=$(run_docker port "$container_id" 5432/tcp | sed -n 's/^127\.0\.0\.1://p')
case "$remote_port" in ''|*[!0-9]*) echo 'No loopback port' >&2; exit 1;; esac
port=$remote_port
if [ -n "$ssh_host" ]; then
 port=$(node -e 'const s=require("net").createServer();s.listen(0,"127.0.0.1",()=>{console.log(s.address().port);s.close()})')
 ssh -o BatchMode=yes -o StrictHostKeyChecking=yes -o ControlMaster=no -o ControlPath=none -o ForkAfterAuthentication=no -o ExitOnForwardFailure=yes -N -L "127.0.0.1:$port:127.0.0.1:$remote_port" "$ssh_host" &
 forward=$!
fi
ready=0
for attempt in $(seq 1 45); do
 # TCP rejects connections during the image's initial database setup.
 if run_docker exec -e PGPASSWORD=synthetic-only "$container_id" psql -h 127.0.0.1 -U postgres -d cache_acceptance -Atqc 'SELECT/**/1' >/dev/null 2>&1; then ready=1; break; fi
 sleep 1
done
if [ "$ready" != 1 ]; then echo 'Disposable PostgreSQL did not become TCP-ready' >&2; exit 1; fi
if [ -n "$forward" ] && ! kill -0 "$forward" 2>/dev/null; then echo 'SSH forward failed' >&2; exit 1; fi
cd "$root"
CACHE_ACCEPTANCE_DATABASE_URL="postgresql://postgres:synthetic-only@127.0.0.1:$port/cache_acceptance" node_modules/.bin/tsx --test test/prepared-screenplay-store-pg.test.ts
