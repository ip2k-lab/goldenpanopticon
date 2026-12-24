import type { Pool, PoolClient } from 'pg';
import { HttpError } from './catalog.js';
import type { PageKey } from './screenplay-catalog.js';
import type { TranscriptScope } from './transcript-catalog.js';
import { keyTuple, requireSteamId } from './screenplay-read-model.js';
export type PublishedCloud = {
    words: {
        token: string;
        count: number;
    }[];
    totalTokens: number;
    distinctTokens: number;
    assertCurrent(): Promise<void>;
};
export type PublishedOccurrences = {
    matches: {
        key: PageKey;
        clip_id: string;
        token_index: number;
    }[];
    assertCurrent(): Promise<void>;
};
async function read<T>(pool: Pool, snapshot: string, scope: TranscriptScope, run: (db: PoolClient, publication: string, generation: number, demoKey: number) => Promise<T>) {
    if (!scope.steamId)
        throw new HttpError(400, 'Choose a Steam speaker');
    requireSteamId(scope.steamId);
    const db = await pool.connect();
    let discard = false;
    try {
        await db.query('BEGIN READ ONLY');
        await db.query('SET LOCAL jit=off');
        const publications = (await db.query(`SELECT i.publication_id,i.payload_sha256,i.generation_key,
            CASE WHEN $2::text IS NULL THEN 0 ELSE (SELECT d.demo_key FROM serve.screenplay_demos d
              WHERE d.publication_id=i.publication_id AND d.variant=0 AND d.demo_id=$2) END AS demo_key
            FROM serve.word_indexes i WHERE i.snapshot_id=$1`, [snapshot, scope.demoId ?? null])).rows;
        if (publications.length !== 1)
            throw new HttpError(503, 'Current word index is not ready');
        const publication = String(publications[0].publication_id), digest = String(publications[0].payload_sha256), value = await run(db, publication, publications[0].generation_key, publications[0].demo_key ?? -1);
        await db.query('COMMIT');
        return { ...value, assertCurrent: async () => {
                if (!(await pool.query("SELECT FROM serve.word_indexes WHERE publication_id=$1 AND snapshot_id=$2 AND payload_sha256=$3 AND has_table_privilege(current_user,'serve.word_frequencies','SELECT') AND has_table_privilege(current_user,'serve.word_postings','SELECT') AND has_table_privilege(current_user,'serve.word_scopes','SELECT')", [publication, snapshot, digest])).rows.length)
                    throw new HttpError(409, 'Word index authority expired');
            } };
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
export function publishedWordCloud(pool: Pool, snapshot: string, scope: TranscriptScope): Promise<PublishedCloud> {
    return read(pool, snapshot, scope, async (db, _publication, generation, demoKey) => {
        const args = [generation, scope.steamId, demoKey, scope.day ?? ''];
        const result = (await db.query(`SELECT coalesce(s.total_tokens,0)::float8 AS "totalTokens",coalesce(s.distinct_tokens,0)::float8 AS "distinctTokens",
   (SELECT coalesce(jsonb_agg(jsonb_build_object('token',w.word,'count',w.count) ORDER BY w.count DESC,w.sort_key COLLATE "C"),'[]'::jsonb) FROM
    (SELECT word,count,sort_key FROM serve.word_frequencies WHERE generation_key=$1 AND steam_id=$2::bigint AND demo_key=$3 AND day=$4 ORDER BY count DESC,sort_key COLLATE "C" LIMIT 200) w) AS words
   FROM (VALUES(1)) seed(n) LEFT JOIN serve.word_scopes s ON s.generation_key=$1 AND s.steam_id=$2::bigint AND s.demo_key=$3 AND s.day=$4`, args)).rows[0];
        return result as Omit<PublishedCloud, 'assertCurrent'>;
    });
}
export function publishedWordOccurrences(pool: Pool, snapshot: string, scope: TranscriptScope, word: string, key: PageKey | undefined, skip: number, limit: number): Promise<PublishedOccurrences> {
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100 || !Number.isSafeInteger(skip) || skip < 0)
        throw new HttpError(400, 'Invalid occurrence page');
    return read(pool, snapshot, scope, async (db, publication, generation, demoKey) => {
        let boundary = '0';
        if (key) {
            const rows = (await db.query(`SELECT entry_no FROM serve.screenplay_entries WHERE publication_id=$1 AND variant=0 AND (session_order,demo_id,time_ms,ordinal,entry_type,entry_id)=($2::text COLLATE "C",$3::text COLLATE "C",$4::bigint,$5::bigint,$6::text COLLATE "C",$7::text COLLATE "C")`, [publication, ...keyTuple(key)])).rows;
            if (rows.length !== 1)
                throw new HttpError(400, 'Cursor is not in this screenplay publication');
            boundary = String(rows[0].entry_no);
        }
        const args: unknown[] = [publication, scope.steamId, word, boundary, skip, limit + 1, generation];
        const terms = ['p.generation_key=$7', 'p.steam_id=$2::bigint', 'p.word=$3', 'p.entry_no>=$4::bigint'];
        if (scope.demoId) {
            args.push(demoKey);
            terms.push('p.demo_key=$' + args.length);
        }
        if (scope.day) {
            args.push(scope.day);
            terms.push('p.day=$' + args.length);
        }
        const rows = (await db.query(`WITH clips AS MATERIALIZED (
   SELECT p.entry_no,p.positions FROM serve.word_postings p WHERE ${terms.join(' AND ')}
   AND (p.entry_no>$4::bigint OR EXISTS(SELECT FROM unnest(p.positions) n WHERE n>=$5)) ORDER BY p.entry_no LIMIT $6),
   selected AS MATERIALIZED (SELECT c.entry_no,t.token_index FROM clips c CROSS JOIN LATERAL unnest(c.positions) t(token_index)
    WHERE c.entry_no>$4::bigint OR t.token_index>=$5 ORDER BY c.entry_no,t.token_index LIMIT $6)
   SELECT e.payload->'key' AS key,e.entry_id AS clip_id,s.token_index FROM selected s CROSS JOIN LATERAL
   (SELECT entry_id,payload FROM serve.screenplay_entries WHERE publication_id=$1 AND variant=0 AND entry_no=s.entry_no OFFSET 0) e
   ORDER BY s.entry_no,s.token_index`, args)).rows;
        return { matches: rows as PublishedOccurrences['matches'] };
    });
}
