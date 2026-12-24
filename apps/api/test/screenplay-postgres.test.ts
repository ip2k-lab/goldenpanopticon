import { test } from 'node:test';
import assert from 'node:assert/strict';
import pg from 'pg';
import { spawn } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:net';
import { PgScreenplayCatalog } from '../src/screenplay-catalog.js';
import { socketBroker, writeAllowlist } from './media-fixture.js';
import { PgTranscriptCatalog } from '../src/transcript-catalog.js';
const url = process.env.SCREENPLAY_TEST_DATABASE_URL;
test(
  'PostgreSQL screenplay union, recent nulls, stable pagination and scoped cue selection',
  { skip: !url, timeout: 30000 },
  async () => {
    const pool = new pg.Pool({ connectionString: url, max: 1 });
    const scratch = await mkdtemp(
      join(new URL('.', import.meta.url).pathname, 'screenplay-scratch-'),
    );
    try {
      assert.equal(
        (await pool.query('SELECT current_database() AS db')).rows[0].db,
        'screenplay',
        'Use an isolated synthetic database named screenplay',
      );
      await pool.query('BEGIN');
      await pool.query(`CREATE SCHEMA serve;
 CREATE TABLE serve.policy(epoch bigint); INSERT INTO serve.policy VALUES(1);
 CREATE TABLE serve.snapshots(snapshot_id bigint,expires_at timestamptz); INSERT INTO serve.snapshots VALUES(12,NULL);
 CREATE TABLE serve.clips(snapshot_id bigint,clip_id text,steam_id text,speaker_name text,recorded_at timestamptz,round_time_ms bigint,transcript text,audio_path text,duration_ms bigint,audio_bytes bigint,audio_sha256 text,demo_id text,map text,round_number int,demo_time_ms bigint,identity_state text,quality text,source_ordinal int,demo_start_sample bigint,pcm_sample_rate int);
 CREATE TABLE serve.words(snapshot_id bigint,clip_id text,word_index int,text text,start_ms bigint,end_ms bigint,start_sample bigint,end_sample bigint,sample_rate int,frame_count bigint,alignment_status text,demo_time_ms bigint,recorded_at timestamptz,round_time_ms bigint);
 CREATE TABLE serve.gameplay_events(snapshot_id bigint,event_id text,demo_id text,source_ordinal int,kind text,demo_time_ms bigint,demo_tick bigint,time_basis text,round_number int,round_time_ms bigint,round_time_basis text,recorded_at timestamptz,recorded_at_basis text,map text,actor_steam_id text,actor_handle text,actor_identity_status text,target_steam_id text,target_handle text,target_identity_status text,team text,player_class text,actor_context_basis text,x float8,y float8,z float8,callout text,callout_basis text,actor_is_world boolean,location_basis text,location_xy_tick bigint,location_z_tick bigint,participants jsonb DEFAULT '[]',environment_value text,environment_basis text,environment_confidence float8,headshot boolean,objective_name text);
 INSERT INTO serve.clips(snapshot_id,clip_id,steam_id,speaker_name,recorded_at,transcript,demo_id,round_number,demo_time_ms,source_ordinal) VALUES
 (12,'cue','76561198000000001','Cue','2026-01-01','Ready?','demo',1,500,0),
 (12,'own','76561198000000000','Actor','2026-01-01','Go go','demo',1,1000,1),
 (12,'unknown','76561198000000000','Actor','2026-01-01','Unknown','demo',1,NULL,2),
 (12,'old','76561198000000001','Cue','2026-01-01','Old','demo',1,-40000,3);
 INSERT INTO serve.gameplay_events(snapshot_id,event_id,demo_id,source_ordinal,kind,demo_time_ms,demo_tick,recorded_at,actor_steam_id) VALUES(12,'event','demo',0,'player_spawn',750,50,'2026-01-01','76561198000000000');`);
      await pool.query('COMMIT');
      const audio = Buffer.alloc(16044);
      audio.write('RIFF');
      audio.writeUInt32LE(audio.length - 8, 4);
      audio.write('WAVEfmt ', 8);
      audio.writeUInt32LE(16, 16);
      audio.writeUInt16LE(1, 20);
      audio.writeUInt16LE(1, 22);
      audio.writeUInt32LE(8000, 24);
      audio.writeUInt32LE(16000, 28);
      audio.writeUInt16LE(2, 32);
      audio.writeUInt16LE(16, 34);
      audio.write('data', 36);
      audio.writeUInt32LE(16000, 40);
      for (let i = 44; i < audio.length; i += 2) audio.writeInt16LE(1000, i);
      const broker = await socketBroker(join(scratch, 'b.sock'), [audio]);
      await writeAllowlist(join(scratch, 'media.allow'), [audio]);
      await pool.query(
        "UPDATE serve.clips SET audio_path='cue.wav',audio_sha256=$1,audio_bytes=$2,duration_ms=1000,demo_start_sample=demo_time_ms*8,pcm_sample_rate=8000",
        [createHash('sha256').update(audio).digest('hex'), audio.length],
      );
      await pool.query(
        "INSERT INTO serve.words(snapshot_id,clip_id,word_index,text,start_sample,end_sample,sample_rate,frame_count,alignment_status,demo_time_ms) VALUES(12,'cue',0,'Ready?',0,800,8000,8000,'aligned',500)",
      );

      const c = new PgScreenplayCatalog(pool),
        t = new PgTranscriptCatalog(pool),
        scope = { steamId: '76561198000000000', sides: true };
      const entries = await c.entries('12', scope, undefined, false, 100);
      assert.deepEqual(
        entries.map((e) => e.key.id),
        ['cue', 'event', 'own', 'unknown'],
      );
      const firstEvent = entries.find((e) => e.type === 'event');
      if (firstEvent?.type === 'event') {
        assert.equal(firstEvent.event.target_status, null);
        assert.equal(firstEvent.event.object_type, null);
      }
      assert.equal(entries[0].type, 'voice');
      if (entries[0].type === 'voice') assert.equal(entries[0].role, 'cue');
      const after = await c.entries('12', scope, entries[1].key, false, 100);
      assert.deepEqual(
        after.map((e) => e.key.id),
        ['own', 'unknown'],
      );
      const before = await c.entries('12', scope, entries[2].key, true, 100);
      assert.deepEqual(
        before.map((e) => e.key.id),
        ['event', 'cue'],
      );
      const selected = await t.lines('12', scope, undefined, false, 2, ['cue', 'old']);
      assert.deepEqual(
        selected.map((l) => l.clip_id),
        ['cue'],
      );
      const own = await t.lines('12', { steamId: scope.steamId }, undefined, false, 2, ['cue']);
      assert.equal(own.length, 0);
      const recent = await c.entries('12', { steamId: scope.steamId }, undefined, false, 100, true);
      assert.deepEqual(
        recent.map((e) => e.key.id),
        ['own', 'unknown'],
      );
      const texts = await c.texts('12', { steamId: scope.steamId }, undefined, 100);
      assert.deepEqual(
        texts.map((r) => r.clip_id),
        ['own', 'unknown'],
      );
      assert.ok(!('transcript' in texts[0].key));
      await pool.query(
        'UPDATE serve.gameplay_events SET participants=\'[{"role":"assist","steam_id":"76561198000000002","identity_status":"corroborated","handle":"Synthetic"}]\'::jsonb',
      );
      assert.deepEqual(
        (await c.entries('12', { steamId: '76561198000000002' }, undefined, false, 100)).map(
          (e) => e.key.id,
        ),
        ['event'],
      );
      const socket = createServer();
      socket.listen(0, '127.0.0.1');
      await once(socket, 'listening');
      const port = (socket.address() as { port: number }).port;
      await new Promise<void>((resolve) => socket.close(() => resolve()));
      const child = spawn(process.execPath, ['--import', 'tsx', 'src/main.ts'], {
        cwd: new URL('..', import.meta.url),
        env: {
          ...process.env,
          SERVING_DATABASE_URL: url,
          SERVING_DATABASE_URL_FILE: '',
          TOKEN_SECRET: 'synthetic-postgres-test-secret-32-bytes',
          TOKEN_SECRET_FILE: '',
          PORT: String(port),
          HOST: '127.0.0.1',
          WEB_ROOT: '',
          MEDIA_BROKER_SOCKET: join(scratch, 'b.sock'),
          MEDIA_ALLOWLIST: join(scratch, 'media.allow'),
        },
        stdio: 'pipe',
      });
      let logs = '';
      child.stderr.on('data', (chunk) => {
        logs += chunk;
      });
      try {
        let response: Response | undefined;
        for (let i = 0; i < 50; i++) {
          try {
            response = await fetch(`http://127.0.0.1:${port}/api/screenplay?demoId=demo`);
            break;
          } catch {
            await new Promise((resolve) => setTimeout(resolve, 100));
          }
        }
        assert.ok(response, logs);
        assert.equal(response.status, 200, await response.clone().text());
        assert.equal(((await response.json()) as any).events_available, true);
        const sides = await fetch(
          `http://127.0.0.1:${port}/api/screenplay?steamId=76561198000000000`,
        );
        assert.equal(sides.status, 200);
        const sidePage = (await sides.json()) as any;
        const cue = sidePage.entries.find((e: any) => e.role === 'cue');
        assert.ok(cue);
        assert.equal(cue.line.words[0].playable, true);
        const clip = await fetch(`http://127.0.0.1:${port}${cue.line.audio_url}`, {
          headers: { Range: 'bytes=0-43' },
        });
        assert.equal(clip.status, 206, await clip.clone().text());
        assert.equal((await clip.arrayBuffer()).byteLength, 44);
        const selection = { token: sidePage.token, words: [{ clip_id: 'cue', word_index: 0 }] };
        const preview = await fetch(`http://127.0.0.1:${port}/api/transcript/selection`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(selection),
        });
        assert.equal(preview.status, 200, await preview.clone().text());
        const previewBytes = Buffer.from(await preview.arrayBuffer());
        assert.equal(previewBytes.length, 4844);
        assert.equal(previewBytes.readUInt32LE(40), 4800);
        const download = await fetch(`http://127.0.0.1:${port}/api/transcript/selection`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ ...selection, download: true }),
        });
        assert.equal(download.status, 200);
        assert.deepEqual(Buffer.from(await download.arrayBuffer()), previewBytes);
        await pool.query(
          'CREATE ROLE screenplay_reader; GRANT USAGE ON SCHEMA serve TO screenplay_reader; GRANT SELECT ON serve.clips,serve.words,serve.policy,serve.snapshots TO screenplay_reader; SET ROLE screenplay_reader',
        );
        try {
          assert.equal(await c.eventsAvailable(), false);
          assert.ok(
            (await c.entries('12', { demoId: 'demo' }, undefined, false, 100)).every(
              (e) => e.type === 'voice',
            ),
          );
        } finally {
          await pool.query(
            'RESET ROLE; DROP OWNED BY screenplay_reader; DROP ROLE screenplay_reader',
          );
        }
        await pool.query('DROP TABLE serve.gameplay_events');
        const legacy = await fetch(`http://127.0.0.1:${port}/api/screenplay?demoId=demo`);
        assert.equal(legacy.status, 200, await legacy.clone().text());
        const body = (await legacy.json()) as any;
        assert.equal(body.events_available, false);
        assert.ok(body.lines.length > 0);
        assert.deepEqual(body.events, []);
      } finally {
        if (child.exitCode === null && child.signalCode === null) {
          const exited = once(child, 'exit');
          child.kill('SIGTERM');
          await exited;
        }
        await broker.close();
      }
    } finally {
      await pool.query('ROLLBACK');
      await pool.end();
      await rm(scratch, { recursive: true, force: true });
    }
  },
);
