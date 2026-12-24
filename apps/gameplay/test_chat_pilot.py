import json
from pathlib import Path
import subprocess
import tempfile
import unittest
from unittest.mock import patch

import chat_pilot


class PilotTests(unittest.TestCase):
    def test_selection_preserves_original_five_and_samples_size_extremes(self):
        rows = [({'sha256': f'{i:064x}', 'bytes': i + 1}, Path(str(i))) for i in range(100)]
        chosen = chat_pilot.selection(rows, 32)
        self.assertEqual(chosen[:5], rows[:5])
        self.assertIn(rows[-1], chosen)
        self.assertEqual(len({row[0]['sha256'] for row in chosen}), 32)
        self.assertEqual(chat_pilot.selection([], 32), [])

    def test_positive_sample_receipt_contains_only_source_binding_and_counts(self):
        with tempfile.TemporaryDirectory() as folder:
            source = Path(folder) / 'synthetic.dem'
            source.write_bytes(b'synthetic')
            obj = {'sha256': 'a' * 64, 'bytes': 9}
            stats = {'demo_sha256': obj['sha256'], 'parser_revision': 'r', 'counts': {'saytext2': 1}, 'duplicates': 0, 'emitted': 1}
            def extract(args, **kwargs):
                output = Path(args[args.index('--output') + 1])
                output.write_text(json.dumps({'demo_sha256': obj['sha256'], 'parser_revision': 'r', 'entries': [{'text': 'synthetic private content', 'handle': 'synthetic private handle'}]}))
                return subprocess.CompletedProcess(args, 0, '', json.dumps(stats))
            with patch.object(chat_pilot.subprocess, 'run', side_effect=extract):
                row = chat_pilot.sample(Path('/synthetic'), 'r', obj, source, 10)
            self.assertEqual(row['emitted'], 1)
            self.assertNotIn('private', json.dumps(row))

    def test_failed_extractor_diagnostics_are_never_copied(self):
        with tempfile.TemporaryDirectory() as folder:
            source = Path(folder) / 'synthetic.dem'
            source.write_bytes(b'synthetic')
            obj = {'sha256': 'a' * 64, 'bytes': 9}
            result = subprocess.CompletedProcess([], 1, 'synthetic private content', 'synthetic private handle')
            with patch.object(chat_pilot.subprocess, 'run', return_value=result):
                row = chat_pilot.sample(Path('/synthetic'), 'r', obj, source, 10)
            self.assertEqual(row['status'], 'extractor_failed')
            self.assertNotIn('private', json.dumps(row))
