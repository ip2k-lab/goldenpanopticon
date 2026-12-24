"""The real shell entrypoint uses only its current configured parser."""
import os
from pathlib import Path
import subprocess
import tempfile
import unittest


class CurrentParserTests(unittest.TestCase):
    def test_current_parser_and_target_scope(self):
        stage = Path(__file__).parent / 'integration/gameplay-stage.sh'
        with tempfile.TemporaryDirectory() as tmp:
            output = Path(tmp) / 'args'
            runner = Path(tmp) / 'runner'
            runner.write_text('#!/bin/sh\nprintf "%s\\n" "$@" > "$OUTPUT"\n')
            runner.chmod(0o755)
            env = dict(os.environ, OUTPUT=str(output), MAP_CONTEXT_PYTHON=str(runner),
                       MAP_CONTEXT_SOURCE=tmp, MAP_CONTEXT_SESSIONS='/sessions', MAP_CONTEXT_SPEECH_SESSIONS='/speech',
                       MAP_CONTEXT_RECEIPTS='/receipt', MAP_CONTEXT_MAPS='/maps',
                       MAP_CONTEXT_STATE='/state', MAP_CONTEXT_OUTPUT='/output',
                       MAP_CONTEXT_APPROVED_PARSER='new')
            # An obsolete environment value cannot enable another parser.
            env['MAP_CONTEXT_PREVIOUS_PARSER'] = 'old'
            subprocess.run(['/bin/sh', str(stage), '--only-demo', 'a' * 64], env=env, check=True)
            args = output.read_text().splitlines()
            self.assertEqual(args[args.index('--speech-sessions') + 1], '/speech')
            self.assertEqual(args[args.index('--only-demo') + 1], 'a' * 64)
            actual = [args[i + 1] for i, arg in enumerate(args) if arg == '--accepted-parser-revision']
            self.assertEqual(actual, ['new'])


if __name__ == '__main__':
    unittest.main()
