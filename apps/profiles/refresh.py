#!/usr/bin/env python3
"""Private, keyless public Steam avatar refresh, plus the matching EotL stats (HLstatsZ) player
number. Logs aggregate counts only: refreshed/failed/skipped profiles and
eotl_resolved/eotl_unmatched/eotl_failed/eotl_slow/eotl_skipped lookups."""
from __future__ import annotations
import argparse
import fcntl
import hashlib
import json
import os
from pathlib import Path
import re
import signal
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
import xml.etree.ElementTree as ET

MAX_IMAGE = 128 * 1024
MAX_CACHE = 256 * 1024 * 1024
MAX_ENTRIES = 2000
EXPIRY = 30 * 86400
REFRESH = 7 * 86400
FAIL_RETRY = 6 * 3600
MAX_METADATA = 2048
MAX_EOTL_PAGE = 512 * 1024
EOTL_SEARCH = 'https://limoncellostats.com/hlstats.php?mode=search&q={}&st=uniqueid&game=tf'
EOTL_TIMEOUT = 4       # seconds per socket operation; a lookup slower than this is a strike
EOTL_TOTAL = 10        # wall-clock seconds for the whole lookup: connect, TLS, headers and body
EOTL_RESERVE = 40      # skip lookups once less than this much of the run budget is left
EOTL_MAX_FAILURES = 2  # strikes (failed or slow lookups) per run before skipping the rest


def canonical_id(value):
    if not isinstance(value, str) or not re.fullmatch(r'[0-9]{17}', value):
        return None
    account = int(value) - 76561197960265728
    return value if 0 < account <= 4294967295 else None


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args, **kwargs):
        return None


def fetch(url: str, limit: int, timeout: float = 8, total: float | None = None) -> bytes:
    # `timeout` bounds each socket operation. `total`, when set, bounds the whole request by
    # wall clock, which a server trickling its handshake, headers or body would otherwise
    # stretch: the request runs in a daemon thread, and the caller stops waiting at `total`.
    # An abandoned thread may linger on its socket until it times out or the process exits;
    # its late result is dropped, never returned. SIGALRM stays with the run deadline (it is
    # delivered to this, the main thread, and interrupts the wait).
    if total is None:
        return _fetch(url, limit, timeout, None)
    outcome = {}
    def run():
        try:
            outcome['body'] = _fetch(url, limit, timeout, total)
        except BaseException as error:  # handed to the waiting caller
            outcome['error'] = error
    worker = threading.Thread(target=run, name='bounded-fetch', daemon=True)
    worker.start()
    worker.join(total)
    if worker.is_alive():
        raise TimeoutError('request time')
    if 'error' in outcome:
        raise outcome['error']
    return outcome['body']


def _fetch(url: str, limit: int, timeout: float, total: float | None) -> bytes:
    # Default SSL verification, no cookies/auth, no environment HTTP proxy routing.
    started = time.monotonic()
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}), NoRedirect())
    request = urllib.request.Request(url, headers={'User-Agent': 'TF2VoiceArchive-AvatarCache/1.0', 'Accept': '*/*'})
    with opener.open(request, timeout=timeout) as response:
        declared = response.headers.get('Content-Length')
        if declared and int(declared) > limit:
            raise ValueError('response size')
        if total is None:
            result = response.read(limit + 1)
            if len(result) > limit:
                raise ValueError('response size')
            return result
        chunks, size = [], 0
        while True:
            if time.monotonic() - started > total:
                raise TimeoutError('response time')
            chunk = response.read1(min(65536, limit + 1 - size))
            if not chunk:
                return b''.join(chunks)
            chunks.append(chunk)
            size += len(chunk)
            if size > limit:
                raise ValueError('response size')


def fetch_eotl(url: str, limit: int) -> bytes:
    return fetch(url, limit, timeout=EOTL_TIMEOUT, total=EOTL_TOTAL)


def avatar_url(xml: bytes, steam_id: str) -> str:
    if len(xml) > 256 * 1024 or re.search(br'<!\s*(DOCTYPE|ENTITY)', xml, re.I):
        raise ValueError('unsafe XML')
    root = ET.fromstring(xml)
    if root.tag != 'profile' or root.findtext('steamID64') != steam_id:
        raise ValueError('profile identity mismatch')
    url = urllib.parse.urlsplit((root.findtext('avatarFull') or '').strip())
    hosts = {'avatars.fastly.steamstatic.com', 'avatars.steamstatic.com', 'avatars.akamai.steamstatic.com', 'steamcdn-a.akamaihd.net', 'cdn.akamai.steamstatic.com'}
    # Old public XML sometimes returns HTTP CDN URLs; upgrade after validating host/path.
    if url.scheme not in ('http', 'https') or url.hostname not in hosts or url.username or url.password or url.port or url.query or url.fragment:
        raise ValueError('avatar URL rejected')
    if not re.fullmatch(r'(?:/steamcommunity/public/images/avatars/[a-f0-9]{2})?/[a-f0-9]{40}_full\.jpg', url.path):
        raise ValueError('avatar path rejected')
    return urllib.parse.urlunsplit(('https', url.netloc, url.path, '', ''))


def valid_eotl_player(value):
    # bool is an int subclass; HLstatsZ player numbers are positive and short.
    return type(value) is int and 0 < value < 10**10


def eotl_player(page: bytes, steam_id: str):
    """Return the HLstatsZ player number from a Steam ID search page, or None.

    Strict: a result row counts only when its first cell is exactly this account's
    `{account % 2}:{account // 2}` and it holds exactly one playerinfo link; anything other
    than one such row gives None. Nothing else (names, HTML) is retained."""
    if canonical_id(steam_id) is None or len(page) > MAX_EOTL_PAGE:
        return None
    account = int(steam_id) - 76561197960265728
    expected = f'{account % 2}:{account // 2}'
    text = page.decode('utf-8', 'replace')
    matches = []
    for chunk in re.split(r'<tr\b', text, flags=re.I)[1:]:
        row = re.split(r'</tr\s*>', chunk, maxsplit=1, flags=re.I)[0]
        first = re.search(r'<td\b[^>]*>(.*?)</td\s*>', row, re.I | re.S)
        if first is None or first.group(1).strip() != expected:
            continue
        matches.append(re.findall(r'mode=playerinfo&amp;player=(\d{1,10})(?!\d)', row))
    if len(matches) != 1 or len(matches[0]) != 1:
        return None
    number = int(matches[0][0])
    return number if valid_eotl_player(number) else None


def write_metadata(path: Path, state: dict, player):
    state = dict(state)
    if player is not None:
        state['eotl_player'] = player
    encoded = json.dumps(state, separators=(',', ':')).encode()
    if len(encoded) > MAX_METADATA:
        state.pop('eotl_player', None)
        encoded = json.dumps(state, separators=(',', ':')).encode()
    write_atomic(path, encoded)


def write_atomic(path: Path, payload: bytes):
    partial = path.with_suffix(path.suffix + '.partial')
    try:
        with partial.open('wb') as target:
            target.write(payload)
            target.flush()
            os.fsync(target.fileno())
        partial.replace(path)
    finally:
        partial.unlink(missing_ok=True)


def prune(root: Path, eligible: set[str], now: float):
    # This is an exclusively project-owned cache, never an owner media directory.
    images = []
    for entry in root.iterdir():
        if entry.is_symlink() or not entry.is_file():
            continue
        identifier = canonical_id(entry.stem)
        if identifier and entry.suffix in ('.jpg', '.json'):
            if identifier not in eligible or now - entry.stat().st_mtime > EXPIRY:
                entry.unlink()
            elif entry.suffix == '.jpg':
                images.append(entry)
        elif entry.name.endswith('.partial'):
            # Only canonical cache artifacts from interrupted writes belong to this worker.
            if canonical_id(entry.name.split('.')[0]):
                entry.unlink()
    total = sum(p.stat().st_size for p in images)
    for entry in sorted(images, key=lambda p: p.stat().st_mtime):
        if total <= MAX_CACHE and len(images) <= MAX_ENTRIES:
            break
        total -= entry.stat().st_size
        entry.unlink()
        entry.with_suffix('.json').unlink(missing_ok=True)
        images.remove(entry)


def refresh(ids: list[str], root: Path, max_profiles=100, max_seconds=300, fetcher=fetch, pause=1.0, retry_unavailable=False, eotl_fetcher=None):
    # A substituted fetcher (tests, tools) also answers the EotL lookup unless one is given.
    if eotl_fetcher is None:
        eotl_fetcher = fetch_eotl if fetcher is fetch else fetcher
    if not 1 <= max_profiles <= 100 or not 1 <= max_seconds <= 900:
        raise ValueError('refresh budget')
    ids = sorted({identifier for value in ids if (identifier := canonical_id(value))})
    if len(ids) > 10000:
        raise ValueError('identity list limit')
    if root.is_symlink():
        raise ValueError('cache root must not be a symlink')
    root.mkdir(parents=True, exist_ok=True)
    marker = root / '.tf2-profile-cache-v1'
    if not marker.exists():
        if any(root.iterdir()):
            raise ValueError('refuse nonempty unmarked cache directory')
        marker.write_text('TF2 Voice Archive derived avatar cache v1\n')
    counts = {'eligible': len(ids), 'refreshed': 0, 'failed': 0, 'skipped': 0,
              'eotl_resolved': 0, 'eotl_unmatched': 0, 'eotl_failed': 0, 'eotl_slow': 0, 'eotl_skipped': 0}
    started = time.monotonic()
    strikes = 0
    with (root / '.refresh.lock').open('a') as lock:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        prune(root, set(ids), time.time())
        for identifier in ids:
            metadata = root / f'{identifier}.json'
            previous = {}
            try:
                if metadata.stat().st_size <= MAX_METADATA:
                    previous = json.loads(metadata.read_text())
            except (FileNotFoundError, ValueError):
                pass
            if not isinstance(previous, dict):
                previous = {}
            known = previous.get('eotl_player') if valid_eotl_player(previous.get('eotl_player')) else None
            if previous.get('next_attempt', 0) > time.time() and not (retry_unavailable and previous.get('status') == 'unavailable'):
                counts['skipped'] += 1
                continue
            if counts['refreshed'] + counts['failed'] >= max_profiles or time.monotonic() - started > max_seconds - 16:
                counts['budget_exhausted'] = True
                break
            now = time.time()
            try:
                xml = fetcher(f'https://steamcommunity.com/profiles/{identifier}?xml=1', 256 * 1024)
                image = fetcher(avatar_url(xml, identifier), MAX_IMAGE)
                if not (4 <= len(image) <= MAX_IMAGE and image.startswith(b'\xff\xd8\xff') and image.endswith(b'\xff\xd9')):
                    raise ValueError('image is not bounded JPEG')
                write_atomic(root / f'{identifier}.jpg', image)
                state = {'status': 'cached', 'checked_at': now, 'next_attempt': now + REFRESH,
                         'sha256': hashlib.sha256(image).hexdigest(), 'bytes': len(image)}
                counts['refreshed'] += 1
            except TimeoutError:
                if time.monotonic() - started >= max_seconds:
                    raise
                state = {'status': 'unavailable', 'checked_at': now, 'next_attempt': now + FAIL_RETRY}
                counts['failed'] += 1
            except (ValueError, OSError, ET.ParseError, urllib.error.URLError):
                # Preserve an older usable icon, then back off. Never persist raw XML/persona names.
                state = {'status': 'unavailable', 'checked_at': now, 'next_attempt': now + FAIL_RETRY}
                counts['failed'] += 1
            # The avatar and its metadata are stored before any EotL lookup, as without it. A
            # known number rides along until a lookup confirms, changes or withdraws it.
            write_metadata(metadata, state, known)
            if state['status'] == 'cached':
                player = known
                if strikes >= EOTL_MAX_FAILURES or time.monotonic() - started > max_seconds - EOTL_RESERVE:
                    counts['eotl_skipped'] += 1
                else:
                    asked = time.monotonic()
                    try:
                        player = eotl_player(eotl_fetcher(EOTL_SEARCH.format(identifier), MAX_EOTL_PAGE), identifier)
                        counts['eotl_resolved' if player is not None else 'eotl_unmatched'] += 1
                        if time.monotonic() - asked > EOTL_TIMEOUT:
                            # Slow but answered: keep the result, and count it towards the breaker.
                            strikes += 1
                            counts['eotl_slow'] += 1
                    except Exception:
                        # Network error, timeout (including the run deadline), oversized page:
                        # keep the known number and let the next refresh ask again.
                        strikes += 1
                        counts['eotl_failed'] += 1
                if player != known:
                    try:
                        write_metadata(metadata, state, player)
                    except Exception:
                        counts['eotl_failed'] += 1
            if pause:
                time.sleep(pause)
        prune(root, set(ids), time.time())
    counts['wall_seconds'] = round(time.monotonic() - started, 3)
    return counts


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--ids-file', type=Path, required=True, help='Full current eligible SteamID64 list, one per line')
    parser.add_argument('--cache-root', type=Path, required=True)
    parser.add_argument('--max-profiles', type=int, default=100)
    parser.add_argument('--max-seconds', type=int, default=300)
    parser.add_argument('--retry-unavailable', action='store_true', help='Operator repair only: bypass failure backoff, preserve successful cache policy')
    args = parser.parse_args()
    if not 1 <= args.max_seconds <= 900:
        raise ValueError('wall time budget')
    def expired(*_):
        raise TimeoutError('refresh deadline')
    signal.signal(signal.SIGALRM, expired)
    signal.alarm(args.max_seconds)
    if args.ids_file.stat().st_size > 1024 * 1024:
        raise ValueError('identity list size')
    print(json.dumps(refresh(args.ids_file.read_text().splitlines(), args.cache_root, args.max_profiles, args.max_seconds, retry_unavailable=args.retry_unavailable)))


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


if __name__ == '__main__':
    try:
        _sentry_run('profiles-refresh', main)
    except Exception as error:
        print(json.dumps({'status': 'failed', 'error_type': type(error).__name__}))
        raise SystemExit(1)
