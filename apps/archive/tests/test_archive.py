import io
import json
import os
from http.client import IncompleteRead
from pathlib import Path
import sys
import tempfile
import unittest
from unittest.mock import patch
from urllib.error import HTTPError

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import archive


class Response(io.BytesIO):
    status = 200

    def __init__(self, payload, length=None):
        super().__init__(payload)
        self.headers = {"Content-Length": str(len(payload) if length is None else length), "ETag": '"one"'}


def demo(tail):
    head = bytearray(1072)
    head[:8] = b"HL2DEMO\0"
    head[796:798] = b"tf"
    return bytes(head) + tail


class ArchiveTests(unittest.TestCase):
    url = archive.ORIGIN + "demos/a.dem"

    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        (self.root / "staging").mkdir()
        (self.root / "raw").mkdir()
        (self.root / "reports").mkdir()
        self.db = archive.manifest(self.root)
        self.addCleanup(self.db.close)
        self.db.execute("INSERT INTO sources(url,last_seen) VALUES(?,0)", (self.url,))
        self.db.commit()

    def get(self, response):
        with patch.object(archive.http, "open", return_value=response), patch.object(archive.shutil, "disk_usage") as disk:
            disk.return_value.free = 1 << 42
            return archive.retrieve(self.db, self.root, self.url, 1704067200)

    def test_replacement_and_duplicates(self):
        self.get(Response(demo(b"one")))
        self.get(Response(demo(b"one")))
        self.get(Response(demo(b"two")))
        paths = list(self.root.glob("raw/2024/01/01/*.dem"))
        self.assertEqual(2, len(paths))
        self.assertEqual(2, self.db.execute("SELECT count(*) FROM observations").fetchone()[0])
        self.assertTrue(all(archive.file_digest(p) == p.stem for p in paths))

    def test_failed_transfer_keeps_old_revision(self):
        self.get(Response(demo(b"ok")))
        with self.assertRaisesRegex(ValueError, "short transfer"):
            self.get(Response(demo(b"short"), 1200))
        self.assertFalse((self.root / "staging/current.part").exists())
        self.assertEqual(1, self.db.execute("SELECT count(*) FROM objects").fetchone()[0])

    def test_conditional_request_only_for_existing_file(self):
        self.get(Response(demo(b"ok")))
        def request(req, **kwargs):
            self.assertEqual('"one"', req.get_header("If-none-match"))
            raise HTTPError(self.url, 304, "Not modified", {}, None)
        with patch.object(archive.http, "open", side_effect=request):
            self.assertEqual("unchanged", archive.retrieve(self.db, self.root, self.url, 1704067200))
        path, = self.root.rglob("*.dem")
        path.unlink()
        self.get(Response(demo(b"ok")))
        self.assertTrue(path.is_file())

    def test_listing_restricts_origin_and_uses_epoch(self):
        p = archive.Listing()
        p.feed('<tr><a download href="demos/a.dem">a</a><span data-ts="123"></span></tr>'
               '<tr><a download href="//other.test/demos/b.dem">b</a></tr>')
        self.assertEqual({self.url: 123}, p.entries)

    def test_poll_records_failures_and_retries_then_exports_index(self):
        names = ("expired", "retry", "truncated", "incomplete")
        page = "".join(
            f'<tr><a download href="demos/{name}.dem">x</a>'
            '<span data-ts="1704067200"></span></tr>' for name in names
        ).encode()
        attempts = {name: 0 for name in names}

        def open_url(req, **kwargs):
            if isinstance(req, str):
                return Response(page)
            name = req.full_url.rsplit("/", 1)[-1].removesuffix(".dem")
            attempts[name] += 1
            if name == "expired":
                raise HTTPError(req.full_url, 404, "gone", {}, None)
            if name == "retry" and attempts[name] == 1:
                raise HTTPError(req.full_url, 503, "busy", {"Retry-After": "0"}, None)
            if name == "incomplete" and attempts[name] == 1:
                raise IncompleteRead(b"partial", 9)
            if name == "truncated":
                return Response(demo(b"short"), 1200)
            return Response(demo(name.encode()))

        with patch.object(archive.http, "open", side_effect=open_url), \
             patch.object(archive.shutil, "disk_usage") as disk, \
             patch.object(archive.time, "sleep") as sleep:
            disk.return_value.free = 1 << 42
            self.assertEqual(1, archive.poll(self.root))
        self.assertEqual({"expired": 1, "retry": 2, "truncated": 1, "incomplete": 2}, attempts)
        self.assertEqual(2, sleep.call_count)
        report = json.loads((self.root / "reports/last-poll.json").read_text())
        self.assertEqual((2, 1, 1), (report["downloaded"], report["expired"], report["failed"]))
        rows = self.db.execute("SELECT url, checked, error FROM sources WHERE checked IS NOT NULL").fetchall()
        self.assertEqual(4, len(rows))
        errors = {url.rsplit("/", 1)[-1]: err for url, _, err in rows}
        self.assertEqual("HTTP 404", errors["expired.dem"])
        self.assertIn("short transfer", errors["truncated.dem"])
        self.assertIsNone(errors["retry.dem"])
        entries = json.loads((self.root / "raw/index.json").read_text())["objects"]
        self.assertEqual(2, len(entries))
        self.assertTrue(all((self.root / item["path"]).is_file() for item in entries))
        self.assertFalse((self.root / "staging/current.part").exists())

    def test_wrong_game_header_is_rejected(self):
        with self.assertRaisesRegex(ValueError, "header"):
            self.get(Response(b"x" * 2000))
        self.assertFalse(list(self.root.rglob("*.dem")))

    def test_archive_tree_is_group_and_world_readable(self):
        # The NFS reader is another uid; with the old 0o077 umask the ACL had nothing to grant on.
        previous = os.umask(0o077)
        self.addCleanup(os.umask, previous)
        fresh = self.root / "fresh"
        with patch.object(archive, "poll", return_value=0), patch.object(sys, "argv", ["archive.py", str(fresh)]):
            self.assertEqual(0, archive.main())
        self.assertEqual(0o755, (fresh / "raw").stat().st_mode & 0o777)
        with patch.object(archive.http, "open", return_value=Response(demo(b"ok"))), patch.object(archive.shutil, "disk_usage") as disk:
            disk.return_value.free = 1 << 42
            archive.retrieve(self.db, self.root, self.url, 1704067200)
        path, = self.root.rglob("*.dem")
        self.assertEqual(0o644, path.stat().st_mode & 0o777)
