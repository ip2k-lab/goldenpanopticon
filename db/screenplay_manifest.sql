-- query: header
SELECT jsonb_build_array('screenplay-v1','header',publication_id,snapshot_id,dump_sha256,authority_sha256,content_authority_sha256,formatter_revision,build_scope,expected_demo_count,expected_demo_sha256,entry_count,member_count)::text AS line FROM catalog.screenplay_publications WHERE publication_id=$1
-- query: entries
SELECT jsonb_build_array('entry',variant,entry_no,source_event_order,session_order,demo_id,time_ms,ordinal,entry_type,entry_id,to_char(recorded_at AT TIME ZONE 'UTC','YYYY-MM-DD HH24:MI:SS.US'),payload)::text AS line FROM catalog.screenplay_entries WHERE publication_id=$1 ORDER BY variant,entry_no
-- query: members
SELECT jsonb_build_array('member',variant,steam_id,entry_no,demo_id,requires_sides,roles,actor_no,own_no,demo_actor_no,demo_own_no)::text AS line FROM catalog.screenplay_members WHERE publication_id=$1 ORDER BY variant,steam_id COLLATE "C",entry_no
-- query: actors
SELECT jsonb_build_array('actor',variant,steam_id,demo_id,sides_count,own_count)::text AS line FROM catalog.screenplay_actors WHERE publication_id=$1 ORDER BY variant,steam_id COLLATE "C",demo_id COLLATE "C"
-- query: demos
SELECT jsonb_build_array('demo',variant,demo_id,first_entry_no,last_entry_no,entry_count,order_revision_id,order_digest,source_completeness,last_certain_tick,credits,finality,to_char(recorded_at AT TIME ZONE 'UTC','YYYY-MM-DD HH24:MI:SS.US'),map,active_players,family_counts,average_players)::text AS line FROM catalog.screenplay_demos WHERE publication_id=$1 ORDER BY variant,demo_id COLLATE "C"
