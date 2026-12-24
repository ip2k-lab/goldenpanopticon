"""One origin contract binds build, offline layout and serving validation."""
import json
from pathlib import Path
import unittest
from public_origin import require_public_origin
from layout_digest import layout_digest

REPO = Path(__file__).resolve().parents[2]


class PublicOriginTest(unittest.TestCase):
    def test_shared_canonical_vectors(self):
        cases = json.loads((REPO / 'test/public-origin-cases.json').read_text())
        for value in cases['valid']:
            self.assertEqual(require_public_origin(value), value)
        for value in cases['invalid']:
            with self.subTest(value=value), self.assertRaises(ValueError):
                require_public_origin(value)

    def test_origin_is_part_of_paper_identity(self):
        first = layout_digest(REPO, 'https://papers.example.invalid')
        self.assertNotEqual(first, layout_digest(REPO, 'https://other.example.invalid'))
        self.assertEqual(first, layout_digest(REPO, 'https://papers.example.invalid'))
