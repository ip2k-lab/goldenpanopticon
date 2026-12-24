#!/usr/bin/env python3
"""EotL HLstatsZ chat source (`hlstats_log`) for screenplay chat sidecars.

Three steps share one private SQLite store:

  fetch    polite, incremental pages of the public HLstatsZ chat log
  map      HLstatsZ player number -> Steam ID, cached and revalidated
  produce  place fetched rows in archived demos by wall clock and write
           `derived/sessions/<sha>/chat.json` with a protected receipt

EotL's SourceTV recordings carry no player chat, so these rows have no wire
message. Attribution is by the server-log Steam ID only; a row is kept only when
that player is a connected human in the demo at the estimated tick. Logs and
receipts carry aggregate counts only, never chat text, names or Steam IDs.
"""
from __future__ import annotations

import argparse
import fcntl
import hashlib
import html
import http.client
import json
import os
from pathlib import Path
import re
import resource
import sqlite3
import statistics
import subprocess
import sys
import threading
import time
import urllib.error
import urllib.request
from datetime import datetime, timedelta, timezone
from zoneinfo import ZoneInfo

SOURCE_KIND = 'hlstats_log'
BASE = 'https://limoncellostats.com/hlstats.php'
CHAT_URL = BASE + '?mode=chat&game=tf&server_id={server}&page={page}'
PLAYER_URL = BASE + '?mode=playerinfo&game=tf&player={player}&tab=general_aliases'
SEARCH_URL = BASE + '?mode=search&q={steam}&st=uniqueid&game=tf'
USER_AGENT = 'Mozilla/5.0 (compatible; archive-chat-fetcher/1.0)'
# Demo filename prefix -> (HLstatsZ server_id, stable server-name prefix in the Server column).
SERVERS = {'plx': (1, '-EotL- Payload Extreme')}
# Demo filenames and HLstatsZ times are both the game server's local wall clock.
ZONE = ZoneInfo('America/Chicago')
PAGE_ROWS = 30
MAX_PAGE_BYTES = 512 * 1024
PAUSE = 2.0
SOCKET_TIMEOUT = 8
TOTAL_TIMEOUT = 20
MAX_STRIKES = 2
BACKOFF = (900, 6 * 3600)
REMAP_SECONDS = 30 * 86400
UNMAPPED_RETRY = 86400
# Measured on 2026-12-01: HLstatsZ log seconds and the
# demo's listed start plus demo time agree within a second, with no SourceTV delay to
# remove. Both clocks print whole seconds, so a placement can be up to ~1 s off.
CLOCK_OFFSET = 0.0       # seconds added to a log time to reach demo wall time
TOLERANCE = 1.5          # seconds: edge margin and presence slack around a placement
PRESENCE_GUARD = 0.2     # a demo where more mapped rows than this lack their author is dropped
PRESENCE_GUARD_MIN = 5
SEAL_MARGIN = 3600       # fetched coverage must pass a demo's end by this much
ORPHAN_RETENTION = 14 * 86400
PRESENCE_TIMEOUT = 240
MAX_TEXT = 4096
STEAM_MIN, STEAM_MAX = 76561197960265729, 76561202255233023


class FormatChanged(ValueError):
    """The page no longer has the exact structure this parser was written for."""


class Unavailable(OSError):
    """The source did not answer within bounds."""


# ---------------------------------------------------------------- fetching

class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args, **kwargs):
        return None


def _get(url: str, limit: int, xhr: bool) -> bytes:
    # Verified TLS, no cookies, no proxy from the environment, no redirects.
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}), NoRedirect())
    headers = {'User-Agent': USER_AGENT, 'Accept': 'text/html'}
    if xhr:
        headers['X-Requested-With'] = 'XMLHttpRequest'
    started = time.monotonic()
    with opener.open(urllib.request.Request(url, headers=headers), timeout=SOCKET_TIMEOUT) as response:
        if response.status != 200:
            raise Unavailable('status')
        declared = response.headers.get('Content-Length')
        if declared and int(declared) > limit:
            raise Unavailable('response size')
        chunks, size = [], 0
        while True:
            if time.monotonic() - started > TOTAL_TIMEOUT:
                raise Unavailable('response time')
            chunk = response.read1(65536)
            if not chunk:
                return b''.join(chunks)
            chunks.append(chunk)
            size += len(chunk)
            if size > limit:
                raise Unavailable('response size')


def fetch(url: str, limit: int = MAX_PAGE_BYTES, xhr: bool = False) -> bytes:
    """Bound the whole request by wall clock; a late answer is dropped."""
    outcome = {}

    def run():
        try:
            outcome['body'] = _get(url, limit, xhr)
        except BaseException as error:
            outcome['error'] = error
    worker = threading.Thread(target=run, daemon=True)
    worker.start()
    worker.join(TOTAL_TIMEOUT + 1)
    if worker.is_alive():
        raise Unavailable('request time')
    error = outcome.get('error')
    if isinstance(error, urllib.error.HTTPError):
        raise Unavailable(f'http {error.code}')
    if isinstance(error, (urllib.error.URLError, TimeoutError, ConnectionError)):
        raise Unavailable('network')
    if error is not None:
        raise error
    return outcome['body']


class Client:
    """Sequential requests with a pause, a strike breaker and a request budget."""

    def __init__(self, fetcher=fetch, pause=PAUSE, budget=40, sleep=time.sleep):
        self.fetcher, self.pause, self.budget, self.sleep = fetcher, pause, budget, sleep
        self.requests = self.strikes = 0
        self.last = None

    def get(self, url, xhr=False):
        if self.requests >= self.budget:
            raise BudgetExhausted()
        if self.strikes >= MAX_STRIKES:
            raise Unavailable('breaker open')
        if self.last is not None:
            wait = self.pause - (time.monotonic() - self.last)
            if wait > 0:
                self.sleep(wait)
        self.requests += 1
        asked = time.monotonic()
        try:
            body = self.fetcher(url, MAX_PAGE_BYTES, xhr) if xhr else self.fetcher(url, MAX_PAGE_BYTES)
        except (Unavailable, OSError, http.client.HTTPException) as error:
            self.strikes += 1
            if isinstance(error, Unavailable):
                raise
            raise Unavailable(type(error).__name__) from error
        finally:
            self.last = time.monotonic()
        if self.last - asked > SOCKET_TIMEOUT:
            self.strikes += 1
        return body


class BudgetExhausted(Exception):
    pass


# ---------------------------------------------------------------- parsing

ROW_DATE = re.compile(r'(\d{4}-\d\d-\d\d)<br>@(\d\d:\d\d:\d\d)')
SHOWING = re.compile(r'Showing (\d+) to (\d+) of (\d+) entries')
PLAYER_LINK = re.compile(r'href="\?mode=playerinfo&amp;player=(\d{1,10})"')
MAP_NAME = re.compile(r'[A-Za-z0-9_.-]{1,64}')
HEADER = ['Date', 'Player', 'Message', 'Server', 'Map']


def clean_text(value: str, limit: int = MAX_TEXT):
    """Return displayed text, or None when it would fail the catalog's rules."""
    if not value or len(value.encode('utf-16-le')) // 2 > limit:
        return None
    if re.search(r'[\u0000-\u001f\u007f-\u009f]', value) or '\ufffd' in value:
        return None
    return value


def parse_chat_page(body: bytes, page: int, server_id: int, server_name: str):
    """Strictly parse one server-filtered chat page; anything unexpected fails."""
    try:
        text = body.decode('utf-8')
    except UnicodeDecodeError as error:
        raise FormatChanged('encoding') from error
    if text.count('<div id="chats">') != 1:
        raise FormatChanged('chat container')
    selected = re.findall(r'<option value="(\d+)" selected>([^<]*)', text)
    if len(selected) != 1 or selected[0][0] != str(server_id):
        raise FormatChanged('server filter')
    if not html.unescape(selected[0][1]).startswith(server_name):
        raise FormatChanged('server name')
    start = text.index('<div id="chats">')
    end = text.find('</table>', start)
    if end < 0:
        raise FormatChanged('table end')
    table = text[start:end]
    headers = [re.sub(r'<[^>]+>', '', h).strip() for h in re.findall(r'<th\b[^>]*>(.*?)</th>', table, re.S)]
    if headers != HEADER:
        raise FormatChanged('header')
    showing = SHOWING.findall(text)
    if len(showing) != 1:
        raise FormatChanged('pagination')
    first, last, total = map(int, showing[0])
    rows = []
    trs = re.findall(r'<tr\b[^>]*>(.*?)</tr>', table, re.S)
    if not trs or '<th' not in trs[0]:
        raise FormatChanged('header row')
    for tr in trs[1:]:
        cells = re.findall(r'<td\b([^>]*)>(.*?)</td>', tr, re.S)
        if len(cells) != 5 or re.sub(r'<td\b[^>]*>.*?</td>', '', tr, flags=re.S).strip():
            raise FormatChanged('row cells')
        date = ROW_DATE.fullmatch(cells[0][1].strip())
        players = PLAYER_LINK.findall(cells[1][1])
        message, server, map_name = cells[2][1], cells[3][1], cells[4][1].strip()
        if date is None or len(players) != 1 or '<' in message or '<' in server:
            raise FormatChanged('row content')
        if not html.unescape(server).startswith(server_name):
            raise FormatChanged('row server')
        if MAP_NAME.fullmatch(map_name) is None:
            raise FormatChanged('row map')
        local = f'{date.group(1)} {date.group(2)}'
        try:
            datetime.strptime(local, '%Y-%m-%d %H:%M:%S')
        except ValueError as error:
            raise FormatChanged('row date') from error
        player = int(players[0])
        if not 0 < player < 10**10:
            raise FormatChanged('row player')
        rows.append((local, player, map_name, html.unescape(message)))
    if total == 0 and not rows and first == 0 and last == 0:
        return {'total': 0, 'rows': []}
    if first != (page - 1) * PAGE_ROWS + 1 or last - first + 1 != len(rows) or not 0 < len(rows) <= PAGE_ROWS:
        raise FormatChanged('page bounds')
    if last > total or (last < total and len(rows) != PAGE_ROWS):
        raise FormatChanged('page size')
    if any(a[0] < b[0] for a, b in zip(rows, rows[1:])):
        raise FormatChanged('order')
    return {'total': total, 'rows': rows}


def steam64(account: int):
    value = 76561197960265728 + account
    return str(value) if 0 < account <= 4294967295 else None


def parse_player_tab(body: bytes):
    """Return the one Steam ID a player's general tab shows, or None."""
    text = body.decode('utf-8', 'replace')
    chips = re.findall(r'<a href="https://steamcommunity\.com/profiles/(\d{17})"[^>]*>(STEAM_[01]:([01]):(\d{1,10}))</a>', text)
    profiles = set(re.findall(r'steamcommunity\.com/profiles/(\d+)', text))
    if len(chips) != 1 or len(profiles) != 1:
        return None
    profile, steam2, parity, half = chips[0]
    if f'data-copy="{steam2}"' not in text:
        return None
    expected = steam64(int(half) * 2 + int(parity))
    return profile if expected == profile else None


def search_player(body: bytes, steam_id: str):
    """HLstatsZ number for a Steam ID search page: exactly one matching row, else None.

    Same rule as apps/profiles/refresh.py `eotl_player`, kept here so this
    worker installs as one reviewed file."""
    account = int(steam_id) - 76561197960265728
    expected = f'{account % 2}:{account // 2}'
    text = body.decode('utf-8', 'replace')
    matches = []
    for chunk in re.split(r'<tr\b', text, flags=re.I)[1:]:
        row = re.split(r'</tr\s*>', chunk, maxsplit=1, flags=re.I)[0]
        first = re.search(r'<td\b[^>]*>(.*?)</td\s*>', row, re.I | re.S)
        if first is None or first.group(1).strip() != expected:
            continue
        matches.append(re.findall(r'mode=playerinfo&amp;player=(\d{1,10})(?!\d)', row))
    if len(matches) != 1 or len(matches[0]) != 1:
        return None
    return int(matches[0][0])


# ---------------------------------------------------------------- time

def to_utc(local: str):
    """('ok', epoch) for a server-local time; 'fold' or 'gap' around DST changes."""
    naive = datetime.strptime(local, '%Y-%m-%d %H:%M:%S')
    early = naive.replace(tzinfo=ZONE, fold=0)
    late = naive.replace(tzinfo=ZONE, fold=1)
    if early.utcoffset() != late.utcoffset():
        # A wall time that occurs twice (fall back) or never (spring forward).
        back = early.astimezone(timezone.utc).astimezone(ZONE).replace(tzinfo=None)
        return ('fold', None) if back == naive and late.astimezone(timezone.utc).astimezone(ZONE).replace(tzinfo=None) == naive else ('gap', None)
    return 'ok', early.timestamp()


def to_local(epoch: float) -> str:
    return datetime.fromtimestamp(epoch, ZONE).strftime('%Y-%m-%d %H:%M:%S')


def local_bounds(start: float, end: float):
    """Server-local wall-clock strings covering [start, end] across a DST change."""
    values = [to_local(start), to_local(end)]
    # A window that spans fall-back revisits earlier wall times.
    step = start
    while step < end:
        values.append(to_local(step))
        step += 900
    return min(values), max(values)


# ---------------------------------------------------------------- store

SCHEMA = """
CREATE TABLE IF NOT EXISTS meta(key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS rows(
  server_id INTEGER NOT NULL, local TEXT NOT NULL, player INTEGER NOT NULL, map TEXT NOT NULL,
  message TEXT NOT NULL, occurrence INTEGER NOT NULL, first_seen INTEGER NOT NULL,
  PRIMARY KEY(server_id, local, player, map, message, occurrence));
CREATE INDEX IF NOT EXISTS rows_time ON rows(server_id, local);
CREATE TABLE IF NOT EXISTS spans(
  server_id INTEGER NOT NULL, newest TEXT NOT NULL, oldest TEXT NOT NULL,
  resume_offset INTEGER NOT NULL, resume_total INTEGER NOT NULL, complete INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY(server_id, newest));
CREATE TABLE IF NOT EXISTS players(
  player INTEGER PRIMARY KEY, steam_id TEXT, status TEXT NOT NULL, checked_at INTEGER NOT NULL,
  next_check INTEGER NOT NULL);
"""


def open_store(path: Path):
    path.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
    if path.is_symlink():
        raise ValueError('store must not be a symlink')
    old = os.umask(0o077)
    try:
        db = sqlite3.connect(path, isolation_level=None)
    finally:
        os.umask(old)
    db.execute('PRAGMA journal_mode=WAL')
    db.executescript(SCHEMA)
    return db


def meta(db, key, default=None):
    row = db.execute('SELECT value FROM meta WHERE key=?', (key,)).fetchone()
    return json.loads(row[0]) if row else default


def set_meta(db, key, value):
    db.execute('INSERT INTO meta VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value',
               (key, json.dumps(value)))


def merge_view(db, server_id, view, now):
    """Merge a contiguous view of rows: a key's multiplicity is the max over views."""
    counts = {}
    for row in view:
        counts[row] = counts.get(row, 0) + 1
    added = 0
    for (local, player, map_name, message), count in counts.items():
        stored = db.execute('SELECT count(*) FROM rows WHERE server_id=? AND local=? AND player=? AND map=? AND message=?',
                            (server_id, local, player, map_name, message)).fetchone()[0]
        for occurrence in range(stored, count):
            db.execute('INSERT INTO rows VALUES(?,?,?,?,?,?,?)',
                       (server_id, local, player, map_name, message, occurrence, now))
            added += 1
    return added


# ---------------------------------------------------------------- fetch run

TOP = '9999-12-31 23:59:59'


SHRINK_LIMIT = 0.5


def extend(client, server_id, server_name, span, stop_local, counts, sink, latest=None):
    """Walk older from a span's resume point; return the new rows, newest first.

    `resume_offset` counts rows above the cursor from the newest end, measured
    when the page total was `resume_total`; rows that arrive later shift it by
    the change in the total. A resumed walk first re-reads the last covered row:
    if it is older than the span's recorded oldest time, rows above it were
    pruned and the walk steps back. Within a walk, each page's overlap row must
    equal the previous page's last row, or the walk stops where it was. Rows are
    handed to `sink` page by page before the cursor advances, so an interrupted
    walk never leaves a gap behind its cursor."""
    latest = {} if latest is None else latest
    nxt, total = span['resume_offset'], span['resume_total']
    if nxt > 0 and total is not None and latest.get('total') is not None:
        # The newest page of this run gave the current total: correct a stale
        # cursor before its first request so it never points past the end.
        nxt = min(max(0, nxt + latest['total'] - total), latest['total'])
        total = latest['total']
    reference = span['oldest'] if nxt > 0 and span['oldest'] != TOP else None
    tail = None
    view = []
    retries = 0
    while True:
        target = nxt - 1 if (tail is None and reference is not None) else nxt
        page = target // PAGE_ROWS + 1
        body = client.get(CHAT_URL.format(server=server_id, page=page))
        counts['pages'] += 1
        parsed = parse_chat_page(body, page, server_id, server_name)
        new_total, rows = parsed['total'], parsed['rows']
        if not rows:
            # An empty log is an outage or a reset, never the end of the backfill.
            raise Unavailable('empty chat log')
        if new_total < latest.get('known', 0) * SHRINK_LIMIT:
            # Daily pruning removes about 1/67 of the log; a listing this much
            # shorter than one already walked is a restore or rebuild, and
            # walking it to its end would mark the backfill complete.
            raise Unavailable('chat log shrank')
        latest['total'] = new_total
        if nxt > 0 and total is not None and new_total != total:
            nxt = max(0, nxt + new_total - total)
            total = new_total
            target = nxt - 1 if (tail is None and reference is not None) else nxt
            if target // PAGE_ROWS + 1 != page:
                retries += 1
                if retries > 3:
                    counts['cursor_mismatch'] += 1
                    break
                continue
        total = new_total
        start = (page - 1) * PAGE_ROWS
        if nxt > total:
            # Pruned past the cursor: re-read the last page; the walk completes
            # only after it has read the page that holds the oldest row.
            nxt = total
            retries += 1
            if retries > 3:
                counts['cursor_mismatch'] += 1
                break
            continue
        index = nxt - start
        if not 0 <= index <= len(rows) or (index == len(rows) and tail is not None):
            counts['cursor_mismatch'] += 1
            break
        anchor = rows[index - 1] if index > 0 else None
        if tail is not None and anchor is not None and anchor != tail:
            counts['cursor_mismatch'] += 1
            break
        if tail is None and reference is not None and (anchor is None or anchor[0] < reference):
            # Rows above the cursor were pruned since the last run: step back a page.
            retries += 1
            if retries > 3:
                counts['cursor_mismatch'] += 1
                break
            nxt = max(0, nxt - PAGE_ROWS)
            continue
        fresh = rows[index:]
        if fresh:
            sink(fresh)
            view.extend(fresh)
            if span['newest'] == TOP:
                span['newest'] = fresh[0][0]
        tail = rows[-1]
        nxt = start + len(rows)
        span.update(oldest=min(span['oldest'], tail[0]), resume_offset=nxt, resume_total=total)
        if nxt >= total:
            span['complete'] = 1
            break
        if stop_local is not None and tail[0] <= stop_local:
            break
    return view



def fetch_server(db, client, server_id, server_name, floor_local, now, counts):
    spans = [dict(zip(('newest', 'oldest', 'resume_offset', 'resume_total', 'complete'), row))
             for row in db.execute('SELECT newest,oldest,resume_offset,resume_total,complete FROM spans '
                                   'WHERE server_id=? ORDER BY newest DESC', (server_id,))]
    # Each run opens a span at the newest page and walks it down into the stored ones.
    latest = {'known': max([span['resume_total'] or 0 for span in spans], default=0)}
    work = [{'newest': TOP, 'oldest': TOP, 'resume_offset': 0, 'resume_total': 0, 'complete': 0}] + spans
    index = 0
    try:
        while index < len(work):
            span = work[index]
            below = work[index + 1] if index + 1 < len(work) else None
            if span['complete'] or (below is None and span['oldest'] < floor_local):
                index += 1
                continue
            def sink(rows):
                db.execute('BEGIN')
                counts['rows_added'] += merge_view(db, server_id, rows, now)
                db.execute('COMMIT')
            extend(client, server_id, server_name, span, below['newest'] if below else floor_local, counts, sink, latest)
            if span['newest'] == TOP:
                work.pop(index)
                continue
            if below is not None and span['oldest'] <= below['newest']:
                # Overlapping in time: the two spans are now one.
                span.update(oldest=min(span['oldest'], below['oldest']), resume_offset=below['resume_offset'],
                            resume_total=below['resume_total'], complete=below['complete'])
                work.pop(index + 1)
                save_spans(db, server_id, work)
                continue
            save_spans(db, server_id, work)
            if not span['complete'] and (below is not None or span['oldest'] >= floor_local):
                break  # stopped early (budget, mismatch): resume here next run
            index += 1
    finally:
        save_spans(db, server_id, work)


def seed_span(db, client, server_id, server_name, page, now, counts):
    """Operator backfill: open a span at `page` and walk older within the budget."""
    span = {'newest': TOP, 'oldest': TOP, 'resume_offset': (page - 1) * PAGE_ROWS, 'resume_total': None, 'complete': 0}

    def sink(rows):
        db.execute('BEGIN')
        counts['rows_added'] += merge_view(db, server_id, rows, now)
        db.execute('COMMIT')
    try:
        extend(client, server_id, server_name, span, None, counts, sink)
    finally:
        if span['newest'] != TOP:
            db.execute('INSERT OR REPLACE INTO spans VALUES(?,?,?,?,?,?)', (server_id, span['newest'], span['oldest'],
                       span['resume_offset'], span['resume_total'] or 0, span['complete']))


def save_spans(db, server_id, spans):
    db.execute('BEGIN')
    db.execute('DELETE FROM spans WHERE server_id=?', (server_id,))
    for span in spans:
        if span['newest'] != TOP:
            db.execute('INSERT INTO spans VALUES(?,?,?,?,?,?)', (server_id, span['newest'], span['oldest'],
                       span['resume_offset'], span['resume_total'], span['complete']))
    db.execute('COMMIT')


def run_fetch(db, client, floor_local, now, counts, seed_page=None):
    backoff_until = meta(db, 'next_attempt', 0)
    if backoff_until > now:
        counts['backoff'] = 1
        return
    try:
        for server_id, server_name in SERVERS.values():
            if seed_page:
                seed_span(db, client, server_id, server_name, seed_page, now, counts)
            else:
                fetch_server(db, client, server_id, server_name, floor_local, now, counts)
        set_meta(db, 'failures', 0)
    except BudgetExhausted:
        counts['budget_exhausted'] = 1
        set_meta(db, 'failures', 0)
    except FormatChanged:
        counts['format_changed'] = 1
        raise
    except Unavailable:
        failures = meta(db, 'failures', 0) + 1
        set_meta(db, 'failures', failures)
        set_meta(db, 'next_attempt', now + min(BACKOFF[1], BACKOFF[0] * 2 ** (failures - 1)))
        counts['unavailable'] = 1
        raise


# ---------------------------------------------------------------- mapping

def run_map(db, client, now, counts, limit):
    due = [row[0] for row in db.execute(
        'SELECT DISTINCT r.player FROM rows r LEFT JOIN players p ON p.player=r.player '
        'WHERE p.player IS NULL OR p.next_check<=? ORDER BY p.next_check IS NOT NULL, r.player', (now,))]
    for player in due[:limit]:
        previous = db.execute('SELECT steam_id,status FROM players WHERE player=?', (player,)).fetchone()
        try:
            steam = parse_player_tab(client.get(PLAYER_URL.format(player=player), xhr=True))
            back = search_player(client.get(SEARCH_URL.format(steam=steam)), steam) if steam else None
        except BudgetExhausted:
            break
        if steam and back == player:
            if previous and previous[0] and previous[0] != steam:
                status, steam_id = 'conflict', previous[0]
                counts['map_conflict'] += 1
            elif previous and previous[1] == 'conflict':
                status, steam_id = 'conflict', previous[0]
            else:
                status, steam_id = 'mapped', steam
                counts['mapped'] += 1
            retry = REMAP_SECONDS
        elif steam and back is not None and back != player:
            # The Steam ID now resolves to another number: merged or renumbered.
            status, steam_id, retry = 'conflict', previous[0] if previous else None, REMAP_SECONDS
            counts['map_conflict'] += 1
        else:
            # Unmapped, or the page vanished: a verified mapping is kept, unverified stays empty.
            status = previous[1] if previous and previous[1] in ('mapped', 'conflict') else 'unmapped'
            steam_id = previous[0] if previous else None
            retry = UNMAPPED_RETRY
            counts['unmapped'] += 1
        db.execute('INSERT INTO players VALUES(?,?,?,?,?) ON CONFLICT(player) DO UPDATE SET '
                   'steam_id=excluded.steam_id,status=excluded.status,checked_at=excluded.checked_at,'
                   'next_check=excluded.next_check', (player, steam_id, status, now, now + retry))
    counts['map_pending'] = max(0, len(due) - limit)


# ---------------------------------------------------------------- archive

def demos(root: Path):
    """Archived demos with server prefix, start (UTC epoch) and manifest timing."""
    index = json.loads((root / 'raw/index.json').read_text())
    if index.get('schema_version') != 1:
        raise ValueError('unsupported index')
    names = {}
    db = sqlite3.connect(f'file:{root / "archive.sqlite"}?mode=ro', uri=True)
    try:
        for url, sha, recorded in db.execute('SELECT url,sha,recorded FROM sources WHERE sha IS NOT NULL'):
            names.setdefault(sha, []).append((url.rsplit('/', 1)[-1], recorded))
    finally:
        db.close()
    seen = set()
    for obj in index['objects']:
        sha = obj['sha256']
        if not re.fullmatch(r'[a-f0-9]{64}', sha) or sha in seen:
            continue
        seen.add(sha)
        yield sha, obj, names.get(sha, [])


def demo_window(root, sha, listings):
    """(prefix, start, end, map) from the filename stamp, listing time and manifest; else a reason."""
    parsed = set()
    for name, recorded in listings:
        match = re.fullmatch(r'([a-z0-9]+)-(\d{8})-(\d{6})-([A-Za-z0-9_.-]+)\.dem', name)
        if not match:
            return 'unrecognized_name'
        status, epoch = to_utc(datetime.strptime(match.group(2) + match.group(3), '%Y%m%d%H%M%S').strftime('%Y-%m-%d %H:%M:%S'))
        if status != 'ok' or recorded is None or abs(epoch - recorded) > 1:
            return 'start_mismatch'
        parsed.add((match.group(1), epoch, match.group(4)))
    if len(parsed) != 1:
        return 'start_unknown' if not parsed else 'start_ambiguous'
    prefix, start, name_map = parsed.pop()
    try:
        # The current speech manifest; older layouts kept it beside the sidecars.
        path = root / 'derived/voice-current/sessions' / sha / 'manifest.json'
        if not path.exists():
            path = root / 'derived/sessions' / sha / 'manifest.json'
        manifest = json.loads(path.read_text())
        source = manifest['source']
        duration = float(source['duration_ms']) / 1000
        manifest_map = source['map']
    except (OSError, ValueError, KeyError, TypeError):
        return 'manifest_unavailable'
    if manifest_map != name_map or not 0 < duration < 86400:
        return 'manifest_mismatch'
    return prefix, start, start + duration, manifest_map


# ---------------------------------------------------------------- presence

def presence(binary: Path, revision: str, source: Path, sha: str, cache: Path):
    """Private human-presence intervals from tf2-chat, cached per demo and binary."""
    cache.mkdir(mode=0o700, parents=True, exist_ok=True)
    path = cache / f'{sha}.{revision[:16]}.json'
    if not path.exists():
        stage = cache / f'.{sha}.staging'
        sidecar = cache / f'.{sha}.native-staging'
        for item in (stage, sidecar):
            item.unlink(missing_ok=True)

        def limits():
            resource.setrlimit(resource.RLIMIT_CPU, (PRESENCE_TIMEOUT, PRESENCE_TIMEOUT))
            os.nice(10)
        try:
            subprocess.run([str(binary), str(source), '--output', str(sidecar), '--parser-revision', revision,
                            '--expected-sha256', sha, '--allow-truncated', '--presence', str(stage)],
                           check=True, timeout=PRESENCE_TIMEOUT, stdout=subprocess.DEVNULL,
                           stderr=subprocess.DEVNULL, preexec_fn=limits)
            os.replace(stage, path)
        finally:
            stage.unlink(missing_ok=True)
            sidecar.unlink(missing_ok=True)
    data = json.loads(path.read_text())
    if data.get('kind') != 'human_presence' or data.get('demo_sha256') != sha:
        raise ValueError('presence provenance mismatch')
    interval = data.get('interval_per_tick')
    if not (isinstance(interval, float) and 0 < interval < 1 and type(data.get('last_tick')) is int):
        raise ValueError('presence timing unavailable')
    return data


# ---------------------------------------------------------------- placement

def place(sha, rows, evidence, start, end, counts):
    """Chat entries for one demo from its candidate rows, by wall clock and Steam ID.

    `rows` are every logged row on the demo's server and map inside its recorded
    span, sorted; a row's ordinal is its rank among them, dropped rows included,
    so chat IDs do not depend on gates. A row is kept only when its author is a
    connected human in the demo at the estimated tick, and takes the handle the
    demo recorded for them then."""
    interval = evidence['interval_per_tick']
    limit = evidence['last_certain_tick'] if evidence['completeness'] == 'truncated' else evidence['last_tick']
    slack = TOLERANCE / interval
    spans = {}
    for item in evidence['intervals']:
        spans.setdefault(item['steam_id'], []).append(item)
    entries, mapped, absent = [], 0, 0
    for ordinal, row in enumerate(rows, 1):
        moment = row['utc'] + CLOCK_OFFSET
        if moment - start < TOLERANCE or end - moment < TOLERANCE:
            counts['rows_near_edge'] += 1
            continue
        demo_ms = round((moment - start) * 1000)
        tick = round(demo_ms / (interval * 1000))
        if limit is None or tick > limit:
            counts['rows_beyond_recording'] += 1
            continue
        steam = row['steam_id']
        if steam is None:
            counts['rows_unmapped'] += 1
            continue
        mapped += 1
        near = [i for i in spans.get(steam, ()) if i['start_tick'] - slack <= tick <= i['end_tick'] + slack]
        if not near:
            absent += 1
            counts['rows_author_absent'] += 1
            continue
        here = min(near, key=lambda i: (0 if i['start_tick'] <= tick <= i['end_tick'] else
                                        min(abs(tick - i['start_tick']), abs(tick - i['end_tick'])), i['start_tick']))
        text, handle = clean_text(row['message']), clean_text(here['handle'], 200)
        if text is None:
            counts['rows_text_rejected'] += 1
            continue
        entries.append({
            'chat_id': hashlib.sha256(f'{sha}:chat:{SOURCE_KIND}:{ordinal}'.encode()).hexdigest(),
            'source_ordinal': ordinal,
            'demo_tick': tick,
            'demo_time_ms': demo_ms,
            'round_number': None,
            'round_time_ms': None,
            'steam_id': steam,
            'handle': handle,
            # The server log names say/say_team, but the public page does not.
            'channel': 'unknown',
            'is_dead': None,
            'text': text,
        })
    if mapped >= PRESENCE_GUARD_MIN and absent > PRESENCE_GUARD * mapped:
        # Too many authors missing: the clock or the demo match is suspect.
        counts['demos_presence_suspect'] += 1
        counts['rows_dropped_suspect_demo'] += len(entries)
        return []
    counts['rows_attributed'] += len(entries)
    return entries


def candidate_rows(db, server_id, map_name, start, end, counts):
    low, high = local_bounds(start - CLOCK_OFFSET - 2, end - CLOCK_OFFSET + 2)
    rows = []
    for local, player, message, steam, status in db.execute(
            'SELECT r.local,r.player,r.message,p.steam_id,p.status FROM rows r LEFT JOIN players p ON p.player=r.player '
            'WHERE r.server_id=? AND r.map=? AND r.local BETWEEN ? AND ? ORDER BY r.local,r.player,r.message,r.occurrence',
            (server_id, map_name, low, high)):
        state, utc = to_utc(local)
        if state != 'ok':
            counts['rows_dst_' + state] += 1
            continue
        if not start <= utc + CLOCK_OFFSET <= end:
            continue
        valid = status == 'mapped' and steam and STEAM_MIN <= int(steam) <= STEAM_MAX
        rows.append({'utc': utc, 'message': message, 'steam_id': steam if valid else None,
                     'pending': status is None, 'player': player})
    rows.sort(key=lambda r: (r['utc'], r['player'], r['message']))
    return rows


# ---------------------------------------------------------------- output

def sha256_file(path: Path):
    with path.open('rb') as stream:
        return hashlib.file_digest(stream, 'sha256').hexdigest()


def reserve_generation(ledger: Path, existing_output: Path, owner=None):
    """Same durable rule as apps/gameplay/dispatch.py `reserve_generation`."""
    ledger.parent.mkdir(parents=True, exist_ok=True)
    try:
        previous = json.loads(ledger.read_text())['generation']
        if type(previous) is not int or not 0 < previous < 2**53 - 1:
            raise ValueError('invalid generation ledger')
    except FileNotFoundError:
        if existing_output.exists():
            raise ValueError('generation ledger missing for existing sidecar')
        previous = 0
    generation = max(previous + 1, time.time_ns() // 1000)
    if generation >= 2**53:
        raise ValueError('generation exceeds safe integer range')
    write_atomic(ledger, json.dumps({'generation': generation}).encode())
    if owner is not None:
        os.chown(ledger, *owner)
    return generation


def write_atomic(path: Path, payload: bytes, mode=0o600):
    stage = path.with_name('.' + path.name + '.staging')
    stage.unlink(missing_ok=True)
    try:
        fd = os.open(stage, os.O_WRONLY | os.O_CREAT | os.O_EXCL, mode)
        with os.fdopen(fd, 'wb') as stream:
            stream.write(payload)
            stream.flush()
            os.fsync(stream.fileno())
        os.chmod(stage, mode)
        os.replace(stage, path)
        directory = os.open(path.parent, os.O_RDONLY)
        try:
            os.fsync(directory)
        finally:
            os.close(directory)
    finally:
        stage.unlink(missing_ok=True)


def current(output: Path, receipt: Path, body: dict):
    """True when the published sidecar already carries these exact entries."""
    try:
        data = json.loads(output.read_text())
        attestation = json.loads(receipt.read_text())
    except (OSError, ValueError):
        return False
    same = {k: v for k, v in data.items() if k != 'generation'} == body
    return same and attestation == {'schema_version': 1, 'demo_sha256': body['demo_sha256'],
                                    'parser_revision': body['parser_revision'],
                                    'generation': data.get('generation'), 'sidecar_sha256': sha256_file(output)}


def publish(root: Path, attestations: Path, sha: str, body: dict, owner):
    session = root / 'derived/sessions' / sha
    output = session / 'chat.json'
    receipt = attestations / f'{sha}.json'
    if current(output, receipt, body):
        return 'current'
    generation = reserve_generation(root / 'derived/chat-generations' / f'{sha}.json', output, owner)
    data = {**body, 'generation': generation}
    keys = ['schema_version', 'demo_sha256', 'parser_revision', 'generation', 'completeness', 'last_certain_tick', 'entries']
    payload = json.dumps({k: data[k] for k in keys}, ensure_ascii=False).encode()
    if len(payload) >= 32 * 1024 * 1024:
        raise ValueError('chat sidecar exceeds size limit')
    digest = hashlib.sha256(payload).hexdigest()
    # Sidecar, then receipt: a reader that sees new bytes before their receipt
    # treats them as untrusted until the receipt lands.
    write_atomic(output, payload, 0o660)
    if owner is not None:
        os.chown(output, *owner)
    write_atomic(receipt, json.dumps({'schema_version': 1, 'demo_sha256': sha, 'parser_revision': body['parser_revision'],
                                      'generation': generation, 'sidecar_sha256': digest}).encode())
    if owner is not None:
        os.chown(receipt, *owner)
    return 'written'


# ---------------------------------------------------------------- produce

def empty_body(sha, revision, evidence):
    return {'schema_version': 1, 'demo_sha256': sha, 'parser_revision': revision,
            'completeness': evidence['completeness'], 'last_certain_tick': evidence['last_certain_tick'],
            'entries': []}


def source_floor(db, server_id):
    """Oldest log time the source still holds, once a walk has reached its end."""
    row = db.execute('SELECT min(oldest) FROM spans WHERE server_id=? AND complete=1', (server_id,)).fetchone()
    return row[0] if row else None


def produce(db, root: Path, binary: Path, cache: Path, attestations: Path, now: float, counts,
            dry_run=False, owner=(1000, 1000), only=None, max_demos=None):
    """Write one sidecar per archived demo this source can speak for; count the rest.

    `max_demos` caps the demos whose presence evidence must be computed this
    run (the expensive step); demos with cached evidence are always checked.
    One demo's failure is counted and never stops the others."""
    revision = sha256_file(Path(__file__).resolve())
    binary_revision = sha256_file(binary)
    processed = 0

    def emit(sha, body):
        if dry_run:
            counts['demos_dry_run'] += 1
        else:
            counts['demos_' + publish(root, attestations, sha, body, owner)] += 1

    for sha, obj, listings in demos(root):
        if only is not None and sha not in only:
            continue
        counts['demos'] += 1
        try:
            window = demo_window(root, sha, listings)
            if window == 'manifest_unavailable':
                # No speech manifest yet, so no catalog revision to bind chat to.
                counts['demos_manifest_unavailable'] += 1
                continue
            terminal = None
            if isinstance(window, str) or window[0] not in SERVERS:
                terminal = window if isinstance(window, str) else 'unknown_server'
            else:
                prefix, start, end, map_name = window
                server_id = SERVERS[prefix][0]
                low, high = local_bounds(start - TOLERANCE, end + TOLERANCE)
                floor = source_floor(db, server_id)
                if floor is not None and high < floor:
                    terminal = 'before_source'
                elif now < end + SEAL_MARGIN or not db.execute(
                        'SELECT 1 FROM spans WHERE server_id=? AND oldest<=? AND newest>=?',
                        (server_id, low, high)).fetchone():
                    counts['demos_not_covered'] += 1
                    continue
                else:
                    rows = candidate_rows(db, server_id, map_name, start, end, counts)
                    if any(row['pending'] for row in rows):
                        counts['demos_mapping_pending'] += 1
                        continue
            source = (root / obj['path']).resolve()
            if not source.is_relative_to((root / 'raw').resolve()) or source.stat().st_size != obj['bytes']:
                counts['demos_source_invalid'] += 1
                continue
            stem = f'{sha}.{binary_revision[:16]}'
            if (cache / f'{stem}.failed').exists():
                # This binary already rejected this demo: never retried, so it
                # cannot hold a slot of the cap every run. A new binary retries.
                counts['demos_presence_failed'] += 1
                continue
            if not (cache / f'{stem}.json').exists():
                if max_demos is not None and processed >= max_demos:
                    counts['demos_deferred'] += 1
                    continue
                processed += 1
            try:
                evidence = presence(binary, binary_revision, source, sha, cache)
            except (OSError, ValueError, subprocess.SubprocessError) as error:
                counts['demos_presence_failed'] += 1
                if isinstance(error, subprocess.CalledProcessError) and error.returncode > 0:
                    # The pinned binary exited with an error on verified bytes: a
                    # rejection of this demo. Timeouts, signals (an OOM kill, the
                    # CPU limit, a stopped unit) and I/O errors stay retryable.
                    cache.mkdir(mode=0o700, parents=True, exist_ok=True)
                    write_atomic(cache / f'{stem}.failed', b'{}')
                continue
            if terminal is not None:
                # This source cannot speak for the demo: an empty terminal sidecar
                # whose completeness still matches the demo, as tf2-order requires.
                counts['demos_terminal_' + terminal] += 1
                emit(sha, empty_body(sha, revision, evidence))
                continue
            counts['rows_candidates'] += len(rows)
            entries = place(sha, rows, evidence, start, end, counts)
            counts['demos_with_chat'] += bool(entries)
            emit(sha, {**empty_body(sha, revision, evidence), 'entries': entries})
        except (OSError, ValueError):
            # Includes a missing generation ledger: that demo fails closed.
            counts['demos_failed'] += 1


def archive_floor(root, now):
    """Backfill floor: a day before the oldest archived demo, else 90 days."""
    starts = []
    if root is not None:
        for sha, obj, listings in demos(root):
            for name, recorded in listings:
                if recorded:
                    starts.append(recorded)
    return to_local((min(starts) if starts else now - 89 * 86400) - 86400)


MAX_DEMO_SECONDS = 12 * 3600


def purge(db, root: Path, now: float, counts):
    """Keep rows near every archived demo; drop others after the intake delay.

    A demo keeps its rows whatever its state (no manifest yet, mismatch), from
    each listed start to the longest plausible demo after it. An unreadable or
    empty archive purges nothing."""
    keep = []
    try:
        archived = list(demos(root))
    except (OSError, ValueError):
        archived = []
    for sha, obj, listings in archived:
        for name, recorded in listings:
            if recorded:
                keep.append(local_bounds(recorded - 60, recorded + MAX_DEMO_SECONDS))
    if not keep:
        counts['purge_skipped'] = 1
        return
    cutoff = to_local(now - ORPHAN_RETENTION)
    removed = 0
    for rowid, local in db.execute('SELECT rowid,local FROM rows WHERE local<?', (cutoff,)).fetchall():
        if not any(low <= local <= high for low, high in keep):
            db.execute('DELETE FROM rows WHERE rowid=?', (rowid,))
            removed += 1
    db.execute('DELETE FROM players WHERE player NOT IN (SELECT DISTINCT player FROM rows)')
    counts['rows_purged'] = removed


class Counts(dict):
    def __missing__(self, key):
        return 0


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__.split('\n')[0])
    parser.add_argument('command', choices=['fetch', 'map', 'produce', 'run'])
    parser.add_argument('--store', type=Path, required=True)
    parser.add_argument('--archive', type=Path)
    parser.add_argument('--chat-binary', type=Path)
    parser.add_argument('--evidence-cache', type=Path, help='private presence cache')
    parser.add_argument('--attestations', type=Path)
    parser.add_argument('--max-pages', type=int, default=40)
    parser.add_argument('--max-lookups', type=int, default=20)
    parser.add_argument('--max-demos', type=int)
    parser.add_argument('--floor', help='oldest server-local time to backfill (YYYY-MM-DD HH:MM:SS)')
    parser.add_argument('--dry-run', action='store_true', help='produce: compute counts, write no sidecar')
    parser.add_argument('--seed-page', type=int, help='fetch: operator backfill, open a span at this page')
    args = parser.parse_args(argv)
    if not 1 <= args.max_pages <= 200 or not 0 <= args.max_lookups <= 100:
        parser.error('request budgets out of range')
    counts = Counts()
    now = time.time()
    os.umask(0o077)
    db = open_store(args.store)
    with (args.store.parent / '.hlstats-chat.lock').open('a') as lock:
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            print(json.dumps({'source': SOURCE_KIND, 'status': 'busy'}), flush=True)
            return 0
        # Separate request budgets: a long fetch never starves the lookups. Both
        # clients share the pause, so requests stay sequential and spaced.
        pages = Client(budget=args.max_pages)
        lookups = Client(budget=2 * args.max_lookups)
        failed = False
        try:
            if args.command in ('fetch', 'run'):
                run_fetch(db, pages, args.floor or archive_floor(args.archive, now), now, counts, args.seed_page)
            if args.command in ('map', 'run'):
                lookups.last = pages.last
                run_map(db, lookups, now, counts, args.max_lookups)
        except (FormatChanged, Unavailable):
            failed = True
        if args.command in ('produce', 'run'):
            if not (args.archive and args.chat_binary and args.evidence_cache and (args.attestations or args.dry_run)):
                parser.error('produce needs --archive, --chat-binary, --evidence-cache and --attestations')
            attestations = args.attestations.resolve(strict=True) if args.attestations else None
            if attestations and attestations.is_relative_to(args.archive.resolve()):
                parser.error('attestations must be outside the archive')
            # The gameplay dispatcher's native chat stage must be off (the deployment
            # asserts it), so this is the only writer of chat.json.
            if args.max_demos != 0:  # 0 is fetch-only: no sidecar is written
                produce(db, args.archive, args.chat_binary.resolve(strict=True), args.evidence_cache, attestations,
                        now, counts, dry_run=args.dry_run, max_demos=args.max_demos)
                failed = failed or bool(counts['demos_failed'])
            if not args.dry_run:
                purge(db, args.archive, now, counts)
        counts['requests'] = pages.requests + lookups.requests
    print(json.dumps({'source': SOURCE_KIND, 'status': 'failed' if failed else 'ok', **dict(sorted(counts.items()))}), flush=True)
    return int(failed)


if __name__ == '__main__':
    sys.exit(main())
