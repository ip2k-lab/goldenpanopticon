-- V1 publication-time screenplay chronology. Empty until a trusted builder seals
-- with readers stopped and verifies the one current publication. No reader grants.
BEGIN;
SELECT pg_advisory_xact_lock(hashtext('tf2-catalog-publish'));
-- A public demo can be evidenced by any permitted family, including one with
-- no surviving voice rows. Roster identity still comes only from the manifest.
CREATE OR REPLACE VIEW serve.session_roster WITH (security_barrier=true) AS
SELECT s.snapshot_id,r.demo_id,p.steam_id,p.first_seen_handle
FROM catalog.snapshots s JOIN catalog.revisions r ON r.valid_from<=s.snapshot_id
 AND (r.valid_to IS NULL OR r.valid_to>s.snapshot_id)
JOIN catalog.session_roster p ON p.revision_id=r.revision_id
WHERE (s.expires_at IS NULL OR s.expires_at>clock_timestamp())
 AND NOT EXISTS (SELECT FROM catalog.excluded_speakers e WHERE e.steam_id=p.steam_id)
 AND ((has_table_privilege(current_user,'serve.clips','SELECT') AND EXISTS(SELECT FROM serve.clips c WHERE c.snapshot_id=s.snapshot_id AND c.demo_id=r.demo_id))
 OR (has_table_privilege(current_user,'serve.gameplay_events','SELECT') AND EXISTS(SELECT FROM serve.gameplay_events e WHERE e.snapshot_id=s.snapshot_id AND e.demo_id=r.demo_id))
 OR (has_table_privilege(current_user,'serve.player_events','SELECT') AND EXISTS(SELECT FROM serve.player_events e WHERE e.snapshot_id=s.snapshot_id AND e.demo_id=r.demo_id))
 OR (has_table_privilege(current_user,'serve.player_chat','SELECT') AND EXISTS(SELECT FROM serve.player_chat e WHERE e.snapshot_id=s.snapshot_id AND e.demo_id=r.demo_id)));
-- Private offline-build metadata. The consumer must match speech_revision_id to
-- its exact sealed 024 receipt and independently establish restricted visibility.
CREATE VIEW catalog.screenplay_demo_metadata_builder WITH(security_barrier=true) AS
SELECT s.snapshot_id,r.demo_id,r.revision_id AS speech_revision_id,
 CASE WHEN jsonb_typeof(r.manifest->'source'->'map')='string' THEN r.manifest->'source'->>'map' END AS map,
 CASE WHEN jsonb_typeof(r.manifest->'source'->'session_at')='string' THEN r.manifest->'source'->>'session_at' END AS session_at
FROM catalog.snapshots s JOIN catalog.revisions r ON r.valid_from<=s.snapshot_id
 AND (r.valid_to IS NULL OR r.valid_to>s.snapshot_id)
WHERE s.expires_at IS NULL OR s.expires_at>clock_timestamp();
-- Candidate identities are private build inputs, not evidence of visibility.
-- Include every family so a visible orphan still fails the metadata check.
CREATE VIEW catalog.screenplay_demo_candidates_builder WITH(security_barrier=true) AS
SELECT s.snapshot_id,r.demo_id FROM catalog.snapshots s JOIN catalog.revisions r
 ON r.valid_from<=s.snapshot_id AND (r.valid_to IS NULL OR r.valid_to>s.snapshot_id)
WHERE s.expires_at IS NULL OR s.expires_at>clock_timestamp()
UNION
SELECT s.snapshot_id,r.demo_id FROM catalog.snapshots s JOIN catalog.gameplay_revisions r
 ON r.valid_from<=s.snapshot_id AND (r.valid_to IS NULL OR r.valid_to>s.snapshot_id)
WHERE s.expires_at IS NULL OR s.expires_at>clock_timestamp()
UNION
SELECT s.snapshot_id,r.demo_id FROM catalog.snapshots s JOIN catalog.player_event_revisions r
 ON r.valid_from<=s.snapshot_id AND (r.valid_to IS NULL OR r.valid_to>s.snapshot_id)
WHERE s.expires_at IS NULL OR s.expires_at>clock_timestamp()
UNION
SELECT s.snapshot_id,r.demo_id FROM catalog.snapshots s JOIN catalog.player_chat_revisions r
 ON r.valid_from<=s.snapshot_id AND (r.valid_to IS NULL OR r.valid_to>s.snapshot_id)
WHERE s.expires_at IS NULL OR s.expires_at>clock_timestamp();
REVOKE ALL ON catalog.screenplay_demo_metadata_builder,catalog.screenplay_demo_candidates_builder,serve.session_roster FROM PUBLIC;
CREATE TABLE catalog.screenplay_publications (
 publication_id text PRIMARY KEY CHECK(publication_id ~ '^[a-f0-9]{64}$'),
 publication_key smallint NOT NULL DEFAULT 1 UNIQUE CHECK(publication_key=1),
 schema_version integer NOT NULL DEFAULT 1 CHECK(schema_version=1),
 snapshot_id bigint NOT NULL REFERENCES catalog.snapshots(snapshot_id),
 dump_sha256 text NOT NULL CHECK(dump_sha256 ~ '^[a-f0-9]{64}$'),
 authority_sha256 text NOT NULL CHECK(authority_sha256 ~ '^[a-f0-9]{64}$'),
 content_authority_sha256 text NOT NULL CHECK(content_authority_sha256 ~ '^[a-f0-9]{64}$'),
 formatter_revision text NOT NULL CHECK(length(formatter_revision) BETWEEN 1 AND 128),
 build_scope jsonb NOT NULL CHECK(coalesce(jsonb_typeof(build_scope)='object'
  AND build_scope->>'kind' IN('demo','snapshot')
  AND (build_scope->>'kind'<>'demo' OR (jsonb_typeof(build_scope->'demoId')='string' AND length(build_scope->>'demoId') BETWEEN 1 AND 256)),false)),
 expected_demo_count bigint NOT NULL CHECK(expected_demo_count>=0),
 expected_demo_sha256 text NOT NULL CHECK(expected_demo_sha256 ~ '^[a-f0-9]{64}$'),
 state text NOT NULL DEFAULT 'building' CHECK(state IN ('building','sealed')),
 manifest_sha256 text CHECK(manifest_sha256 ~ '^[a-f0-9]{64}$'),
 entry_count bigint NOT NULL DEFAULT 0 CHECK(entry_count>=0),
 member_count bigint NOT NULL DEFAULT 0 CHECK(member_count>=0),
 built_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 CHECK(state='building' OR manifest_sha256 IS NOT NULL)
);
-- Current-only: a replacement is an offline rebuild, never a parallel generation.
CREATE UNIQUE INDEX screenplay_single_current ON catalog.screenplay_publications((true));
CREATE TABLE catalog.screenplay_demo_ids (
 id integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
 publication_key smallint NOT NULL DEFAULT 1 REFERENCES catalog.screenplay_publications(publication_key) ON DELETE CASCADE CHECK(publication_key=1),
 demo_id text COLLATE "C" NOT NULL UNIQUE CHECK(length(demo_id) BETWEEN 1 AND 256)
);
CREATE TABLE catalog.screenplay_entries_store (
 publication_key smallint NOT NULL DEFAULT 1 REFERENCES catalog.screenplay_publications(publication_key) ON DELETE CASCADE CHECK(publication_key=1),
 variant smallint NOT NULL CHECK(variant IN (0,1)),
 entry_no bigint NOT NULL CHECK(entry_no>0),
 -- Private producer order; public traversal uses dense eligible entry_no only.
 source_event_order bigint NOT NULL CHECK(source_event_order>0),
 session_order text COLLATE "C" NOT NULL,
 demo_key integer NOT NULL REFERENCES catalog.screenplay_demo_ids(id),
 time_ms bigint NOT NULL CHECK(time_ms BETWEEN 0 AND 9007199254740991),
 ordinal bigint NOT NULL CHECK(ordinal BETWEEN 0 AND 9007199254740991),
 entry_type text COLLATE "C" NOT NULL CHECK(entry_type IN ('voice','event','player_event','chat')),
 entry_id text COLLATE "C" NOT NULL CHECK(length(entry_id) BETWEEN 1 AND 256),
 recorded_at timestamptz,
 payload jsonb NOT NULL CHECK(jsonb_typeof(payload)='object' AND octet_length(payload::text)<=1048576),
 PRIMARY KEY(variant,entry_no),
 UNIQUE(variant,demo_key,source_event_order),
 UNIQUE(variant,session_order,demo_key,time_ms,ordinal,entry_type,entry_id)
);
CREATE INDEX screenplay_demo_page ON catalog.screenplay_entries_store(variant,demo_key,entry_no);
CREATE INDEX screenplay_clip_lookup ON catalog.screenplay_entries_store(variant,demo_key,entry_type,entry_id) INCLUDE(entry_no);
CREATE INDEX screenplay_voice_page ON catalog.screenplay_entries_store(variant,entry_no) WHERE entry_type='voice';
CREATE INDEX screenplay_demo_voice_page ON catalog.screenplay_entries_store(variant,demo_key,entry_no) WHERE entry_type='voice';
CREATE INDEX screenplay_day_page ON catalog.screenplay_entries_store(variant,recorded_at,entry_no);
CREATE TABLE catalog.screenplay_members_store (
 publication_key smallint NOT NULL DEFAULT 1 REFERENCES catalog.screenplay_publications(publication_key) ON DELETE CASCADE CHECK(publication_key=1),
 variant smallint NOT NULL,
 steam_id bigint NOT NULL CHECK(steam_id BETWEEN 76561197960265729 AND 76561202255233023),
 entry_no bigint NOT NULL,
 demo_key integer NOT NULL REFERENCES catalog.screenplay_demo_ids(id),
 requires_sides boolean NOT NULL,
 actor_no bigint NOT NULL CHECK(actor_no>0),
 own_no bigint CHECK(own_no>0),
 demo_actor_no bigint NOT NULL CHECK(demo_actor_no>0),
 demo_own_no bigint CHECK(demo_own_no>0),
 CHECK((own_no IS NULL)=requires_sides AND (demo_own_no IS NULL)=requires_sides),
 roles text[] NOT NULL CHECK(cardinality(roles) BETWEEN 1 AND 32 AND array_position(roles,NULL) IS NULL),
 PRIMARY KEY(variant,steam_id,entry_no),
 FOREIGN KEY(variant,entry_no) REFERENCES catalog.screenplay_entries_store ON DELETE CASCADE
);
CREATE UNIQUE INDEX screenplay_actor_page ON catalog.screenplay_members_store(variant,steam_id,actor_no);
CREATE UNIQUE INDEX screenplay_actor_own_page ON catalog.screenplay_members_store(variant,steam_id,own_no) WHERE own_no IS NOT NULL;
CREATE UNIQUE INDEX screenplay_actor_demo_page ON catalog.screenplay_members_store(variant,steam_id,demo_key,demo_actor_no);
CREATE UNIQUE INDEX screenplay_actor_demo_own_page ON catalog.screenplay_members_store(variant,steam_id,demo_key,demo_own_no) WHERE demo_own_no IS NOT NULL;
CREATE INDEX screenplay_actor_voice_page ON catalog.screenplay_members_store(variant,steam_id,entry_no) WHERE roles @> ARRAY['own']::text[];
CREATE INDEX screenplay_actor_demo_voice_page ON catalog.screenplay_members_store(variant,steam_id,demo_key,entry_no) WHERE roles @> ARRAY['own']::text[];
CREATE VIEW catalog.screenplay_entries AS
 SELECT p.publication_id,e.variant,e.entry_no,e.source_event_order,e.session_order,d.demo_id,e.time_ms,e.ordinal,e.entry_type,e.entry_id,e.recorded_at,e.payload
 FROM catalog.screenplay_entries_store e JOIN catalog.screenplay_publications p USING(publication_key) JOIN catalog.screenplay_demo_ids d ON d.id=e.demo_key;
CREATE VIEW catalog.screenplay_members AS
 SELECT p.publication_id,m.variant,m.steam_id::text AS steam_id,m.entry_no,d.demo_id,m.requires_sides,m.actor_no,m.own_no,m.demo_actor_no,m.demo_own_no,m.roles
 FROM catalog.screenplay_members_store m JOIN catalog.screenplay_publications p USING(publication_key) JOIN catalog.screenplay_demo_ids d ON d.id=m.demo_key;
CREATE TABLE catalog.screenplay_actors (
 publication_id text NOT NULL REFERENCES catalog.screenplay_publications ON DELETE CASCADE,
 variant smallint NOT NULL CHECK(variant IN(0,1)),
 steam_id text NOT NULL,
 demo_id text COLLATE "C" NOT NULL,
 sides_count bigint NOT NULL CHECK(sides_count>0),
 own_count bigint NOT NULL CHECK(own_count BETWEEN 0 AND sides_count),
 PRIMARY KEY(publication_id,variant,steam_id,demo_id)
);
CREATE TABLE catalog.screenplay_demos (
 publication_id text NOT NULL REFERENCES catalog.screenplay_publications ON DELETE CASCADE,
 variant smallint NOT NULL CHECK(variant IN(0,1)),
 demo_id text COLLATE "C" NOT NULL,
 first_entry_no bigint,
 last_entry_no bigint,
 entry_count bigint NOT NULL CHECK(entry_count>=0),
 order_revision_id bigint NOT NULL CHECK(order_revision_id>0),
 order_digest text NOT NULL CHECK(order_digest ~ '^[a-f0-9]{64}$'),
 source_completeness text NOT NULL CHECK(source_completeness IN('complete','truncated')),
 last_certain_tick bigint,
 credits jsonb CHECK(credits IS NULL OR jsonb_typeof(credits)='object'),
 finality jsonb NOT NULL CHECK(jsonb_typeof(finality)='array'),
 recorded_at timestamptz,
 map text,
 active_players integer NOT NULL CHECK(active_players>=0),
 family_counts jsonb NOT NULL CHECK(jsonb_typeof(family_counts)='object'),
 -- Typical concurrent roster players (screenplay-occupancy.ts); NULL without timed gameplay.
 average_players integer CHECK(average_players IS NULL OR average_players BETWEEN 0 AND active_players),
 CHECK(coalesce((source_completeness='complete' AND last_certain_tick IS NULL) OR (source_completeness='truncated' AND last_certain_tick IS NOT NULL AND last_certain_tick BETWEEN 0 AND 4294967295),false)),
 CHECK((entry_count=0 AND first_entry_no IS NULL AND last_entry_no IS NULL) OR
  (entry_count>0 AND first_entry_no>0 AND last_entry_no>=first_entry_no AND entry_count=last_entry_no-first_entry_no+1)),
 PRIMARY KEY(publication_id,variant,demo_id)
);
CREATE INDEX screenplay_sessions_page ON catalog.screenplay_demos(publication_id,variant,recorded_at DESC NULLS LAST,demo_id);
-- Source schema cannot assert origin authority. The receiver must replace this
-- empty relation with its current dump/policy/effective-grant authority before
-- granting read access. Empty is a hard refusal, never a fallback path.
CREATE VIEW serve.screenplay_current_authority WITH(security_barrier=true) AS
 SELECT NULL::text AS dump_sha256,NULL::text AS authority_sha256,
 NULL::text AS content_authority_sha256,NULL::bigint AS policy_epoch,
 NULL::timestamptz AS fresh_until,NULL::timestamptz AS observed_at WHERE false;
CREATE FUNCTION catalog.screenplay_child_immutable() RETURNS trigger
 LANGUAGE plpgsql SET search_path=pg_catalog AS $$
DECLARE parent_state text;
BEGIN
 IF TG_OP='UPDATE' AND NEW.publication_id<>OLD.publication_id THEN
  RAISE EXCEPTION 'Cannot move a screenplay row between generations';
 END IF;
 -- Serialize all writes with the parent's seal transition. A writer which was
 -- queued behind sealing observes sealed and refuses, including held sessions.
 SELECT state INTO parent_state FROM catalog.screenplay_publications
 WHERE publication_id=CASE WHEN TG_OP='DELETE' THEN OLD.publication_id ELSE NEW.publication_id END FOR UPDATE;
 IF parent_state IS NULL AND TG_OP='DELETE' THEN RETURN OLD; END IF;
 IF parent_state IS DISTINCT FROM 'building' THEN RAISE EXCEPTION 'Screenplay generation is immutable'; END IF;
 IF TG_OP='DELETE' THEN RETURN OLD; END IF;
 RETURN NEW;
END $$;
CREATE FUNCTION catalog.screenplay_key_child_immutable() RETURNS trigger
 LANGUAGE plpgsql SET search_path=pg_catalog AS $$
DECLARE parent_state text;
BEGIN
 SELECT state INTO parent_state FROM catalog.screenplay_publications
 WHERE publication_key=CASE WHEN TG_OP='DELETE' THEN OLD.publication_key ELSE NEW.publication_key END FOR UPDATE;
 IF parent_state IS NULL AND TG_OP='DELETE' THEN RETURN OLD; END IF;
 IF parent_state IS DISTINCT FROM 'building' THEN RAISE EXCEPTION 'Screenplay generation is immutable'; END IF;
 IF TG_OP='DELETE' THEN RETURN OLD; END IF;
 RETURN NEW;
END $$;
CREATE FUNCTION catalog.screenplay_parent_immutable() RETURNS trigger
 LANGUAGE plpgsql SET search_path=pg_catalog AS $$
DECLARE coverage_bad boolean;order_bad boolean;entry_total bigint;
 actor_bad boolean;rank_bad boolean;member_total bigint;membership_bad boolean;
BEGIN
 IF TG_OP='DELETE' THEN
  IF OLD.state='sealed' THEN
   RAISE EXCEPTION 'Sealed screenplay publication requires an offline rebuild';
  END IF;
  RETURN OLD;
 END IF;
 IF TG_OP='INSERT' AND NEW.state<>'building' THEN RAISE EXCEPTION 'Generation must start building'; END IF;
 IF TG_OP='UPDATE' AND (OLD.state='sealed' OR NEW.publication_id<>OLD.publication_id) THEN
  RAISE EXCEPTION 'Sealed screenplay metadata is immutable';
 END IF;
 IF NEW.state='sealed' THEN
  -- Seal validation reads each store once, on integer keys. publication_key is
  -- CHECKed to 1 and unique, so every stored row belongs to NEW. Text demo and
  -- Steam IDs are joined only after aggregation (one row per demo or actor).
  IF (SELECT count(DISTINCT demo_id) FROM catalog.screenplay_demos WHERE publication_id=NEW.publication_id)<>NEW.expected_demo_count
   OR (NEW.build_scope->>'kind'='demo' AND (NEW.expected_demo_count<>1 OR EXISTS(SELECT FROM catalog.screenplay_demos
    WHERE publication_id=NEW.publication_id AND demo_id<>NEW.build_scope->>'demoId'))) THEN
   RAISE EXCEPTION 'Screenplay publication scope is incomplete';
  END IF;
  -- One ordered pass over (variant,entry_no). A demo's rows are one contiguous
  -- entry range (its demos row asserts count=last-first+1), so the previous row
  -- in variant order is the previous row of the same demo whenever demo_key
  -- matches; a run that no demos row accounts for refuses coverage.
  WITH ordered AS (
   SELECT variant,entry_no,demo_key,entry_type,source_event_order,
    lag(demo_key) OVER w AS previous_demo,lag(source_event_order) OVER w AS previous_order
   FROM catalog.screenplay_entries_store WHERE publication_key=NEW.publication_key
   WINDOW w AS (PARTITION BY variant ORDER BY entry_no)
  ), runs AS (
   SELECT variant,demo_key,count(*) AS n,min(entry_no) AS first,max(entry_no) AS last,
    count(*) FILTER(WHERE entry_type='voice') AS voices,
    coalesce(bool_or(previous_demo=demo_key AND source_event_order<=previous_order),false) AS reversed
   FROM ordered GROUP BY variant,demo_key
  ), demos AS (
   SELECT d.*,k.id AS demo_key FROM catalog.screenplay_demos d
   LEFT JOIN catalog.screenplay_demo_ids k ON k.demo_id=d.demo_id WHERE d.publication_id=NEW.publication_id
  ), variants AS (
   SELECT variant,min(first) AS first,max(last) AS last,sum(n) AS n FROM runs GROUP BY variant
  )
  SELECT
   EXISTS(SELECT FROM demos GROUP BY demo_id HAVING count(*)<>2)
   OR EXISTS(SELECT FROM demos d LEFT JOIN runs r ON r.variant=d.variant AND r.demo_key=d.demo_key
    WHERE d.entry_count<>coalesce(r.n,0) OR d.first_entry_no IS DISTINCT FROM r.first OR d.last_entry_no IS DISTINCT FROM r.last
     -- The sessions table's Lines column is this count: it must be the served clips.
     OR (d.family_counts->>'voice')::bigint IS DISTINCT FROM coalesce(r.voices,0))
   OR EXISTS(SELECT FROM runs r WHERE NOT EXISTS(SELECT FROM demos d WHERE d.variant=r.variant AND d.demo_key=r.demo_key))
   OR EXISTS(SELECT FROM variants WHERE first<>1 OR last<>n),
   EXISTS(SELECT FROM runs WHERE reversed),
   (SELECT coalesce(sum(n),0) FROM runs)
  INTO coverage_bad,order_bad,entry_total;
  IF coverage_bad THEN RAISE EXCEPTION 'Screenplay mode coverage or ranges are incomplete'; END IF;
  IF order_bad THEN RAISE EXCEPTION 'Visible rank reverses authoritative source order'; END IF;
  IF EXISTS(SELECT FROM catalog.screenplay_demos a JOIN catalog.screenplay_demos b USING(publication_id,demo_id)
   WHERE a.publication_id=NEW.publication_id AND a.variant=0 AND b.variant=1
   AND (a.order_revision_id,a.order_digest,a.source_completeness,a.last_certain_tick,a.credits,a.finality,a.recorded_at,a.map,a.active_players,a.family_counts,a.average_players)
    IS DISTINCT FROM (b.order_revision_id,b.order_digest,b.source_completeness,b.last_certain_tick,b.credits,b.finality,b.recorded_at,b.map,b.active_players,b.family_counts,b.average_players)) THEN
   RAISE EXCEPTION 'Presentation modes disagree on source receipt or demo metadata';
  END IF;
  -- demo_key is the demo_id dictionary key, so this is the same pairing.
  IF EXISTS(SELECT FROM catalog.screenplay_entries_store a JOIN catalog.screenplay_entries_store b
    ON b.publication_key=a.publication_key AND b.variant=1 AND b.demo_key=a.demo_key AND b.entry_type=a.entry_type AND b.entry_id=a.entry_id
    WHERE a.publication_key=NEW.publication_key AND a.variant=0
    AND a.source_event_order<>b.source_event_order) THEN
   RAISE EXCEPTION 'Producer source order differs between presentation modes';
  END IF;
  -- One pass over membership in (variant,steam_id,entry_no) order. Every rank is
  -- unique in its scope (unique indexes); once a scope's ranks are exactly 1..n,
  -- chronological order is equivalent to rank = position by entry_no.
  WITH ranked AS (
   SELECT variant,steam_id,demo_key,entry_no,actor_no,own_no,demo_actor_no,demo_own_no,
    actor_no<>row_number() OVER w OR own_no<>count(own_no) OVER w
    OR demo_actor_no<>row_number() OVER wd OR demo_own_no<>count(demo_own_no) OVER wd AS reversed
   FROM catalog.screenplay_members_store WHERE publication_key=NEW.publication_key
   WINDOW w AS (PARTITION BY variant,steam_id ORDER BY entry_no ROWS UNBOUNDED PRECEDING),
    wd AS (PARTITION BY variant,steam_id,demo_key ORDER BY entry_no ROWS UNBOUNDED PRECEDING)
  ), scopes AS (
   SELECT variant,steam_id,demo_key,count(*) AS sides_count,
    count(own_no) AS own_count,min(actor_no) AS first,max(actor_no) AS last,min(own_no) AS own_first,max(own_no) AS own_last,
    count(demo_own_no) AS demo_own_count,min(demo_actor_no) AS demo_first,max(demo_actor_no) AS demo_last,
    min(demo_own_no) AS demo_own_first,max(demo_own_no) AS demo_own_last,
    min(entry_no) AS first_entry,max(entry_no) AS last_entry,coalesce(bool_or(reversed),false) AS reversed
   FROM ranked GROUP BY variant,steam_id,demo_key
  ), actual AS (
   SELECT variant,steam_id::text AS steam_id,''::text AS demo_id,sum(sides_count) AS sides_count,sum(own_count) AS own_count,
    min(first) AS first,max(last) AS last,min(own_first) AS own_first,max(own_last) AS own_last
   FROM scopes GROUP BY variant,steam_id
   UNION ALL
   SELECT s.variant,s.steam_id::text,k.demo_id,s.sides_count,s.demo_own_count,s.demo_first,s.demo_last,s.demo_own_first,s.demo_own_last
   FROM scopes s JOIN catalog.screenplay_demo_ids k ON k.id=s.demo_key
  ), expected AS (SELECT * FROM catalog.screenplay_actors WHERE publication_id=NEW.publication_id)
  SELECT
   EXISTS(SELECT FROM actual a FULL JOIN expected e USING(variant,steam_id,demo_id)
    WHERE a.sides_count IS DISTINCT FROM e.sides_count OR a.own_count IS DISTINCT FROM e.own_count
     OR a.first<>1 OR a.last<>a.sides_count
     OR (a.own_count>0 AND (a.own_first<>1 OR a.own_last<>a.own_count))),
   EXISTS(SELECT FROM scopes WHERE reversed),
   (SELECT coalesce(sum(sides_count),0) FROM scopes),
   -- Coverage proved each demo's entries are exactly its demos range, so a
   -- member's entry has the member's demo iff its entry_no is in that range.
   EXISTS(SELECT FROM scopes s JOIN catalog.screenplay_demo_ids k ON k.id=s.demo_key
    LEFT JOIN catalog.screenplay_demos d ON d.publication_id=NEW.publication_id AND d.variant=s.variant AND d.demo_id=k.demo_id
    WHERE d.first_entry_no IS NULL OR s.first_entry<d.first_entry_no OR s.last_entry>d.last_entry_no)
  INTO actor_bad,rank_bad,member_total,membership_bad;
  IF actor_bad THEN RAISE EXCEPTION 'Actor counts or dense scope ranks are incomplete'; END IF;
  IF rank_bad THEN RAISE EXCEPTION 'Actor rank reverses visible chronology'; END IF;
  IF NEW.entry_count<>entry_total OR NEW.member_count<>member_total OR membership_bad
  THEN RAISE EXCEPTION 'Screenplay manifest counts or membership mismatch'; END IF;
 END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER screenplay_entries_immutable BEFORE INSERT OR UPDATE OR DELETE ON catalog.screenplay_entries_store
 FOR EACH ROW EXECUTE FUNCTION catalog.screenplay_key_child_immutable();
CREATE TRIGGER screenplay_members_immutable BEFORE INSERT OR UPDATE OR DELETE ON catalog.screenplay_members_store
 FOR EACH ROW EXECUTE FUNCTION catalog.screenplay_key_child_immutable();
CREATE TRIGGER screenplay_demo_ids_immutable BEFORE INSERT OR UPDATE OR DELETE ON catalog.screenplay_demo_ids
 FOR EACH ROW EXECUTE FUNCTION catalog.screenplay_key_child_immutable();
CREATE TRIGGER screenplay_demos_immutable BEFORE INSERT OR UPDATE OR DELETE ON catalog.screenplay_demos
 FOR EACH ROW EXECUTE FUNCTION catalog.screenplay_child_immutable();
CREATE TRIGGER screenplay_actors_immutable BEFORE INSERT OR UPDATE OR DELETE ON catalog.screenplay_actors
 FOR EACH ROW EXECUTE FUNCTION catalog.screenplay_child_immutable();
CREATE TRIGGER screenplay_publications_immutable BEFORE INSERT OR UPDATE OR DELETE ON catalog.screenplay_publications
 FOR EACH ROW EXECUTE FUNCTION catalog.screenplay_parent_immutable();
REVOKE ALL ON FUNCTION catalog.screenplay_child_immutable(),catalog.screenplay_key_child_immutable(),catalog.screenplay_parent_immutable() FROM PUBLIC;
CREATE VIEW serve.screenplay_publications WITH(security_barrier=true) AS
 SELECT p.publication_id,p.schema_version,p.snapshot_id,p.build_scope,p.entry_count FROM catalog.screenplay_publications p
 JOIN serve.snapshots s ON s.snapshot_id=p.snapshot_id

 CROSS JOIN serve.screenplay_current_authority current_authority
 WHERE p.state='sealed'
 -- Epoch is audit metadata, not semantic authority: unrelated additive
 -- publications must not invalidate an unchanged selected visibility set.
 AND current_authority.dump_sha256=p.dump_sha256
 AND current_authority.authority_sha256=p.authority_sha256
 AND current_authority.content_authority_sha256=p.content_authority_sha256
 AND current_authority.observed_at IS NOT NULL
 AND current_authority.fresh_until>current_authority.observed_at
 AND (s.expires_at IS NULL OR s.expires_at>clock_timestamp());
-- Narrow guarded voice keys let an ordered, limited scan finish before dictionary
-- and payload hydration. Member keys expose only own-role voice membership. A missing current parent produces no rows.
CREATE VIEW serve.screenplay_entry_keys WITH(security_barrier=true) AS
 SELECT (SELECT publication_id FROM serve.screenplay_publications) AS publication_id,
 e.variant,e.demo_key,e.entry_no,e.entry_type,e.recorded_at
 FROM catalog.screenplay_entries_store e
 WHERE e.entry_type='voice' AND e.publication_key=(SELECT p.publication_key FROM catalog.screenplay_publications p
  WHERE p.publication_id=(SELECT publication_id FROM serve.screenplay_publications))
 ORDER BY e.variant,e.entry_no;
CREATE VIEW serve.screenplay_member_keys WITH(security_barrier=true) AS
 SELECT (SELECT publication_id FROM serve.screenplay_publications) AS publication_id,
 m.variant,m.demo_key,m.steam_id AS steam_id_key,m.entry_no,m.roles
 FROM catalog.screenplay_members_store m
 WHERE m.roles @> ARRAY['own']::text[] AND m.publication_key=(SELECT p.publication_key FROM catalog.screenplay_publications p
  WHERE p.publication_id=(SELECT publication_id FROM serve.screenplay_publications))
 ORDER BY m.variant,m.steam_id,m.entry_no;
CREATE VIEW serve.screenplay_entry_keys_reverse WITH(security_barrier=true) AS
 SELECT (SELECT publication_id FROM serve.screenplay_publications) AS publication_id,
 e.variant,e.demo_key,e.entry_no,e.entry_type,e.recorded_at
 FROM catalog.screenplay_entries_store e
 WHERE e.entry_type='voice' AND e.publication_key=(SELECT p.publication_key FROM catalog.screenplay_publications p
  WHERE p.publication_id=(SELECT publication_id FROM serve.screenplay_publications))
 ORDER BY e.variant DESC,e.entry_no DESC;
CREATE VIEW serve.screenplay_demo_entry_keys WITH(security_barrier=true) AS
 SELECT (SELECT publication_id FROM serve.screenplay_publications) AS publication_id,
 e.variant,e.demo_key,e.entry_no,e.entry_type,e.recorded_at
 FROM catalog.screenplay_entries_store e
 WHERE e.entry_type='voice' AND e.publication_key=(SELECT p.publication_key FROM catalog.screenplay_publications p
  WHERE p.publication_id=(SELECT publication_id FROM serve.screenplay_publications))
 ORDER BY e.variant,e.demo_key,e.entry_no;
CREATE VIEW serve.screenplay_demo_entry_keys_reverse WITH(security_barrier=true) AS
 SELECT (SELECT publication_id FROM serve.screenplay_publications) AS publication_id,
 e.variant,e.demo_key,e.entry_no,e.entry_type,e.recorded_at
 FROM catalog.screenplay_entries_store e
 WHERE e.entry_type='voice' AND e.publication_key=(SELECT p.publication_key FROM catalog.screenplay_publications p
  WHERE p.publication_id=(SELECT publication_id FROM serve.screenplay_publications))
 ORDER BY e.variant DESC,e.demo_key DESC,e.entry_no DESC;
CREATE VIEW serve.screenplay_member_keys_reverse WITH(security_barrier=true) AS
 SELECT (SELECT publication_id FROM serve.screenplay_publications) AS publication_id,
 m.variant,m.demo_key,m.steam_id AS steam_id_key,m.entry_no,m.roles
 FROM catalog.screenplay_members_store m
 WHERE m.roles @> ARRAY['own']::text[] AND m.publication_key=(SELECT p.publication_key FROM catalog.screenplay_publications p
  WHERE p.publication_id=(SELECT publication_id FROM serve.screenplay_publications))
 ORDER BY m.variant DESC,m.steam_id DESC,m.entry_no DESC;
CREATE VIEW serve.screenplay_demo_member_keys WITH(security_barrier=true) AS
 SELECT (SELECT publication_id FROM serve.screenplay_publications) AS publication_id,
 m.variant,m.demo_key,m.steam_id AS steam_id_key,m.entry_no,m.roles
 FROM catalog.screenplay_members_store m
 WHERE m.roles @> ARRAY['own']::text[] AND m.publication_key=(SELECT p.publication_key FROM catalog.screenplay_publications p
  WHERE p.publication_id=(SELECT publication_id FROM serve.screenplay_publications))
 ORDER BY m.variant,m.steam_id,m.demo_key,m.entry_no;
CREATE VIEW serve.screenplay_demo_member_keys_reverse WITH(security_barrier=true) AS
 SELECT (SELECT publication_id FROM serve.screenplay_publications) AS publication_id,
 m.variant,m.demo_key,m.steam_id AS steam_id_key,m.entry_no,m.roles
 FROM catalog.screenplay_members_store m
 WHERE m.roles @> ARRAY['own']::text[] AND m.publication_key=(SELECT p.publication_key FROM catalog.screenplay_publications p
  WHERE p.publication_id=(SELECT publication_id FROM serve.screenplay_publications))
 ORDER BY m.variant DESC,m.steam_id DESC,m.demo_key DESC,m.entry_no DESC;
CREATE VIEW serve.screenplay_entries WITH(security_barrier=true) AS
 SELECT p.publication_id,e.variant,e.entry_no,e.session_order,d.demo_id,e.time_ms,e.ordinal,e.entry_type,e.entry_id,e.recorded_at,e.payload,e.demo_key
 FROM catalog.screenplay_entries_store e JOIN catalog.screenplay_publications p USING(publication_key) JOIN catalog.screenplay_demo_ids d ON d.id=e.demo_key
 WHERE p.publication_id=(SELECT publication_id FROM serve.screenplay_publications);
CREATE VIEW serve.screenplay_members WITH(security_barrier=true) AS
 SELECT p.publication_id,m.variant,m.steam_id::text AS steam_id,m.entry_no,d.demo_id,m.requires_sides,m.actor_no,m.own_no,m.demo_actor_no,m.demo_own_no,m.roles,m.demo_key,m.steam_id AS steam_id_key
 FROM catalog.screenplay_members_store m JOIN catalog.screenplay_publications p USING(publication_key) JOIN catalog.screenplay_demo_ids d ON d.id=m.demo_key
 WHERE p.publication_id=(SELECT publication_id FROM serve.screenplay_publications);
CREATE VIEW serve.screenplay_demos WITH(security_barrier=true) AS
 SELECT d.publication_id,d.variant,d.demo_id,d.first_entry_no,d.last_entry_no,d.entry_count,d.source_completeness,d.last_certain_tick,d.credits,d.finality,d.recorded_at,d.map,d.active_players,d.family_counts,d.average_players,k.id AS demo_key FROM catalog.screenplay_demos d JOIN catalog.screenplay_demo_ids k USING(demo_id)
 WHERE d.publication_id=(SELECT publication_id FROM serve.screenplay_publications);
REVOKE ALL ON catalog.screenplay_demo_ids,catalog.screenplay_entries_store,catalog.screenplay_members_store,catalog.screenplay_actors,catalog.screenplay_publications,catalog.screenplay_entries,catalog.screenplay_members,catalog.screenplay_demos FROM PUBLIC;
CREATE VIEW serve.screenplay_actors WITH(security_barrier=true) AS
 SELECT a.* FROM catalog.screenplay_actors a WHERE a.publication_id=(SELECT publication_id FROM serve.screenplay_publications);
CREATE VIEW serve.screenplay_sessions WITH(security_barrier=true) AS
 SELECT p.snapshot_id,d.demo_id,d.recorded_at,d.map,d.active_players,d.entry_count,d.average_players,
  (d.family_counts->>'voice')::bigint AS lines
 FROM serve.screenplay_demos d JOIN serve.screenplay_publications p USING(publication_id)
 WHERE d.variant=1 AND d.entry_count>0;
REVOKE ALL ON serve.screenplay_sessions,serve.screenplay_actors,serve.screenplay_current_authority,serve.screenplay_publications,serve.screenplay_entry_keys,serve.screenplay_entry_keys_reverse,serve.screenplay_demo_entry_keys,serve.screenplay_demo_entry_keys_reverse,serve.screenplay_member_keys,serve.screenplay_member_keys_reverse,serve.screenplay_demo_member_keys,serve.screenplay_demo_member_keys_reverse,serve.screenplay_entries,serve.screenplay_members,serve.screenplay_demos FROM PUBLIC;
INSERT INTO catalog.migrations(version) VALUES(21);
COMMIT;
