BEGIN;
-- Optional after 015. Nothing already present is authorized by this migration.
CREATE TABLE catalog.condition_revision_seals (
  gameplay_revision_id bigint PRIMARY KEY,
  digest text NOT NULL CHECK (digest ~ '^[a-f0-9]{64}$'),
  binding_sha256 text NOT NULL UNIQUE CHECK (binding_sha256 ~ '^[a-f0-9]{64}$'),
  parser_revision text NOT NULL,
  speech_revision_id bigint NOT NULL,
  valid boolean NOT NULL DEFAULT true
);
CREATE TABLE catalog.condition_revision_tickets (
  gameplay_revision_id bigint PRIMARY KEY, created_xid xid8 NOT NULL
);
CREATE TABLE catalog.condition_snapshot_tickets (
  snapshot_id bigint PRIMARY KEY, created_xid xid8 NOT NULL
);

-- One temporary birth ticket per new parent, including legacy publications.
-- Deferred cleanup guarantees that unconsumed tickets never survive COMMIT.
-- xmin alone is insufficient: an UPDATE of an old parent also changes xmin.
CREATE FUNCTION catalog.issue_condition_revision_ticket() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
BEGIN
  IF TG_TABLE_NAME='snapshots' THEN
    INSERT INTO catalog.condition_snapshot_tickets VALUES(NEW.snapshot_id,pg_current_xact_id());
  ELSE
    INSERT INTO catalog.condition_revision_tickets VALUES(NEW.gameplay_revision_id,pg_current_xact_id());
  END IF;
  RETURN NULL;
END $$;
CREATE TRIGGER condition_revision_ticket AFTER INSERT ON catalog.gameplay_revisions
FOR EACH ROW EXECUTE FUNCTION catalog.issue_condition_revision_ticket();
CREATE TRIGGER condition_snapshot_ticket AFTER INSERT ON catalog.snapshots
FOR EACH ROW EXECUTE FUNCTION catalog.issue_condition_revision_ticket();
CREATE FUNCTION catalog.clear_condition_revision_ticket() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
BEGIN
  IF TG_TABLE_NAME='condition_snapshot_tickets' THEN
    DELETE FROM catalog.condition_snapshot_tickets WHERE snapshot_id=NEW.snapshot_id AND created_xid=NEW.created_xid;
  ELSE
    DELETE FROM catalog.condition_revision_tickets WHERE gameplay_revision_id=NEW.gameplay_revision_id AND created_xid=NEW.created_xid;
  END IF;
  RETURN NULL;
END $$;
CREATE CONSTRAINT TRIGGER condition_ticket_cleanup AFTER INSERT ON catalog.condition_revision_tickets
DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION catalog.clear_condition_revision_ticket();
CREATE CONSTRAINT TRIGGER condition_snapshot_ticket_cleanup AFTER INSERT ON catalog.condition_snapshot_tickets
DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION catalog.clear_condition_revision_ticket();

-- Stable wire binding, shared with the protected origin's trusted restored rows.
-- All variable fields are canonical decimal integers or lowercase SHA256 hex.
-- No private proofs or player identifiers enter the binding or the wire.
CREATE FUNCTION catalog.condition_revision_binding(rid bigint) RETURNS text
LANGUAGE sql STABLE SET search_path=pg_catalog AS $$
  SELECT encode(sha256(convert_to(concat_ws(E'\n','tf2-condition-binding-v1',
    g.gameplay_revision_id::text,g.demo_id,g.digest,g.parser_revision,g.generation::text,
    g.speech_revision_id::text,r.digest,g.valid_from::text,cr.policy_sha256),'UTF8')),'hex')
  FROM catalog.gameplay_revisions g
  JOIN catalog.revisions r ON r.revision_id=g.speech_revision_id AND r.demo_id=g.demo_id
  JOIN catalog.gameplay_condition_revisions cr USING(gameplay_revision_id)
  WHERE g.gameplay_revision_id=rid AND g.gameplay_revision_id>0 AND g.speech_revision_id>0 AND g.valid_from>0
    AND g.demo_id ~ '^[a-f0-9]{64}$' AND g.digest ~ '^[a-f0-9]{64}$'
    AND g.parser_revision ~ '^[a-f0-9]{64}$' AND r.digest ~ '^[a-f0-9]{64}$'
$$;

-- The publisher calls only after full prepareGameplay validation and all inserts,
-- before COMMIT, never from the unchanged retry path. The owner is trusted.
CREATE FUNCTION catalog.seal_condition_revision(rid bigint) RETURNS void
LANGUAGE plpgsql SET search_path=pg_catalog AS $$
DECLARE binding text;
BEGIN
  -- The publisher locks speech before preparation; also lock during sealing.
  PERFORM 1 FROM catalog.revisions r JOIN catalog.gameplay_revisions g ON g.speech_revision_id=r.revision_id
  WHERE g.gameplay_revision_id=rid FOR SHARE OF r;
  binding:=catalog.condition_revision_binding(rid);
  IF binding IS NULL THEN RAISE EXCEPTION 'invalid condition revision binding'; END IF;
  INSERT INTO catalog.condition_revision_seals
    (gameplay_revision_id,digest,binding_sha256,parser_revision,speech_revision_id)
  SELECT g.gameplay_revision_id,g.digest,binding,g.parser_revision,g.speech_revision_id
  FROM catalog.gameplay_revisions g
  JOIN catalog.condition_revision_tickets ticket USING(gameplay_revision_id)
  JOIN catalog.gameplay_condition_revisions cr USING(gameplay_revision_id)
  JOIN catalog.condition_extractors ce ON ce.parser_revision=g.parser_revision AND ce.policy_sha256=cr.policy_sha256 AND ce.enabled
  WHERE g.gameplay_revision_id=rid AND ticket.created_xid=pg_current_xact_id()
  FOR SHARE OF ce;
  IF NOT FOUND THEN RAISE EXCEPTION 'new approved condition revision required'; END IF;
  DELETE FROM catalog.condition_revision_tickets WHERE gameplay_revision_id=rid;
END $$;

-- Immutable claims and durable invalidation: no UPDATE can resurrect or rewrite
-- one, and DELETE/TRUNCATE is denied even to ordinary owner DML. Administrative
-- trigger disabling/DDL is outside this boundary and belongs to the trusted owner.
CREATE FUNCTION catalog.guard_condition_seal() RETURNS trigger
LANGUAGE plpgsql SET search_path=pg_catalog AS $$
BEGIN
  IF TG_OP<>'UPDATE' THEN RAISE EXCEPTION 'condition seals cannot be removed'; END IF;
  IF (to_jsonb(OLD)-'valid') IS DISTINCT FROM (to_jsonb(NEW)-'valid') OR (NOT OLD.valid AND NEW.valid) THEN
    RAISE EXCEPTION 'condition seals are immutable';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER seal_immutable BEFORE UPDATE OR DELETE ON catalog.condition_revision_seals
FOR EACH ROW EXECUTE FUNCTION catalog.guard_condition_seal();
CREATE TRIGGER seal_no_truncate BEFORE TRUNCATE ON catalog.condition_revision_seals
FOR EACH STATEMENT EXECUTE FUNCTION catalog.guard_condition_seal();

-- Exactly one bump per seal INSERT/UPDATE statement that actually changes the
-- positive set. Zero bumps on empty initial import invalidations or false->false.
CREATE FUNCTION catalog.condition_seal_epoch() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
BEGIN
  IF TG_OP='INSERT' THEN
    IF NOT EXISTS(SELECT FROM new_rows WHERE valid) THEN RETURN NULL; END IF;
  ELSE
    IF NOT EXISTS(SELECT FROM old_rows o JOIN new_rows n USING(gameplay_revision_id) WHERE o.valid IS DISTINCT FROM n.valid) THEN RETURN NULL; END IF;
  END IF;
  UPDATE catalog.privacy_policy SET epoch=epoch+1 WHERE singleton;
  RETURN NULL;
END $$;
CREATE TRIGGER seal_insert_epoch AFTER INSERT ON catalog.condition_revision_seals
REFERENCING NEW TABLE AS new_rows FOR EACH STATEMENT EXECUTE FUNCTION catalog.condition_seal_epoch();
CREATE TRIGGER seal_update_epoch AFTER UPDATE ON catalog.condition_revision_seals
REFERENCING OLD TABLE AS old_rows NEW TABLE AS new_rows FOR EACH STATEMENT EXECUTE FUNCTION catalog.condition_seal_epoch();

-- Statement-level transition tables cover BOTH parents on moves. Volatile trigger
-- queries see current committed seals in READ COMMITTED; conflicting updates of a
-- seal serialize or fail serialization at stronger isolation. Never re-hash rows.
CREATE FUNCTION catalog.invalidate_condition_seals() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
BEGIN
  IF TG_OP='TRUNCATE' THEN
    UPDATE catalog.condition_revision_seals SET valid=false WHERE valid;
  ELSIF TG_OP='INSERT' THEN
    UPDATE catalog.condition_revision_seals SET valid=false WHERE valid AND gameplay_revision_id IN (SELECT gameplay_revision_id FROM new_rows);
  ELSIF TG_OP='DELETE' THEN
    UPDATE catalog.condition_revision_seals SET valid=false WHERE valid AND gameplay_revision_id IN (SELECT gameplay_revision_id FROM old_rows);
  ELSE
    UPDATE catalog.condition_revision_seals SET valid=false WHERE valid AND gameplay_revision_id IN
      (SELECT gameplay_revision_id FROM old_rows UNION SELECT gameplay_revision_id FROM new_rows);
  END IF;
  RETURN NULL;
END $$;
DO $$
DECLARE t text; op text;
BEGIN
  FOREACH t IN ARRAY ARRAY['gameplay_events','gameplay_event_order','gameplay_condition_sources','gameplay_condition_revisions'] LOOP
    FOREACH op IN ARRAY ARRAY['INSERT','UPDATE','DELETE'] LOOP
      EXECUTE format('CREATE TRIGGER seal_invalidate_%s AFTER %s ON catalog.%I REFERENCING %s FOR EACH STATEMENT EXECUTE FUNCTION catalog.invalidate_condition_seals()',lower(op),op,t,
        CASE op WHEN 'INSERT' THEN 'NEW TABLE AS new_rows' WHEN 'DELETE' THEN 'OLD TABLE AS old_rows' ELSE 'OLD TABLE AS old_rows NEW TABLE AS new_rows' END);
    END LOOP;
    EXECUTE format('CREATE TRIGGER seal_invalidate_truncate AFTER TRUNCATE ON catalog.%I FOR EACH STATEMENT EXECUTE FUNCTION catalog.invalidate_condition_seals()',t);
  END LOOP;
END $$;

-- Normal first closure at a later newly published snapshot preserves archives.
-- Any other status change, or any immutable parent attribute change, invalidates.
-- Also protects the speech identity/digest/manifest to which actors were bound.
CREATE FUNCTION catalog.invalidate_condition_parent() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
BEGIN
  IF TG_OP='DELETE' THEN
    IF TG_TABLE_NAME='gameplay_revisions' THEN
      UPDATE catalog.condition_revision_seals SET valid=false WHERE valid AND gameplay_revision_id IN (SELECT gameplay_revision_id FROM old_rows);
    ELSE
      UPDATE catalog.condition_revision_seals SET valid=false WHERE valid AND speech_revision_id IN (SELECT revision_id FROM old_rows);
    END IF;
  ELSE
    IF TG_TABLE_NAME='gameplay_revisions' THEN
      UPDATE catalog.condition_revision_seals SET valid=false WHERE valid AND gameplay_revision_id IN (
        SELECT o.gameplay_revision_id FROM old_rows o LEFT JOIN new_rows n USING(gameplay_revision_id)
        WHERE (to_jsonb(o)-'valid_to') IS DISTINCT FROM (to_jsonb(n)-'valid_to')
          OR (o.valid_to IS DISTINCT FROM n.valid_to AND NOT (o.valid_to IS NULL AND n.valid_to>o.valid_from AND EXISTS(
            SELECT FROM catalog.condition_snapshot_tickets s WHERE s.snapshot_id=n.valid_to AND s.created_xid=pg_current_xact_id())))
      );
    ELSE
      UPDATE catalog.condition_revision_seals SET valid=false WHERE valid AND speech_revision_id IN (
        SELECT o.revision_id FROM old_rows o LEFT JOIN new_rows n USING(revision_id)
        WHERE (to_jsonb(o)-'valid_to') IS DISTINCT FROM (to_jsonb(n)-'valid_to')
          OR (o.valid_to IS DISTINCT FROM n.valid_to AND NOT (o.valid_to IS NULL AND n.valid_to>o.valid_from AND EXISTS(
            SELECT FROM catalog.condition_snapshot_tickets s WHERE s.snapshot_id=n.valid_to AND s.created_xid=pg_current_xact_id())))
      );
    END IF;
  END IF;
  RETURN NULL;
END $$;
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['gameplay_revisions','revisions'] LOOP
    EXECUTE format('CREATE TRIGGER seal_parent_update AFTER UPDATE ON catalog.%I REFERENCING OLD TABLE AS old_rows NEW TABLE AS new_rows FOR EACH STATEMENT EXECUTE FUNCTION catalog.invalidate_condition_parent()',t);
    EXECUTE format('CREATE TRIGGER seal_parent_delete AFTER DELETE ON catalog.%I REFERENCING OLD TABLE AS old_rows FOR EACH STATEMENT EXECUTE FUNCTION catalog.invalidate_condition_parent()',t);
    EXECUTE format('CREATE TRIGGER seal_parent_truncate AFTER TRUNCATE ON catalog.%I FOR EACH STATEMENT EXECUTE FUNCTION catalog.invalidate_condition_seals()',t);
  END LOOP;
END $$;
CREATE FUNCTION catalog.invalidate_condition_pin() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
BEGIN
  UPDATE catalog.condition_revision_seals SET valid=false WHERE valid AND parser_revision IN (SELECT parser_revision FROM old_rows);
  RETURN NULL;
END $$;
CREATE TRIGGER seal_pin_update AFTER UPDATE ON catalog.condition_extractors
REFERENCING OLD TABLE AS old_rows FOR EACH STATEMENT EXECUTE FUNCTION catalog.invalidate_condition_pin();
CREATE TRIGGER seal_pin_delete AFTER DELETE ON catalog.condition_extractors
REFERENCING OLD TABLE AS old_rows FOR EACH STATEMENT EXECUTE FUNCTION catalog.invalidate_condition_pin();
CREATE TRIGGER seal_pin_truncate AFTER TRUNCATE ON catalog.condition_extractors
FOR EACH STATEMENT EXECUTE FUNCTION catalog.invalidate_condition_seals();

-- No snapshots, joins, clocks, policy re-evaluation or mutable hashes in this set.
-- It changes only with seal INSERT or irreversible invalidation, both versioned.
CREATE VIEW catalog.authorized_condition_revisions AS
SELECT digest,binding_sha256 FROM catalog.condition_revision_seals WHERE valid;

-- This private projection supplies only IDs internally to the serving views.
-- Recompute the original binding from immutable parent metadata; never expose
-- the binding, proof or seal to the reader or require a function EXECUTE grant.
CREATE VIEW catalog.valid_condition_revisions AS
SELECT g.gameplay_revision_id
FROM catalog.gameplay_revisions g
JOIN catalog.revisions r ON r.revision_id=g.speech_revision_id AND r.demo_id=g.demo_id
JOIN catalog.gameplay_condition_revisions cr ON cr.gameplay_revision_id=g.gameplay_revision_id
JOIN catalog.condition_revision_seals seal ON seal.gameplay_revision_id=g.gameplay_revision_id
JOIN catalog.condition_extractors ce ON ce.parser_revision=g.parser_revision AND ce.policy_sha256=cr.policy_sha256 AND ce.enabled
WHERE seal.valid AND seal.digest=g.digest AND seal.binding_sha256=encode(sha256(convert_to(concat_ws(E'\n','tf2-condition-binding-v1',
  g.gameplay_revision_id::text,g.demo_id,g.digest,g.parser_revision,g.generation::text,
  g.speech_revision_id::text,r.digest,g.valid_from::text,cr.policy_sha256),'UTF8')),'hex');

-- Replace the existing views in place to preserve column shapes, ownership,
-- grants and 009's dependency on serve.gameplay_events. Native events retain
-- their existing privacy gates even if schema-2 ordering is missing; only
-- condition rows require both their stored order and the immutable positive seal.
CREATE OR REPLACE VIEW serve.gameplay_events AS
SELECT s.snapshot_id,g.demo_id,e.event_id,e.source_ordinal,e.kind,e.demo_time_ms,e.demo_tick,e.time_basis,e.round_number,e.round_time_ms,e.round_time_basis,e.recorded_at,e.recorded_at_basis,e.map,e.actor_steam_id,
  CASE WHEN e.kind IN ('condition_blast_jump','condition_invulnerable','condition_critical_boost') THEN (
    -- The source revision, actor and whole-demo withdrawal predicates below also gate this label.
    SELECT c.speaker_name FROM catalog.clips c
    WHERE c.revision_id=g.speech_revision_id AND c.steam_id=e.actor_steam_id
      AND c.identity_state='corroborated' AND NOT c.withdrawn
      AND c.demo_time_ms<=e.demo_time_ms AND nullif(btrim(c.speaker_name),'') IS NOT NULL
    ORDER BY c.demo_time_ms DESC,c.source_ordinal DESC NULLS LAST,c.clip_id COLLATE "C"
    LIMIT 1
  ) ELSE e.actor_handle END AS actor_handle,e.actor_identity_status,e.target_steam_id,e.target_handle,e.target_identity_status,e.team,e.player_class,e.actor_context_basis,e.x,e.y,e.z,e.callout,e.callout_basis,e.location_basis,e.location_xy_tick,e.location_z_tick,e.actor_is_world,e.participants,e.environment_value,e.environment_basis,e.environment_confidence,e.headshot,e.assist_status,e.target_status,e.object_type
FROM catalog.snapshots s
JOIN catalog.gameplay_revisions g ON g.valid_from <= s.snapshot_id AND (g.valid_to IS NULL OR g.valid_to > s.snapshot_id)
JOIN catalog.revisions r ON r.revision_id=g.speech_revision_id AND r.demo_id=g.demo_id AND r.valid_from <= s.snapshot_id AND (r.valid_to IS NULL OR r.valid_to > s.snapshot_id)
JOIN catalog.gameplay_events e ON e.gameplay_revision_id=g.gameplay_revision_id
LEFT JOIN catalog.gameplay_condition_revisions cr ON cr.gameplay_revision_id=e.gameplay_revision_id
LEFT JOIN catalog.gameplay_event_order eo ON eo.gameplay_revision_id=e.gameplay_revision_id AND eo.event_id=e.event_id
LEFT JOIN catalog.gameplay_condition_sources cs ON cs.gameplay_revision_id=e.gameplay_revision_id AND cs.event_id=e.event_id
LEFT JOIN catalog.condition_extractors ce ON ce.parser_revision=g.parser_revision AND ce.policy_sha256=cs.policy_sha256 AND ce.enabled
LEFT JOIN catalog.valid_condition_revisions seal_auth ON seal_auth.gameplay_revision_id=g.gameplay_revision_id
WHERE (s.expires_at IS NULL OR s.expires_at > now())
AND (e.kind NOT IN ('condition_blast_jump','condition_invulnerable','condition_critical_boost') OR eo.event_id IS NOT NULL)
AND (e.kind NOT IN ('condition_blast_jump','condition_invulnerable','condition_critical_boost') OR (
  seal_auth.gameplay_revision_id IS NOT NULL AND
  (e.kind<>'condition_blast_jump' OR NOT EXISTS (SELECT 1 FROM catalog.gameplay_events nj WHERE nj.gameplay_revision_id=e.gameplay_revision_id AND nj.kind IN ('rocket_jump','sticky_jump')))
  AND cr.policy_sha256=cs.policy_sha256 AND cs.kind=e.kind AND cs.policy_sha256='8112eb25c817f73df1024426797e2a0d17016143b286c62344ccb30e7dcdf2e6' AND ce.parser_revision IS NOT NULL
  AND cs.current_tick=e.demo_tick AND cs.subject_steam_id=e.actor_steam_id
  AND e.demo_tick BETWEEN 1 AND 4294967295 AND cs.previous_tick>=0 AND cs.previous_tick<e.demo_tick
  AND (e.demo_tick-cs.previous_tick)*cs.interval_per_tick<=1
  AND e.demo_time_ms=floor(e.demo_tick*cs.interval_per_tick*1000+0.5)::bigint
  AND e.time_basis='server_info_interval_per_tick' AND e.actor_identity_status='corroborated'
  AND CASE WHEN e.actor_steam_id ~ '^[1-9][0-9]{16}$' THEN e.actor_steam_id::numeric BETWEEN 76561197960265729 AND 76561202255233023 ELSE false END
  AND e.actor_handle IS NULL AND NOT e.actor_is_world
  AND e.target_identity_status IS NULL AND e.target_steam_id IS NULL AND e.target_handle IS NULL
  AND e.participants='[]'::jsonb AND e.assist_status IS NULL AND e.target_status IS NULL AND e.object_type IS NULL
  AND e.team IS NULL AND e.player_class IS NULL AND e.actor_context_basis IS NULL
  AND e.x IS NULL AND e.y IS NULL AND e.z IS NULL AND e.location_basis IS NULL AND e.location_xy_tick IS NULL AND e.location_z_tick IS NULL
  AND e.callout IS NULL AND e.callout_basis IS NULL AND e.environment_value IS NULL AND e.environment_basis IS NULL AND e.environment_confidence IS NULL AND e.headshot IS NULL
))
AND g.demo_id NOT IN (
  SELECT wr.demo_id FROM catalog.clips wc JOIN catalog.revisions wr ON wr.revision_id=wc.revision_id WHERE wc.withdrawn
  UNION SELECT wr.demo_id FROM catalog.withdrawals x JOIN catalog.clips wc ON wc.clip_id=x.clip_id JOIN catalog.revisions wr ON wr.revision_id=wc.revision_id
)
AND (NOT EXISTS (SELECT 1 FROM catalog.excluded_speakers) OR (
  (CASE WHEN e.kind IN ('object_destroyed','teamplay_capture_blocked') THEN e.actor_identity_status IS NOT NULL AND NOT e.actor_is_world AND ((e.target_status='present' AND e.target_identity_status IS NOT NULL) OR (e.target_status='none' AND e.target_identity_status IS NULL)) WHEN e.kind IN ('player_death','player_feign_death') THEN e.target_identity_status IS NOT NULL AND (e.actor_identity_status IS NOT NULL OR e.actor_is_world) WHEN e.kind IN ('player_team','player_spawn','player_changeclass','player_chargedeployed','rocket_jump','rocket_jump_landed','sticky_jump','sticky_jump_landed','condition_blast_jump','condition_invulnerable','condition_critical_boost') THEN e.actor_identity_status IS NOT NULL AND e.target_identity_status IS NULL AND NOT e.actor_is_world WHEN e.kind IN ('teamplay_round_start','teamplay_round_win') THEN e.actor_identity_status IS NULL AND e.target_identity_status IS NULL AND NOT e.actor_is_world AND e.x IS NULL AND e.y IS NULL AND e.z IS NULL AND e.player_class IS NULL AND (e.actor_context_basis IS NULL OR e.actor_context_basis='game_event') AND e.environment_value IS NULL ELSE false END) AND
  (CASE WHEN jsonb_typeof(e.participants) <> 'array' THEN false WHEN e.kind IN ('player_death','player_feign_death','object_destroyed') THEN (e.assist_status = 'none' AND jsonb_array_length(e.participants) = 0) OR (e.assist_status = 'present' AND jsonb_array_length(e.participants) = 1) ELSE jsonb_array_length(e.participants) = 0 END) AND
  (NOT e.actor_is_world OR (e.actor_identity_status IS NULL AND e.actor_steam_id IS NULL AND e.actor_handle IS NULL AND e.x IS NULL AND e.y IS NULL AND e.z IS NULL AND e.environment_value IS NULL)) AND
  NOT EXISTS (SELECT 1 FROM jsonb_array_elements(CASE WHEN jsonb_typeof(e.participants) = 'array' THEN e.participants ELSE '[{}]'::jsonb END) p WHERE p->>'role' IS DISTINCT FROM 'assist' OR p->>'identity_status' IS DISTINCT FROM 'corroborated' OR CASE WHEN p->>'steam_id' ~ '^[1-9][0-9]{16}$' THEN (p->>'steam_id')::numeric NOT BETWEEN 76561197960265729 AND 76561202255233023 ELSE true END OR EXISTS (SELECT 1 FROM catalog.excluded_speakers x WHERE x.steam_id=p->>'steam_id')) AND
  ((e.actor_identity_status IS NULL AND e.actor_steam_id IS NULL AND e.actor_handle IS NULL) OR (e.actor_identity_status='corroborated' AND CASE WHEN e.actor_steam_id ~ '^[1-9][0-9]{16}$' THEN e.actor_steam_id::numeric BETWEEN 76561197960265729 AND 76561202255233023 ELSE false END AND NOT EXISTS (SELECT 1 FROM catalog.excluded_speakers x WHERE x.steam_id=e.actor_steam_id)))
  AND ((e.target_identity_status IS NULL AND e.target_steam_id IS NULL AND e.target_handle IS NULL) OR (e.target_identity_status='corroborated' AND CASE WHEN e.target_steam_id ~ '^[1-9][0-9]{16}$' THEN e.target_steam_id::numeric BETWEEN 76561197960265729 AND 76561202255233023 ELSE false END AND NOT EXISTS (SELECT 1 FROM catalog.excluded_speakers x WHERE x.steam_id=e.target_steam_id)))
));
-- Order positions for a schema-2 revision are usable only while its whole
-- ordering binding remains valid, even when individual native events survive.
CREATE OR REPLACE VIEW serve.gameplay_event_order AS
SELECT e.snapshot_id,e.demo_id,e.event_id,o.order_numerator
FROM catalog.gameplay_event_order o
JOIN catalog.gameplay_revisions g ON g.gameplay_revision_id=o.gameplay_revision_id
JOIN catalog.valid_condition_revisions seal_auth ON seal_auth.gameplay_revision_id=g.gameplay_revision_id
JOIN serve.gameplay_events e ON e.demo_id=g.demo_id AND e.event_id=o.event_id
  AND g.valid_from<=e.snapshot_id AND (g.valid_to IS NULL OR g.valid_to>e.snapshot_id);

-- Source init migrates as tf2_ingest; access.sql denies catalog to tf2_api.
-- Strip inherited default ACLs as well as PUBLIC: a prior default SELECT/EXECUTE
-- grant must not make these new objects observable or callable by a reader.
DO $$
DECLARE obj record; grantee record;
BEGIN
  FOR obj IN SELECT oid,relowner FROM pg_class WHERE oid IN
    ('catalog.condition_revision_seals'::regclass,'catalog.condition_revision_tickets'::regclass,'catalog.condition_snapshot_tickets'::regclass,'catalog.authorized_condition_revisions'::regclass,'catalog.valid_condition_revisions'::regclass) LOOP
    FOR grantee IN SELECT DISTINCT a.grantee FROM pg_class c CROSS JOIN LATERAL aclexplode(coalesce(c.relacl,acldefault('r',c.relowner))) a WHERE c.oid=obj.oid AND a.grantee<>obj.relowner LOOP
      EXECUTE format('REVOKE ALL ON TABLE %s FROM %s',obj.oid::regclass,CASE WHEN grantee.grantee=0 THEN 'PUBLIC' ELSE quote_ident(pg_get_userbyid(grantee.grantee)) END);
    END LOOP;
  END LOOP;
  FOR obj IN SELECT oid,proowner FROM pg_proc WHERE pronamespace='catalog'::regnamespace AND proname IN
    ('issue_condition_revision_ticket','clear_condition_revision_ticket','condition_revision_binding','seal_condition_revision','guard_condition_seal','condition_seal_epoch','invalidate_condition_seals','invalidate_condition_parent','invalidate_condition_pin') LOOP
    FOR grantee IN SELECT DISTINCT a.grantee FROM pg_proc p CROSS JOIN LATERAL aclexplode(coalesce(p.proacl,acldefault('f',p.proowner))) a WHERE p.oid=obj.oid AND a.grantee<>obj.proowner LOOP
      EXECUTE format('REVOKE ALL ON FUNCTION %s FROM %s',obj.oid::regprocedure,CASE WHEN grantee.grantee=0 THEN 'PUBLIC' ELSE quote_ident(pg_get_userbyid(grantee.grantee)) END);
    END LOOP;
  END LOOP;
END $$;
-- Installing the new complete-policy content is itself a versioned change.
UPDATE catalog.privacy_policy SET epoch=epoch+1 WHERE singleton;
INSERT INTO catalog.migrations(version) VALUES(16) ON CONFLICT DO NOTHING;
COMMIT;
