import { syntheticFixtureAuthority } from './synthetic-fixture-authority.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdir, readFile } from 'node:fs/promises';
import Fastify from 'fastify';
import { Pool } from 'pg';
import { PgCatalog } from '../src/catalog.js';
import { PgScreenplayCatalog } from '../src/screenplay-catalog.js';
import { PgTranscriptCatalog } from '../src/transcript-catalog.js';
import { registerScreenplayRoutes } from '../src/screenplay.js';
const url = process.env.RECENT_VOICE_TEST_DATABASE_URL;
test('recent profile default100 hydrates words, pages, and preserves source visibility gates', {skip: !url, timeout: 30000}, async () => {
  const pool = new Pool({connectionString:url,max:1,options:'-c statement_timeout=5000'});
  const app=Fastify();
  try {
    assert.equal((await pool.query('SELECT current_database() AS db')).rows[0].db,'recent_voice','Dedicated disposable synthetic database required');
    const directory=new URL('../../../db/',import.meta.url);
    for(const file of (await readdir(directory)).filter(f=>/^00[0-9]_.*\.sql$/.test(f)).sort())
      await pool.query(await readFile(new URL(file,directory),'utf8'));
    await pool.query('BEGIN');
    const snapshots=[];
    for(let i=0;i<2;i++) snapshots.push(String((await pool.query('INSERT INTO catalog.snapshots(expires_at) VALUES(NULL) RETURNING snapshot_id')).rows[0].snapshot_id));
    const [past,current]=snapshots, steam='76561198000000099';
    const revisions=[];
    for(const [demo,from,to,digest] of [['recent-synthetic',past,current,'old'],['recent-synthetic',current,null,'current'],['recent-other',current,null,'other']])
      revisions.push((await pool.query("INSERT INTO catalog.revisions(demo_id,valid_from,valid_to,digest,manifest) VALUES($1,$2,$3,$4,'{}') RETURNING revision_id",[demo,from,to,digest])).rows[0].revision_id);
    for(const [revision,count,prefix] of [[revisions[0],1,'old'],[revisions[1],101,'current'],[revisions[2],1,'other']] as const) {
      await pool.query(`INSERT INTO catalog.clips(revision_id,clip_id,steam_id,speaker_name,recorded_at,demo_time_ms,source_ordinal,identity_state,transcript,audio_path,duration_ms,audio_bytes,audio_sha256,source)
        SELECT $1,$2||'-'||n,$3,'Synthetic','2026-01-01'::timestamptz,n*1000,n,'corroborated','Synthetic word','synthetic.wav',1000,16044,repeat('a',64),'{}' FROM generate_series(1,$4::int) n`,[revision,prefix,steam,count]);
      await pool.query(`INSERT INTO catalog.words(revision_id,clip_id,word_index,text,source,start_sample,end_sample,sample_rate,frame_count,alignment_status)
        SELECT revision_id,clip_id,0,'Synthetic','{}',0,800,8000,8000,'aligned' FROM catalog.clips WHERE revision_id=$1`,[revision]);
    }
    await pool.query('CREATE ROLE recent_voice_reader; GRANT USAGE ON SCHEMA serve TO recent_voice_reader; GRANT SELECT ON ALL TABLES IN SCHEMA serve TO recent_voice_reader; SET LOCAL ROLE recent_voice_reader');
    const catalog=new PgScreenplayCatalog(pool), transcript=new PgTranscriptCatalog(pool, syntheticFixtureAuthority(pool));
    const cart = new PgCatalog(pool, syntheticFixtureAuthority(pool));
    const selected = await cart.retainedClip(current, {}, 'current-1');
    assert.equal(selected?.clip_id, 'current-1');
    assert.equal(selected?.audio_sha256, 'a'.repeat(64));
    assert.equal(await cart.retainedClip(past, {}, 'current-1'), undefined);
    assert.equal(await cart.retainedClip(current, {demoId: 'recent-other'}, 'current-1'), undefined);
    registerScreenplayRoutes(app,catalog,transcript,'synthetic-recent-voice-secret-at-least-thirty-two');
    const response=await app.inject(`/api/speakers/${steam}/voice`);
    assert.equal(response.statusCode,200,response.body);
    const first=response.json();
    assert.equal(first.lines.length,100);
    assert.ok(first.next);
    assert.ok(first.lines.every((l:any)=>l.words.length===1 && l.words[0].playable));
    const next=await app.inject(`/api/speakers/${steam}/voice?token=${encodeURIComponent(first.token)}&cursor=${encodeURIComponent(first.next)}`);
    assert.equal(next.statusCode,200,next.body);
    assert.equal(next.json().lines.length,2);
    assert.equal(new Set([...first.lines,...next.json().lines].map((l:any)=>l.clip_id)).size,102);
    const explicit=await app.inject(`/api/speakers/${steam}/voice?limit=100`);
    assert.equal(explicit.statusCode,200,explicit.body);
    assert.deepEqual(explicit.json().lines.map((l:any)=>l.clip_id),first.lines.map((l:any)=>l.clip_id));
    await pool.query('RESET ROLE');
    // A withdrawal in an older revision suppresses the entire demo in every retained snapshot.
    await pool.query("INSERT INTO catalog.withdrawals(clip_id) VALUES('old-1')");
    assert.equal(await cart.retainedClip(current, {}, 'current-1'), undefined);
    assert.equal((await catalog.entries(current,{steamId:steam},undefined,false,101,true)).length,1);
    assert.equal((await catalog.entries(past,{steamId:steam},undefined,false,101,true)).length,0);
    await pool.query("DELETE FROM catalog.withdrawals WHERE clip_id='old-1'; INSERT INTO catalog.excluded_speakers(steam_id) VALUES('76561198000000099')");
    assert.equal(await cart.retainedClip(current, {}, 'current-1'), undefined);
    assert.equal((await catalog.entries(current,{steamId:steam},undefined,false,101,true)).length,0);
    await pool.query("DELETE FROM catalog.excluded_speakers WHERE steam_id='76561198000000099'");
    await pool.query("UPDATE catalog.snapshots SET expires_at='2000-01-01' WHERE snapshot_id=$1",[current]);
    assert.equal(await cart.retainedClip(current, {}, 'current-1'), undefined);
    assert.equal((await catalog.entries(current,{steamId:steam},undefined,false,101,true)).length,0);
  } finally {
    await app.close();
    await pool.query('ROLLBACK');
    await pool.end();
  }
});
