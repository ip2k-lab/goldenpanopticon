#!/bin/sh
# Add once AFTER successful extraction in the EXISTING gameplay job command.
# This script creates no CronJob, timer, background worker or overlapping stage.
set -eu
: "${MAP_CONTEXT_PYTHON:?pin the geometry runtime Python}"
: "${MAP_CONTEXT_SOURCE:?pin the reviewed geometry source directory}"
: "${MAP_CONTEXT_SESSIONS:?existing derived sessions mount}"
: "${MAP_CONTEXT_SPEECH_SESSIONS:?current speech sessions mount}"
: "${MAP_CONTEXT_RECEIPTS:?verified library index or receipt directory}"
: "${MAP_CONTEXT_MAPS:?read-only compressed map library mount}"
: "${MAP_CONTEXT_STATE:?persistent independent context ledger/revisions volume}"
: "${MAP_CONTEXT_OUTPUT:?persistent current context output volume}"
: "${MAP_CONTEXT_APPROVED_PARSER:?coordinator-approved exact producer binary SHA256}"
# Sequential within gameplay's existing pod/cgroup cap: default one CPU and one
# temporary BSP <=256MiB, no independent scheduling. Set job deadline to include
# both stages; job owner must agree source/image/mount pin before deployment.
cd "$MAP_CONTEXT_SOURCE"
exec "$MAP_CONTEXT_PYTHON" -m workers.map_context.batch \
  --sessions "$MAP_CONTEXT_SESSIONS" \
  --speech-sessions "$MAP_CONTEXT_SPEECH_SESSIONS" \
  --library-receipts "$MAP_CONTEXT_RECEIPTS" \
  --compressed-root "$MAP_CONTEXT_MAPS" \
  --state-root "$MAP_CONTEXT_STATE" \
  --output-root "$MAP_CONTEXT_OUTPUT" \
  --accepted-parser-revision "$MAP_CONTEXT_APPROVED_PARSER" "$@" \
  --cpu-threads 1 --memory-mib 1536 \
  --max-seconds "${MAP_CONTEXT_MAX_SECONDS:-900}" \
  --limit "${MAP_CONTEXT_MAX_DEMOS:-0}"
