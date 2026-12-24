// Explicit private scratch DB only. Source IDs/rows never leave the database receipt.
import assert from 'node:assert/strict';
import {readFile,writeFile} from 'node:fs/promises';
import {createHash} from 'node:crypto';
import pg from 'pg';
const dir=process.env.CREDITS_MEASURE_DIRECTORY;
assert.ok(dir&&process.env.CREDITS_MEASURE_DATABASE_URL,'explicit scratch paths required');
const pool=new pg.Pool({connectionString:process.env.CREDITS_MEASURE_DATABASE_URL,max:1});
const queries={baseline:await readFile(dir+'/baseline.sql','utf8'),materialized:await readFile(dir+'/materialized.sql','utf8')};
const values=JSON.parse(await readFile(dir+'/scope.json','utf8'));
let syntheticCreated=false;
const receipt={kind:'serial private protected-role SQL comparison; order/cache effects remain',runs:[]};
try{
 if(process.env.CREDITS_MEASURE_SYNTHETIC==='1'){assert.equal((await pool.query('SELECT current_database() AS db')).rows[0].db,'screenplay','synthetic setup requires disposable screenplay database');}
 if(process.env.CREDITS_MEASURE_SYNTHETIC==='1'){
  await pool.query('BEGIN');
  try{await pool.query(await readFile(dir+'/synthetic-setup.sql','utf8'));await pool.query('COMMIT');syntheticCreated=true;}
  catch(error){await pool.query('ROLLBACK');throw error;}
 }
 let expected;
 for(const candidate of['baseline','materialized','materialized','baseline','baseline','materialized']){
  await pool.query('BEGIN READ ONLY');
  try{
   if(process.env.CREDITS_MEASURE_SYNTHETIC==='1')await pool.query('SET LOCAL ROLE tf2_credits_test_reader');
   const settings=(await pool.query("SELECT current_user AS role,current_setting('transaction_read_only') AS read_only,current_setting('statement_timeout') AS statement_timeout")).rows[0];
   const start=performance.now();const result=await pool.query(queries[candidate],values);const ms=performance.now()-start;
   const digest=createHash('sha256').update(JSON.stringify(result.rows)).digest('hex');
   if(expected)assert.equal(digest,expected,'complete ordered credits rows must match');else expected=digest;
   receipt.runs.push({candidate,ms:Number(ms.toFixed(3)),rows:result.rowCount,digest,...settings});
  }finally{await pool.query('ROLLBACK');}
 }
 await writeFile(dir+'/measurement.json',JSON.stringify(receipt,null,2),{mode:0o600});
 console.log('PASS: all six protected read-only query results agree; receipt saved privately.');
}finally{
 if(syntheticCreated)await pool.query('DROP SCHEMA serve CASCADE; DROP SCHEMA fixture CASCADE; DROP ROLE tf2_credits_test_reader');
 await pool.end();
}
