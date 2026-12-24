"""Archive the EotL SourceTV listing. Only the Python standard library is required."""
import argparse
import contextlib
import datetime as dt
import email.utils
import fcntl
import hashlib
from http.client import HTTPException
import json
import os
from pathlib import Path
import shutil
import sqlite3
import sys
import time
from html.parser import HTMLParser
from urllib import error, request
from urllib.parse import urljoin

ORIGIN = "https://replays.limoncellostats.com/"
MAX_DEMO = 2 * 1024**3
MIN_FREE = 32 * 1024**3


http = request.build_opener()
http.addheaders = [("User-Agent", "TF2VoiceArchive/0.1 (personal replay archive)")]


class Listing(HTMLParser):
    def __init__(self):
        super().__init__()
        self.entries = {}
        self.url = None
        self.timestamp = None

    def handle_starttag(self, tag, attrs):
        attrs = dict(attrs)
        if tag == "tr":
            self.url = self.timestamp = None
        elif tag == "a" and "download" in attrs:
            url = urljoin(ORIGIN, attrs.get("href") or "")
            if url.startswith(ORIGIN) and url != ORIGIN:
                self.url = url
        elif tag == "span" and attrs.get("data-ts", "").isdigit():
            self.timestamp = int(attrs["data-ts"])

    def handle_endtag(self, tag):
        if tag == "tr" and self.url:
            self.entries[self.url] = self.timestamp
            self.url = None


def manifest(root):
    db = sqlite3.connect(root / "archive.sqlite", timeout=30)
    db.execute("PRAGMA foreign_keys = ON")
    db.executescript("""
        CREATE TABLE IF NOT EXISTS objects (
          sha TEXT PRIMARY KEY, path TEXT NOT NULL UNIQUE, bytes INTEGER NOT NULL);
        CREATE TABLE IF NOT EXISTS observations (
          url TEXT NOT NULL, sha TEXT NOT NULL REFERENCES objects, recorded INTEGER,
          etag TEXT, modified TEXT, fetched INTEGER NOT NULL, PRIMARY KEY (url,sha));
        CREATE TABLE IF NOT EXISTS sources (
          url TEXT PRIMARY KEY, sha TEXT REFERENCES objects, etag TEXT, modified TEXT,
          recorded INTEGER, last_seen INTEGER NOT NULL, checked INTEGER, error TEXT);
    """)
    return db


def sync_dir(path):
    fd = os.open(path, os.O_RDONLY)
    try:
        os.fsync(fd)
    finally:
        os.close(fd)


def retrieve(db, root, url, recorded):
    previous = db.execute(
        "SELECT s.etag,s.modified,o.path,o.bytes FROM sources s JOIN objects o USING (sha) WHERE url=?", (url,)
    ).fetchone()
    headers = {}
    if previous:
        p = root / previous[2]
        if p.is_file() and p.stat().st_size == previous[3]:
            if previous[0]:
                headers["If-None-Match"] = previous[0]
            elif previous[1]:
                headers["If-Modified-Since"] = previous[1]
    try:
        response = http.open(request.Request(url, headers=headers), timeout=60)
    except error.HTTPError as exc:
        if exc.code == 304 and headers:
            exc.close()
            return "unchanged"
        raise
    partial = root / "staging" / "current.part"
    with response, contextlib.ExitStack() as cleanup:
        cleanup.callback(partial.unlink, missing_ok=True)
        if response.status != 200:
            raise ValueError(f"unexpected HTTP {response.status}")
        length = int(response.headers["Content-Length"]) if response.headers.get("Content-Length") else None
        if length is not None and not 1072 <= length <= MAX_DEMO:
            raise ValueError("invalid Content-Length")
        if shutil.disk_usage(root).free < MIN_FREE + (length or MAX_DEMO):
            raise OSError("archive free-space reserve reached")
        digest = hashlib.sha256()
        size = 0
        with partial.open("wb") as out:
            head = response.read(1072)
            if len(head) != 1072 or head[:8] != b"HL2DEMO\0" or head[796:1056].split(b"\0", 1)[0] != b"tf":
                raise ValueError("invalid TF2 Source demo header")
            chunk = head
            while chunk:
                size += len(chunk)
                if size > MAX_DEMO:
                    raise ValueError("demo exceeds size limit")
                out.write(chunk)
                digest.update(chunk)
                chunk = response.read(1024**2)
            out.flush()
            os.fsync(out.fileno())
        if length is not None and size != length:
            raise ValueError(f"short transfer: {size} of {length}")
        sha = digest.hexdigest()
        day = dt.datetime.fromtimestamp(recorded, dt.timezone.utc).strftime("%Y/%m/%d") if recorded else "undated"
        row = db.execute("SELECT path FROM objects WHERE sha=?", (sha,)).fetchone()
        relative = row[0] if row else f"raw/{day}/{sha}.dem"
        target = root / relative
        target.parent.mkdir(parents=True, exist_ok=True)
        if not target.exists():
            os.link(partial, target)
        elif target.stat().st_size != size or file_digest(target) != sha:
            raise ValueError("existing object does not match its digest")
        sync_dir(target.parent)
        etag, modified = response.headers.get("ETag"), response.headers.get("Last-Modified")
        now = int(time.time())
        with db:
            db.execute("INSERT OR IGNORE INTO objects VALUES(?,?,?)", (sha, relative, size))
            db.execute("INSERT OR IGNORE INTO observations VALUES(?,?,?,?,?,?)", (url, sha, recorded, etag, modified, now))
            db.execute("UPDATE sources SET sha=?,etag=?,modified=? WHERE url=?", (sha, etag, modified, url))
        return "downloaded"


def file_digest(path):
    with path.open("rb") as stream:
        return hashlib.file_digest(stream, "sha256").hexdigest()


def retry_delay(exc, attempt):
    value = exc.headers.get("Retry-After") if isinstance(exc, error.HTTPError) else None
    if value:
        if value.isdigit():
            return int(value)
        with contextlib.suppress(ValueError, TypeError, OverflowError):
            return max(0, email.utils.parsedate_to_datetime(value).timestamp() - time.time())
    return 2 ** (attempt + 1)


def export_index(db, root):
    """Publish one coherent read-only worklist without sharing the SQLite ledger."""
    dest = root / "raw"
    with (root / ".index.lock").open("a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        rows = db.execute("""
            SELECT o.sha, o.path, o.bytes, min(v.recorded) AS listing_time
              FROM objects o JOIN observations v USING (sha)
             GROUP BY o.sha ORDER BY listing_time, o.sha
        """)
        entries = [dict(sha256=sha, path=path, bytes=size, listing_ts=when)
                   for sha, path, size, when in rows]
        tmp = dest / ".index.tmp"
        with tmp.open("w") as stream:
            json.dump({"schema_version": 1, "objects": entries}, stream)
            stream.flush()
            os.fsync(stream.fileno())
        tmp.replace(dest / "index.json")
        sync_dir(dest)


def poll(root):
    with http.open(ORIGIN, timeout=30) as response:
        page = response.read(8 * 1024**2 + 1)
    if len(page) > 8 * 1024**2:
        raise ValueError("listing exceeds size limit")
    listing = Listing()
    listing.feed(page.decode("utf-8"))
    listing.close()
    if not listing.entries:
        raise ValueError("listing contains no replay links")
    now = int(time.time())
    counts = dict(listed=len(listing.entries), downloaded=0, unchanged=0, failed=0, expired=0)
    with contextlib.closing(manifest(root)) as db:
        with db:
            db.executemany(
                """INSERT INTO sources(url,recorded,last_seen) VALUES(?,?,?) ON CONFLICT(url)
                   DO UPDATE SET recorded=excluded.recorded,last_seen=excluded.last_seen""",
                ((url, when, now) for url, when in listing.entries.items()),
            )
        print(json.dumps(counts), flush=True)
        for i, (url, when) in enumerate(sorted(listing.entries.items(), key=lambda item: (item[1] or 0, item[0])), 1):
            reason = None
            for attempt in range(4):
                try:
                    status = retrieve(db, root, url, when)
                    break
                except (OSError, ValueError, HTTPException) as exc:
                    if isinstance(exc, error.HTTPError) and exc.code in (404, 410):
                        status, reason = "expired", f"HTTP {exc.code}"
                        exc.close()
                        break
                    status, reason = "failed", str(exc)
                    delay = retry_delay(exc, attempt)
                    if isinstance(exc, error.HTTPError):
                        exc.close()
                    if isinstance(exc, error.HTTPError) and exc.code in (429, 503) and delay > 600:
                        raise RuntimeError(f"upstream requested a {delay:.0f}-second pause") from exc
                    if attempt == 3 or isinstance(exc, ValueError) or str(exc) == "archive free-space reserve reached":
                        break
                    time.sleep(delay)
            with db:
                db.execute("UPDATE sources SET checked=?,error=? WHERE url=?", (int(time.time()), reason if status in ("expired","failed") else None, url))
            counts[status] += 1
            if i % 10 == 0 or status == "failed":
                print(json.dumps({**counts,"processed":i,"last_error":reason}), flush=True)
        export_index(db, root)
        counts["finished_utc"] = dt.datetime.now(dt.timezone.utc).isoformat()
        tmp = root / "reports/last-poll.tmp"
        tmp.write_text(json.dumps(counts, indent=2) + "\n")
        tmp.replace(root / "reports/last-poll.json")
    print(json.dumps(counts), flush=True)
    return int(bool(counts["failed"]))


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("root", type=Path)
    parser.add_argument("--index-only", action="store_true", help="publish a snapshot of archived inputs without contacting the origin")
    args = parser.parse_args()
    os.umask(0o022)
    root = args.root.resolve()
    for directory in ("staging", "raw", "reports"):
        (root / directory).mkdir(parents=True, exist_ok=True)
    if args.index_only:
        with contextlib.closing(manifest(root)) as db:
            export_index(db, root)
        return 0
    with (root / ".archive.lock").open("a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        (root / "staging/current.part").unlink(missing_ok=True)
        return poll(root)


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


if __name__ == "__main__":
    _sentry_run('archive-poll', lambda: sys.exit(main()))
