#!/usr/bin/env bash
set -euo pipefail
# No scheduler/daemon is installed. Call for each extracted manifest batch.
[[ $# -ge 3 ]] || { echo 'usage: container-run.sh MANIFEST OUTPUT GPU_UUID|cpu [worker options]' >&2; exit 2; }
manifest=$(realpath "$1"); output=$(realpath -m "$2"); target=$3; shift 3
if [[ $target == cpu ]]; then
  threads=${TF2_ASR_CPU_THREADS:-2}
  [[ $threads =~ ^[1-9][0-9]*$ ]] || { echo 'invalid CPU thread count' >&2; exit 2; }
  device_options=(--device cpu --cpu-threads "$threads")
  gpu_options=()
  deadline=()
else
  threads=4
  device_options=(--device cuda --gpu-uuid "$target")
  gpu_options=(--gpus "device=$target" -e "CUDA_VISIBLE_DEVICES=$target")
  deadline=(timeout --signal=TERM --kill-after=15s 3700s)
fi
if [[ $target == cpu ]]; then
  root=$(realpath "${TF2_ASR_ARCHIVE_ROOT:-/datasets/tf2-voice-archive}")
  runtime=$(realpath "${TF2_ASR_RUNTIME_ROOT:-$HOME/.local/share/tf2-voice-archive/asr}")
else
  root=$(realpath "${TF2_ASR_ARCHIVE_ROOT:-/datasets/tf2-voice-archive}")
  runtime=$(realpath "${TF2_ASR_RUNTIME_ROOT:-$HOME/.local/share/tf2-voice-archive/asr}")
fi
[[ $manifest == "$root/"* && $output == "$root/"* ]] || exit 2
[[ $(du -sb "$runtime" | cut -f1) -lt 10737418240 ]] || { echo '10GiB runtime cap exceeded' >&2; exit 2; }
[[ $(df -PB1 "$root" | awk 'NR==2 {print $4}') -gt 21474836480 ]] || exit 2
mkdir -p "$(dirname "$output")"
worker=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
# One UUID only, no host networking, readonly inputs/model/runtime, bounded writable output.
${deadline[@]+"${deadline[@]}"} docker run --rm \
  --name tf2-asr-worker --network none --read-only --cap-drop ALL --security-opt no-new-privileges \
  --cgroup-parent=docker-batch.slice --cpus="$threads" --memory=8g --memory-swap=8g --pids-limit=256 \
  --label project=tf2-voice-archive --label session=asr-worker \
  ${gpu_options[@]+"${gpu_options[@]}"} \
  -e HF_HUB_OFFLINE=1 -e HF_HUB_DISABLE_TELEMETRY=1 -e PYTHONDONTWRITEBYTECODE=1 \
  -e PYTHONPATH=/runtime/site \
  -e LD_LIBRARY_PATH=/runtime/site/nvidia/cublas/lib:/runtime/site/nvidia/cudnn/lib:/runtime/native/usr/lib/x86_64-linux-gnu \
  --tmpfs /tmp:rw,noexec,nosuid,size=128m \
  --mount "type=bind,src=$worker,dst=/worker,readonly" \
  --mount "type=bind,src=$runtime,dst=/runtime,readonly" \
  --mount "type=bind,src=$(dirname "$manifest"),dst=/input,readonly" \
  --mount "type=bind,src=$(dirname "$output"),dst=/output" \
  python@sha256:cce12316475d7d56d605f76e1d811d0dc4e7227f2d4afd29951521264f504ff8 python /worker/run.py \
  --manifest "/input/$(basename "$manifest")" --output "/output/$(basename "$output")" \
  --model-dir /runtime/model "${device_options[@]}" "$@"
