"""Bounded private offset index for an immutable canonical publication archive.

SQLite stores offsets and per-(actor, demo) membership ranks, never payload
copies. The producer's public projection still runs after export. Public
admission remains the serving operator's separate fresh publication/policy check.
"""
import hashlib
import json
import os
from pathlib import Path
import secrets
import shutil
import sqlite3
import stat
import sys
import time
from urllib.parse import quote

# Canonical demo record arity; test_offline_index.py ties it to
# db/screenplay_manifest.sql, as apps/api/test/screenplay-prepared.test.ts does
# for the TypeScript readers.
DEMO_ROW_LENGTH = 17

# Default private index cap. On 2026-12-01 the 24.8M-record archive's index
# passed the former 2 GiB cap (about 90 bytes per record, growing about 52 MB a
# day). 12 GiB outlasts the 10 GiB paper output cap at that rate (the index has
# been about 0.82 of the tar), so the output cap, not this one, binds first.
DEFAULT_MAX_INDEX_BYTES = 12 * 1024**3


def max_index_bytes(config):
    value = config.get("maxIndexBytes", DEFAULT_MAX_INDEX_BYTES)
    if type(value) is not int or value < 1:
        raise ValueError("Invalid offline index disk budget")
    return value


def identity(value):
    return [value.st_dev, value.st_ino, value.st_size, value.st_mtime_ns]


# An index directory has three on-disk forms. "<indexDir>.building" is the
# private staging directory build() fills; it becomes "<indexDir>" by one
# atomic rename only after offsets.sqlite and receipt.json are complete and
# synced. "<indexDir>.retired-<random>" is an index taken out of service by one
# atomic rename and then deleted. A killed process can leave either sibling
# behind but never a partial "<indexDir>": the only way into it is the rename.
STAGING_SUFFIX = ".building"
RETIRED_INFIX = ".retired-"
RECEIPT_KEYS = {"version": int, "publicationId": str, "snapshot": str, "rawSha256": str,
    "bodySha256": str, "sourceIdentity": list, "entries": int, "members": int, "pairScopes": int,
    "sourceOffset": int, "sourceBytes": int, "elapsedSeconds": int, "indexBytes": int}


def staging_path(target):
    return Path(str(target) + STAGING_SUFFIX)


def fsync_path(path, directory=False):
    descriptor = os.open(path, os.O_RDONLY | (os.O_DIRECTORY if directory else 0))
    try:
        os.fsync(descriptor)
    finally:
        os.close(descriptor)


def remove_entry(path):
    if path.is_dir() and not path.is_symlink():
        shutil.rmtree(path)
    else:
        path.unlink()


def retire(target):
    """Take an index directory out of service atomically, then delete it.

    The caller must hold the exclusive producer lock for this index. Readers
    see either the whole index or no index; a kill during the delete leaves
    only a retired sibling, which discard_stale() removes on the next run."""
    target = Path(target)
    retired = target.with_name(target.name + RETIRED_INFIX + secrets.token_hex(8))
    target.rename(retired)
    fsync_path(target.parent, directory=True)
    remove_entry(retired)


def discard_stale(target):
    """Delete staging and retired siblings left by a killed build or retire.

    The caller must hold the exclusive producer lock for this index, so no
    live build or reader can own them. The index is reproducible from the
    sealed source, so nothing here needs inspection before removal."""
    target = Path(target)
    if not target.parent.is_dir():
        return
    for entry in target.parent.iterdir():
        if entry.name == target.name + STAGING_SUFFIX or entry.name.startswith(target.name + RETIRED_INFIX):
            remove_entry(entry)


def complete_receipt(receipt, target):
    """True when receipt is a whole current-layout receipt for the index at target.

    False means the directory is incomplete (no receipt, a torn or older-layout
    receipt, or an offsets file that is not the one the receipt measured), and
    the caller rebuilds it. Content pins are the caller's comparison."""
    if not isinstance(receipt, dict) or receipt.get("version") != 1:
        return False
    if any(type(receipt.get(key)) is not kind for key, kind in RECEIPT_KEYS.items()):
        return False
    if len(receipt["sourceIdentity"]) != 4 or any(type(value) is not int for value in receipt["sourceIdentity"]):
        return False
    try:
        offsets = (Path(target) / "offsets.sqlite").lstat()
    except FileNotFoundError:
        return False
    return stat.S_ISREG(offsets.st_mode) and offsets.st_size == receipt["indexBytes"]


def build(config):
    """Build the index into "<indexDir>.building" and install it by rename.

    Staging is created exclusively: build() refuses an existing index or an
    existing staging directory, because without the producer's lock it cannot
    tell a killed build's leftovers from a live one. The producer calls
    discard_stale() under its lock first."""
    source = Path(config["source"])
    target = Path(config["indexDir"])
    staging = staging_path(target)
    max_bytes = max_index_bytes(config)
    target.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
    if target.exists():
        raise FileExistsError("Offline index already exists")
    staging.mkdir(mode=0o700)
    database = None
    started = time.monotonic()
    try:
        with source.open("rb") as original:
            before = os.fstat(original.fileno())
            source_offset = config.get("sourceOffset", 0)
            source_bytes = config.get("sourceBytes", before.st_size)
            if type(source_offset) is not int or type(source_bytes) is not int or source_offset < 0 or source_bytes < 1 or source_offset + source_bytes > before.st_size:
                raise ValueError("Invalid canonical source region")
            source_end = source_offset + source_bytes
            original.seek(source_offset)
            if not stat.S_ISREG(before.st_mode):
                raise ValueError("Canonical source must be a regular file")
            database = sqlite3.connect(staging / "offsets.sqlite")
            database.executescript("""
                PRAGMA page_size=8192;
                PRAGMA journal_mode=MEMORY;
                PRAGMA synchronous=OFF;
                PRAGMA cache_size=-65536;
                CREATE TABLE entries(variant INTEGER, entry_no INTEGER,
                    offset INTEGER NOT NULL, length INTEGER NOT NULL, demo TEXT NOT NULL,
                    PRIMARY KEY(variant,entry_no)) WITHOUT ROWID;
                CREATE INDEX entry_demo ON entries(variant,demo,entry_no);
                CREATE TABLE demos(variant INTEGER,demo TEXT,entry_count INTEGER,credits TEXT,
                    PRIMARY KEY(variant,demo)) WITHOUT ROWID;
                CREATE TABLE members(variant INTEGER, actor TEXT, demo_key INTEGER,
                    demo_actor_no INTEGER, entry_no INTEGER NOT NULL,
                    PRIMARY KEY(variant,actor,demo_key,demo_actor_no)) WITHOUT ROWID;
            """)
            raw_digest = hashlib.sha256()
            body_digest = hashlib.sha256()
            entries = members = lines = 0
            header = None
            # Global ("" demo) summaries only cross-check the per-demo pairs.
            actors, pairs, demo_keys = {}, {}, {}
            demo_rows = []
            entry_batch, member_batch = [], []
            while True:
                offset = original.tell()
                if offset == source_end:
                    break
                line = original.readline(min(16 * 1024**2 + 1, source_end - offset))
                if not line:
                    break
                if len(line) > 16 * 1024**2 or not line.endswith(b"\n"):
                    raise ValueError("Canonical record exceeds byte bound or lacks newline")
                raw_digest.update(line)
                row = json.loads(line)
                lines += 1
                if lines == 1:
                    if len(row) != 13 or row[:2] != ["screenplay-v1", "header"]:
                        raise ValueError("Unsupported canonical header")
                    header = row
                    if row[2] != config["publicationId"] or str(row[3]) != str(config["snapshot"]):
                        raise ValueError("Canonical publication pin mismatch")
                    if config.get("expectedHeader") is not None and row != config["expectedHeader"]:
                        raise ValueError("Canonical header metadata mismatch")
                    continue
                body_digest.update(line)
                if row[0] == "entry":
                    if len(row) != 12:
                        raise ValueError("Invalid canonical entry")
                    entry_batch.append((row[1], row[2], offset, len(line), row[5]))
                    entries += 1
                elif row[0] == "member":
                    if len(row) != 11 or not isinstance(row[4], str) or not row[4] or type(row[9]) is not int or row[9] < 1:
                        raise ValueError("Invalid actor demo membership")
                    demo_key = demo_keys.setdefault(row[4], len(demo_keys) + 1)
                    member_batch.append((row[1], row[2], demo_key, row[9], row[3]))
                    members += 1
                elif row[0] == "actor":
                    if len(row) != 6 or type(row[4]) is not int or row[4] < 1 or type(row[5]) is not int or not 0 <= row[5] <= row[4]:
                        raise ValueError("Invalid canonical actor summary")
                    summaries, key = (actors, (row[1], row[2])) if row[3] == "" else (pairs, (row[1], row[2], row[3]))
                    if key in summaries:
                        raise ValueError("Duplicate canonical actor summary")
                    summaries[key] = (row[4], row[5])
                elif row[0] == "demo":
                    if len(row) != DEMO_ROW_LENGTH or row[1] not in (0, 1) or type(row[5]) is not int or row[5] < 0:
                        raise ValueError("Invalid canonical demo")
                    credits = row[10] or {"cast": [], "map": row[13],
                        "recorded_at": row[12].replace(" ", "T") + "Z" if row[12] else None}
                    demo_rows.append((row[1], row[2], row[5], json.dumps(credits)))
                else:
                    raise ValueError("Unknown canonical record")
                if len(entry_batch) >= 5000:
                    database.executemany("INSERT INTO entries VALUES(?,?,?,?,?)", entry_batch)
                    entry_batch.clear()
                if len(member_batch) >= 5000:
                    database.executemany("INSERT INTO members VALUES(?,?,?,?,?)", member_batch)
                    member_batch.clear()
                if lines % 100000 == 0:
                    database.commit()
                    size = (staging / "offsets.sqlite").stat().st_size
                    if size > max_bytes:
                        raise ValueError("Offline index exceeds declared disk budget")
                    progress = {"records": lines, "sourceBytes": original.tell(), "indexBytes": size}
                    print(json.dumps(progress), flush=True)
            database.executemany("INSERT INTO entries VALUES(?,?,?,?,?)", entry_batch)
            database.executemany("INSERT INTO members VALUES(?,?,?,?,?)", member_batch)
            database.commit()
            if identity(before) != identity(os.fstat(original.fileno())):
                raise ValueError("Canonical source changed during indexing")
            if raw_digest.hexdigest() != config["rawSha256"] or body_digest.hexdigest() != config["bodySha256"]:
                raise ValueError("Canonical source digest mismatch")
            if entries != header[11] or members != header[12]:
                raise ValueError("Canonical header row counts disagree")
            database.executemany("INSERT INTO demos VALUES(?,?,?,?)", demo_rows)
            # The archive producer requires every canonical demo/variant,
            # including demos with no entries in the compact variant.
            if config.get("requireDemos"):
                if len(demo_rows) != 2 * header[9] or database.execute("SELECT count(*) FROM (SELECT demo FROM demos GROUP BY demo HAVING count(*)=2)").fetchone()[0] != header[9]:
                    raise ValueError("Incomplete canonical demo variants")
                for variant, demo, expected, _ in demo_rows:
                    count = database.execute("SELECT count(*) FROM entries WHERE variant=? AND demo=?", (variant, demo)).fetchone()[0]
                    if count != expected:
                        raise ValueError("Canonical demo count mismatch")
                if database.execute("SELECT count(*) FROM entries e LEFT JOIN demos d USING(variant,demo) WHERE d.demo IS NULL").fetchone()[0]:
                    raise ValueError("Entry outside canonical demo set")
                known = {(variant, demo) for variant, demo, _, _ in demo_rows}
                if any((variant, demo) not in known for variant, _, demo in pairs):
                    raise ValueError("Actor pair outside canonical demo set")
            # Each (actor, demo) pair needs dense demo ranks 1..count, and the
            # pairs of one actor must add up to that actor's global summary.
            demo_names = {key: demo for demo, key in demo_keys.items()}
            checked, totals = 0, {}
            for variant, actor, demo_key, count, first, last in database.execute(
                    "SELECT variant,actor,demo_key,count(*),min(demo_actor_no),max(demo_actor_no) "
                    "FROM members GROUP BY variant,actor,demo_key"):
                key = (variant, actor, demo_names[demo_key])
                if key not in pairs or (count, first, last) != (pairs[key][0], 1, count):
                    raise ValueError("Actor demo rank/count mismatch")
                total = totals.setdefault((variant, actor), [0, 0])
                total[0] += pairs[key][0]
                total[1] += pairs[key][1]
                checked += 1
            if checked != len(pairs):
                raise ValueError("Missing actor demo membership")
            if {key: tuple(value) for key, value in totals.items()} != actors:
                raise ValueError("Actor demo summaries disagree with global summaries")
            receipt = {"version": 1, "publicationId": header[2], "snapshot": str(header[3]),
                "rawSha256": raw_digest.hexdigest(), "bodySha256": body_digest.hexdigest(),
                "sourceIdentity": identity(before), "entries": entries, "members": members,
                "pairScopes": checked, "sourceOffset": source_offset, "sourceBytes": source_bytes, "elapsedSeconds": round(time.monotonic() - started)}
            database.execute("CREATE TABLE metadata(value TEXT NOT NULL)")
            database.execute("INSERT INTO metadata VALUES(?)", (json.dumps(receipt),))
            database.execute("CREATE TABLE demo_keys(demo TEXT PRIMARY KEY, key INTEGER NOT NULL UNIQUE) WITHOUT ROWID")
            database.executemany("INSERT INTO demo_keys VALUES(?,?)", demo_keys.items())
            database.execute("CREATE TABLE pairs(variant INTEGER,actor TEXT,demo TEXT,count INTEGER,PRIMARY KEY(variant,actor,demo)) WITHOUT ROWID")
            database.executemany("INSERT INTO pairs VALUES(?,?,?,?)", [(v, a, d, count[0]) for (v, a, d), count in pairs.items()])
            database.commit()
            database.close()
            database = None
            (staging / "offsets.sqlite").chmod(0o600)
            receipt["indexBytes"] = (staging / "offsets.sqlite").stat().st_size
            if receipt["indexBytes"] > max_bytes:
                raise ValueError("Offline index exceeds declared disk budget")
            # The database ran with synchronous=OFF; make it and then the
            # receipt durable before the rename publishes them, so a reboot
            # cannot leave an installed receipt over a torn offsets file.
            fsync_path(staging / "offsets.sqlite")
            with (staging / "receipt.json").open("x", encoding="utf-8") as output:
                os.fchmod(output.fileno(), 0o600)
                output.write(json.dumps(receipt) + "\n")
                output.flush()
                os.fsync(output.fileno())
            fsync_path(staging, directory=True)
            staging.rename(target)
            fsync_path(target.parent, directory=True)
            return receipt
    except BaseException:
        if database:
            database.close()
        if staging.exists():
            shutil.rmtree(staging)
        raise


def open_index(config):
    database = sqlite3.connect("file:" + quote(str((Path(config["indexDir"]) / "offsets.sqlite").resolve())) + "?mode=ro&immutable=1", uri=True)
    database.execute("PRAGMA cache_size=-65536")
    receipt = json.loads(database.execute("SELECT value FROM metadata").fetchone()[0])
    if any(receipt[key] != config[key] for key in ("rawSha256", "bodySha256", "publicationId")):
        database.close()
        raise ValueError("Offline source identity mismatch")
    return database, receipt


def export_pair(config, variant, actor, demo, output):
    """Stream exactly one actor's sides entries in one demo, in demo rank order."""
    database, receipt = open_index(config)
    try:
        expected = database.execute("SELECT count FROM pairs WHERE variant=? AND actor=? AND demo=?", (variant, actor, demo)).fetchone()
        demo_key = database.execute("SELECT key FROM demo_keys WHERE demo=?", (demo,)).fetchone()
        if not expected or not demo_key:
            raise ValueError("Missing offline actor demo")
        with Path(config["source"]).open("rb") as source:
            if identity(os.fstat(source.fileno())) != receipt["sourceIdentity"]:
                raise ValueError("Indexed canonical source changed")
            cursor = database.execute("SELECT m.demo_actor_no,e.entry_no,e.offset,e.length FROM members m "
                "JOIN entries e ON e.variant=m.variant AND e.entry_no=m.entry_no "
                "WHERE m.variant=? AND m.actor=? AND m.demo_key=? ORDER BY m.demo_actor_no", (variant, actor, demo_key[0]))
            seen = 0
            while rows := cursor.fetchmany(250):
                for ordinal, entry_no, offset, length in rows:
                    if ordinal != seen + 1:
                        raise ValueError("Offline actor demo rank gap")
                    raw = os.pread(source.fileno(), length, offset)
                    if len(raw) != length:
                        raise ValueError("Short canonical source read")
                    row = json.loads(raw)
                    if row[0] != "entry" or row[1] != variant or row[2] != entry_no or row[5] != demo:
                        raise ValueError("Offline entry offset mismatch")
                    output.write(json.dumps(row[11], ensure_ascii=False, separators=(",", ":")).encode() + b"\n")
                    seen += 1
                output.flush()
            if seen != expected[0] or identity(os.fstat(source.fileno())) != receipt["sourceIdentity"]:
                raise ValueError("Incomplete or changed offline actor demo source")
    finally:
        database.close()


def export_demo(config, variant, demo, output):
    database, receipt = open_index(config)
    try:
        expected = database.execute("SELECT entry_count FROM demos WHERE variant=? AND demo=?", (variant, demo)).fetchone()
        if expected is None:
            raise ValueError("Missing offline demo")
        with Path(config["source"]).open("rb") as source:
            if identity(os.fstat(source.fileno())) != receipt["sourceIdentity"]:
                raise ValueError("Indexed canonical source changed")
            cursor = database.execute("SELECT entry_no,offset,length FROM entries WHERE variant=? AND demo=? ORDER BY entry_no", (variant, demo))
            seen = 0
            while rows := cursor.fetchmany(250):
                for entry_no, offset, length in rows:
                    raw = os.pread(source.fileno(), length, offset)
                    if len(raw) != length:
                        raise ValueError("Short canonical source read")
                    row = json.loads(raw)
                    if row[0] != "entry" or row[1] != variant or row[2] != entry_no or row[5] != demo:
                        raise ValueError("Offline demo offset mismatch")
                    output.write(json.dumps(row[11], ensure_ascii=False, separators=(",", ":")).encode() + b"\n")
                    seen += 1
                output.flush()
            if seen != expected[0] or identity(os.fstat(source.fileno())) != receipt["sourceIdentity"]:
                raise ValueError("Incomplete or changed offline demo source")
    finally:
        database.close()


if __name__ == "__main__":
    if sys.argv[1] == "demo":
        _, variant, demo, flag, config = sys.argv[1:]
        if flag != "--config" or variant not in ("0", "1"):
            raise ValueError("Expected demo variant id --config config.json")
        export_demo(json.loads(Path(config).read_text()), int(variant), demo, sys.stdout.buffer)
    elif sys.argv[1] == "pair":
        _, variant, actor, demo, flag, config = sys.argv[1:]
        if flag != "--config" or variant not in ("0", "1"):
            raise ValueError("Expected pair variant actor demo --config config.json")
        export_pair(json.loads(Path(config).read_text()), int(variant), actor, demo, sys.stdout.buffer)
    elif sys.argv[1] == "build":
        print(json.dumps(build(json.loads(Path(sys.argv[2]).read_text()))))
    else:
        raise ValueError("Expected build, demo or pair")
