"""Synthetic checks for the HLstatsZ chat source. No real names, messages or IDs."""
import hashlib
import html
import json
import os
from pathlib import Path
import sqlite3
import stat
import sys
import tempfile
import subprocess
import unittest
from datetime import datetime, timedelta

sys.path.insert(0, str(Path(__file__).resolve().parent))
import hlstats  # noqa: E402

SERVER = '-EotL- Payload Extreme 5.0 | NO ADS'
STEAM_A, STEAM_B, STEAM_C = '76561198000000002', '76561198000000004', '76561198000000006'


def page_html(rows, page, total, server_id=1, header=('Date', 'Player', 'Message', 'Server', 'Map'), extra_cell=False):
    out = ['<html><select name="server_id"><option value="0">All servers</option>',
           f'<option value="{server_id}" selected>{SERVER}</option></select>',
           '<div id="chats"><div class="responsive-table"><table class="players-table"><tr>']
    out += [f'<th class="left desc"><a href="#">{h}</a></th>' for h in header]
    out.append('</tr>')
    for local, player, map_name, message in rows:
        day, clock = local.split(' ')
        out.append(f'<tr><td class="nowrap left">{day}<br>@{clock}</td>'
                   f'<td class="left"><span class="hlstats-flag"><img src="x.png" alt="US"></span>'
                   f'<a href="?mode=playerinfo&amp;player={player}"><span class="hlstats-name">Synthetic</span></a></td>'
                   f'<td class="left">{html.escape(message)}</td><td class="">{SERVER}</td>'
                   f'<td class="nowrap hide">{map_name}</td>{"<td>x</td>" if extra_cell else ""}</tr>')
    out.append('</table></div>')
    first = (page - 1) * 30 + 1 if rows else 0
    last = first + len(rows) - 1 if rows else 0
    out.append(f'<div class="hlstats-pagination"><div>Showing {first} to {last} of {total} entries</div></div></html>')
    return ''.join(out).encode()


class Source:
    """A synthetic chat log, newest first, served as server-filtered pages."""

    def __init__(self, rows):
        self.rows = list(rows)
        self.requests = []
        self.players = {}
        self.search = {}
        self.fail = 0

    def __call__(self, url, limit, xhr=False):
        self.requests.append(url)
        if self.fail:
            self.fail -= 1
            raise hlstats.Unavailable('network')
        if 'mode=chat' in url:
            page = int(url.rsplit('page=', 1)[1])
            chunk = self.rows[(page - 1) * 30:page * 30]
            return page_html(chunk, page, len(self.rows))
        if 'mode=playerinfo' in url:
            player = int(url.split('player=')[1].split('&')[0])
            steam = self.players.get(player)
            if steam is None:
                return b'<div>no profile</div>'
            account = int(steam) - 76561197960265728
            steam2 = f'STEAM_0:{account % 2}:{account // 2}'
            return (f'<span class="hlstats-chip is-mono"><a href="https://steamcommunity.com/profiles/{steam}" '
                    f'target="_blank">{steam2}</a><button data-copy="{steam2}"></button></span>').encode()
        if 'mode=search' in url:
            steam = url.split('q=')[1].split('&')[0]
            account = int(steam) - 76561197960265728
            player = self.search.get(steam)
            if player is None:
                return b'<table></table>'
            return (f'<table><tr><td>{account % 2}:{account // 2}</td><td>'
                    f'<a href="?mode=playerinfo&amp;player={player}">x</a></td></tr></table>').encode()
        raise AssertionError(url)


def stamp(minute, second=0, day='2026-11-20', hour=20):
    return f'{day} {hour:02d}:{minute:02d}:{second:02d}'


def synthetic_rows(count):
    """Newest first, one row per ten seconds, three synthetic players."""
    base = datetime(2026, 11, 20, 23, 0, 0)
    return [((base - timedelta(seconds=10 * i)).strftime('%Y-%m-%d %H:%M:%S'),
             1 + i % 3, 'pl_synthetic', f'synthetic message {i}') for i in range(count)]


class ParserTests(unittest.TestCase):
    def test_accepts_exact_structure_and_unescapes_text(self):
        rows = [(stamp(5), 7, 'pl_synthetic', 'a <b> & "c"'), (stamp(4), 8, 'pl_synthetic', 'plain')]
        parsed = hlstats.parse_chat_page(page_html(rows, 1, 2), 1, 1, '-EotL- Payload Extreme')
        self.assertEqual(parsed['total'], 2)
        self.assertEqual(parsed['rows'][0], (stamp(5), 7, 'pl_synthetic', 'a <b> & "c"'))

    def test_format_changes_fail_closed(self):
        rows = [(stamp(5), 7, 'pl_synthetic', 'x')]
        good = page_html(rows, 1, 1)
        broken = {
            'header': page_html(rows, 1, 1, header=('Date', 'Player', 'Message', 'Map', 'Server')),
            'cells': page_html(rows, 1, 1, extra_cell=True),
            'server': page_html(rows, 1, 1, server_id=3),
            'bounds': page_html(rows, 2, 1),
            'date': good.replace(b'<br>@', b' '),
            'link': good.replace(b'player=7"', b'player=7"><a href="?mode=playerinfo&amp;player=9"'),
            'tag': good.replace(b'<td class="left">x</td>', b'<td class="left"><b>x</b></td>'),
            'encoding': good.replace(b'x</td>', b'\xff</td>'),
            'container': good.replace(b'id="chats"', b'id="other"'),
            'name': good.replace(b'-EotL- Payload Extreme 5.0', b'-EotL- Other server'),
        }
        hlstats.parse_chat_page(good, 1, 1, '-EotL- Payload Extreme')
        for reason, body in broken.items():
            with self.subTest(reason), self.assertRaises(hlstats.FormatChanged):
                hlstats.parse_chat_page(body, 1 if reason != 'bounds' else 2, 1, '-EotL- Payload Extreme')

    def test_out_of_order_rows_fail(self):
        rows = [(stamp(4), 7, 'pl_synthetic', 'x'), (stamp(5), 8, 'pl_synthetic', 'y')]
        with self.assertRaises(hlstats.FormatChanged):
            hlstats.parse_chat_page(page_html(rows, 1, 2), 1, 1, '-EotL- Payload Extreme')

    def test_player_tab_requires_one_consistent_steam_id(self):
        source = Source([])
        source.players[5] = STEAM_A
        body = source(hlstats.PLAYER_URL.format(player=5), 1, True)
        self.assertEqual(hlstats.parse_player_tab(body), STEAM_A)
        self.assertIsNone(hlstats.parse_player_tab(body.replace(b'STEAM_0:0:', b'STEAM_0:1:')))
        self.assertIsNone(hlstats.parse_player_tab(body + body.replace(STEAM_A.encode(), STEAM_B.encode())))
        self.assertIsNone(hlstats.parse_player_tab(b'<div>nothing</div>'))


class TimeTests(unittest.TestCase):
    def test_server_clock_is_chicago_across_dst(self):
        # CDT is UTC-5 in October, CST UTC-6 in November.
        self.assertEqual(hlstats.to_utc('2026-10-20 12:00:00'), ('ok', datetime.fromisoformat('2026-10-20T17:00:00+00:00').timestamp()))
        self.assertEqual(hlstats.to_utc('2026-11-20 12:00:00'), ('ok', datetime.fromisoformat('2026-11-20T18:00:00+00:00').timestamp()))

    def test_repeated_and_missing_hours_are_not_guessed(self):
        self.assertEqual(hlstats.to_utc('2026-11-01 01:30:00'), ('fold', None))
        self.assertEqual(hlstats.to_utc('2027-03-14 02:30:00'), ('gap', None))
        self.assertEqual(hlstats.to_utc('2026-11-01 00:59:59')[0], 'ok')
        self.assertEqual(hlstats.to_utc('2026-11-01 02:00:00')[0], 'ok')

    def test_local_bounds_span_fall_back(self):
        start = datetime.fromisoformat('2026-11-01T06:10:00+00:00').timestamp()  # 01:10 CDT
        low, high = hlstats.local_bounds(start, start + 3600)                        # until 01:10 CST
        self.assertLessEqual(low, '2026-11-01 01:10:00')
        self.assertGreaterEqual(high, '2026-11-01 01:55:00')


class FetchTests(unittest.TestCase):
    def setUp(self):
        self.dir = tempfile.TemporaryDirectory()
        self.db = hlstats.open_store(Path(self.dir.name) / 'store.sqlite')

    def tearDown(self):
        self.db.close()
        self.dir.cleanup()

    def run_fetch(self, source, pages, floor='2000-01-01 00:00:00'):
        counts = hlstats.Counts()
        client = hlstats.Client(fetcher=source, pause=0, budget=pages)
        hlstats.run_fetch(self.db, client, floor, 1e9, counts)
        return counts

    def stored(self):
        return sorted((r[0], r[1], r[2], r[3]) for r in self.db.execute('SELECT local,player,map,message FROM rows'))

    def spans(self):
        return self.db.execute('SELECT newest,oldest,complete FROM spans').fetchall()

    def test_backfill_resumes_across_runs_with_new_rows_and_no_gaps(self):
        rows = synthetic_rows(200)
        source = Source(rows[20:])          # 180 rows exist at first
        self.run_fetch(source, 3)           # pages 1-3: 90 rows
        self.assertEqual(len(self.stored()), 90)
        source.rows = rows[5:]              # 15 newer rows arrive
        self.run_fetch(source, 3)
        source.rows = rows                  # 5 more
        for _ in range(4):
            self.run_fetch(source, 3)
        self.assertEqual(self.stored(), sorted(rows))
        self.assertEqual(len(self.spans()), 1)
        self.assertEqual(self.spans()[0][2], 1)

    def test_pruned_old_end_steps_back_instead_of_skipping(self):
        rows = synthetic_rows(150)
        source = Source(rows)
        self.run_fetch(source, 2)           # newest 60 rows
        source.rows = rows[:-20]            # the oldest 20 are pruned: offsets unchanged above
        source.rows = rows[:-20]
        self.run_fetch(source, 6)
        self.assertEqual(self.stored(), sorted(rows[:-20]))

    def test_empty_log_is_an_outage_not_the_end_of_the_backfill(self):
        rows = synthetic_rows(300)
        source = Source(rows)
        self.run_fetch(source, 3)
        source.rows = []
        with self.assertRaises(hlstats.Unavailable):
            self.run_fetch(source, 3)
        self.assertEqual([span[2] for span in self.spans()], [0])
        self.assertIsNone(hlstats.source_floor(self.db, 1))
        source.rows = rows
        for _ in range(10):
            hlstats.set_meta(self.db, 'next_attempt', 0)
            self.run_fetch(source, 3)
        self.assertEqual(self.stored(), sorted(rows))
        self.assertTrue(all(url.rsplit('page=', 1)[1].isdigit() for url in source.requests))

    def test_a_listing_far_shorter_than_one_walked_is_an_outage(self):
        rows = synthetic_rows(300)
        source = Source(rows)
        self.run_fetch(source, 3)
        source.rows = rows[:20]             # a restore or rebuild lists only the newest rows
        with self.assertRaises(hlstats.Unavailable):
            self.run_fetch(source, 3)
        self.assertEqual([span[2] for span in self.spans()], [0])
        self.assertIsNone(hlstats.source_floor(self.db, 1))
        source.rows = rows
        for _ in range(10):
            hlstats.set_meta(self.db, 'next_attempt', 0)
            self.run_fetch(source, 3)
        self.assertEqual(self.stored(), sorted(rows))

    def test_pruning_past_the_cursor_completes_only_after_reading_the_last_page(self):
        rows = synthetic_rows(150)
        source = Source(rows)
        self.run_fetch(source, 4)           # cursor at row 120
        source.rows = rows[:90]             # 60 oldest pruned: the cursor is past the end
        self.run_fetch(source, 4)
        self.assertEqual(self.stored(), sorted(rows[:120]))
        self.assertEqual([span[2] for span in self.spans()], [1])
        self.assertTrue(all(int(url.rsplit('page=', 1)[1]) <= 3 for url in source.requests[4:]))

    def test_floor_stops_backfill(self):
        rows = synthetic_rows(200)
        source = Source(rows)
        floor = rows[70][0]
        self.run_fetch(source, 20, floor=floor)
        self.assertLess(len(self.stored()), 200)
        self.assertTrue(all(r[0] >= rows[90][0] for r in self.stored()))

    def test_repeated_identical_rows_keep_multiplicity_once(self):
        row = ('2026-11-20 23:30:00', 4, 'pl_synthetic', 'same')
        rows = [row, row, row] + synthetic_rows(40)[3:]
        source = Source(rows)
        self.run_fetch(source, 1)
        self.run_fetch(source, 3)
        self.assertEqual(sum(1 for r in self.stored() if r == row), 3)

    def test_format_change_stores_nothing_from_that_page_and_raises(self):
        source = Source(synthetic_rows(60))
        good = source.__call__

        def broken(url, limit, xhr=False):
            body = good(url, limit, xhr)
            return body.replace(b'Message', b'Text') if 'page=2' in url else body
        counts = hlstats.Counts()
        with self.assertRaises(hlstats.FormatChanged):
            hlstats.run_fetch(self.db, hlstats.Client(fetcher=broken, pause=0, budget=5), '2000-01-01 00:00:00', 1e9, counts)
        self.assertEqual(len(self.stored()), 30)
        self.assertEqual(counts['format_changed'], 1)

    def test_unavailable_source_backs_off_and_breaker_opens(self):
        source = Source(synthetic_rows(60))
        source.fail = 5
        counts = hlstats.Counts()
        with self.assertRaises(hlstats.Unavailable):
            hlstats.run_fetch(self.db, hlstats.Client(fetcher=source, pause=0, budget=5), '2000-01-01 00:00:00', 1000, counts)
        self.assertGreater(hlstats.meta(self.db, 'next_attempt'), 1000)
        counts = hlstats.Counts()
        hlstats.run_fetch(self.db, hlstats.Client(fetcher=source, pause=0, budget=5), '2000-01-01 00:00:00', 1001, counts)
        self.assertEqual(counts['backoff'], 1)
        client = hlstats.Client(fetcher=source, pause=0, budget=10)
        for _ in range(2):
            with self.assertRaises(hlstats.Unavailable):
                client.get('https://example.invalid/?mode=chat&page=1')
        with self.assertRaisesRegex(hlstats.Unavailable, 'breaker'):
            client.get('https://example.invalid/?mode=chat&page=1')

    def test_client_spaces_requests(self):
        slept = []
        client = hlstats.Client(fetcher=Source(synthetic_rows(3)), pause=5, budget=3, sleep=slept.append)
        client.get('x?mode=chat&page=1')
        client.get('x?mode=chat&page=1')
        self.assertTrue(slept and slept[0] > 4)
        client.get('x?mode=chat&page=1')
        with self.assertRaises(hlstats.BudgetExhausted):
            client.get('x?mode=chat&page=1')


class MappingTests(unittest.TestCase):
    def setUp(self):
        self.dir = tempfile.TemporaryDirectory()
        self.db = hlstats.open_store(Path(self.dir.name) / 'store.sqlite')
        for player in (1, 2, 3):
            self.db.execute('INSERT INTO rows VALUES(1,?,?,?,?,0,0)', (stamp(player), player, 'pl_synthetic', 'x'))

    def tearDown(self):
        self.db.close()
        self.dir.cleanup()

    def mapping(self):
        return {p: (s, st) for p, s, st in self.db.execute('SELECT player,steam_id,status FROM players')}

    def test_round_trip_mapping_conflict_and_vanished_page(self):
        source = Source([])
        source.players = {1: STEAM_A, 2: STEAM_B}
        source.search = {STEAM_A: 1, STEAM_B: 99}   # player 2's Steam ID resolves elsewhere
        hlstats.run_map(self.db, hlstats.Client(fetcher=source, pause=0, budget=20), 0, hlstats.Counts(), 10)
        self.assertEqual(self.mapping(), {1: (STEAM_A, 'mapped'), 2: (None, 'conflict'), 3: (None, 'unmapped')})
        # Revalidation: the page vanished (kept) and later shows another account (conflict).
        source.players = {}
        hlstats.run_map(self.db, hlstats.Client(fetcher=source, pause=0, budget=20), 10**10, hlstats.Counts(), 10)
        self.assertEqual(self.mapping()[1], (STEAM_A, 'mapped'))
        source.players, source.search = {1: STEAM_C}, {STEAM_C: 1}
        hlstats.run_map(self.db, hlstats.Client(fetcher=source, pause=0, budget=20), 10**11, hlstats.Counts(), 10)
        self.assertEqual(self.mapping()[1], (STEAM_A, 'conflict'))


def evidence(intervals, last_tick=40_000, completeness='complete', certain=None):
    return {'kind': 'human_presence', 'interval_per_tick': 0.015, 'last_tick': last_tick, 'completeness': completeness,
            'last_certain_tick': certain, 'intervals': [{'steam_id': s, 'handle': h, 'start_tick': a, 'end_tick': b}
                                                          for s, h, a, b in intervals]}


class PlaceTests(unittest.TestCase):
    START, END = 1_800_000_000.0, 1_800_000_600.0
    ROSTER = [(STEAM_A, 'synthetic a', 0, 40_000), (STEAM_B, 'synthetic b', 0, 20_000), (STEAM_B, 'renamed b', 20_001, 40_000)]

    def rows(self, *items):
        return [{'utc': self.START + t, 'message': m, 'steam_id': s, 'pending': False, 'player': 1} for t, s, m in items]

    def place(self, rows, ev=None):
        counts = hlstats.Counts()
        return hlstats.place('a' * 64, rows, ev or evidence(self.ROSTER), self.START, self.END, counts), counts

    def test_places_by_wall_clock_with_demo_handle_and_stable_ordinals(self):
        rows = self.rows((10, STEAM_A, 'one'), (100, STEAM_B, 'two'), (400, STEAM_B, 'three'))
        entries, counts = self.place(rows)
        self.assertEqual([e['source_ordinal'] for e in entries], [1, 2, 3])
        self.assertEqual(entries[0]['demo_time_ms'], 10_000)
        self.assertEqual(entries[0]['demo_tick'], round(10_000 / 15))
        self.assertEqual([e['handle'] for e in entries], ['synthetic a', 'synthetic b', 'renamed b'])
        self.assertEqual(entries[1]['chat_id'], hashlib.sha256(f'{"a" * 64}:chat:hlstats_log:2'.encode()).hexdigest())
        self.assertEqual((entries[0]['channel'], entries[0]['is_dead'], entries[0]['round_number']), ('unknown', None, None))
        self.assertEqual(counts['rows_attributed'], 3)

    def test_dropped_rows_keep_their_ordinal_slot(self):
        rows = self.rows((10, None, 'unmapped'), (20, STEAM_C, 'absent'), (30, STEAM_A, 'kept'), (31, STEAM_A, 'bad\x07'))
        entries, counts = self.place(rows)
        self.assertEqual([e['source_ordinal'] for e in entries], [3])
        self.assertEqual((counts['rows_unmapped'], counts['rows_author_absent'], counts['rows_text_rejected']), (1, 1, 1))

    def test_edges_and_recording_end_are_not_guessed(self):
        rows = self.rows((0.5, STEAM_A, 'edge'), (599.0, STEAM_A, 'edge'), (300, STEAM_A, 'after prefix'))
        entries, counts = self.place(rows, evidence(self.ROSTER, completeness='truncated', certain=10_000))
        self.assertEqual(entries, [])
        self.assertEqual((counts['rows_near_edge'], counts['rows_beyond_recording']), (2, 1))

    def test_presence_slack_covers_a_join_inside_the_tolerance(self):
        ev = evidence([(STEAM_A, 'synthetic a', 1000, 2000)])
        entries, _ = self.place(self.rows((1000 * 0.015 - 1.0, STEAM_A, 'hi')), ev)
        self.assertEqual(len(entries), 1)
        entries, counts = self.place(self.rows((1000 * 0.015 - 3.0, STEAM_A, 'hi')), ev)
        self.assertEqual((entries, counts['rows_author_absent']), ([], 1))

    def test_many_absent_authors_drop_the_whole_demo(self):
        rows = self.rows(*[(10 + i, STEAM_C, f'm{i}') for i in range(4)], (50, STEAM_A, 'kept'), (60, STEAM_A, 'kept'))
        entries, counts = self.place(rows)
        self.assertEqual((entries, counts['demos_presence_suspect']), ([], 1))


FAKE_BINARY = r'''#!/usr/bin/env python3
import json, sys
args = sys.argv[1:]
value = lambda name: args[args.index(name) + 1]
open(value('--output'), 'x').write('{}')
evidence = json.loads(open(sys.argv[0] + '.presence').read())
evidence.update(demo_sha256=value('--expected-sha256'), parser_revision=value('--parser-revision'))
open(value('--presence'), 'x').write(json.dumps(evidence))
'''


class ProduceTests(unittest.TestCase):
    def setUp(self):
        self.dir = tempfile.TemporaryDirectory()
        base = Path(self.dir.name)
        self.root, self.att, self.cache = base / 'archive', base / 'attest', base / 'cache'
        self.att.mkdir()
        self.sha = hashlib.sha256(b'synthetic demo').hexdigest()
        demo = self.root / 'raw/2026/11/20' / f'{self.sha}.dem'
        demo.parent.mkdir(parents=True)
        demo.write_bytes(b'synthetic demo')
        (self.root / 'raw/index.json').write_text(json.dumps({'schema_version': 1, 'objects': [
            {'sha256': self.sha, 'path': str(demo.relative_to(self.root)), 'bytes': 14}]}))
        local = '20261120-200000'
        self.start = hlstats.to_utc('2026-11-20 20:00:00')[1]
        db = sqlite3.connect(self.root / 'archive.sqlite')
        db.execute('CREATE TABLE sources(url TEXT PRIMARY KEY, sha TEXT, etag TEXT, modified TEXT, recorded INTEGER, last_seen INTEGER, checked INTEGER, error TEXT)')
        db.execute('INSERT INTO sources(url,sha,recorded,last_seen) VALUES(?,?,?,0)',
                   (f'https://replays.example.invalid/demos/plx-{local}-pl_synthetic.dem', self.sha, int(self.start)))
        db.commit()
        db.close()
        session = self.root / 'derived/sessions' / self.sha
        session.mkdir(parents=True)
        (session / 'manifest.json').write_text(json.dumps({'source': {'map': 'pl_synthetic', 'duration_ms': 600_000}}))
        self.binary = base / 'tf2-chat'
        self.binary.write_text(FAKE_BINARY)
        self.binary.chmod(0o755)
        roster = [(STEAM_A, 'synthetic a', 0, 40_000), (STEAM_B, 'synthetic b', 0, 40_000)]
        Path(str(self.binary) + '.presence').write_text(json.dumps(evidence(roster)))
        self.db = hlstats.open_store(base / 'state/store.sqlite')
        for i in range(5):
            local = hlstats.to_local(self.start + 30 + 40 * i)
            self.db.execute('INSERT INTO rows VALUES(1,?,?,?,?,0,0)', (local, 1 + i % 2, 'pl_synthetic', f'line {i}'))
        self.db.execute("INSERT INTO players VALUES(1,?,'mapped',0,9e15),(2,?,'mapped',0,9e15)", (STEAM_A, STEAM_B))
        self.db.execute("INSERT INTO spans VALUES(1,'2026-11-21 00:00:00','2026-11-20 00:00:00',0,0,0)")

    def tearDown(self):
        self.db.close()
        self.dir.cleanup()

    def produce(self, now=None, dry=False):
        counts = hlstats.Counts()
        hlstats.produce(self.db, self.root, self.binary, self.cache, self.att, now or self.start + 86400, counts,
                        dry_run=dry, owner=None)
        return counts

    def test_writes_publisher_shaped_sidecar_and_receipt_then_is_current(self):
        self.assertEqual(self.produce(dry=True)['demos_dry_run'], 1)
        self.assertFalse((self.root / 'derived/sessions' / self.sha / 'chat.json').exists())
        counts = self.produce()
        self.assertEqual(counts['demos_written'], 1)
        output = self.root / 'derived/sessions' / self.sha / 'chat.json'
        data = json.loads(output.read_text())
        self.assertEqual(list(data), ['schema_version', 'demo_sha256', 'parser_revision', 'generation',
                                      'completeness', 'last_certain_tick', 'entries'])
        self.assertEqual(data['parser_revision'], hlstats.sha256_file(Path(hlstats.__file__).resolve()))
        self.assertEqual([e['steam_id'] for e in data['entries']], [STEAM_A, STEAM_B, STEAM_A, STEAM_B, STEAM_A])
        self.assertEqual([e['source_ordinal'] for e in data['entries']], [1, 2, 3, 4, 5])
        receipt = json.loads((self.att / f'{self.sha}.json').read_text())
        self.assertEqual(receipt, {'schema_version': 1, 'demo_sha256': self.sha, 'parser_revision': data['parser_revision'],
                                   'generation': data['generation'], 'sidecar_sha256': hlstats.sha256_file(output)})
        ledger = json.loads((self.root / 'derived/chat-generations' / f'{self.sha}.json').read_text())
        self.assertEqual(ledger['generation'], data['generation'])
        self.assertEqual(stat.S_IMODE((self.att / f'{self.sha}.json').stat().st_mode), 0o600)
        self.assertEqual(self.produce()['demos_current'], 1)
        # A later opt-out is a catalog policy; a remapped player changes the bytes and the generation.
        self.db.execute("UPDATE players SET steam_id=? WHERE player=2", (STEAM_C,))
        self.assertEqual(self.produce()['demos_written'], 1)
        again = json.loads(output.read_text())
        self.assertGreater(again['generation'], data['generation'])
        self.assertEqual(sum(e['steam_id'] == STEAM_C for e in again['entries']), 0)  # not connected: dropped

    def test_waits_for_coverage_seal_margin_and_mappings(self):
        self.assertEqual(self.produce(now=self.start + 700)['demos_not_covered'], 1)
        self.db.execute('DELETE FROM players WHERE player=2')
        self.assertEqual(self.produce()['demos_mapping_pending'], 1)
        self.db.execute("INSERT INTO players VALUES(2,NULL,'unmapped',0,9e15)")
        self.db.execute('DELETE FROM spans')
        self.assertEqual(self.produce()['demos_not_covered'], 1)

    def test_demos_the_source_cannot_cover_get_an_empty_terminal_sidecar(self):
        output = self.root / 'derived/sessions' / self.sha / 'chat.json'
        self.db.execute("DELETE FROM spans")
        self.db.execute("INSERT INTO spans VALUES(1,'2026-12-01 00:00:00','2026-11-25 00:00:00',0,0,1)")
        counts = self.produce()
        self.assertEqual((counts['demos_terminal_before_source'], counts['demos_written']), (1, 1))
        self.assertEqual(json.loads(output.read_text())['entries'], [])
        manifest = self.root / 'derived/sessions' / self.sha / 'manifest.json'
        manifest.write_text(json.dumps({'source': {'map': 'pl_other', 'duration_ms': 600_000}}))
        self.assertEqual(self.produce()['demos_terminal_manifest_mismatch'], 1)
        manifest.unlink()
        self.assertEqual(self.produce()['demos_manifest_unavailable'], 1)

    def test_busy_store_lock_exits_cleanly(self):
        import fcntl, io, contextlib
        store = Path(self.dir.name) / 'state/store.sqlite'
        with (store.parent / '.hlstats-chat.lock').open('a') as held:
            fcntl.flock(held, fcntl.LOCK_EX)
            out = io.StringIO()
            with contextlib.redirect_stdout(out):
                self.assertEqual(hlstats.main(['map', '--store', str(store), '--max-lookups', '0']), 0)
        self.assertEqual(json.loads(out.getvalue())['status'], 'busy')

    def test_missing_ledger_for_existing_sidecar_fails_closed(self):
        self.produce()
        (self.root / 'derived/chat-generations' / f'{self.sha}.json').unlink()
        self.db.execute("UPDATE players SET steam_id=? WHERE player=2", (STEAM_C,))
        output = self.root / 'derived/sessions' / self.sha / 'chat.json'
        before = output.read_bytes()
        self.assertEqual(self.produce()['demos_failed'], 1)
        self.assertEqual(output.read_bytes(), before)

    def test_demos_with_cached_evidence_do_not_use_the_demo_cap(self):
        self.produce()
        counts = hlstats.Counts()
        hlstats.produce(self.db, self.root, self.binary, self.cache, self.att, self.start + 86400, counts,
                        owner=None, max_demos=0)
        self.assertEqual((counts['demos_current'], counts['demos_deferred']), (1, 0))
        for path in self.cache.iterdir():
            path.unlink()
        counts = hlstats.Counts()
        hlstats.produce(self.db, self.root, self.binary, self.cache, self.att, self.start + 86400, counts,
                        owner=None, max_demos=0)
        self.assertEqual((counts['demos_current'], counts['demos_deferred']), (0, 1))

    def test_a_rejected_demo_is_not_retried_and_holds_no_cap_slot(self):
        calls = []
        real = hlstats.presence
        def failing(*args):
            calls.append(args)
            raise subprocess.CalledProcessError(1, 'tf2-chat')
        hlstats.presence = failing
        try:
            for _ in range(2):
                counts = hlstats.Counts()
                hlstats.produce(self.db, self.root, self.binary, self.cache, self.att, self.start + 86400, counts,
                                owner=None, max_demos=0 if calls else 1)
                self.assertEqual((counts['demos_presence_failed'], counts['demos_deferred']), (1, 0))
        finally:
            hlstats.presence = real
        self.assertEqual(len(calls), 1)

    def test_a_transient_presence_failure_is_retried(self):
        failures = [subprocess.TimeoutExpired('tf2-chat', 240), subprocess.CalledProcessError(-9, 'tf2-chat'),
                    OSError('disk')]
        real = hlstats.presence
        def flaky(*args):
            if failures:
                raise failures.pop(0)
            return real(*args)
        hlstats.presence = flaky
        try:
            results = [self.produce() for _ in range(4)]
        finally:
            hlstats.presence = real
        self.assertEqual([c['demos_presence_failed'] for c in results], [1, 1, 1, 0])
        self.assertEqual(results[3]['demos_written'], 1)

    def test_purge_keeps_rows_of_demos_waiting_for_a_manifest(self):
        (self.root / 'derived/sessions' / self.sha / 'manifest.json').unlink()
        counts = hlstats.Counts()
        hlstats.purge(self.db, self.root, self.start + 30 * 86400, counts)
        self.assertEqual(self.db.execute('SELECT count(*) FROM rows').fetchone()[0], 5)
        empty = Path(self.dir.name) / 'empty'
        empty.mkdir()
        counts = hlstats.Counts()
        hlstats.purge(self.db, empty, self.start + 30 * 86400, counts)
        self.assertEqual(counts['purge_skipped'], 1)

    def test_purge_keeps_rows_inside_archived_demo_windows(self):
        self.db.execute("INSERT INTO rows VALUES(1,'2026-11-01 12:00:00',3,'pl_other','x',0,0)")
        counts = hlstats.Counts()
        hlstats.purge(self.db, self.root, self.start + 30 * 86400, counts)
        self.assertEqual(counts['rows_purged'], 1)
        self.assertEqual(self.db.execute('SELECT count(*) FROM rows').fetchone()[0], 5)


if __name__ == '__main__':
    unittest.main()
