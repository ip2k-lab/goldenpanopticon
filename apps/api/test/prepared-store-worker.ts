/** Child process used only by the disposable database test. */
import pg from 'pg';
import Fastify from 'fastify';
import {PgScreenplayCatalog} from '../src/screenplay-catalog.js';
import {PgTranscriptCatalog} from '../src/transcript-catalog.js';
import {registerScreenplayRoutes} from '../src/screenplay.js';
import {withPreparedAuthority} from '../src/prepared-screenplay-authority.js';
import {prepareDemo} from './prepared-screenplay-proxy.js';
import {PreparedScreenplayStore, preparedVersionKey, type PreparedVersion} from '../src/prepared-screenplay-store.js';
const pool = new pg.Pool({connectionString:process.env.CACHE_ACCEPTANCE_DATABASE_URL,max:1});
const version = JSON.parse(process.env.PREPARED_TEST_VERSION!) as PreparedVersion;
const store = new PreparedScreenplayStore(pool);
try {
  if (process.argv[2] === 'build') {
    const url=new URL(process.env.CACHE_ACCEPTANCE_DATABASE_URL!);url.username='cache_acceptance_reader';url.password='synthetic-reader-only';
    const reader=new pg.Pool({connectionString:url.href,max:2});
    const app=Fastify({logger:false,ajv:{customOptions:{removeAdditional:false}}});
    try {
      registerScreenplayRoutes(app,new PgScreenplayCatalog(reader),new PgTranscriptCatalog(reader),'synthetic-private-cache-secret-at-least-32-characters');
      console.log(JSON.stringify(await prepareDemo(app,store,version,()=>withPreparedAuthority(reader,version.demoId,async v=>v))));
    } finally {await app.close();await reader.end();}
  } else if (process.argv[2] === 'publish') {
    console.log(JSON.stringify(await store.publish(version, {entries:[{type:'chat',text:'child-produced'}]})));
  } else if (process.argv[2] === 'read') {
    console.log(JSON.stringify(await store.readAuthorized(version)));
  } else if (process.argv[2] === 'crash') {
    const client=await pool.connect();
    await client.query('BEGIN');
    await client.query("SELECT pg_advisory_xact_lock(hashtext('prepared-screenplay-cache-v1'))");
    await client.query("INSERT INTO private_prepared_screenplays(cache_key,expires_at,body,checksum) VALUES($1,$2,$3,'incomplete')",[preparedVersionKey(version),version.snapshotExpires,Buffer.from('incomplete')]);
    console.log('inserted-uncommitted');
    await new Promise(()=>{});
  } else throw new Error('Invalid worker mode');
} finally { await pool.end(); }
