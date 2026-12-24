import test from 'node:test';
import assert from 'node:assert/strict';
import { PgProfileCatalog, ROSTER_CHECK_QUEUE, SerialGate } from '../src/profiles.js';

const id = '76561197960265729'; // Synthetic account value.
type Published = { readable: boolean; row?: { published: boolean; member: boolean } };
type Live = { clips: boolean; rosterGrant?: boolean; roster: boolean; rosterDelay?: () => Promise<void> };

/** A stub pool that answers each statement the avatar check can send. */
function stubPool(published: Published, live: Live) {
  const sent: string[] = [];
  let rosterInFlight = 0, rosterPeak = 0;
  const answer = async (text: string, values: unknown[] = []) => {
    sent.push(text);
    if (text.startsWith('SELECT snapshot_id::text FROM serve.snapshots')) return { rows: [{ snapshot_id: '7' }], rowCount: 1 };
    if (text.includes('FROM serve.clips')) return { rows: live.clips ? [{}] : [], rowCount: live.clips ? 1 : 0 };
    if (text.includes("to_regclass('serve.session_roster')")) return { rows: [{ player_roster: live.rosterGrant ?? true }], rowCount: 1 };
    if (text.includes("to_regclass('serve.screenplay_publications')")) return { rows: [{ ready: published.readable }], rowCount: 1 };
    if (text.includes('FROM serve.screenplay_demos')) {
      assert.deepEqual(values, ['7', id]);
      return { rows: published.row ? [published.row] : [], rowCount: published.row ? 1 : 0 };
    }
    if (text.includes('FROM serve.session_roster')) {
      rosterInFlight++; rosterPeak = Math.max(rosterPeak, rosterInFlight);
      try { await live.rosterDelay?.(); } finally { rosterInFlight--; }
      return { rows: live.roster ? [{}] : [], rowCount: live.roster ? 1 : 0 };
    }
    return { rows: [], rowCount: 0 };
  };
  const releases: unknown[] = [];
  const pool = { query: answer, connect: async () => ({ query: answer, release: (discard?: unknown) => { releases.push(discard); } }) };
  return { pool: pool as never, sent, releases, peak: () => rosterPeak, inFlight: () => rosterInFlight };
}

const liveRoster = (sent: string[]) => sent.some(q => q.includes('FROM serve.session_roster'));
const publishedCast = (sent: string[]) => sent.some(q => q.includes('FROM serve.screenplay_demos'));

test('a current snapshot publication answers roster membership without planning serve.session_roster', async () => {
  for (const member of [true, false]) {
    const { pool, sent } = stubPool({ readable: true, row: { published: true, member } }, { clips: false, roster: !member });
    assert.equal(await new PgProfileCatalog(pool).exists(id), member);
    assert.equal(liveRoster(sent), false, 'the published cast answer is final');
    const read = sent.find(q => q.includes('FROM serve.screenplay_demos'))!;
    assert.match(read, /snapshot_id=\$1::bigint AND build_scope->>'kind'='snapshot'/, 'only a whole-snapshot publication of this snapshot counts');
    assert.match(read, /d\.variant=0 AND d\.credits->'cast' @>/);
    assert.ok(sent.includes('SET LOCAL jit=off'), 'the published read runs without JIT, like the profile read');
  }
});

test('visible speech and the roster grant are still checked first', async () => {
  const speaking = stubPool({ readable: true, row: { published: true, member: false } }, { clips: true, roster: false });
  assert.equal(await new PgProfileCatalog(speaking.pool).exists(id), true);
  assert.equal(publishedCast(speaking.sent) || liveRoster(speaking.sent), false, 'speech needs no roster read');
  const revoked = stubPool({ readable: true, row: { published: true, member: true } }, { clips: false, rosterGrant: false, roster: true });
  assert.equal(await new PgProfileCatalog(revoked.pool).exists(id), false, 'revoking serve.session_roster still hides roster-only players');
  assert.equal(publishedCast(revoked.sent) || liveRoster(revoked.sent), false);
});

test('without a readable current publication the avatar check keeps the live roster view', async () => {
  const cases: Published[] = [
    { readable: false },
    { readable: true, row: { published: false, member: false } },
    { readable: true },
  ];
  for (const published of cases) {
    for (const roster of [true, false]) {
      const { pool, sent, releases } = stubPool(published, { clips: false, roster });
      assert.equal(await new PgProfileCatalog(pool).exists(id), roster);
      assert.equal(liveRoster(sent), true);
      assert.equal(releases.at(-1), true, 'the live roster backend is closed, not returned to the pool');
      if (!published.readable) assert.equal(publishedCast(sent), false, 'no published read without both grants');
    }
  }
});

test('live roster checks run one at a time', async () => {
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const { pool, peak, inFlight } = stubPool({ readable: false }, { clips: false, roster: true, rosterDelay: () => gate });
  const catalog = new PgProfileCatalog(pool);
  const checks = Array.from({ length: 6 }, () => catalog.exists(id));
  while (inFlight() === 0) await new Promise(resolve => setImmediate(resolve));
  // Give every other check time to reach its roster query while the first holds.
  for (let i = 0; i < 20; i++) await new Promise(resolve => setImmediate(resolve));
  assert.equal(inFlight(), 1);
  release();
  assert.deepEqual(await Promise.all(checks), Array(6).fill(true));
  assert.equal(peak(), 1);
});

test('the serial gate bounds waiting work and survives a failed task', async () => {
  const serial = new SerialGate(2);
  let release!: () => void;
  const hold = new Promise<void>(resolve => { release = resolve; });
  const order: number[] = [];
  const first = serial.run(async () => { await hold; order.push(1); throw new Error('synthetic failure'); });
  const second = serial.run(async () => { order.push(2); return 2; });
  const third = serial.run(async () => { order.push(3); return 3; });
  await assert.rejects(serial.run(async () => 4), (error: { statusCode?: number }) => error.statusCode === 503);
  release();
  await assert.rejects(first, /synthetic failure/);
  assert.deepEqual(await Promise.all([second, third]), [2, 3]);
  assert.deepEqual(order, [1, 2, 3]);
  assert.equal(await serial.run(async () => 5), 5, 'capacity returns once the queue drains');
  assert.ok(ROSTER_CHECK_QUEUE >= 1);
});
