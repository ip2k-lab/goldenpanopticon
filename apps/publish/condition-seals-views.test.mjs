import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
const read=name=>readFileSync(new URL(`../../db/${name}`,import.meta.url),'utf8');
const sql15=read('015_condition_rises.sql'),sql16=read('016_condition_revision_seals.sql'),sql09=read('009_map_context.sql');
const view=(sql,start,end)=>sql.slice(sql.indexOf(start),sql.indexOf(end,sql.indexOf(start)));
test('016 preserves the complete 015 gameplay privacy predicate and its output columns',()=>{
 const old=view(sql15,'CREATE OR REPLACE VIEW serve.gameplay_events AS','-- Only positions of already eligible serving rows');
 const expected=old.replace('WHERE (s.expires_at IS NULL OR s.expires_at > now())', 'LEFT JOIN catalog.valid_condition_revisions seal_auth ON seal_auth.gameplay_revision_id=g.gameplay_revision_id\nWHERE (s.expires_at IS NULL OR s.expires_at > now())')
  .replace('AND (cr.gameplay_revision_id IS NULL OR eo.event_id IS NOT NULL)',"AND (e.kind NOT IN ('condition_blast_jump','condition_invulnerable','condition_critical_boost') OR eo.event_id IS NOT NULL)")
  .replace("AND (e.kind NOT IN ('condition_blast_jump','condition_invulnerable','condition_critical_boost') OR (\n", "AND (e.kind NOT IN ('condition_blast_jump','condition_invulnerable','condition_critical_boost') OR (\n  seal_auth.gameplay_revision_id IS NOT NULL AND\n");
 const updated=view(sql16,'CREATE OR REPLACE VIEW serve.gameplay_events AS','-- Order positions for a schema-2 revision');
 assert.equal(updated,expected);
 assert.match(sql16,/CREATE OR REPLACE VIEW serve\.gameplay_event_order AS[\s\S]*?JOIN catalog\.valid_condition_revisions seal_auth/);
 assert.match(sql09,/JOIN serve\.gameplay_events e ON e\.demo_id=c\.demo_id AND e\.event_id=m\.event_id/);
 assert.doesNotMatch(updated,/catalog\.condition_revision_binding\(/,'reader needs no private function EXECUTE grant');
});
test('source migration has no publisher seal count cap or redundant policy exporter',()=>{
 assert.doesNotMatch(sql16,/condition_authorization_policy|condition authorization capacity exceeded/);
 assert.match(sql16,/CREATE VIEW catalog\.authorized_condition_revisions AS\s*SELECT digest,binding_sha256 FROM catalog\.condition_revision_seals WHERE valid/);
 assert.match(sql16,/CREATE VIEW catalog\.valid_condition_revisions AS[\s\S]*?seal\.valid AND seal\.digest=g\.digest AND seal\.binding_sha256=/);
});
