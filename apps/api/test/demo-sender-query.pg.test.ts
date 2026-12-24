// The deployment's sender decides which demos are public with this query and
// deletes every public demo outside that set. demo-sender-publishable.sql is a
// byte copy of it, pinned by sha256.
//
// The rows live in a scratch database created for this test with the columns
// the query reads; a second check proves those columns exist with the same
// types in the migrated catalogue (TEST_DATABASE_URL), so the copy cannot
// drift from the real schema unnoticed. Synthetic ids only.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import pg from 'pg';

const url = process.env.TEST_DATABASE_URL;
const QUERY = readFileSync(new URL('./demo-sender-publishable.sql', import.meta.url), 'utf8');
const QUERY_SHA256 = '25fcd13c68b1dd5c89736f9c0a341a0270b80ea09aa03e75184ebe52ec33dcef';
const id = (name: string) => createHash('sha256').update('demo-sender-query:' + name).digest('hex');

// table -> column -> type, as the query reads them.
const COLUMNS: Record<string, Record<string, string>> = {
  snapshots: { snapshot_id: 'bigint', expires_at: 'timestamp with time zone' },
  revisions: { revision_id: 'bigint', demo_id: 'text', valid_from: 'bigint', valid_to: 'bigint' },
  gameplay_revisions: { demo_id: 'text', valid_from: 'bigint', valid_to: 'bigint' },
  player_event_revisions: { demo_id: 'text', valid_from: 'bigint', valid_to: 'bigint' },
  player_chat_revisions: { demo_id: 'text', valid_from: 'bigint', valid_to: 'bigint' },
  clips: { revision_id: 'bigint', clip_id: 'text', withdrawn: 'boolean' },
  withdrawals: { clip_id: 'text' },
};

test('the sender query text is the pinned copy', () => {
  assert.equal(createHash('sha256').update(QUERY).digest('hex'), QUERY_SHA256);
});

test('the columns the sender query reads exist with these types in the migrated catalogue', { skip: !url }, async () => {
  const client = new pg.Client({ connectionString: url });
  await client.connect();
  try {
    const rows = (await client.query(`SELECT table_name, column_name, data_type FROM information_schema.columns
      WHERE table_schema='catalog' AND table_name = ANY($1)`, [Object.keys(COLUMNS)])).rows as { table_name: string; column_name: string; data_type: string }[];
    for (const [table, columns] of Object.entries(COLUMNS))
      for (const [column, type] of Object.entries(columns))
        assert.equal(rows.find((row) => row.table_name === table && row.column_name === column)?.data_type, type, `catalog.${table}.${column}`);
    const nullable = (await client.query(`SELECT is_nullable FROM information_schema.columns
      WHERE table_schema='catalog' AND table_name='snapshots' AND column_name='expires_at'`)).rows[0];
    assert.equal(nullable?.is_nullable, 'YES', 'the query treats a NULL expires_at as never expiring');
  } finally { await client.end(); }
});

test('publishable demos on PostgreSQL: current streams at the latest unexpired snapshot, minus withdrawn and blocked, exclusions ignored', { skip: !url }, async () => {
  const database = 'demo_sender_query_' + randomBytes(6).toString('hex');
  const admin = new pg.Client({ connectionString: url });
  await admin.connect();
  await admin.query(`CREATE DATABASE ${database}`);
  const scratch = new URL(url!);
  scratch.pathname = '/' + database;
  const client = new pg.Client({ connectionString: scratch.toString() });
  try {
    await client.connect();
    await client.query(`CREATE SCHEMA catalog;
      CREATE TABLE catalog.snapshots (snapshot_id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY, expires_at timestamptz);
      CREATE TABLE catalog.revisions (revision_id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY, demo_id text NOT NULL, valid_from bigint NOT NULL, valid_to bigint);
      CREATE TABLE catalog.gameplay_revisions (demo_id text NOT NULL, valid_from bigint NOT NULL, valid_to bigint);
      CREATE TABLE catalog.player_event_revisions (demo_id text NOT NULL, valid_from bigint NOT NULL, valid_to bigint);
      CREATE TABLE catalog.player_chat_revisions (demo_id text NOT NULL, valid_from bigint NOT NULL, valid_to bigint);
      CREATE TABLE catalog.clips (revision_id bigint NOT NULL, clip_id text NOT NULL, steam_id text, withdrawn boolean NOT NULL DEFAULT false);
      CREATE TABLE catalog.withdrawals (clip_id text PRIMARY KEY);
      CREATE TABLE catalog.excluded_speakers (steam_id text PRIMARY KEY);`);
    const run = async () => (await client.query(QUERY)).rows[0].coalesce as string[];
    // No snapshot at all: nothing is publishable (the sender then refuses to sweep).
    assert.deepEqual(await run(), []);
    const old = (await client.query(`INSERT INTO catalog.snapshots(expires_at) VALUES (now()+interval '1 day') RETURNING snapshot_id`)).rows[0].snapshot_id;
    const s = (await client.query(`INSERT INTO catalog.snapshots(expires_at) VALUES (NULL) RETURNING snapshot_id`)).rows[0].snapshot_id;
    const revision = async (demo: string, from: string, to: string | null) =>
      (await client.query('INSERT INTO catalog.revisions(demo_id,valid_from,valid_to) VALUES ($1,$2,$3) RETURNING revision_id', [demo, from, to])).rows[0].revision_id;
    const clip = (rev: string, clipId: string, withdrawn = false, steam: string | null = null) =>
      client.query('INSERT INTO catalog.clips(revision_id,clip_id,withdrawn,steam_id) VALUES ($1,$2,$3,$4)', [rev, clipId, withdrawn, steam]);
    const current = id('current'), excluded = id('excluded'), withdrawnClip = id('withdrawn-clip'), withdrawal = id('withdrawal'),
      oldWithdrawn = id('old-revision-withdrawn'), superseded = id('superseded'), gameplay = id('gameplay-only'),
      events = id('events-only'), chat = id('chat-only'), future = id('future');
    await clip(await revision(current, s, null), 'clip-current');
    await clip(await revision(excluded, s, null), 'clip-excluded', false, 'synthetic-steam-1');
    await client.query(`INSERT INTO catalog.excluded_speakers VALUES ('synthetic-steam-1')`);
    await clip(await revision(withdrawnClip, s, null), 'clip-withdrawn', true);
    await clip(await revision(withdrawal, s, null), 'clip-withdrawal');
    await client.query(`INSERT INTO catalog.withdrawals VALUES ('clip-withdrawal')`);
    // A withdrawal on any revision of a demo blocks it, as policy()'s blocked_demo_ids does.
    await clip(await revision(oldWithdrawn, old, s), 'clip-old', true);
    await clip(await revision(oldWithdrawn, s, null), 'clip-new');
    await revision(superseded, old, s);
    await client.query('INSERT INTO catalog.gameplay_revisions VALUES ($1,$2,NULL)', [gameplay, s]);
    await client.query('INSERT INTO catalog.player_event_revisions VALUES ($1,$2,NULL)', [events, s]);
    await client.query('INSERT INTO catalog.player_chat_revisions VALUES ($1,$2,NULL),($3,$4,NULL)', [chat, s, future, String(Number(s) + 1)]);
    await revision('NOT-A-SHA256', s, null);
    assert.deepEqual(await run(), [current, excluded, gameplay, events, chat].sort(),
      'excluded participants never block; withdrawn, blocked, superseded, future and malformed ids are out');
    // The latest snapshot expired: nothing is publishable, never an older snapshot's set.
    await client.query(`UPDATE catalog.snapshots SET expires_at=now()-interval '1 second' WHERE snapshot_id=$1`, [s]);
    assert.deepEqual(await run(), []);
  } finally {
    await client.end().catch(() => {});
    await admin.query(`DROP DATABASE IF EXISTS ${database} WITH (FORCE)`);
    await admin.end();
  }
});
