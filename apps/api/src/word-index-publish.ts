import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import type { Pool } from 'pg';
import { tokenizeRemix } from './remix-tokenize.js';
import { validatePolicy, targetBinding, type DirectoryInventory, type PolicyInputs } from './player-directory-publish.js';
/** Offline authenticated input only; never a public response budget. */
export const WORD_INDEX_MAX_BYTES = 16 * 1024 * 1024;
export type WordIndexPayload = {
    format: 'tf2-word-index-v3';
    snapshot_id: string;
    dump_sha256: string | null;
    policy_inputs: PolicyInputs;
    demos: string[];
    recordings: number;
    content_sha256: string;
    search_recordings: number;
    search_content_sha256: string;
};
type Word = [
    word: string,
    sort: string,
    positions: number[]
];
const hex = /^[a-f0-9]{64}$/;
const player = (v: string) => /^76561[0-9]{12}$/.test(v) && v >= '76561197960265729' && v <= '76561202255233023';
export const wordSort = (word: string) => Buffer.from(word, 'utf16le').swap16().toString('hex');
export function indexTranscript(text: string): Word[] {
    const words = new Map<string, number[]>();
    tokenizeRemix(text).forEach((t, i) => { const positions = words.get(t.normalized) ?? []; positions.push(i); words.set(t.normalized, positions); });
    return [...words].sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0).map(([word, positions]) => [word, wordSort(word), positions]);
}
export function validateWordIndex(value: unknown): asserts value is WordIndexPayload {
    const p = value as WordIndexPayload;
    assert.ok(p?.format === 'tf2-word-index-v3' && /^[0-9]{1,19}$/.test(p.snapshot_id) && typeof p.dump_sha256 === 'string' && hex.test(p.dump_sha256));
    validatePolicy(p.policy_inputs, p.snapshot_id);
    assert.ok(Array.isArray(p.demos) && p.demos.length <= 10000 && p.demos.every((d, i) => hex.test(d) && !p.policy_inputs.blocked.includes(d) && (i === 0 || p.demos[i - 1] < d)));
    assert.ok(Number.isSafeInteger(p.recordings) && p.recordings >= 0 && p.recordings <= 10000000 && hex.test(p.content_sha256));
    assert.ok(Number.isSafeInteger(p.search_recordings) && p.search_recordings >= p.recordings && p.search_recordings <= 10000000 && hex.test(p.search_content_sha256));
    assert.ok(Buffer.byteLength(JSON.stringify(p)) <= WORD_INDEX_MAX_BYTES, 'Word index byte bound exceeded');
}
/** Canonical digest: UTF8 JSON tuples [clip_id,steam_id,sha256(transcript)]
 * for words, or [clip_id,audio_bytes_decimal_string,sha256(transcript)] for search,
 * ordered by clip_id in UTF8 byte order, each followed by one LF. */
export function wordContentDigest(rows: [
    string,
    string,
    string
][]) {
    const hash = createHash('sha256');
    for (const row of rows.sort((a, b) => Buffer.compare(Buffer.from(a[0]), Buffer.from(b[0]))))
        hash.update(JSON.stringify(row) + '\n');
    return hash.digest('hex');
}
export async function generateWordIndex(pool: Pool, inventory: DirectoryInventory, exportedSnapshot: string, boundDump?: string): Promise<WordIndexPayload> {
    assert.match(exportedSnapshot, /^[0-9A-Fa-f]+-[0-9A-Fa-f]+-[0-9]+$/);
    validatePolicy(inventory.policy_inputs, inventory.snapshot_id);
    assert.ok(inventory.candidates.length <= 10000 && inventory.candidates.every((d, i) => hex.test(d) && (i === 0 || inventory.candidates[i - 1] < d)));
    const db = await pool.connect();
    let discard = false;
    try {
        await db.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
        await db.query(`SET TRANSACTION SNAPSHOT '${exportedSnapshot}'`);
        await db.query("SET LOCAL statement_timeout='5s';SET LOCAL jit=off");
        const identity = (await db.query('SELECT current_user,session_user')).rows[0];
        assert.equal(identity.current_user, 'tf2_api');
        assert.equal(identity.session_user, 'tf2_api');
        assert.equal(String((await db.query('SELECT epoch::text FROM serve.policy')).rows[0]?.epoch), inventory.policy_epoch, 'Source policy changed');
        assert.equal((await db.query('SELECT FROM serve.snapshots WHERE snapshot_id=$1', [inventory.snapshot_id])).rowCount, 1, 'Source snapshot unavailable');
        if (boundDump)
            assert.match(boundDump, hex);
        // The capture owns this exported snapshot, readiness proof and privileged
        // policy inventory. The source has no receiver publication/authority views.
        // Bind the capture's completed dump digest here; targetBinding independently
        // verifies its policy, demo coverage and selected publication on installation.
        const demos: string[] = [], recordings: [
            string,
            string,
            string
        ][] = [], search: [string, string, string][] = [];
        for (const demo of inventory.candidates) {
            if (inventory.policy_inputs.blocked.includes(demo))
                continue;
            const visible = (await db.query(`SELECT EXISTS(SELECT FROM serve.clips WHERE snapshot_id=$1 AND demo_id=$2)
    OR EXISTS(SELECT FROM serve.player_chat WHERE snapshot_id=$1 AND demo_id=$2)
    OR EXISTS(SELECT FROM serve.gameplay_events WHERE snapshot_id=$1 AND demo_id=$2)
    OR EXISTS(SELECT FROM serve.player_events WHERE snapshot_id=$1 AND demo_id=$2) AS visible`, [inventory.snapshot_id, demo])).rows[0].visible;
            if (!visible)
                continue;
            demos.push(demo);
            let after = '';
            for (;;) {
                const rows = (await db.query(`SELECT clip_id,steam_id,transcript,audio_bytes::text AS audio_bytes FROM serve.clips WHERE snapshot_id=$1 AND demo_id=$2 AND clip_id COLLATE "C">$3 COLLATE "C" ORDER BY clip_id COLLATE "C" LIMIT 512`, [inventory.snapshot_id, demo, after])).rows;
                if (!rows.length)
                    break;
                for (const row of rows) {
                    after = row.clip_id;
                    assert.match(row.audio_bytes, /^(0|[1-9][0-9]*)$/);
                    const transcriptHash = createHash('sha256').update(row.transcript ?? '').digest('hex');
                    search.push([row.clip_id, row.audio_bytes, transcriptHash]);
                    assert.ok(search.length <= 10000000, 'Search recording bound exceeded');
                    if (!row.steam_id || !player(row.steam_id))
                        continue;
                    recordings.push([row.clip_id, row.steam_id, transcriptHash]);
                    assert.ok(recordings.length <= 10000000, 'Word index recording bound exceeded');
                }
            }
        }
        assert.equal(String((await db.query('SELECT epoch::text FROM serve.policy')).rows[0]?.epoch), inventory.policy_epoch, 'Source policy changed');
        assert.equal((await db.query('SELECT FROM serve.snapshots WHERE snapshot_id=$1', [inventory.snapshot_id])).rowCount, 1, 'Source snapshot unavailable');
        const result: WordIndexPayload = { format: 'tf2-word-index-v3', snapshot_id: inventory.snapshot_id, dump_sha256: boundDump ?? null, policy_inputs: inventory.policy_inputs, demos, recordings: recordings.length, content_sha256: wordContentDigest(recordings), search_recordings: search.length, search_content_sha256: wordContentDigest(search) };
        validateWordIndex({ ...result, dump_sha256: '0'.repeat(64) });
        await db.query('COMMIT');
        return result;
    }
    catch (error) {
        try {
            await db.query('ROLLBACK');
        }
        catch {
            discard = true;
        }
        throw error;
    }
    finally {
        db.release(discard);
    }
}
export const WORD_INDEX_SCHEMA_SQL = `
CREATE SCHEMA IF NOT EXISTS origin_private;
CREATE TABLE origin_private.word_index_builds(
 generation_key integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
 index_id text NOT NULL,publication_id text NOT NULL,recordings integer NOT NULL,content_sha256 text NOT NULL,
 search_recordings integer,postings integer,frequencies integer,CHECK ((postings IS NULL)=(frequencies IS NULL)),UNIQUE(index_id,publication_id));
CREATE TABLE origin_private.search_recordings(
 generation_key integer NOT NULL REFERENCES origin_private.word_index_builds,clip_id text NOT NULL,
 audio_bytes bigint NOT NULL CHECK(audio_bytes>=0),search_vector tsvector NOT NULL,
 PRIMARY KEY(generation_key,clip_id));
CREATE INDEX search_recordings_vector ON origin_private.search_recordings USING gin(search_vector);
CREATE TABLE origin_private.word_indexes(singleton boolean PRIMARY KEY CHECK(singleton),
 generation_key integer NOT NULL UNIQUE REFERENCES origin_private.word_index_builds);
CREATE TABLE origin_private.word_index_retired(selected_key integer NOT NULL,generation_key integer NOT NULL,PRIMARY KEY(selected_key,generation_key));
CREATE TABLE origin_private.word_postings(generation_key integer NOT NULL,steam_id bigint NOT NULL,word text NOT NULL,entry_no bigint NOT NULL,demo_key integer NOT NULL,day text NOT NULL,positions integer[] NOT NULL,sort_key text NOT NULL,
 PRIMARY KEY(generation_key,steam_id,word,entry_no));
CREATE INDEX word_postings_demo ON origin_private.word_postings(generation_key,steam_id,word,demo_key,entry_no);
CREATE INDEX word_postings_day ON origin_private.word_postings(generation_key,steam_id,word,day,entry_no);
CREATE TABLE origin_private.word_frequencies(generation_key integer NOT NULL,steam_id bigint NOT NULL,demo_key integer NOT NULL,day text NOT NULL,word text NOT NULL,count bigint NOT NULL,sort_key text NOT NULL,
 PRIMARY KEY(generation_key,steam_id,demo_key,day,word));
CREATE INDEX word_frequencies_top ON origin_private.word_frequencies(generation_key,steam_id,demo_key,day,count DESC,sort_key COLLATE "C");
CREATE TABLE origin_private.word_scopes(generation_key integer NOT NULL,steam_id bigint NOT NULL,demo_key integer NOT NULL,day text NOT NULL,total_tokens bigint NOT NULL,distinct_tokens bigint NOT NULL,
 PRIMARY KEY(generation_key,steam_id,demo_key,day));
CREATE VIEW serve.word_indexes WITH(security_barrier=true) AS
 SELECT b.publication_id,b.index_id,b.index_id AS payload_sha256,p.snapshot_id,b.generation_key
 FROM origin_private.word_indexes i JOIN origin_private.word_index_builds b USING(generation_key)
 JOIN serve.screenplay_publications p USING(publication_id) WHERE p.build_scope->>'kind'='snapshot' AND b.postings IS NOT NULL AND b.search_recordings IS NOT NULL;
CREATE VIEW serve.search_recordings WITH(security_barrier=true) AS
 SELECT i.snapshot_id,w.clip_id,w.audio_bytes,w.search_vector
 FROM origin_private.search_recordings w JOIN serve.word_indexes i USING(generation_key);
CREATE VIEW serve.word_frequencies WITH(security_barrier=true) AS SELECT i.publication_id,w.* FROM origin_private.word_frequencies w JOIN serve.word_indexes i USING(generation_key);
CREATE VIEW serve.word_postings WITH(security_barrier=true) AS SELECT i.publication_id,w.* FROM origin_private.word_postings w JOIN serve.word_indexes i USING(generation_key);
CREATE VIEW serve.word_scopes WITH(security_barrier=true) AS SELECT i.publication_id,w.* FROM origin_private.word_scopes w JOIN serve.word_indexes i USING(generation_key);
REVOKE ALL ON origin_private.search_recordings,origin_private.word_indexes,origin_private.word_index_retired,origin_private.word_index_builds,origin_private.word_postings,origin_private.word_frequencies,origin_private.word_scopes FROM PUBLIC,tf2_api;
REVOKE ALL ON serve.search_recordings,serve.word_indexes,serve.word_postings,serve.word_frequencies,serve.word_scopes FROM PUBLIC;
GRANT SELECT ON serve.search_recordings,serve.word_indexes,serve.word_postings,serve.word_frequencies,serve.word_scopes TO tf2_api;`;
function input(body: Buffer, sha: string) {
    assert.ok(body.length <= WORD_INDEX_MAX_BYTES && hex.test(sha));
    assert.equal(createHash('sha256').update(body).digest('hex'), sha);
    const p: unknown = JSON.parse(body.toString('utf8'));
    validateWordIndex(p);
    return p;
}
async function bound(db: import('pg').PoolClient, p: WordIndexPayload) {
    await db.query('SET ROLE tf2_api');
    try {
        return await targetBinding(db, p);
    }
    finally {
        await db.query('RESET ROLE');
    }
}
/** All callers hold the stage lock. The selector protects the current generation
 * throughout retries, even if a prior cleanup was interrupted. */
async function removeUnselected(db: import('pg').PoolClient, keys: number[]) {
    if (!keys.length) return;
    for (const table of ['search_recordings', 'word_postings', 'word_frequencies', 'word_scopes', 'word_index_builds']) {
        await db.query(`DELETE FROM origin_private.${table} w WHERE w.generation_key=ANY($1::integer[])
            AND NOT EXISTS(SELECT FROM origin_private.word_indexes i WHERE i.generation_key=w.generation_key)`, [keys]);
    }
    await db.query('DELETE FROM origin_private.word_index_retired WHERE selected_key=ANY($1::integer[]) OR generation_key=ANY($1::integer[])', [keys]);
}
/** Long offline preparation. Caller deliberately does not hold receiver.lock.
 * Only the final selector transaction makes staged rows readable. */
export async function stageWordIndex(pool: Pool, body: Buffer, sha: string) {
    const p = input(body, sha), db = await pool.connect();
    let locked = false;
    let generation: number | undefined;
    try {
        await db.query("SET statement_timeout=0;SET lock_timeout='5s';SET jit=off");
        await db.query("SELECT pg_advisory_lock(hashtext('tf2-word-index-stage'))");
        locked = true;
        if (!(await db.query("SELECT to_regclass('origin_private.word_indexes') IS NOT NULL AS ready")).rows[0].ready) {
            await db.query('BEGIN;SET LOCAL ROLE tf2_db_owner');
            try {
                await db.query(WORD_INDEX_SCHEMA_SQL);
                await db.query('COMMIT');
            }
            catch (e) {
                await db.query('ROLLBACK');
                throw e;
            }
        }
        const publication = await bound(db, p);
        // A crashed writer leaves a build without counts. A different current
        // parent supersedes even a completed, never-selected candidate.
        const abandoned = await db.query(`SELECT b.generation_key FROM origin_private.word_index_builds b
            LEFT JOIN origin_private.word_indexes i USING(generation_key)
            WHERE i.generation_key IS NULL AND (b.postings IS NULL OR b.search_recordings IS NULL OR b.publication_id<>$1)`, [publication]);
        await removeUnselected(db, abandoned.rows.map(row => row.generation_key));
        const existing = (await db.query('SELECT * FROM origin_private.word_index_builds WHERE index_id=$1 AND publication_id=$2 AND postings IS NOT NULL AND search_recordings IS NOT NULL', [sha, publication])).rows[0];
        if (existing)
            return { ok: true, stage: 'ready', word_index_sha256: sha, publication_id: publication, recordings: existing.recordings, postings: existing.postings, frequencies: existing.frequencies };
        generation = (await db.query(`INSERT INTO origin_private.word_index_builds(index_id,publication_id,recordings,content_sha256)
            VALUES($1,$2,$3,$4) RETURNING generation_key`, [sha, publication, p.recordings, p.content_sha256])).rows[0].generation_key;
        // Spool the sealed voice population once inside PostgreSQL, then transfer
        // bounded batches. No per-page source scan or whole-vocabulary JSON buffer.
        await db.query(`CREATE TEMP TABLE word_entries ON COMMIT PRESERVE ROWS AS SELECT e.entry_no,e.demo_key,coalesce(to_char(e.recorded_at AT TIME ZONE 'UTC','YYYY-MM-DD'),'') AS day,e.entry_id AS clip_id,e.payload->'line'->>'steam_id' AS steam_id,e.payload->'line'->>'transcript' AS transcript
   FROM serve.screenplay_entries e WHERE e.publication_id=$1 AND e.variant=0 AND e.entry_type='voice' AND (e.payload->'line'->>'steam_id') ~ '^76561[0-9]{12}$' AND (e.payload->'line'->>'steam_id') BETWEEN '76561197960265729' AND '76561202255233023'`, [publication]);
        await db.query('CREATE UNIQUE INDEX ON word_entries(clip_id COLLATE "C")');
        const digest = createHash('sha256');
        let after = '', recordings = 0;
        for (;;) {
            const rows = (await db.query('SELECT * FROM word_entries WHERE clip_id COLLATE "C">$1 COLLATE "C" ORDER BY clip_id COLLATE "C" LIMIT 512', [after])).rows;
            if (!rows.length)
                break;
            const postings: unknown[] = [];
            for (const r of rows) {
                const transcript = r.transcript ?? '';
                digest.update(JSON.stringify([r.clip_id, r.steam_id, createHash('sha256').update(transcript).digest('hex')]) + '\n');
                recordings++;
                for (const [word, sort, positions] of indexTranscript(transcript))
                    postings.push([r.steam_id, word, r.entry_no, r.demo_key, r.day, positions, sort]);
                after = r.clip_id;
            }
            await db.query(`INSERT INTO origin_private.word_postings SELECT $1,(r->>0)::bigint,r->>1,(r->>2)::bigint,(r->>3)::integer,r->>4,ARRAY(SELECT jsonb_array_elements_text(r->5)::integer),r->>6 FROM jsonb_array_elements($2::jsonb) r`, [generation, JSON.stringify(postings)]);
        }
        assert.equal(recordings, p.recordings, 'Word index sealed recording count mismatch');
        assert.equal(digest.digest('hex'), p.content_sha256, 'Word index sealed transcript mismatch');
        // The word population omits unidentified speakers. Native search covers
        // every visible clip and independently proves transcript AND byte inputs
        // against the authenticated same-snapshot source receipt.
        const searchDigest = createHash('sha256');
        let searchRecordings = 0;
        // The API has neither TEMP nor write privileges. Keep the protected
        // cursor under that role, but write each bounded batch as the installer.
        // One repeatable-read cursor avoids rescanning source joins per batch.
        await db.query('BEGIN ISOLATION LEVEL REPEATABLE READ');
        try {
            await db.query('SET LOCAL ROLE tf2_api');
            await db.query(`DECLARE search_input NO SCROLL CURSOR FOR
                SELECT clip_id,audio_bytes::text AS audio_bytes,
                  to_tsvector('simple',normalize(coalesce(transcript,''),NFKC))::text AS search_vector,
                  encode(sha256(convert_to(coalesce(transcript,''),'UTF8')),'hex') AS transcript_sha256
                FROM serve.clips WHERE snapshot_id=$1 ORDER BY clip_id COLLATE "C"`, [p.snapshot_id]);
            for (;;) {
                const rows = (await db.query('FETCH FORWARD 512 FROM search_input')).rows;
                if (!rows.length) break;
                const batch: [string,string,string][] = [];
                for (const row of rows) {
                    searchDigest.update(JSON.stringify([row.clip_id,row.audio_bytes,row.transcript_sha256]) + '\n');
                    searchRecordings++;
                    batch.push([row.clip_id,row.audio_bytes,row.search_vector]);
                }
                assert.ok(searchRecordings <= p.search_recordings, 'Search recording count mismatch');
                await db.query('RESET ROLE');
                await db.query(`INSERT INTO origin_private.search_recordings
                    SELECT $1,r->>0,(r->>1)::bigint,(r->>2)::tsvector FROM jsonb_array_elements($2::jsonb) r`,
                    [generation,JSON.stringify(batch)]);
                await db.query('SET LOCAL ROLE tf2_api');
            }
            await db.query('CLOSE search_input;RESET ROLE');
            assert.equal(searchRecordings, p.search_recordings, 'Search recording count mismatch');
            assert.equal(searchDigest.digest('hex'), p.search_content_sha256, 'Search content mismatch');
            await db.query('COMMIT');
        } catch (error) {
            await db.query('ROLLBACK');
            throw error;
        }
        // Positive catalog demo keys name real demos; zero denotes the all-demo rollup.
        await db.query(`INSERT INTO origin_private.word_frequencies
            SELECT generation_key,steam_id,s.demo_key,s.day,word,sum(cardinality(positions)),min(sort_key)
            FROM origin_private.word_postings p CROSS JOIN LATERAL (VALUES (0),(p.demo_key)) AS d(demo_key)
            CROSS JOIN LATERAL (SELECT d.demo_key,''::text AS day UNION ALL SELECT d.demo_key,p.day WHERE p.day<>'') s
            WHERE generation_key=$1 GROUP BY generation_key,steam_id,s.demo_key,s.day,word`, [generation]);
        await db.query(`INSERT INTO origin_private.word_scopes SELECT generation_key,steam_id,demo_key,day,sum(count),count(*)
            FROM origin_private.word_frequencies WHERE generation_key=$1 GROUP BY generation_key,steam_id,demo_key,day`, [generation]);
        const counts = (await db.query(`SELECT (SELECT count(*) FROM origin_private.word_postings WHERE generation_key=$1)::integer AS postings,
            (SELECT count(*) FROM origin_private.word_frequencies WHERE generation_key=$1)::integer AS frequencies`, [generation])).rows[0];
        assert.equal(await bound(db, p), publication);
        await db.query('UPDATE origin_private.word_index_builds SET postings=$2,frequencies=$3,search_recordings=$4 WHERE generation_key=$1', [generation, counts.postings, counts.frequencies, searchRecordings]);
        await db.query('ANALYZE origin_private.word_postings;ANALYZE origin_private.word_frequencies;ANALYZE origin_private.word_scopes;ANALYZE origin_private.search_recordings');
        return { ok: true, stage: 'ready', word_index_sha256: sha, publication_id: publication, recordings, ...counts };
    }
    catch (error) {
        // Failed preparations have never been selected. Keep current readable rows.
        if (generation !== undefined)
            await removeUnselected(db, [generation]).catch(() => {});
        throw error;
    }
    finally {
        let discard = false;
        try {
            await db.query('DROP TABLE IF EXISTS pg_temp.word_entries');
            if (locked) await db.query("SELECT pg_advisory_unlock(hashtext('tf2-word-index-stage'))");
        } catch { discard = true; }
        db.release(discard);
    }
}
/** Short receiver.lock phase: authorization, exact completed build, selector. */
export async function installWordIndex(pool: Pool, body: Buffer, sha: string) {
    const p = input(body, sha), db = await pool.connect();
    let discard = false;
    try {
        await db.query('BEGIN');
        await db.query("SET LOCAL statement_timeout='5s';SET LOCAL lock_timeout='5s';SET LOCAL jit=off");
        assert.equal((await db.query("SELECT pg_try_advisory_xact_lock(hashtext('tf2-word-index-stage')) AS locked")).rows[0].locked, true, 'Word index stage is busy');
        const publication = await bound(db, p);
        const build = (await db.query('SELECT * FROM origin_private.word_index_builds WHERE index_id=$1 AND publication_id=$2 AND recordings=$3 AND content_sha256=$4 AND postings IS NOT NULL AND search_recordings IS NOT NULL', [sha, publication, p.recordings, p.content_sha256])).rows[0];
        assert.ok(build, 'Word index completed build unavailable');
        // Retire only generations displaced by this exact selector commit.
        // Inherit their already-retired predecessors so interrupted cleanup is
        // recoverable without sweeping a newer unselected preparation.
        await db.query(`INSERT INTO origin_private.word_index_retired(selected_key,generation_key)
          SELECT $1,generation_key FROM origin_private.word_indexes WHERE generation_key<>$1
          UNION SELECT $1,r.generation_key FROM origin_private.word_index_retired r
            JOIN origin_private.word_indexes i ON i.generation_key=r.selected_key WHERE i.generation_key<>$1 AND r.generation_key<>$1
          ON CONFLICT DO NOTHING`, [build.generation_key]);
        await db.query(`INSERT INTO origin_private.word_indexes VALUES(true,$1) ON CONFLICT(singleton) DO UPDATE
            SET generation_key=excluded.generation_key WHERE word_indexes.generation_key<>excluded.generation_key`, [build.generation_key]);
        assert.equal(await bound(db, p), publication);
        await db.query('COMMIT');
        return { ok: true, word_index_sha256: sha, publication_id: publication, snapshot_id: p.snapshot_id, recordings: p.recordings, demos: p.demos.length, bytes: body.length, postings: build.postings, frequencies: build.frequencies };
    }
    catch (error) {
        try {
            await db.query('ROLLBACK');
        }
        catch {
            discard = true;
        }
        throw error;
    }
    finally {
        db.release(discard);
    }
}
/** Outside receiver.lock, bounded to obsolete derived rows owned by this index. */
export async function cleanupWordIndex(pool: Pool, body: Buffer, sha: string) {
    input(body, sha);
    const db = await pool.connect();
    try {
        await db.query("SELECT pg_advisory_lock(hashtext('tf2-word-index-stage'))");
        const selected = (await db.query(`SELECT i.generation_key FROM origin_private.word_indexes i
            JOIN origin_private.word_index_builds b USING(generation_key) WHERE b.index_id=$1`, [sha])).rows[0];
        assert.ok(selected, 'Word index is not selected');
        const retired = await db.query('SELECT generation_key FROM origin_private.word_index_retired WHERE selected_key=$1', [selected.generation_key]);
        await removeUnselected(db, retired.rows.map(row => row.generation_key));
        return { ok: true, word_index_sha256: sha };
    }
    finally {
        await db.query("SELECT pg_advisory_unlock(hashtext('tf2-word-index-stage'))");
        db.release();
    }
}
