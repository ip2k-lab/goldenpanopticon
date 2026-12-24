import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {mkdtemp, writeFile, rm} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import pg from 'pg';
import {prepareChat, publishChat, verifyChatProvenance} from './chat.mjs';
import {publish} from './publish.mjs';
import {syncExclusions} from './exclusions.mjs';

const demo = 'a'.repeat(64);
const author = '76561197960265729';
const other = '76561197960265730';
const parser = 'f'.repeat(64);
const manifest = {
  schema_version: 2,
  audio_format: 'wav_pcm16',
  source: {sha256: demo, map: 'pl_test', session_at: '2024-01-01T00:00:00Z'},
  transmissions: [],
};
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const fixture = () => ({
  schema_version: 1, demo_sha256: demo, parser_revision: parser, generation: 1, completeness: 'complete', last_certain_tick: null,
  entries: [{
    chat_id: 'c'.repeat(64), source_ordinal: 1, demo_tick: 12, demo_time_ms: 180,
    round_number: null, round_time_ms: null, steam_id: author, handle: 'synthetic',
    channel: 'unknown', is_dead: null, text: 'synthetic message',
  }, {
    chat_id: 'd'.repeat(64), source_ordinal: 2, demo_tick: 13, demo_time_ms: 195,
    round_number: null, round_time_ms: null, steam_id: other, handle: 'synthetic',
    channel: 'team', is_dead: null, text: 'another message',
  }],
});

// Test fixtures stand in for an independently authenticated dispatcher receipt.
// Production callers must never manufacture trust pins from an arbitrary file.
function fixturePins(input) {
  return {expectedSidecarSha256: hash(JSON.stringify(input)), expectedParserRevision: parser};
}

async function publishFixture(file, input, databaseUrl) {
  await writeFile(file, JSON.stringify(input));
  return publishChat({sidecarPath: file, databaseUrl, ...fixturePins(input)});
}

test('validates sender, ordering, binding and minimized fields', () => {
  assert.equal(prepareChat(fixture(), manifest).rows.length, 2);
  for (const change of [
    input => input.entries[0].steam_id = null,
    input => input.entries[0].steam_id = '0',
    input => input.entries[0].text = 'bad\u0000text',
    input => input.entries[0].extra = 'private',
    input => input.entries[1].source_ordinal = 1,
    input => input.demo_sha256 = 'b'.repeat(64),
  ]) {
    const bad = fixture();
    change(bad);
    assert.throws(() => prepareChat(bad, manifest));
  }
});

test('unknown audience and dead state remain unknown without changing sender grouping', () => {
  const input = fixture();
  for (const channel of ['unknown', 'global', 'team']) {
    input.entries[0].channel = channel;
    const row = prepareChat(input, manifest).rows[0];
    assert.equal(row.channel, channel);
    assert.equal(row.is_dead, null);
    assert.equal(row.steam_id, author);
  }
  input.entries[0].channel = 'inferred-global';
  assert.throws(() => prepareChat(input, manifest));
  input.entries[0].channel = null;
  assert.throws(() => prepareChat(input, manifest));
});

test('requires independent exact-byte and parser pins', () => {
  const input = fixture();
  const raw = Buffer.from(JSON.stringify(input));
  const pins = fixturePins(input);
  assert.deepEqual(verifyChatProvenance(raw, pins), input);
  assert.throws(() => verifyChatProvenance(raw));
  assert.throws(() => verifyChatProvenance(raw, {...pins, expectedSidecarSha256: '0'.repeat(64)}));
  assert.throws(() => verifyChatProvenance(raw, {...pins, expectedParserRevision: '0'.repeat(64)}));
  assert.throws(() => verifyChatProvenance(Buffer.concat([raw, Buffer.from('\n')]), pins));
});

test('unverified sidecars fail before a database connection', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'chat-trust-'));
  const file = path.join(root, 'chat.json');
  try {
    const input = fixture();
    await writeFile(file, JSON.stringify(input));
    const options = {sidecarPath: file, databaseUrl: 'not-a-database'};
    await assert.rejects(publishChat(options), /invalid or mismatched chat sidecar/);
    await assert.rejects(publishChat({
      ...options, ...fixturePins(input), expectedParserRevision: '0'.repeat(64),
    }), /invalid or mismatched chat sidecar/);
  } finally {
    await rm(root, {recursive: true, force: true});
  }
});

test('historical bindings, opt-outs, unknown channels, withdrawals and reader grants', {
  skip: !process.env.CHAT_PUBLISH_TEST_DATABASE_URL,
}, async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'chat-test-'));
  const file = path.join(root, 'chat.json');
  const configPath = path.join(root, 'exclusions.json');
  const url = process.env.CHAT_PUBLISH_TEST_DATABASE_URL;
  const db = new pg.Client({connectionString: url});
  await db.connect();
  try {
    const sid = (await db.query(`
      INSERT INTO catalog.snapshots(expires_at) VALUES(NULL) RETURNING snapshot_id`
    )).rows[0].snapshot_id;
    const rev = (await db.query(`
      INSERT INTO catalog.revisions(demo_id,digest,valid_from,manifest)
      VALUES($1,$2,$3,$4) RETURNING revision_id`,
    [demo, 'e'.repeat(64), sid, manifest])).rows[0].revision_id;
    const input = fixture();
    const first = await publishFixture(file, input, url);
    assert.equal(first.entries, 2);
    assert.equal((await publishFixture(file, input, url)).unchanged, true);
    const rows = async snapshot => (await db.query(`
      SELECT * FROM serve.player_chat WHERE snapshot_id=$1 AND demo_id=$2
      ORDER BY source_ordinal`, [snapshot, demo])).rows;
    assert.equal((await rows(first.snapshot_id))[0].channel, 'unknown');
    assert.equal((await rows(first.snapshot_id))[0].is_dead, null);

    input.entries[0].text = 'changed synthetic';
    await assert.rejects(publishFixture(file, input, url));
    input.generation = 2;
    input.completeness = 'truncated'; input.last_certain_tick = 38762;
    const second = await publishFixture(file, input, url);
    assert.deepEqual((await db.query('SELECT completeness,last_certain_tick FROM catalog.player_chat_revisions ORDER BY generation')).rows,
      [{completeness:'complete',last_certain_tick:null},{completeness:'truncated',last_certain_tick:'38762'}]);
    await assert.rejects(db.query("UPDATE catalog.player_chat_revisions SET last_certain_tick=NULL WHERE generation=2"), {code:'23514'});
    assert.equal((await rows(first.snapshot_id))[0].text, 'synthetic message');
    assert.equal((await rows(second.snapshot_id))[0].text, 'changed synthetic');
    const stale = {...input, generation: 1};
    await assert.rejects(publishFixture(file, stale, url));

    const policyBefore = (await db.query('SELECT epoch FROM serve.policy')).rows[0].epoch;
    await writeFile(configPath, JSON.stringify({schema_version: 1, steam_ids: [author]}));
    await syncExclusions({configPath, databaseUrl: url});
    const policyAfter = (await db.query('SELECT epoch FROM serve.policy')).rows[0].epoch;
    assert.ok(BigInt(policyAfter) > BigInt(policyBefore));
    // Equal handles cannot regroup an opted-out author into the allowed sender.
    assert.deepEqual((await rows(first.snapshot_id)).map(row => row.steam_id), [other]);
    assert.deepEqual((await rows(second.snapshot_id)).map(row => row.steam_id), [other]);
    await writeFile(configPath, JSON.stringify({schema_version: 1, steam_ids: []}));
    await syncExclusions({configPath, databaseUrl: url});
    assert.equal((await rows(first.snapshot_id)).length, 2);

    const speechSid = (await db.query(`
      INSERT INTO catalog.snapshots(expires_at) VALUES(NULL) RETURNING snapshot_id`
    )).rows[0].snapshot_id;
    await db.query('UPDATE catalog.revisions SET valid_to=$1 WHERE revision_id=$2', [speechSid, rev]);
    await db.query(`
      INSERT INTO catalog.revisions(demo_id,digest,valid_from,manifest) VALUES($1,$2,$3,$4)`,
    [demo, 'f'.repeat(64), speechSid, manifest]);
    assert.equal((await rows(speechSid)).length, 0);
    const rebound = await publishFixture(file, input, url);
    assert.equal((await rows(rebound.snapshot_id)).length, 2);

    await db.query(`
      INSERT INTO catalog.clips
        (revision_id,clip_id,withdrawn,audio_path,duration_ms,audio_bytes,audio_sha256,source)
      VALUES($1,'synthetic-withdrawal',true,'synthetic',1,1,'synthetic','{}')`, [rev]);
    assert.equal((await rows(first.snapshot_id)).length, 0);
    assert.equal((await rows(rebound.snapshot_id)).length, 0);
    assert.equal((await db.query('SELECT * FROM serve.player_event_source_finality WHERE demo_id=$1',[demo])).rowCount, 0);
    await db.query("UPDATE catalog.clips SET withdrawn=false WHERE clip_id='synthetic-withdrawal'");
    await db.query("INSERT INTO catalog.withdrawals(clip_id) VALUES('synthetic-withdrawal')");
    assert.equal((await rows(rebound.snapshot_id)).length, 0);

    await db.query('CREATE ROLE tf2_chat_reader_synthetic');
    await db.query('GRANT USAGE ON SCHEMA serve TO tf2_chat_reader_synthetic');
    await db.query('GRANT SELECT ON serve.player_chat,serve.player_event_source_finality TO tf2_chat_reader_synthetic');
    await db.query('SET ROLE tf2_chat_reader_synthetic');
    assert.equal((await db.query('SELECT * FROM serve.player_event_source_finality WHERE demo_id=$1',[demo])).rowCount,0,'withdrawal suppresses all retained snapshots for restricted reader');
    await assert.rejects(db.query('SELECT * FROM catalog.player_chat_entries'));
    await assert.rejects(db.query('DELETE FROM serve.player_chat'));
    await db.query('RESET ROLE');
    await db.query('DROP OWNED BY tf2_chat_reader_synthetic');
    await db.query('DROP ROLE tf2_chat_reader_synthetic');
  } finally {
    await db.end();
    await rm(root, {recursive: true, force: true});
  }
});

test('an indexed manifest with no spoken lines can publish chat', {
  skip: !process.env.CHAT_PUBLISH_TEST_DATABASE_URL,
}, async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'chat-only-test-'));
  const url = process.env.CHAT_PUBLISH_TEST_DATABASE_URL;
  const db = new pg.Client({connectionString: url});
  await db.connect();
  try {
    const chatDemo = 'b'.repeat(64);
    const manifestPath = path.join(root, 'manifest.json');
    const asrPath = path.join(root, 'asr.jsonl');
    await writeFile(manifestPath, JSON.stringify({
      ...manifest, source: {...manifest.source, sha256: chatDemo},
    }));
    await writeFile(asrPath, '');
    const indexed = await publish({manifestPath, asrPath, mediaRoot: path.join(root, 'media'), databaseUrl: url});
    assert.equal(indexed.clips, 0);
    const input = fixture();
    input.demo_sha256 = chatDemo;
    const result = await publishFixture(path.join(root, 'chat.json'), input, url);
    assert.equal(result.entries, 2);
    const visible = await db.query(`
      SELECT steam_id,channel FROM serve.player_chat
      WHERE snapshot_id=$1 AND demo_id=$2 ORDER BY source_ordinal`, [result.snapshot_id, chatDemo]);
    assert.deepEqual(visible.rows, [{steam_id: author, channel: 'unknown'}, {steam_id: other, channel: 'team'}]);
    assert.equal((await db.query(`
      SELECT 1 FROM catalog.clips c JOIN catalog.revisions r USING(revision_id)
      WHERE r.demo_id=$1`, [chatDemo])).rowCount, 0);
  } finally {
    await db.end();
    await rm(root, {recursive: true, force: true});
  }
});

test('requires explicit packet finality, including for empty chat', () => {
  const input = fixture();
  input.entries = [];
  assert.equal(prepareChat(input, manifest).completeness, 'complete');
  input.completeness = 'truncated'; input.last_certain_tick = 38762;
  assert.equal(prepareChat(input, manifest).lastCertainTick, 38762);
  for (const value of [null, -1, 4294967296, 1.5, '1']) {
    input.last_certain_tick = value;
    assert.throws(() => prepareChat(input, manifest));
  }
  input.completeness = 'complete'; input.last_certain_tick = 1;
  assert.throws(() => prepareChat(input, manifest));
  delete input.last_certain_tick;
  assert.throws(() => prepareChat(input, manifest));
});

test('an hlstats_log sidecar uses the same shape: log ordinals with gaps, unknown scope', () => {
  // Server-log rows carry their rank among the demo's logged rows (dropped rows
  // keep their slot, so ordinals skip), channel unknown and no dead state.
  const sidecar = {...fixture(), parser_revision: 'e'.repeat(64), entries: [
    {...fixture().entries[0], source_ordinal: 2, channel: 'unknown', is_dead: null,
     round_number: null, round_time_ms: null, chat_id: hash(`${demo}:chat:hlstats_log:2`)},
    {...fixture().entries[1], source_ordinal: 7, channel: 'unknown', is_dead: null,
     round_number: null, round_time_ms: null, chat_id: hash(`${demo}:chat:hlstats_log:7`)},
  ]};
  const prepared = prepareChat(sidecar, manifest);
  assert.deepEqual(prepared.rows.map(row => [row.source_ordinal, row.channel, row.is_dead]),
    [[2, 'unknown', null], [7, 'unknown', null]]);
});
