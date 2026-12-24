#!/usr/bin/env bash
set -euo pipefail
runtime=$HOME/.local/share/tf2-voice-archive/asr
worker=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
[[ $(df -PB1 "$HOME" | awk 'NR==2 {print $4}') -gt 21474836480 ]] || exit 2
mkdir -p "$runtime"
[[ ! -d $runtime/site ]] || { echo 'Runtime exists; reuse it or explicitly remove this project runtime before rebuilding.' >&2; exit 2; }
timeout --kill-after=15s 900s docker run --rm --name tf2-asr-setup \
 --cgroup-parent=docker-batch.slice --cpus=4 --memory=4g --memory-swap=4g \
 --label project=tf2-voice-archive --label session=asr-worker \
 -v "$runtime:/runtime" -v "$worker:/worker:ro" python@sha256:cce12316475d7d56d605f76e1d811d0dc4e7227f2d4afd29951521264f504ff8 sh -ec '
 pip install --no-cache-dir --target /runtime/site -r /worker/requirements.txt > /runtime/setup.log 2>&1
 apt-get update >> /runtime/setup.log 2>&1
 cd /runtime; apt-get download libgomp1 >> /runtime/setup.log 2>&1
 mkdir -p native; dpkg-deb -x libgomp*.deb native; unlink libgomp*.deb
 PYTHONPATH=/runtime/site python -m pip freeze --path /runtime/site > /runtime/packages.txt
 python /worker/acquire_model.py --destination /runtime/model --revision edaa852ec7e145841d8ffdb056a99866b5f0a478
 '
[[ $(du -sb "$runtime" | cut -f1) -lt 10737418240 ]] || { echo '10GiB runtime cap exceeded' >&2; exit 2; }
