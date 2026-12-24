"""Small offline checks for the release entrypoint and its copied dependencies."""
import os
from pathlib import Path
import subprocess
import tempfile
import unittest

ROOT = Path(__file__).resolve().parents[3]
INTEGRATION = ROOT / 'workers/map_context/integration'


class PackagingTest(unittest.TestCase):
    def test_wrapper_forwards_and_scopes(self):
        with tempfile.TemporaryDirectory() as tmp:
            tmp = Path(tmp)
            log = tmp / 'log'
            python = tmp / 'python3'
            python.write_text('#!/bin/sh\nprintf "dispatch" >> "$LOG"\nprintf " <%s>" "$@" >> "$LOG"\nprintf "\\n" >> "$LOG"\n')
            python.chmod(0o755)
            stage = tmp / 'stage'
            stage.write_text('#!/bin/sh\nprintf "stage" >> "$LOG"\nprintf " <%s>" "$@" >> "$LOG"\nprintf "\\n" >> "$LOG"\n')
            stage.chmod(0o755)
            wrapper = tmp / 'wrapper'
            wrapper.write_text((INTEGRATION / 'gameplay-with-context.sh').read_text().replace('/opt/map-context/source/workers/map_context/integration/gameplay-stage.sh', str(stage)))
            env = dict(os.environ, PATH=str(tmp) + ':' + os.environ['PATH'], LOG=str(log))
            demo = 'a' * 64
            for args, expected in [(['/archive', '--demo', demo], 'stage <--only-demo> <' + demo + '>'), (['/archive', '--demo=' + demo], 'stage <--only-demo> <' + demo + '>'), (['/archive', '--dem=' + demo, '--limit', '1'], 'stage <--only-demo> <' + demo + '>'), (['/archive', '--d', 'b' * 64, '--de=' + demo], 'stage <--only-demo> <' + demo + '>'), (['/archive', '--limit', '1'], 'stage <>')]:
                log.write_text('')
                subprocess.run(['sh', str(wrapper), *args], env=env, check=True)
                lines = log.read_text().splitlines()
                self.assertEqual(lines[0], 'dispatch </app/dispatch.py>' + ''.join(' <' + arg + '>' for arg in args))
                self.assertEqual(lines[1], expected)
            log.write_text('')
            self.assertNotEqual(subprocess.run(['sh', str(wrapper), '/archive', '--demo='], env=env).returncode, 0)
            self.assertEqual(len(log.read_text().splitlines()), 0)

    def test_stage_keeps_scope_and_current_parser(self):
        with tempfile.TemporaryDirectory() as tmp:
            tmp = Path(tmp)
            capture = tmp / 'capture'
            capture.write_text('#!/bin/sh\nprintf "%s\\n" "$@" > "$LOG"\n')
            capture.chmod(0o755)
            env = dict(os.environ, LOG=str(tmp / 'log'), MAP_CONTEXT_PYTHON=str(capture), MAP_CONTEXT_SOURCE=str(tmp), MAP_CONTEXT_SESSIONS='sessions', MAP_CONTEXT_SPEECH_SESSIONS='speech', MAP_CONTEXT_RECEIPTS='receipts', MAP_CONTEXT_MAPS='maps', MAP_CONTEXT_STATE='state', MAP_CONTEXT_OUTPUT='output', MAP_CONTEXT_APPROVED_PARSER='current', MAP_CONTEXT_PREVIOUS_PARSER='previous')
            subprocess.run(['sh', str(INTEGRATION / 'gameplay-stage.sh'), '--only-demo', 'a' * 64], env=env, check=True)
            args = (tmp / 'log').read_text().splitlines()
            self.assertEqual(args[args.index('--only-demo') + 1], 'a' * 64)
            self.assertEqual([args[i + 1] for i, x in enumerate(args) if x == '--accepted-parser-revision'], ['current'])

    def test_image_dependency_paths(self):
        for name in ('apps/gameplay/Dockerfile', 'apps/gameplay/Dockerfile.additive', 'extractor/Dockerfile'):
            self.assertIn('COPY ' + ('' if name.startswith('extractor/') else 'extractor/') + 'condition-policy.json', (ROOT / name).read_text())
        for name in ('apps/gameplay/Dockerfile', 'apps/gameplay/Dockerfile.additive'):
            self.assertIn('apps/gameplay/condition_rises.py', (ROOT / name).read_text())


if __name__ == '__main__':
    unittest.main()
