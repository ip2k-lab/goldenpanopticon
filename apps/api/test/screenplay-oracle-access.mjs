import assert from 'node:assert/strict';

// The independent renderer must not be able to inspect even one model column.
const modelRelations=['serve.screenplay_publications','serve.screenplay_entry_keys','serve.screenplay_entry_keys_reverse','serve.screenplay_demo_entry_keys','serve.screenplay_demo_entry_keys_reverse','serve.screenplay_member_keys','serve.screenplay_member_keys_reverse','serve.screenplay_demo_member_keys','serve.screenplay_demo_member_keys_reverse','serve.screenplay_entries','serve.screenplay_members','serve.screenplay_actors','serve.screenplay_demos','serve.screenplay_sessions','catalog.screenplay_publications','catalog.screenplay_entries','catalog.screenplay_members','catalog.screenplay_entries_store','catalog.screenplay_members_store','catalog.screenplay_demo_ids','catalog.screenplay_actors','catalog.screenplay_demos'];

export async function assertNoModelAccess(connection){
 const access=(await connection.query(`SELECT coalesce(bool_or(has_table_privilege(current_user,c.oid,'SELECT') OR has_any_column_privilege(current_user,c.oid,'SELECT')),false) AS readable FROM unnest($1::text[]) names(name) JOIN pg_catalog.pg_namespace n ON n.nspname=split_part(name,'.',1) JOIN pg_catalog.pg_class c ON c.relnamespace=n.oid AND c.relname=split_part(name,'.',2)`,[modelRelations])).rows[0];
 assert.equal(access.readable,false,'Source oracle credentials must not read candidate relations');
}
