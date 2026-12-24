import hashlib
import io
import json
import os
from pathlib import Path
import tempfile
import unittest

from offline_index import DEFAULT_MAX_INDEX_BYTES, DEMO_ROW_LENGTH, build, export_pair

MANIFEST = Path(__file__).resolve().parents[2] / "db" / "screenplay_manifest.sql"


def manifest_arity(query):
    """Top-level argument count of the jsonb_build_array(...) in one manifest query."""
    lines = MANIFEST.read_text(encoding="utf-8").splitlines()
    sql = lines[lines.index(f"-- query: {query}") + 1]
    start = sql.index("jsonb_build_array(") + len("jsonb_build_array(")
    depth, count = 0, 1
    for char in sql[start:]:
        if char == "(":
            depth += 1
        elif char == ")":
            if not depth:
                return count
            depth -= 1
        elif char == "," and not depth:
            count += 1
    raise ValueError(f"unterminated jsonb_build_array in {query}")


class OfflineIndexTest(unittest.TestCase):
    def source(self, root, rows):
        publication = "a" * 64
        header = ["screenplay-v1", "header", publication, 1, "", "", "", "", {}, 2, "",
                  sum(row[0] == "entry" for row in rows), sum(row[0] == "member" for row in rows)]
        encode = lambda row: (json.dumps(row, ensure_ascii=False) + "\n").encode()
        body = b"".join(map(encode, rows))
        raw = encode(header) + body
        source = root / "canonical.rows"
        source.write_bytes(raw)
        return raw, {"source": str(source), "indexDir": str(root / "index"),
                     "rawSha256": hashlib.sha256(raw).hexdigest(),
                     "bodySha256": hashlib.sha256(body).hexdigest(),
                     "publicationId": publication, "snapshot": 1}

    def test_exact_actor_demo_membership_offsets_and_source_integrity(self):
        scratch = Path(os.environ.get("PAPER_TEST_ROOT", Path(__file__).parent / ".scratch"))
        scratch.mkdir(parents=True, exist_ok=True)
        with tempfile.TemporaryDirectory(dir=scratch) as directory:
            root = Path(directory)
            actor, other = "76561198000000001", "76561198000000002"
            first, second = "demo one", "demo/two"
            payloads = {10: {"type": "chat", "chat": {"text": "First café"}},
                        20: {"type": "event", "event": {"kind": "synthetic"}},
                        30: {"type": "chat", "chat": {"text": "Second session"}},
                        40: {"type": "event", "event": {"kind": "later"}}}
            demos = {10: first, 20: first, 30: second, 40: second}
            rows = [["entry", 1, entry, None, None, demos[entry], None, None, "synthetic", "id", None, payload]
                    for entry, payload in payloads.items()]
            # Global ranks run across sessions; demo ranks restart per session.
            rows += [["member", 1, actor, 10, first, False, [], 1, 1, 1, 1],
                     ["member", 1, actor, 20, first, False, [], 2, 2, 2, 2],
                     ["member", 1, actor, 30, second, False, [], 3, 3, 1, 1],
                     ["member", 1, other, 40, second, False, [], 1, None, 1, None]]
            rows += [["actor", 1, actor, "", 3, 3], ["actor", 1, actor, first, 2, 2],
                     ["actor", 1, actor, second, 1, 1],
                     ["actor", 1, other, "", 1, 0], ["actor", 1, other, second, 1, 0]]
            raw, config = self.source(root, rows)
            receipt = build(config)
            self.assertEqual((receipt["entries"], receipt["members"], receipt["pairScopes"]), (4, 4, 3))

            def export(steam, demo):
                output = io.BytesIO()
                export_pair(config, 1, steam, demo, output)
                return [json.loads(line) for line in output.getvalue().splitlines()]
            self.assertEqual(export(actor, first), [payloads[10], payloads[20]])
            self.assertEqual(export(actor, second), [payloads[30]])
            self.assertEqual(export(other, second), [payloads[40]])
            # An actor absent from a session has no book and no export.
            with self.assertRaisesRegex(ValueError, "Missing offline actor demo"):
                export_pair(config, 1, other, first, io.BytesIO())
            self.assertEqual(Path(config["source"]).read_bytes(), raw, "source original is unchanged")
            with self.assertRaises(FileExistsError):
                build(config)
            bad = dict(config, indexDir=str(root / "bad-index"), rawSha256="f" * 64)
            with self.assertRaisesRegex(ValueError, "digest"):
                build(bad)
            self.assertFalse((root / "bad-index.building").exists())
            Path(config["source"]).write_bytes(raw + b"\n")
            with self.assertRaisesRegex(ValueError, "source changed"):
                export_pair(config, 1, actor, first, io.BytesIO())

    def test_declared_index_budget_is_enforced_and_validated(self):
        scratch = Path(os.environ.get("PAPER_TEST_ROOT", Path(__file__).parent / ".scratch"))
        scratch.mkdir(parents=True, exist_ok=True)
        actor, demo = "76561198000000001", "demo"
        rows = [["entry", 1, 1, None, None, demo, None, None, "synthetic", "id", None, {"n": 1}],
                ["member", 1, actor, 1, demo, False, [], 1, 1, 1, 1],
                ["actor", 1, actor, "", 1, 1], ["actor", 1, actor, demo, 1, 1]]
        self.assertEqual(DEFAULT_MAX_INDEX_BYTES, 12 * 1024**3)
        with tempfile.TemporaryDirectory(dir=scratch) as directory:
            root = Path(directory)
            _, config = self.source(root, rows)
            for bad in (0, -1, True, "4096", 4096.0, None):
                with self.subTest(bad=bad), self.assertRaisesRegex(ValueError, "index disk budget"):
                    build(dict(config, maxIndexBytes=bad))
            self.assertFalse((root / "index.building").exists())
            # Any SQLite index is several 8 KiB pages, so one page is too small.
            with self.assertRaisesRegex(ValueError, "exceeds declared disk budget"):
                build(dict(config, maxIndexBytes=8192))
            self.assertFalse((root / "index").exists())
            self.assertFalse((root / "index.building").exists())
            receipt = build(dict(config, maxIndexBytes=1024**2))
            self.assertLessEqual(receipt["indexBytes"], 1024**2)
            self.assertGreater(receipt["indexBytes"], 8192)

    def test_demo_row_length_matches_the_manifest_sql(self):
        # The API suite checks its readers against the same SQL; the API image
        # does not ship tools/paper, so this side's check lives here.
        self.assertEqual(DEMO_ROW_LENGTH, manifest_arity("demos"))

    def test_pair_counts_must_be_exact_and_add_up(self):
        scratch = Path(os.environ.get("PAPER_TEST_ROOT", Path(__file__).parent / ".scratch"))
        scratch.mkdir(parents=True, exist_ok=True)
        actor, demo = "76561198000000001", "demo"
        entries = [["entry", 1, n, None, None, demo, None, None, "synthetic", "id", None, {"n": n}] for n in (1, 2)]
        members = [["member", 1, actor, n, demo, False, [], n, n, n, n] for n in (1, 2)]
        cases = {
            "rank/count": [["actor", 1, actor, "", 2, 2], ["actor", 1, actor, demo, 3, 2]],
            "Missing actor demo membership": [["actor", 1, actor, "", 2, 2], ["actor", 1, actor, demo, 2, 2],
                                              ["actor", 1, actor, "elsewhere", 1, 0]],
            "disagree with global": [["actor", 1, actor, "", 3, 2], ["actor", 1, actor, demo, 2, 2]],
            "Invalid canonical actor summary": [["actor", 1, actor, "", 2, 2], ["actor", 1, actor, demo, 0, 0]],
        }
        for message, actors in cases.items():
            with self.subTest(message), tempfile.TemporaryDirectory(dir=scratch) as directory:
                _, config = self.source(Path(directory), entries + members + actors)
                with self.assertRaisesRegex(ValueError, message):
                    build(config)
                self.assertFalse(Path(config["indexDir"]).exists())
        with tempfile.TemporaryDirectory(dir=scratch) as directory:
            gap = [members[0], ["member", 1, actor, 2, demo, False, [], 2, 2, 3, 2]]
            _, config = self.source(Path(directory), entries + gap + [["actor", 1, actor, "", 2, 2], ["actor", 1, actor, demo, 2, 2]])
            with self.assertRaisesRegex(ValueError, "rank/count"):
                build(config)


if __name__ == "__main__":
    unittest.main()
