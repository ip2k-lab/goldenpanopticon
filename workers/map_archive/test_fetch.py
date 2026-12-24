"""Recovery tests mock curl; no network access."""
from pathlib import Path
import subprocess
import tempfile
import unittest
from unittest.mock import patch

from fetch import acquire, resolve_names, safe_url


class FetchTests(unittest.TestCase):
    def test_case_resolution_and_url_boundary(self):
        self.assertEqual(resolve_names({'Map.bsp.bz2': 'url'}, ['map.bsp.bz2']), ['Map.bsp.bz2'])
        with self.assertRaises(ValueError):
            resolve_names({'Map': 'url', 'MAP': 'url'}, ['map'])
        base = 'https://example.invalid/tf/maps/'
        self.assertEqual(safe_url(base + 'map (v2).bz2', base), base + 'map%20%28v2%29.bz2')
        for url in ['http://example.invalid/tf/maps/a', 'https://evil.invalid/tf/maps/a', base + 'a?q=1']:
            with self.assertRaises(ValueError):
                safe_url(url, base)

    def test_range_recovery_retains_partial_and_source_url(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            (root / 'fastdl').mkdir()
            (root / 'fastdl/map.bz2.part').write_bytes(b'partial')
            calls = []
            def curl(command, **kwargs):
                calls.append(command)
                if len(calls) == 1:
                    return subprocess.CompletedProcess(command, 33, '200', '')
                Path(command[command.index('--output') + 1]).write_bytes(b'payload')
                return subprocess.CompletedProcess(command, 0, '200', '')
            with patch('fetch.subprocess.run', side_effect=curl):
                self.assertEqual(acquire(root, 'map.bz2', 'https://example.invalid/map.bz2', 100), 'downloaded')
                self.assertEqual(acquire(root, 'map.bz2', 'https://example.invalid/map.bz2', 100), 'cached')
            self.assertIn('--continue-at', calls[0])
            self.assertNotIn('--continue-at', calls[1])
            self.assertEqual((root / 'fastdl/map.bz2.part.range-rejected').read_bytes(), b'partial')
            self.assertEqual((root / 'fastdl/map.bz2').read_bytes(), b'payload')

    def test_404_does_not_guess_or_overwrite(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            with patch('fetch.subprocess.run', return_value=subprocess.CompletedProcess([], 22, '404', '')) as run:
                with self.assertRaisesRegex(ValueError, '404'):
                    acquire(root, 'missing.bz2', 'https://example.invalid/missing.bz2', 100)
                self.assertEqual(run.call_count, 1)
            (root / 'fastdl/missing.bz2').write_bytes(b'private original')
            with self.assertRaisesRegex(ValueError, 'existing object'):
                acquire(root, 'missing.bz2', 'https://example.invalid/missing.bz2', 100)
            self.assertEqual((root / 'fastdl/missing.bz2').read_bytes(), b'private original')


if __name__ == '__main__':
    unittest.main()
