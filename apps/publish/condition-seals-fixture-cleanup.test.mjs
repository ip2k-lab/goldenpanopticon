import {test} from 'node:test';
import assert from 'node:assert/strict';
import {cleanupFixture} from './condition-seals-fixture-cleanup.mjs';
const owner='seal_ingest_abcdef123456',reader='seal_api_abcdef123456',group='seal_default_abcdef123456';
function fixture({fail='',foreign=false}={}) {
 const calls=[];
 const admin={query:async sql=>{
  calls.push(sql);
  if(sql.includes(fail)&&fail)throw Error('synthetic cleanup failure');
  if(sql.startsWith('SELECT nspname'))return {rows:[{nspname:'catalog',oid:'11',owner:foreign?'other_owner':owner},{nspname:'serve',oid:'12',owner}]};
  return {rows:[]};
 },end:async()=>calls.push('admin end')};
 const connection={query:async sql=>calls.push('client '+sql),end:async()=>calls.push('client end')};
 return {calls,args:{admin,connections:[connection],owner,reader,group,createdRoles:new Set([owner,reader,group]),schemaIds:{catalog:'11',serve:'12'},defaults:{tables:true,functions:true},scratch:'/tmp/fixture-owned',remove:async p=>calls.push('remove '+p)}};
}
test('fixture cleanup revokes defaults as owner, drops each owned role separately and closes resources',async()=>{
 const {calls,args}=fixture();await cleanupFixture(args);
 assert.ok(calls.indexOf(`SET ROLE ${owner}`)<calls.indexOf(`ALTER DEFAULT PRIVILEGES REVOKE SELECT ON TABLES FROM ${group}`));
 assert.ok(calls.includes(`ALTER DEFAULT PRIVILEGES REVOKE EXECUTE ON FUNCTIONS FROM ${group}`));
 assert.deepEqual(calls.filter(x=>x.startsWith('DROP OWNED BY')),[`DROP OWNED BY ${reader}`,`DROP OWNED BY ${group}`,`DROP OWNED BY ${owner}`]);
 assert.equal(calls.at(-1),'admin end');assert.ok(calls.includes('remove /tmp/fixture-owned'));assert.ok(calls.includes('client end'));
});
test('fixture cleanup closes clients after teardown failures and never drops a foreign schema',async()=>{
 const failed=fixture({fail:'DROP OWNED BY seal_api_'});await assert.rejects(cleanupFixture(failed.args),/fixture cleanup failed/);
 assert.ok(failed.calls.includes(`DROP OWNED BY ${owner}`));assert.ok(failed.calls.includes('client end'));assert.equal(failed.calls.at(-1),'admin end');
 const defaults=fixture({fail:'ALTER DEFAULT PRIVILEGES REVOKE SELECT'});await assert.rejects(cleanupFixture(defaults.args),/fixture cleanup failed/);
 assert.ok(defaults.calls.includes(`ALTER DEFAULT PRIVILEGES REVOKE EXECUTE ON FUNCTIONS FROM ${group}`));assert.equal(defaults.calls.at(-1),'admin end');
 const foreign=fixture({foreign:true});await assert.rejects(cleanupFixture(foreign.args),/fixture cleanup failed/);
 assert.ok(!foreign.calls.some(x=>x.startsWith('DROP SCHEMA')));assert.equal(foreign.calls.at(-1),'admin end');
});
