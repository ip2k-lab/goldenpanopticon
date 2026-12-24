BEGIN;
-- Private, producer-authored ordering for a specific set of catalog revisions.
-- Source positions and wire evidence are never granted to the public API.
CREATE TABLE catalog.screenplay_order_extractors (
  extractor_sha256 text PRIMARY KEY CHECK (extractor_sha256 ~ '^[a-f0-9]{64}$'),
  enabled boolean NOT NULL DEFAULT false
);
CREATE TABLE catalog.screenplay_order_revisions (
  order_revision_id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  demo_id text NOT NULL CHECK (demo_id ~ '^[a-f0-9]{64}$'),
  packet_sha256 text NOT NULL CHECK (packet_sha256 ~ '^[a-f0-9]{64}$'),
  manifest_sha256 text NOT NULL CHECK (manifest_sha256 ~ '^[a-f0-9]{64}$'),
  order_extractor_sha256 text NOT NULL REFERENCES catalog.screenplay_order_extractors(extractor_sha256),
  speech_revision_id bigint NOT NULL REFERENCES catalog.revisions,
  gameplay_revision_id bigint REFERENCES catalog.gameplay_revisions,
  player_event_revision_id bigint REFERENCES catalog.player_event_revisions,
  chat_revision_id bigint REFERENCES catalog.player_chat_revisions,
  completeness text NOT NULL CHECK (completeness IN ('complete','truncated')),
  last_certain_tick bigint,
  CHECK ((completeness = 'complete' AND last_certain_tick IS NULL) OR
         (completeness = 'truncated' AND last_certain_tick IS NOT NULL AND last_certain_tick BETWEEN 0 AND 4294967295)),
  UNIQUE NULLS NOT DISTINCT (demo_id,packet_sha256,manifest_sha256,speech_revision_id,
    gameplay_revision_id,player_event_revision_id,chat_revision_id)
);
CREATE TABLE catalog.screenplay_order_entries (
  order_revision_id bigint NOT NULL REFERENCES catalog.screenplay_order_revisions,
  source_event_order bigint NOT NULL CHECK (source_event_order BETWEEN 1 AND 9007199254740991),
  family text NOT NULL CHECK (family IN ('voice','gameplay','native','chat')),
  persisted_id text NOT NULL CHECK (persisted_id ~ '^[A-Za-z0-9_-]+$'),
  PRIMARY KEY (order_revision_id,source_event_order),
  UNIQUE (order_revision_id,family,persisted_id)
);
-- A seal is inserted only after the publisher has verified the packet and all
-- input bindings in the same transaction. Invalidated seals cannot be revived.
CREATE TABLE catalog.screenplay_order_seals (
  order_revision_id bigint PRIMARY KEY REFERENCES catalog.screenplay_order_revisions,
  valid boolean NOT NULL DEFAULT true,
  entry_count bigint NOT NULL CHECK (entry_count >= 0),
  entries_sha256 text NOT NULL CHECK (entries_sha256 ~ '^[a-f0-9]{64}$')
);
CREATE FUNCTION catalog.screenplay_order_entries_digest(rid bigint) RETURNS text
LANGUAGE sql STABLE SET search_path=pg_catalog AS $$
  SELECT encode(sha256(convert_to(coalesce(string_agg(
    source_event_order::text||':'||family||':'||persisted_id||E'\n', '' ORDER BY source_event_order),''),'UTF8')),'hex')
  FROM catalog.screenplay_order_entries WHERE order_revision_id=rid
$$;
CREATE FUNCTION catalog.check_screenplay_order_seal() RETURNS trigger
LANGUAGE plpgsql SET search_path=pg_catalog AS $$
BEGIN
  IF NOT NEW.valid OR NEW.entry_count<>(SELECT count(*) FROM catalog.screenplay_order_entries WHERE order_revision_id=NEW.order_revision_id)
     OR NEW.entries_sha256 IS DISTINCT FROM catalog.screenplay_order_entries_digest(NEW.order_revision_id) THEN
    RAISE EXCEPTION 'incomplete screenplay order seal';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER screenplay_order_seal_check BEFORE INSERT ON catalog.screenplay_order_seals
  FOR EACH ROW EXECUTE FUNCTION catalog.check_screenplay_order_seal();
CREATE FUNCTION catalog.guard_screenplay_order_seal() RETURNS trigger
LANGUAGE plpgsql SET search_path=pg_catalog AS $$
BEGIN
  IF TG_OP <> 'UPDATE' OR (to_jsonb(NEW)-'valid') IS DISTINCT FROM (to_jsonb(OLD)-'valid')
     OR (NOT OLD.valid AND NEW.valid) THEN
    RAISE EXCEPTION 'screenplay order seal is immutable';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER screenplay_order_seal_guard BEFORE UPDATE OR DELETE
  ON catalog.screenplay_order_seals FOR EACH ROW EXECUTE FUNCTION catalog.guard_screenplay_order_seal();
CREATE TRIGGER screenplay_order_seal_no_truncate BEFORE TRUNCATE
  ON catalog.screenplay_order_seals FOR EACH STATEMENT EXECUTE FUNCTION catalog.guard_screenplay_order_seal();
CREATE FUNCTION catalog.screenplay_order_seal_epoch() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
BEGIN
  IF TG_OP='INSERT' THEN
    IF NOT EXISTS (SELECT FROM new_rows WHERE valid) THEN RETURN NULL; END IF;
  ELSE
    IF NOT EXISTS (SELECT FROM old_rows o JOIN new_rows n USING(order_revision_id)
                   WHERE o.valid IS DISTINCT FROM n.valid) THEN RETURN NULL; END IF;
  END IF;
  UPDATE catalog.privacy_policy SET epoch=epoch+1 WHERE singleton;
  RETURN NULL;
END $$;
CREATE TRIGGER screenplay_order_seal_insert_epoch AFTER INSERT ON catalog.screenplay_order_seals
  REFERENCING NEW TABLE AS new_rows FOR EACH STATEMENT EXECUTE FUNCTION catalog.screenplay_order_seal_epoch();
CREATE TRIGGER screenplay_order_seal_update_epoch AFTER UPDATE ON catalog.screenplay_order_seals
  REFERENCING OLD TABLE AS old_rows NEW TABLE AS new_rows FOR EACH STATEMENT EXECUTE FUNCTION catalog.screenplay_order_seal_epoch();

-- Statement transition tables allow bulk publishers to invalidate affected
-- seals once per statement, including both sides of a moved row.
-- Acquire the publisher's transaction lock BEFORE touching source rows. Without
-- this, a non-cooperating writer could commit a changed child after selection
-- but before a new seal exists for the AFTER trigger to invalidate.
CREATE FUNCTION catalog.lock_screenplay_order_sources() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
BEGIN
  PERFORM pg_advisory_xact_lock(hashtext('tf2-catalog-publish'));
  RETURN NULL;
END $$;
CREATE TRIGGER screenplay_order_lock BEFORE INSERT OR UPDATE OR DELETE OR TRUNCATE
  ON catalog.screenplay_order_seals FOR EACH STATEMENT EXECUTE FUNCTION catalog.lock_screenplay_order_sources();
CREATE FUNCTION catalog.invalidate_screenplay_order() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE source_column text; seal_column text; ids text;
BEGIN
  IF TG_TABLE_SCHEMA <> 'catalog' THEN RAISE EXCEPTION 'unexpected screenplay order schema'; END IF;
  IF TG_OP = 'TRUNCATE' THEN
    UPDATE catalog.screenplay_order_seals SET valid=false WHERE valid;
  ELSE
    CASE TG_TABLE_NAME
      WHEN 'screenplay_order_entries' THEN source_column:='order_revision_id'; seal_column:='order_revision_id';
      WHEN 'screenplay_order_revisions' THEN source_column:='order_revision_id'; seal_column:='order_revision_id';
      WHEN 'screenplay_order_extractors' THEN source_column:='extractor_sha256'; seal_column:='order_extractor_sha256';
      WHEN 'clips' THEN source_column:='revision_id'; seal_column:='speech_revision_id';
      WHEN 'revisions' THEN source_column:='revision_id'; seal_column:='speech_revision_id';
      WHEN 'gameplay_events' THEN source_column:='gameplay_revision_id'; seal_column:='gameplay_revision_id';
      WHEN 'gameplay_revisions' THEN source_column:='gameplay_revision_id'; seal_column:='gameplay_revision_id';
      WHEN 'player_events' THEN source_column:='player_event_revision_id'; seal_column:='player_event_revision_id';
      WHEN 'player_event_revisions' THEN source_column:='player_event_revision_id'; seal_column:='player_event_revision_id';
      WHEN 'player_chat_entries' THEN source_column:='chat_revision_id'; seal_column:='chat_revision_id';
      WHEN 'player_chat_revisions' THEN source_column:='chat_revision_id'; seal_column:='chat_revision_id';
      ELSE RAISE EXCEPTION 'unexpected screenplay order source';
    END CASE;
    ids:=CASE TG_OP
      WHEN 'INSERT' THEN format('SELECT %I FROM new_rows',source_column)
      WHEN 'DELETE' THEN format('SELECT %I FROM old_rows',source_column)
      ELSE format('SELECT %I FROM old_rows UNION SELECT %I FROM new_rows',source_column,source_column)
    END;
    EXECUTE format('UPDATE catalog.screenplay_order_seals s SET valid=false FROM catalog.screenplay_order_revisions r WHERE s.valid AND r.order_revision_id=s.order_revision_id AND r.%I IN (%s)',seal_column,ids);
  END IF;
  RETURN NULL;
END $$;
DO $$
DECLARE t text; op text;
BEGIN
  FOREACH t IN ARRAY ARRAY['screenplay_order_entries','screenplay_order_revisions','screenplay_order_extractors','clips','revisions',
    'gameplay_events','gameplay_revisions','player_events','player_event_revisions',
    'player_chat_entries','player_chat_revisions'] LOOP
    EXECUTE format('CREATE TRIGGER screenplay_order_lock BEFORE INSERT OR UPDATE OR DELETE OR TRUNCATE ON catalog.%I FOR EACH STATEMENT EXECUTE FUNCTION catalog.lock_screenplay_order_sources()',t);
    FOREACH op IN ARRAY ARRAY['INSERT','UPDATE','DELETE'] LOOP
      EXECUTE format('CREATE TRIGGER screenplay_order_invalidate_%s AFTER %s ON catalog.%I REFERENCING %s FOR EACH STATEMENT EXECUTE FUNCTION catalog.invalidate_screenplay_order()',lower(op),op,t,
        CASE op WHEN 'INSERT' THEN 'NEW TABLE AS new_rows' WHEN 'DELETE' THEN 'OLD TABLE AS old_rows' ELSE 'OLD TABLE AS old_rows NEW TABLE AS new_rows' END);
    END LOOP;
    EXECUTE format('CREATE TRIGGER screenplay_order_invalidate_truncate AFTER TRUNCATE ON catalog.%I FOR EACH STATEMENT EXECUTE FUNCTION catalog.invalidate_screenplay_order()',t);
  END LOOP;
END $$;
-- Builder-only input. Eligibility is evaluated separately as the actual public
-- reader; private source positions must never be returned to the visitor.
-- Conflicting live order receipts fail closed rather than choosing one.
CREATE VIEW catalog.screenplay_source_order_receipts AS
SELECT s.snapshot_id,o.demo_id,o.order_revision_id,o.packet_sha256 AS order_digest,
       o.manifest_sha256,o.completeness,o.last_certain_tick,o.speech_revision_id,
       o.gameplay_revision_id,o.player_event_revision_id,o.chat_revision_id
FROM catalog.snapshots s
JOIN catalog.screenplay_order_revisions o ON true
JOIN catalog.screenplay_order_seals seal ON seal.order_revision_id=o.order_revision_id AND seal.valid
JOIN catalog.screenplay_order_extractors x ON x.extractor_sha256=o.order_extractor_sha256 AND x.enabled
JOIN catalog.revisions r ON r.revision_id=o.speech_revision_id AND r.demo_id=o.demo_id
  AND r.valid_from<=s.snapshot_id AND (r.valid_to IS NULL OR r.valid_to>s.snapshot_id)
LEFT JOIN catalog.gameplay_revisions g ON g.demo_id=o.demo_id
  AND g.valid_from<=s.snapshot_id AND (g.valid_to IS NULL OR g.valid_to>s.snapshot_id)
LEFT JOIN catalog.player_event_revisions n ON n.demo_id=o.demo_id
  AND n.valid_from<=s.snapshot_id AND (n.valid_to IS NULL OR n.valid_to>s.snapshot_id)
LEFT JOIN catalog.player_chat_revisions c ON c.demo_id=o.demo_id
  AND c.valid_from<=s.snapshot_id AND (c.valid_to IS NULL OR c.valid_to>s.snapshot_id)
WHERE (s.expires_at IS NULL OR s.expires_at>now())
  AND g.gameplay_revision_id IS NOT DISTINCT FROM o.gameplay_revision_id
  AND n.player_event_revision_id IS NOT DISTINCT FROM o.player_event_revision_id
  AND c.chat_revision_id IS NOT DISTINCT FROM o.chat_revision_id
  AND (g.gameplay_revision_id IS NULL OR g.speech_revision_id=o.speech_revision_id)
  AND (n.player_event_revision_id IS NULL OR n.speech_revision_id=o.speech_revision_id)
  AND (c.chat_revision_id IS NULL OR c.speech_revision_id=o.speech_revision_id)
  AND NOT EXISTS (
    SELECT FROM catalog.screenplay_order_revisions other
    JOIN catalog.screenplay_order_seals other_seal ON other_seal.order_revision_id=other.order_revision_id AND other_seal.valid
    WHERE other.order_revision_id<>o.order_revision_id AND other.demo_id=o.demo_id
      AND other.speech_revision_id=o.speech_revision_id
      AND other.gameplay_revision_id IS NOT DISTINCT FROM o.gameplay_revision_id
      AND other.player_event_revision_id IS NOT DISTINCT FROM o.player_event_revision_id
      AND other.chat_revision_id IS NOT DISTINCT FROM o.chat_revision_id
  );
CREATE VIEW catalog.screenplay_source_order_builder AS
SELECT r.snapshot_id,r.demo_id,e.family,e.persisted_id,e.source_event_order,
       r.order_revision_id,r.order_digest
FROM catalog.screenplay_source_order_receipts r
JOIN catalog.screenplay_order_entries e ON e.order_revision_id=r.order_revision_id;
REVOKE ALL ON catalog.screenplay_order_extractors,catalog.screenplay_order_revisions,catalog.screenplay_order_entries,catalog.screenplay_order_seals FROM PUBLIC;
REVOKE ALL ON catalog.screenplay_source_order_builder,catalog.screenplay_source_order_receipts FROM PUBLIC;
REVOKE ALL ON FUNCTION catalog.screenplay_order_entries_digest(bigint),catalog.check_screenplay_order_seal(),catalog.guard_screenplay_order_seal(),catalog.screenplay_order_seal_epoch(),catalog.lock_screenplay_order_sources(),catalog.invalidate_screenplay_order() FROM PUBLIC;
-- Do not let an existing owner's default ACL expose private source positions
-- or executable SECURITY DEFINER functions to an inherited reader role.
DO $$
DECLARE obj record; grantee record;
BEGIN
  FOR obj IN SELECT oid,relowner FROM pg_class WHERE oid IN
    ('catalog.screenplay_order_extractors'::regclass,'catalog.screenplay_order_revisions'::regclass,'catalog.screenplay_order_entries'::regclass,
     'catalog.screenplay_order_seals'::regclass,'catalog.screenplay_source_order_builder'::regclass,
     'catalog.screenplay_source_order_receipts'::regclass) LOOP
    FOR grantee IN SELECT DISTINCT a.grantee FROM pg_class c
      CROSS JOIN LATERAL aclexplode(coalesce(c.relacl,acldefault('r',c.relowner))) a
      WHERE c.oid=obj.oid AND a.grantee<>obj.relowner LOOP
      EXECUTE format('REVOKE ALL ON TABLE %s FROM %s',obj.oid::regclass,
        CASE WHEN grantee.grantee=0 THEN 'PUBLIC' ELSE quote_ident(pg_get_userbyid(grantee.grantee)) END);
    END LOOP;
  END LOOP;
  FOR obj IN SELECT oid,proowner FROM pg_proc WHERE pronamespace='catalog'::regnamespace
    AND proname IN ('screenplay_order_entries_digest','check_screenplay_order_seal','guard_screenplay_order_seal','screenplay_order_seal_epoch','lock_screenplay_order_sources','invalidate_screenplay_order') LOOP
    FOR grantee IN SELECT DISTINCT a.grantee FROM pg_proc p
      CROSS JOIN LATERAL aclexplode(coalesce(p.proacl,acldefault('f',p.proowner))) a
      WHERE p.oid=obj.oid AND a.grantee<>obj.proowner LOOP
      EXECUTE format('REVOKE ALL ON FUNCTION %s FROM %s',obj.oid::regprocedure,
        CASE WHEN grantee.grantee=0 THEN 'PUBLIC' ELSE quote_ident(pg_get_userbyid(grantee.grantee)) END);
    END LOOP;
  END LOOP;
END $$;
INSERT INTO catalog.migrations(version) VALUES (24);
COMMIT;
