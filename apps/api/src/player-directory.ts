import assert from 'node:assert/strict';
import type {Pool, PoolClient} from 'pg';
import {HttpError} from './catalog.js';
import {queryPlayerDirectory} from './player-presence.js';
import type {ProfileAlias,ProfileSession,SpeakerProfile} from './profiles.js';

export type PublishedProfile = Pick<SpeakerProfile,'first_seen'|'latest_name'|'clip_count'|'session_count'|'alias_count'> & {
 aliases: ProfileAlias[];sessions: Omit<ProfileSession,'transcript_href'>[];
};

/** Private publication input. PostgreSQL retains microsecond timestamps and
 * source ordering; membership contributes aliases, never recordings. */
export async function directoryObservations(db:Pick<PoolClient,'query'>,snapshot:string,demo:string,roster:unknown[]){
 const {rows}=await db.query(`WITH clips AS MATERIALIZED (
   SELECT steam_id,map,recorded_at,speaker_name,speaker_first_seen_handle,speaker_first_seen_steam_id,source_ordinal,clip_id
   FROM serve.clips WHERE snapshot_id=$1 AND demo_id=$2
 ), metadata AS (SELECT min(map) AS map,min(recorded_at) AS recorded_at FROM clips), observations AS (
   SELECT steam_id,map,recorded_at,
    coalesce(nullif(speaker_name,''),'Unknown speaker') AS name,
    coalesce(nullif(speaker_first_seen_handle,''),nullif(speaker_name,''),'Unknown speaker') AS first_name,
    nullif(speaker_first_seen_steam_id,'') AS first_steam_id,
    count(*)::int AS clip_count,min(source_ordinal)::bigint AS ordinal,
    (array_agg(clip_id ORDER BY source_ordinal,clip_id))[1] AS tie,
    max(source_ordinal)::bigint AS last_ordinal,
    (array_agg(clip_id ORDER BY source_ordinal DESC,clip_id DESC))[1] AS last_tie
   FROM clips GROUP BY steam_id,map,recorded_at,4,5,6
   UNION ALL
   SELECT r.steam_id,m.map,m.recorded_at,coalesce(nullif(r.first_seen_handle,''),'Unknown speaker'),
    coalesce(nullif(r.first_seen_handle,''),'Unknown speaker'),r.steam_id,0,-1,'',-1,''
   FROM jsonb_to_recordset($3::jsonb) r(steam_id text,first_seen_handle text) CROSS JOIN metadata m
 ) SELECT to_jsonb(o)||jsonb_build_object('ordinal',o.ordinal::text,'last_ordinal',o.last_ordinal::text) AS observation FROM observations o
 WHERE steam_id ~ '^[0-9]{17}$' AND steam_id BETWEEN '76561197960265729' AND '76561202255233023'
 ORDER BY steam_id,recorded_at ASC NULLS LAST,ordinal,tie,name,first_name LIMIT 54097`,[snapshot,demo,JSON.stringify(roster)]);
 assert.ok(rows.length<=54096,'Player directory observation bound exceeded');
 const observations=rows.map(row=>row.observation);
 assert.ok(Buffer.byteLength(JSON.stringify(observations))<=1024*1024,'Player directory metadata byte bound exceeded');
 return observations;
}

/** Exact profile data is published with the directory and guarded by the same
 * current full-snapshot authority. Paging never scans source clips or rosters. */
export async function publishedPlayerProfile(pool:Pool,snapshot:string|undefined,id:string,offset:number,aliasOffset:number):Promise<{snapshot:string;profile:PublishedProfile|undefined}>{
 const {rows}=await queryPlayerDirectory(pool,`WITH directory AS MATERIALIZED (
   SELECT snapshot_id::text AS snapshot,players FROM serve.player_directory WHERE $1::text IS NULL OR snapshot_id::text=$1
 ), player AS MATERIALIZED (
   SELECT p->'profile' AS profile FROM directory d CROSS JOIN LATERAL jsonb_array_elements(d.players) p
   WHERE p->>'steamid'=$2
 ) SELECT (SELECT count(*) FROM directory)=1 AS ready,(SELECT snapshot FROM directory) AS snapshot,
   (SELECT count(*) FROM player)::int AS matches,
   (SELECT profile || jsonb_build_object(
    'aliases',(SELECT coalesce(jsonb_agg(a.value ORDER BY a.ordinal),'[]'::jsonb)
      FROM jsonb_array_elements(profile->'aliases') WITH ORDINALITY a(value,ordinal)
      WHERE a.ordinal>$3::int AND a.ordinal<=$3::int+26),
    'sessions',(SELECT coalesce(jsonb_agg(s.value ORDER BY s.ordinal),'[]'::jsonb)
      FROM jsonb_array_elements(profile->'sessions') WITH ORDINALITY s(value,ordinal)
      WHERE s.ordinal>$4::int AND s.ordinal<=$4::int+51)) FROM player) AS profile`,[snapshot??null,id,aliasOffset,offset]);
 if(rows.length!==1||rows[0].ready!==true)throw new HttpError(snapshot?409:503,snapshot?'Profile snapshot expired':'Player profile publication unavailable');
 const profile=rows[0].profile as PublishedProfile|null;
 if(!profile){
  if(rows[0].matches!==0)throw new HttpError(503,'Player profile publication unavailable');
  return {snapshot:rows[0].snapshot,profile:undefined};
 }
 if(!profile.first_seen||!Array.isArray(profile.aliases)||!Array.isArray(profile.sessions))
  throw new HttpError(503,'Player profile publication unavailable');
 return {snapshot:rows[0].snapshot,profile};
}

/** The receiver's directory view joins the current protected publication. */
export async function publishedPlayerDirectory(pool:Pool,snapshot:string,q:string,limit:number,offset:number){
 const pattern='%'+q.replace(/[\\%_]/g,'\\$&')+'%';
 const {rows}=await queryPlayerDirectory(pool,`WITH directory AS MATERIALIZED (
   SELECT players FROM serve.player_directory WHERE snapshot_id=$1
 ), page AS (
   SELECT p.steamid,p.name,p.clip_count FROM directory d
   CROSS JOIN LATERAL jsonb_to_recordset(d.players) p(steamid text,name text,clip_count int,aliases jsonb)
   WHERE $2='' OR p.steamid=$2 OR EXISTS(SELECT FROM jsonb_array_elements_text(p.aliases) a(name) WHERE a.name ILIKE $3)
   ORDER BY lower(p.name),p.steamid LIMIT $4 OFFSET $5
 ) SELECT (SELECT count(*) FROM directory)=1 AS ready,
   coalesce((SELECT jsonb_agg(page) FROM page),'[]'::jsonb) AS players`,[snapshot,q,pattern,limit,offset]);
 if(rows.length!==1||rows[0].ready!==true)throw new HttpError(503,'Player directory publication unavailable');
 return rows[0].players as {steamid:string;name:string;clip_count:number}[];
}
