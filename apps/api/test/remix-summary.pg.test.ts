import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { Pool } from 'pg';
import { PgRemixCatalog } from '../src/remix-catalog.js';
import { REMIX_ELIGIBLE_SQL } from '../src/remix-tokenize.js';
const url = process.env.REMIX_SUMMARY_TEST_DATABASE_URL;
test('remix summary stays exact through word mutations, history, live privacy and restoration', {skip: !url, timeout: 60000}, async () => {
  const owner = new Pool({connectionString:url,max:2,options:'-c statement_timeout=5000'});
  let reader: Pool | undefined;
  try {
    assert.equal((await owner.query('SELECT current_database() AS db')).rows[0].db,'remix_summary','Dedicated disposable synthetic database required');
    await owner.query('CREATE ROLE remix_summary_writer NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE; GRANT CREATE ON DATABASE remix_summary TO remix_summary_writer');
    const install=async(sql:string)=>{
      const client=await owner.connect();
      try {
        await client.query('SET ROLE remix_summary_writer');
        await client.query(sql);
      } finally {await client.query('RESET ROLE');client.release();}
    };
    const directory=new URL('../../../db/',import.meta.url);
    for(const name of ['001_catalog.sql','002_timeline.sql','003_pcm_clock.sql','004_withdrawal_word_clocks.sql','005_exclusions.sql','006_withdrawal_filter.sql']) {
      // Resolve the actual pinned migration basename by prefix where necessary.
      const { readdir }=await import('node:fs/promises');
      const file=(await readdir(directory)).find(f=>f.startsWith(name.slice(0,4)))!;
      await install(await readFile(new URL(file,directory),'utf8'));
    }
    const snapshot: string[]=[];
    for(let n=0;n<3;n++) snapshot.push(String((await owner.query('INSERT INTO catalog.snapshots(expires_at) VALUES(NULL) RETURNING snapshot_id')).rows[0].snapshot_id));
    const revisions: string[]=[];
    for(const [demo,from,to,digest] of [['first',snapshot[0],snapshot[1],'old'],['first',snapshot[1],null,'new'],['second',snapshot[0],null,'other']])
      revisions.push(String((await owner.query("INSERT INTO catalog.revisions(demo_id,valid_from,valid_to,digest,manifest) VALUES($1,$2,$3,$4,'{}') RETURNING revision_id",[demo,from,to,digest])).rows[0].revision_id));
    for(const [revision,id,steam,status] of [[revisions[0],'old','76561198000000000','corroborated'],[revisions[1],'shared','76561198000000000','corroborated'],[revisions[2],'shared','76561198000000001','corroborated'],[revisions[2],'unknown',null,'unresolved'],[revisions[2],'malformed','123','corroborated']]) {
      await owner.query("INSERT INTO catalog.clips(revision_id,clip_id,speaker_name,steam_id,identity_state,audio_path,duration_ms,audio_bytes,audio_sha256,source) VALUES($1,$2,'Synthetic',$3,$4,'synthetic.wav',1000,16044,repeat('a',64),'{}')",[revision,id,steam,status]);
      await owner.query("INSERT INTO catalog.words(revision_id,clip_id,word_index,text,source,start_sample,end_sample,sample_rate,frame_count,alignment_status) VALUES($1,$2,0,'Synthetic','{}',0,100,8000,8000,'aligned'),($1,$2,1,'Invalid','{}',0,0,8000,8000,'aligned')",[revision,id]);
    }
    const migration=await readFile(new URL('010_remix_eligibility.sql',directory),'utf8');
    await install(migration);
    assert.equal((await owner.query("SELECT count(*)::int AS n FROM pg_tables WHERE schemaname='catalog' AND tablename IN ('remix_clip_eligibility','remix_clip_references') AND tableowner='remix_summary_writer'")).rows[0].n,2);
    const writer=await owner.connect();
    try {
      await writer.query('BEGIN; SET LOCAL ROLE remix_summary_writer');
      await writer.query("INSERT INTO catalog.words(revision_id,clip_id,word_index,text,source,start_sample,end_sample,sample_rate,frame_count,alignment_status) VALUES($1,'old',999,'Synthetic','{}',0,100,8000,8000,'aligned')",[revisions[0]]);
      assert.equal((await writer.query("SELECT eligible_words::int AS n FROM catalog.remix_clip_eligibility WHERE revision_id=$1 AND clip_id='old'",[revisions[0]])).rows[0].n,2);
      await writer.query("UPDATE catalog.clips SET speaker_name='Synthetic writer update' WHERE revision_id=$1 AND clip_id='old'",[revisions[0]]);
      await writer.query("DELETE FROM catalog.words WHERE revision_id=$1 AND clip_id='old' AND word_index=999",[revisions[0]]);
    } finally {await writer.query('ROLLBACK');writer.release();}
    await owner.query("CREATE ROLE remix_summary_reader LOGIN PASSWORD 'synthetic-only'; GRANT USAGE ON SCHEMA serve TO remix_summary_reader; GRANT SELECT ON ALL TABLES IN SCHEMA serve TO remix_summary_reader;");
    const readUrl=new URL(url!);readUrl.username='remix_summary_reader';readUrl.password='synthetic-only';
    // Keep production's JIT default: the picker must suppress compilation only
    // inside its own transaction, without changing this pooled connection.
    reader=new Pool({connectionString:readUrl.toString(),max:2,options:'-c default_transaction_read_only=on -c statement_timeout=5000 -c search_path=pg_catalog -c jit=on'});
    await owner.query(`INSERT INTO catalog.clips(revision_id,clip_id,speaker_name,steam_id,identity_state,audio_path,duration_ms,audio_bytes,audio_sha256,source)
      SELECT revision_id,'no-words','ZZZ unaligned alias',steam_id,identity_state,audio_path,duration_ms,audio_bytes,audio_sha256,source
      FROM catalog.clips WHERE clip_id='old'`);
    const parity=async(cloudParity=false, queries=[''])=> {
      const expected=(await reader!.query(`SELECT DISTINCT snapshot_id,clip_id FROM serve.words w WHERE ${REMIX_ELIGIBLE_SQL} ORDER BY snapshot_id,clip_id`)).rows;
      const actual=(await reader!.query('SELECT DISTINCT snapshot_id,clip_id FROM serve.remix_eligible_clips ORDER BY snapshot_id,clip_id')).rows;
      assert.deepEqual(actual,expected);
      for (const id of snapshot) {
        const baseline=(await reader!.query(`SELECT c.steam_id AS steamid,max(c.speaker_name) AS name,count(DISTINCT c.clip_id)::integer AS clip_count FROM serve.clips c WHERE c.snapshot_id=$1 AND c.steam_id ~ '^[0-9]{17}$' AND EXISTS(SELECT FROM serve.words w WHERE w.snapshot_id=c.snapshot_id AND w.clip_id=c.clip_id AND ${REMIX_ELIGIBLE_SQL}) GROUP BY c.steam_id ORDER BY lower(max(c.speaker_name)) NULLS LAST,c.steam_id LIMIT 1000`,[id])).rows;
        assert.deepEqual(await new PgRemixCatalog(reader!).speakers(id,'',1000),baseline);
        // Cloud counts every visible clip, including unaligned clips. Keep
        // the original count-distinct oracle across retained snapshots and
        // representative privacy states below; word mutations retain the Remix oracle.
        for (const q of cloudParity ? queries : []) {
          const pattern = `%${q.replace(/[\\%_]/g, '\\$&')}%`;
          const cloud = (await reader!.query(`SELECT c.steam_id AS steamid,max(c.speaker_name) AS name,count(DISTINCT c.clip_id)::integer AS clip_count FROM serve.clips c WHERE c.snapshot_id=$1 AND c.steam_id ~ '^[0-9]{17}$' AND (c.steam_id=$2 OR coalesce(c.speaker_name,'') ILIKE $3 ESCAPE '\\') GROUP BY c.steam_id ORDER BY lower(max(c.speaker_name)) NULLS LAST,c.steam_id LIMIT $4`, [id,q,pattern,1000])).rows;
          assert.deepEqual(await new PgRemixCatalog(reader!).speakers(id,q,1000,'cloud'),cloud);
          assert.deepEqual(await new PgRemixCatalog(reader!).speakers(id,q,1,'cloud'),cloud.slice(0,1));
        }
        // Compare with the original eligibility semijoin, including the cases
        // in which expiry, withdrawal or an exclusion leaves no eligible alias.
        const speaker = '76561198000000000';
        assert.equal(await new PgRemixCatalog(reader!).speakerHandle(id,speaker),
          baseline.find(row=>row.steamid===speaker)?.name ?? null);
      }
      const counts=(await owner.query(`SELECT revision_id,clip_id,count(*)::text AS n FROM catalog.words w WHERE ${REMIX_ELIGIBLE_SQL} GROUP BY revision_id,clip_id ORDER BY revision_id,clip_id`)).rows;
      const summary=(await owner.query('SELECT revision_id,clip_id,eligible_words::text AS n FROM catalog.remix_clip_eligibility WHERE eligible_words>0 ORDER BY revision_id,clip_id')).rows;
      assert.deepEqual(summary,counts);
      assert.equal((await owner.query(`SELECT count(*)::int AS n FROM ((SELECT revision_id,clip_id,steam_id,speaker_name,identity_state FROM catalog.clips EXCEPT ALL SELECT revision_id,clip_id,steam_id,speaker_name,identity_state FROM catalog.remix_clip_eligibility) UNION ALL (SELECT revision_id,clip_id,steam_id,speaker_name,identity_state FROM catalog.remix_clip_eligibility EXCEPT ALL SELECT revision_id,clip_id,steam_id,speaker_name,identity_state FROM catalog.clips)) differences`)).rows[0].n,0);

    };
    await parity(true, ['', 'Synthetic', '76561198000000000', '%_\\', 'missing']);
    // The same legacy clip ID can recur for one speaker with a different
    // alias. Deduplicate the ID after filtering while retaining max(alias).
    await owner.query("UPDATE catalog.clips SET steam_id='76561198000000000',speaker_name='Synthetic %_\\ alias' WHERE revision_id=$1 AND clip_id='shared'",[revisions[2]]);
    await parity(true);
    await owner.query("UPDATE catalog.clips SET steam_id='76561198000000001',speaker_name=NULL WHERE revision_id=$1 AND clip_id='shared'",[revisions[2]]);
    await parity(true);
    await owner.query("UPDATE catalog.clips SET steam_id='76561198000000001',speaker_name='Synthetic' WHERE revision_id=$1 AND clip_id='shared'",[revisions[2]]);
    await parity(true);
    assert.equal((await reader.query('SELECT unambiguous FROM serve.remix_summary_status')).rows[0].unambiguous,false);
    // Legacy duplicate IDs use the original semijoin. Renaming the second copy
    // makes summary sums exact; subsequent parity calls exercise the fast path.
    const rename=await owner.connect();
    try {
      await rename.query('BEGIN');
      await rename.query("INSERT INTO catalog.clips(revision_id,clip_id,speaker_name,steam_id,identity_state,audio_path,duration_ms,audio_bytes,audio_sha256,source) SELECT revision_id,'shared-other',speaker_name,steam_id,identity_state,audio_path,duration_ms,audio_bytes,audio_sha256,source FROM catalog.clips WHERE revision_id=$1 AND clip_id='shared'",[revisions[2]]);
      await rename.query("UPDATE catalog.words SET clip_id='shared-other' WHERE revision_id=$1 AND clip_id='shared'",[revisions[2]]);
      await rename.query("DELETE FROM catalog.clips WHERE revision_id=$1 AND clip_id='shared'",[revisions[2]]);
      await rename.query('COMMIT');
    } finally {rename.release();}
    assert.equal((await reader.query('SELECT unambiguous FROM serve.remix_summary_status')).rows[0].unambiguous,true);
    await parity(true);
    const beforeRace=await new PgRemixCatalog(reader).speakers(snapshot[1],'',12);
    let published=false;
    const racingPool={connect: async()=> {
      const connection=await reader!.connect();
      return {
        query: async(text:string,values?:unknown[])=> {
          const result=await connection.query(text,values);
          if(!published && text==='SELECT unambiguous FROM serve.remix_summary_status') {
            published=true;
            const publication=await owner.connect();
            try {
              await publication.query('BEGIN');
              await publication.query("INSERT INTO catalog.clips(revision_id,clip_id,speaker_name,steam_id,identity_state,audio_path,duration_ms,audio_bytes,audio_sha256,source) SELECT revision_id,'shared',speaker_name,steam_id,identity_state,audio_path,duration_ms,audio_bytes,audio_sha256,source FROM catalog.clips WHERE revision_id=$1 AND clip_id='shared-other'",[revisions[2]]);
              await publication.query("INSERT INTO catalog.words(revision_id,clip_id,word_index,text,source,start_sample,end_sample,sample_rate,frame_count,alignment_status) VALUES($1,'shared',0,'Concurrent','{}',0,100,8000,8000,'aligned')",[revisions[2]]);
              await publication.query("UPDATE catalog.words SET alignment_status='unalignable' WHERE revision_id=$1 AND clip_id='shared'",[revisions[1]]);
              await publication.query('COMMIT');
            } finally {publication.release();}
          }
          return result;
        },
        release:(discard:boolean)=>connection.release(discard),
      };
    }};
    assert.deepEqual(await new PgRemixCatalog(racingPool as never).speakers(snapshot[1],'',12),beforeRace);
    assert(published);
    assert.equal((await reader.query('SELECT unambiguous FROM serve.remix_summary_status')).rows[0].unambiguous,false);
    await parity();
    await owner.query("DELETE FROM catalog.words WHERE revision_id=$1 AND clip_id='shared'",[revisions[2]]);
    await owner.query("DELETE FROM catalog.clips WHERE revision_id=$1 AND clip_id='shared'",[revisions[2]]);
    await owner.query("UPDATE catalog.words SET alignment_status='aligned' WHERE revision_id=$1 AND clip_id='shared' AND word_index=0",[revisions[1]]);
    await parity();
    const concurrent=await Promise.all(Array.from({length:4},()=>new PgRemixCatalog(reader!).speakers(snapshot[1],'',12)));
    assert(concurrent.every(rows=>JSON.stringify(rows)===JSON.stringify(concurrent[0])));
    assert((await reader.query('SHOW enable_nestloop')).rows[0].enable_nestloop==='on');
    assert.equal((await reader.query('SHOW jit')).rows[0].jit,'on');
    await owner.query('REVOKE SELECT ON serve.remix_speaker_counts FROM remix_summary_reader');
    assert.equal((await new PgRemixCatalog(reader).speakers(snapshot[1],'',12)).length,2);
    await owner.query('GRANT SELECT ON serve.remix_speaker_counts TO remix_summary_reader');
    const guardedCloud = await new PgRemixCatalog(reader).speakers(snapshot[1], '', 12, 'cloud');
    await owner.query('REVOKE SELECT ON serve.remix_summary_status FROM remix_summary_reader');
    assert.deepEqual(await new PgRemixCatalog(reader).speakers(snapshot[1], '', 12, 'cloud'), guardedCloud);
    await owner.query('GRANT SELECT ON serve.remix_summary_status TO remix_summary_reader');
    await assert.rejects(reader.query('SELECT * FROM catalog.remix_clip_eligibility'),{code:'42501'});
    await assert.rejects(reader.query('UPDATE serve.remix_eligible_clips SET clip_id=clip_id'),e=>(e as {code:string}).code==='25006'||(e as {code:string}).code==='42501'||(e as {code:string}).code==='55000');
    await owner.query("UPDATE catalog.words SET alignment_status='unalignable' WHERE clip_id='shared'; UPDATE catalog.words SET end_sample=100 WHERE word_index=1");await parity();
    await owner.query('UPDATE catalog.words SET start_sample=NULL WHERE word_index=1');await parity();
    await owner.query("DELETE FROM catalog.words WHERE clip_id='unknown'");await parity();
    await owner.query("INSERT INTO catalog.words(revision_id,clip_id,word_index,text,source,start_sample,end_sample,sample_rate,frame_count,alignment_status) VALUES($1,'shared-other',10,'Move','{}',0,100,8000,8000,'aligned')",[revisions[2]]);
    await owner.query("UPDATE catalog.words SET clip_id='malformed' WHERE word_index=10");await parity();
    const mutation=await owner.connect();
    try {await mutation.query('BEGIN');await mutation.query("UPDATE catalog.words SET alignment_status='unalignable'");await mutation.query('ROLLBACK');}finally{mutation.release();}
    await parity();

    await Promise.all([2,3].map(n=>owner.query("INSERT INTO catalog.words(revision_id,clip_id,word_index,text,source,start_sample,end_sample,sample_rate,frame_count,alignment_status) VALUES($1,'shared',$2,'Concurrent','{}',0,100,8000,8000,'aligned')",[revisions[1],n])));await parity();
    await owner.query("INSERT INTO catalog.excluded_speakers(steam_id) VALUES('76561198000000000')");await parity(true);
    assert.equal((await reader.query("SELECT count(*)::int AS n FROM serve.remix_eligible_clips WHERE clip_id IN ('unknown','malformed','old')")).rows[0].n,0);
    await owner.query('DELETE FROM catalog.excluded_speakers');await parity(true);
    await owner.query("UPDATE catalog.clips SET speaker_name='Renamed',steam_id='76561198000000002',identity_state='unresolved' WHERE clip_id='shared-other'");await parity();
    await owner.query("INSERT INTO catalog.excluded_speakers(steam_id) VALUES('76561198000000000')");await parity(true);
    await owner.query('DELETE FROM catalog.excluded_speakers');

    await owner.query("INSERT INTO catalog.withdrawals(clip_id) VALUES('old')");await parity(true);
    assert.equal((await reader.query("SELECT count(*)::int AS n FROM serve.remix_eligible_clips WHERE demo_id='first'")).rows[0].n,0);
    await owner.query('DELETE FROM catalog.withdrawals');
    await owner.query("UPDATE catalog.clips SET withdrawn=true WHERE clip_id='old'");await parity();
    await owner.query("UPDATE catalog.clips SET withdrawn=false WHERE clip_id='old'");
    await owner.query("UPDATE catalog.snapshots SET expires_at='2000-01-01' WHERE snapshot_id=$1",[snapshot[0]]);await parity(true);
    await owner.query(migration);await parity(); // Reapply/backfill is idempotent.
    const transaction=await owner.connect();
    try {await transaction.query('BEGIN; TRUNCATE catalog.words');assert.equal((await transaction.query('SELECT count(*)::int AS n FROM catalog.remix_clip_eligibility WHERE eligible_words>0')).rows[0].n,0);await transaction.query('ROLLBACK');}finally{transaction.release();}
    await parity();
    await owner.query('TRUNCATE catalog.words');await parity(true);
  } finally {
    await reader?.end();
    await owner.query('DROP SCHEMA IF EXISTS serve CASCADE; DROP SCHEMA IF EXISTS catalog CASCADE; DROP ROLE IF EXISTS remix_summary_reader');
    await owner.end();
  }
});
