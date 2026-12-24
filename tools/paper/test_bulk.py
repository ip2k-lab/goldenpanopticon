"""The source can fail its final authority check after yielding a whole book."""
import fcntl
import hashlib
import json
import os
import re
import sys
from pathlib import Path
import shutil
import subprocess
import tempfile
import unittest


class BulkSourceAuthorityTest(unittest.TestCase):
    def test_complete_source_failure_never_installs_book(self):
        repo = Path(__file__).resolve().parents[2]
        root = Path(os.environ.get("PAPER_TEST_ROOT", repo / "apps/web/.scratch/paper-bulk-tests"))
        root.mkdir(parents=True, exist_ok=True)
        node = shutil.which("node")
        self.assertIsNotNone(node)
        with tempfile.TemporaryDirectory(dir=root) as folder:
            folder = Path(folder)
            actor, demo = "76561198000000001", "synthetic"
            entry = {"type": "voice", "line": {"clip_id": "synthetic",
                "demo_id": "synthetic", "speaker_name": "Synthetic actor", "steam_id": actor,
                "transcript": "Synthetic dialogue", "recorded_at": None, "round_time_ms": None,
                "source_ordinal": 0, "audio_url": "", "words": []}}
            exporter = folder / "exporter.py"
            exporter.write_text("import json,sys\nentry=" + repr(entry) +
                "\nfor i in range(3): print(json.dumps(entry),flush=True)\n" +
                "sys.exit(int(sys.argv[-1]))\n")
            def scope(root):
                path = folder / (root.name + "-scope.json")
                path.write_text(json.dumps({
                    "publicOrigin": "https://papers.example.invalid",
                    "font": str(repo / "apps/web/src/assets/fonts/NotoSansMono-Regular.ttf"),
                    "pins": {"version": 1, "publicationId": "a" * 64,
                        "sourcePublicationId": "b" * 64, "sourceDigest": "c" * 64,
                        "layoutDigest": "d" * 64, "policyRevision": "synthetic",
                        "scope": {"steamId": actor, "demoId": demo, "sides": True}, "variant": "expanded"},
                    "layoutOptions": {"title": "Actor sides · Synthetic actor", "actorSides": True,
                        "featuredSteamId": actor, "showEvents": True},
                    "expectedEntries": 3, "input": "/dev/stdin",
                    "sourceSha256": "e" * 64, "rendererSha256": "f" * 64,
                    "outDir": str(root / "artifacts/actors" / actor / "demos" / demo / "expanded"),
                    "exportArgs": ["pair", "1", actor, demo]}))
                return [str(path)]
            settings = {"exporter": str(exporter), "producer": str(repo / "apps/web/paper-artifact.mjs"),
                "node": node, "workers": 1, "psqlCommand": ["0"]}
            config = folder / "settings.json"
            success = folder / "success"
            settings.update(root=str(success), scopeConfigs=scope(success))
            config.write_text(json.dumps(settings))
            command = [os.sys.executable, str(repo / "tools/paper/bulk.py"), str(config)]
            subprocess.run(command, check=True, stdout=subprocess.PIPE, stderr=subprocess.PIPE)
            final = success / "artifacts/actors" / actor / "demos" / demo / "expanded"
            manifest = json.loads((final / "manifest.json").read_text())
            self.assertEqual(manifest["scope"], {"steamId": actor, "demoId": demo, "sides": True})
            self.assertEqual(manifest["totalEntries"], 3)
            # A completed source payload followed by a failed final guard must
            # remove its never-admitted candidate even when the worker succeeds.
            failed = folder / "failed"
            settings.update(root=str(failed), scopeConfigs=scope(failed), psqlCommand=["3"])
            config.write_text(json.dumps(settings))
            result = subprocess.run(command, stdout=subprocess.PIPE, stderr=subprocess.PIPE)
            self.assertNotEqual(result.returncode, 0)
            pair = failed / "artifacts/actors" / actor / "demos" / demo
            self.assertFalse((pair / "expanded").exists())
            self.assertFalse((pair / "expanded.pending").exists())
            self.assertFalse((failed / "bulk-complete.json").exists())
            # A genuine completed scope is reused, with its exact label proof.
            settings.update(root=str(success), scopeConfigs=scope(success), psqlCommand=["3"])
            config.write_text(json.dumps(settings))
            subprocess.run(command, check=True, stdout=subprocess.PIPE, stderr=subprocess.PIPE)
            proof = json.loads((success / "bulk-private/progress.json").read_text())
            self.assertEqual(proof["lastStatus"], "reused")
            (final / "pages.bin").unlink()
            result = subprocess.run(command, stdout=subprocess.PIPE, stderr=subprocess.PIPE)
            self.assertNotEqual(result.returncode, 0)
            self.assertFalse((success / "bulk-complete.json").exists(), "stale completion is cleared")


class BulkBookIdentityTest(unittest.TestCase):
    """A book is reused exactly when every input that reaches it is unchanged.

    These are bulk-level identity checks on scope configs. The policy
    generation is left out of the identity: it reaches only the manifest, the
    receipt and the opaque PDF trailer /ID. Labels, cast, source rows and
    renderer code are in it; changing one re-renders exactly the books it
    reaches. (End to end, publish.py refuses changed rows in an existing work
    directory; see test_publish.)"""
    REPO = Path(__file__).resolve().parents[2]
    FIRST, SECOND = "76561198000000001", "76561198000000002"

    def setUp(self):
        self.node = shutil.which("node")
        self.assertIsNotNone(self.node)
        base = Path(os.environ.get("PAPER_TEST_ROOT", self.REPO / "apps/web/.scratch/paper-bulk-tests"))
        base.mkdir(parents=True, exist_ok=True)
        folder = tempfile.TemporaryDirectory(dir=base)
        self.addCleanup(folder.cleanup)
        self.folder = Path(folder.name)
        self.root = self.folder / "work"
        self.root.mkdir()
        entry = {"type": "voice", "line": {"clip_id": "synthetic", "demo_id": "synthetic",
            "speaker_name": "Synthetic actor", "steam_id": self.FIRST, "transcript": "Synthetic dialogue",
            "recorded_at": None, "round_time_ms": None, "source_ordinal": 0, "audio_url": "", "words": []}}
        self.exporter = self.folder / "exporter.py"
        self.exporter.write_text("import json,sys\nentry=" + repr(entry) +
            "\nfor i in range(3): print(json.dumps(entry),flush=True)\n")
        common = {"publicOrigin": "https://papers.example.invalid",
                  "font": str(self.REPO / "apps/web/src/assets/fonts/NotoSansMono-Regular.ttf"),
                  "expectedEntries": 3, "input": "/dev/stdin", "sourceSha256": "e" * 64, "rendererSha256": "f" * 64}
        pins = {"version": 1, "publicationId": "a" * 64, "sourcePublicationId": "b" * 64,
                "sourceDigest": "c" * 64, "layoutDigest": "d" * 64, "policyRevision": "5862", "variant": "expanded"}
        artifacts = self.root / "artifacts"
        self.scopes = {
            "first": {**common, "pins": {**pins, "scope": {"steamId": self.FIRST, "demoId": "synthetic", "sides": True}},
                      "layoutOptions": {"title": "Actor sides · First actor", "actorSides": True,
                                        "featuredSteamId": self.FIRST, "showEvents": True},
                      "outDir": str(artifacts / "actors" / self.FIRST / "demos/synthetic/expanded"),
                      "exportArgs": ["pair", "1", self.FIRST, "synthetic"]},
            "second": {**common, "pins": {**pins, "scope": {"steamId": self.SECOND, "demoId": "synthetic", "sides": True}},
                       "layoutOptions": {"title": "Actor sides · Second actor", "actorSides": True,
                                         "featuredSteamId": self.SECOND, "showEvents": True},
                       "outDir": str(artifacts / "actors" / self.SECOND / "demos/synthetic/expanded"),
                       "exportArgs": ["pair", "1", self.SECOND, "synthetic"]},
            "demo": {**common, "pins": {**pins, "scope": {"demoId": "synthetic"}},
                     "layoutOptions": {"showEvents": True},
                     "demoCredits": {"map": "cp_synthetic", "recorded_at": None, "cast": [
                         {"steam_id": self.FIRST, "name": "First actor", "classes": ["Scout"]},
                         {"steam_id": self.SECOND, "name": "Second actor", "classes": ["Medic"]}]},
                     "outDir": str(artifacts / "demos/synthetic/expanded"),
                     "exportArgs": ["demo", "1", "synthetic"]},
        }

    def run_bulk(self, locked=True):
        """bulk.py as publish.py runs it: holding the work lock, or by hand."""
        paths = []
        for name, scope in self.scopes.items():
            path = self.folder / (name + ".json")
            path.write_text(json.dumps(scope))
            paths.append(str(path))
        settings = self.folder / "settings.json"
        settings.write_text(json.dumps({"root": str(self.root), "scopeConfigs": paths, "exporter": str(self.exporter),
            "producer": str(self.REPO / "apps/web/paper-artifact.mjs"), "node": self.node, "workers": 1, "psqlCommand": []}))
        command = [sys.executable, str(self.REPO / "tools/paper/bulk.py"), str(settings)]
        if not locked:
            return subprocess.run(command, capture_output=True, text=True)
        with (self.root / "producer.lock").open("a") as lock:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
            return subprocess.run(command, capture_output=True, text=True, pass_fds=(lock.fileno(),),
                                  env=dict(os.environ, PAPER_PRODUCER_LOCK_FD=str(lock.fileno())))

    def complete(self, locked=True):
        result = self.run_bulk(locked)
        self.assertEqual(result.returncode, 0, result.stderr[-2000:])
        return json.loads((self.root / "bulk-complete.json").read_text())

    def inodes(self):
        return {name: Path(scope["outDir"]).stat().st_ino for name, scope in self.scopes.items()}

    def manifest(self, name):
        return json.loads((Path(self.scopes[name]["outDir"]) / "manifest.json").read_text())

    def counts(self, marker):
        return {k: marker[k] for k in ("producedScopes", "reusedScopes", "retiredScopes", "discardedStages")}

    @staticmethod
    def paper_file_id(pins):
        """paperFileId in paper-artifact.mjs: 16 bytes of SHA256 over the
        canonical JSON of the pins (sorted keys, no spaces)."""
        canonical = json.dumps(pins, sort_keys=True, separators=(",", ":"), ensure_ascii=False)
        return hashlib.sha256(b"paper-pdf-id\0" + canonical.encode()).hexdigest()[:32]

    def pdf_file_id(self, name):
        pdf = (Path(self.scopes[name]["outDir"]) / "document.pdf").read_bytes()
        trailer = re.findall(rb"/ID \[<([0-9a-f]{32})> <\1>\]", pdf)
        self.assertEqual(len(trailer), 1)
        return trailer[0].decode()

    def test_policy_generation_bump_reuses_every_book_and_keeps_its_audit_revision(self):
        first = self.complete()
        self.assertEqual(self.counts(first), {"producedScopes": 3, "reusedScopes": 0, "retiredScopes": 0, "discardedStages": 0})
        before = self.inodes()
        for scope in self.scopes.values():
            scope["pins"]["policyRevision"] = "5948"
        second = self.complete()
        self.assertEqual(self.counts(second), {"producedScopes": 0, "reusedScopes": 3, "retiredScopes": 0, "discardedStages": 0})
        self.assertEqual(self.inodes(), before)
        for name, scope in self.scopes.items():
            manifest = self.manifest(name)
            self.assertEqual(manifest["policyRevision"], "5862", "a reused book records the generation it was rendered under")
            # The generation reaches the PDF only through its opaque trailer
            # /ID, derived from the pins the book was rendered under, so a
            # reused book's /ID agrees with its own manifest, not the current
            # pins.
            pins = {k: manifest[k] for k in scope["pins"]}
            self.assertEqual(self.pdf_file_id(name), self.paper_file_id(pins))
            self.assertNotEqual(self.pdf_file_id(name), self.paper_file_id(scope["pins"]))
        receipts = [json.loads(p.read_text()) for p in (self.root / "bulk-private/receipts").glob("*.json")]
        self.assertEqual(sorted(r["policyRevision"] for r in receipts), ["5862"] * 3)

    def test_each_input_change_rerenders_exactly_the_books_it_reaches(self):
        def cast_opt_out():
            # An opt-out or exclusion that removes a player from a session's
            # cast reaches the session book only.
            self.scopes["demo"]["demoCredits"]["cast"].pop()
            return {"demo"}
        def label():
            self.scopes["second"]["layoutOptions"]["title"] = "Actor sides · Renamed actor"
            return {"second"}
        def entries():
            # A withdrawn line changes the scope's rows and its count.
            self.scopes["first"]["expectedEntries"] = 2
            self.exporter.write_text(self.exporter.read_text().replace("range(3)", "range(2 if sys.argv[1]=='pair' and sys.argv[3]=='%s' else 3)" % self.FIRST))
            return {"first"}
        def source():
            for scope in self.scopes.values():
                scope["sourceSha256"] = "9" * 64
            return set(self.scopes)
        def renderer():
            for scope in self.scopes.values():
                scope["rendererSha256"] = "8" * 64
            return set(self.scopes)
        self.complete()
        for change in (cast_opt_out, label, entries, source, renderer):
            with self.subTest(change=change.__name__):
                # Every change rides on a policy bump, so the generation in a
                # manifest tells a re-rendered book from a reused one. (Inode
                # numbers do not: Linux reuses a deleted book's inode at once.)
                for scope in self.scopes.values():
                    scope["pins"]["policyRevision"] = str(int(scope["pins"]["policyRevision"]) + 1)
                affected = change()
                marker = self.complete()
                self.assertEqual(self.counts(marker), {"producedScopes": len(affected), "reusedScopes": 3 - len(affected),
                                                       "retiredScopes": len(affected), "discardedStages": 0})
                rerendered = {name for name, scope in self.scopes.items()
                              if self.manifest(name)["policyRevision"] == scope["pins"]["policyRevision"]}
                self.assertEqual(rerendered, affected)

    def test_book_that_differs_from_its_receipt_refuses_and_is_kept(self):
        def flip_pdf_byte(folder):
            data = bytearray((folder / "document.pdf").read_bytes())
            data[len(data) // 2] ^= 1
            (folder / "document.pdf").write_bytes(bytes(data))
        def edit_manifest(folder):
            manifest = json.loads((folder / "manifest.json").read_text())
            manifest["totalPages"] += 1
            (folder / "manifest.json").write_text(json.dumps(manifest))
        def extra_file(folder):
            (folder / "extra.bin").write_bytes(b"")
        self.complete()
        book = Path(self.scopes["first"]["outDir"])
        for damage in (flip_pdf_byte, edit_manifest, extra_file):
            with self.subTest(damage=damage.__name__):
                saved = {p.name: p.read_bytes() for p in book.iterdir()}
                damage(book)
                # A policy bump must not turn a damaged book into a re-render.
                for scope in self.scopes.values():
                    scope["pins"]["policyRevision"] = str(int(scope["pins"]["policyRevision"]) + 1)
                result = self.run_bulk()
                self.assertNotEqual(result.returncode, 0)
                self.assertIn("existing book differs from its receipt", result.stderr)
                self.assertFalse((self.root / "bulk-complete.json").exists())
                self.assertTrue((book / "manifest.json").is_file(), "the refused book is left for inspection")
                for p in book.iterdir():
                    p.unlink()
                for name, data in saved.items():
                    (book / name).write_bytes(data)
        self.assertEqual(self.counts(self.complete())["reusedScopes"], 3)

    def test_stale_stages_are_discarded_only_under_the_producer_lock(self):
        self.complete()
        book = Path(self.scopes["demo"]["outDir"])
        stages = [Path(str(book) + suffix) for suffix in (".pending", ".pending.building", ".retired")]
        for stage in stages:
            stage.mkdir()
            (stage / "pages.bin").write_bytes(b"partial")
        # By hand, without the producer's lock, a stage may belong to a live
        # run: refuse and leave it.
        result = self.run_bulk(locked=False)
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("stale private pending stage requires owner/process inspection", result.stderr)
        self.assertTrue(all(stage.is_dir() for stage in stages))
        marker = self.complete()
        self.assertEqual(self.counts(marker), {"producedScopes": 0, "reusedScopes": 3, "retiredScopes": 0, "discardedStages": 3})
        self.assertFalse(any(os.path.lexists(stage) for stage in stages))
        # A stale book is likewise retired only under the lock.
        self.scopes["demo"]["demoCredits"]["map"] = "cp_renamed"
        before = self.inodes()
        result = self.run_bulk(locked=False)
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("existing identity mismatch", result.stderr)
        self.assertEqual(self.inodes(), before)
        self.assertEqual(self.counts(self.complete())["retiredScopes"], 1)

    def test_a_receiptless_book_is_rendered_again(self):
        self.complete()
        receipts = sorted((self.root / "bulk-private/receipts").glob("*.json"))
        self.assertEqual(len(receipts), 3)
        receipts[0].write_text(receipts[0].read_text()[:40])
        receipts[1].unlink()
        older = json.loads(receipts[2].read_text())
        older["version"] = 1
        receipts[2].write_text(json.dumps(older))
        for scope in self.scopes.values():
            scope["pins"]["policyRevision"] = "5948"
        marker = self.complete()
        self.assertEqual(self.counts(marker), {"producedScopes": 3, "reusedScopes": 0, "retiredScopes": 3, "discardedStages": 0})
        self.assertEqual({self.manifest(name)["policyRevision"] for name in self.scopes}, {"5948"})
        self.assertEqual(sorted(json.loads(p.read_text())["version"] for p in receipts), [2, 2, 2])


if __name__ == "__main__":
    unittest.main()
