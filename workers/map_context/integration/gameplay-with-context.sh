#!/bin/sh
set -eu
# Scan in a function so the dispatcher's original argv remains intact.
scope() {
  demo=
  selected=0
  while [ "$#" -gt 0 ]; do
    case "$1" in
      --d|--de|--dem|--demo) [ "$#" -ge 2 ] || exit 1; demo=$2; selected=1; shift ;;
      --d=*|--de=*|--dem=*|--demo=*) demo=${1#*=}; selected=1 ;;
      --) break ;;
    esac
    shift
  done
  if [ "$selected" -eq 1 ]; then
    case "$demo" in *[!0-9a-f]*) exit 1 ;; esac
    [ "${#demo}" -eq 64 ] || exit 1
  fi
}
scope "$@"
python3 /app/dispatch.py "$@"
if [ "$selected" -eq 1 ]; then
  exec /opt/map-context/source/workers/map_context/integration/gameplay-stage.sh --only-demo "$demo"
fi
exec /opt/map-context/source/workers/map_context/integration/gameplay-stage.sh
