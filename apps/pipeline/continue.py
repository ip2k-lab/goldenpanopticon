"""Kubernetes CronJob preflight: submit bounded GPU batches only for eligible backlog."""
import argparse
import json
import os
from pathlib import Path
import ssl
from types import SimpleNamespace
import urllib.request

import dispatch


class Kubernetes:
    def __init__(self):
        root = Path('/var/run/secrets/kubernetes.io/serviceaccount')
        self.base = 'https://' + os.environ['KUBERNETES_SERVICE_HOST'] + ':' + os.environ['KUBERNETES_SERVICE_PORT']
        self.token = (root / 'token').read_text().strip()
        self.context = ssl.create_default_context(cafile=str(root / 'ca.crt'))

    def request(self, path, body=None):
        data = None if body is None else json.dumps(body).encode()
        request = urllib.request.Request(self.base + path, data=data,
            headers={'Authorization': 'Bearer ' + self.token, 'Content-Type': 'application/json'})
        with urllib.request.urlopen(request, timeout=10, context=self.context) as response:
            return json.load(response)


def pending(root, alignment_revision, extractor_runtime_library=None, device='cuda', cpu_threads=4):
    args = SimpleNamespace(extractor='/usr/local/bin/tf2-extract', worker=Path('/app/workers/asr/run.py'),
        model_dir=root / 'derived/.parallel/runtime/asr/model', language='en',
        aligner=Path('/usr/local/bin/tf2-align'), alignment_revision=alignment_revision,
        extractor_runtime_library=extractor_runtime_library, device=device, cpu_threads=cpu_threads)
    revision = dispatch.revisions(args)[-1]
    count = 0
    for obj, _ in dispatch.objects(root):
        session = root / 'derived/sessions' / obj['sha256']
        partial = session / 'partial.json'
        if dispatch.current(session, revision):
            continue
        if partial.exists() and json.loads(partial.read_text()).get('pipeline_revision') == revision:
            continue
        count += 1
    return count


def reconcile(api, namespace, eligible, ares_enabled=True, device='cuda'):
    prefix = '/apis/batch/v1/namespaces/' + namespace
    jobs = api.request(prefix + '/jobs?limit=200')
    active = set()
    for job in jobs['items']:
        template = job['spec']['template']
        if template.get('metadata', {}).get('labels', {}).get('app') != 'tf2-voice-nightly':
            continue
        status = job.get('status', {})
        done = any(c.get('status') == 'True' and c.get('type') in ('Complete', 'Failed') for c in status.get('conditions', []))
        if done:
            continue
        active.add('ares' if template['spec'].get('nodeSelector', {}).get('hw.lan/gpu') == 'RTX-5090' else 'hera')
    submitted = []
    for card in (['hera', 'ares'] if ares_enabled else ['hera']):
        # Pending includes work currently claimed by active batches. Near zero,
        # do not wake another card for the last already-running demo.
        if card in active or eligible <= len(active):
            continue
        name = 'tf2-voice-nightly' + ('-ares' if card == 'ares' else '')
        cron = api.request(prefix + '/cronjobs/' + name)
        template = cron['spec']['jobTemplate']
        body = {'apiVersion': 'batch/v1', 'kind': 'Job',
            'metadata': {'generateName': 'speech-auto-' + card + '-', 'namespace': namespace,
                         'labels': {'app': 'tf2-voice-nightly', 'lan/project': 'tf2-voice-archive', 'lan/session': 'conditional-backlog'}},
            'spec': template['spec']}
        body['spec']['ttlSecondsAfterFinished'] = 3600
        api.request(prefix + '/jobs', body)
        active.add(card)
        submitted.append(card if device == 'cuda' else 'cpu')
    # CPU-only topology has no active GPU cards, although it still uses the
    # same single-worker scheduling slot and concurrency guard.
    return {'eligible': eligible, 'active_cards': sorted(active) if device == 'cuda' else [], 'submitted': submitted}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--root', type=Path, default=Path('/archive'))
    parser.add_argument('--namespace', default='tf2-voice-asr')
    parser.add_argument('--alignment-revision', required=True)
    parser.add_argument('--extractor-runtime-library', type=Path, help='same decoder library path the worker launcher uses')
    parser.add_argument('--ares-enabled', action='store_true')
    parser.add_argument('--device', choices=('cuda', 'cpu'), default='cuda')
    parser.add_argument('--cpu-threads', type=int, default=4)
    args = parser.parse_args()
    # Empty eligibility never contacts the API or creates a GPU pod.
    if (args.cpu_threads < 1 or (args.device == 'cuda' and args.cpu_threads != 4) or
            (args.device == 'cpu' and args.ares_enabled)):
        parser.error('invalid device or CPU thread configuration')
    eligible = pending(args.root.resolve(), args.alignment_revision, args.extractor_runtime_library,
                       args.device, args.cpu_threads)
    result = reconcile(Kubernetes(), args.namespace, eligible, args.ares_enabled, args.device) if eligible else {'eligible': 0, 'submitted': []}
    print(json.dumps(result), flush=True)


def _sentry_run(tool, main, *args):
    # Sentry and OTLP traces when tools/telemetry/tf2_sentry.py is importable and SENTRY_DSN or
    # TF2_SENTRY_OTLP_TRACES_URL is set.
    try:
        import tf2_sentry
    except Exception:  # absent, or unimportable on this host's Python
        try:
            import os, sys
            # Both popped (no short-circuit): children never get the key or the collector route.
            asked = [os.environ.pop(name, None) for name in ('SENTRY_DSN', 'TF2_SENTRY_OTLP_TRACES_URL')]
            if any(asked):  # asked for, so say once that it is off
                print('tf2_sentry: helper not importable; telemetry off', file=sys.stderr, flush=True)
        except Exception:
            pass
        return main(*args)
    return tf2_sentry.run(tool, main, *args)


if __name__ == '__main__':
    try:
        _sentry_run('pipeline-continue', main)
    except Exception as exc:
        # Do not expose service-account tokens, API bodies or exception strings.
        print(json.dumps({'error_class': type(exc).__name__}), flush=True)
        raise SystemExit(1)
