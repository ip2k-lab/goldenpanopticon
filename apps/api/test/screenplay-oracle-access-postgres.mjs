// Explicit disposable-PG regression; MODEL_TEST_ADMIN must be a superuser and
// the current 021 model must already exist. All role/grant changes roll back.
import assert from 'node:assert/strict';
import {randomBytes} from 'node:crypto';
import {createRequire} from 'node:module';
import {assertNoModelAccess} from './screenplay-oracle-access.mjs';
const {Pool}=createRequire(process.env.API_PACKAGE??'/app/apps/api/package.json')('pg');
const pool=new Pool({connectionString:process.env.MODEL_TEST_ADMIN,max:1});
const client=await pool.connect();
const role='oracle_acl_'+randomBytes(8).toString('hex');
try{
 await client.query('BEGIN');
 await client.query(`CREATE ROLE ${role} NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT`);
 await client.query(`GRANT USAGE ON SCHEMA catalog,serve TO ${role}`);
 await client.query(`SET LOCAL ROLE ${role}`);
 await assertNoModelAccess(client);
 await client.query('RESET ROLE');
 await client.query(`GRANT SELECT(demo_key) ON catalog.screenplay_entries_store TO ${role}`);
 await client.query(`SET LOCAL ROLE ${role}`);
 const ordinary=(await client.query("SELECT has_table_privilege(current_user,'catalog.screenplay_entries_store','SELECT') AS allowed")).rows[0];
 assert.equal(ordinary.allowed,false);
 await assert.rejects(assertNoModelAccess(client),/must not read candidate relations/);
 await client.query('RESET ROLE');
 await client.query(`REVOKE SELECT(demo_key) ON catalog.screenplay_entries_store FROM ${role}`);
 for(const view of ['screenplay_entry_keys','screenplay_entry_keys_reverse','screenplay_demo_entry_keys','screenplay_demo_entry_keys_reverse','screenplay_member_keys','screenplay_member_keys_reverse','screenplay_demo_member_keys','screenplay_demo_member_keys_reverse']){
  await client.query(`GRANT SELECT(entry_no) ON serve.${view} TO ${role}`);
  await client.query(`SET LOCAL ROLE ${role}`);
  await assert.rejects(assertNoModelAccess(client),/must not read candidate relations/);
  await client.query('RESET ROLE');
  await client.query(`REVOKE SELECT(entry_no) ON serve.${view} FROM ${role}`);
 }
 console.log(JSON.stringify({column_only_grant_refused:true,key_view_column_grants_refused:true,table_grant:false}));
}finally{await client.query('ROLLBACK');client.release();await pool.end()}
