import {MAP_CONTEXT_HYDRATION_SQL,GAMEPLAY_HYDRATION_SQL,GAMEPLAY_COMPACT_HYDRATION_SQL,GAMEPLAY_WEAPON_HYDRATION_SQL,GAMEPLAY_KILL_HYDRATION_SQL,ROUND_INTERVAL_SQL} from './screenplay-gameplay-hydration.js';
import { createHash } from 'node:crypto';
import { credits, type Credits } from './screenplay-credits.js';
import { HttpError } from './catalog.js';
import { readOnlyNoJitQuery } from './database-pool.js';
import { NATIVE_HYDRATION_SQL } from './screenplay-native-hydration.js';
import type { Pool, QueryResult } from 'pg';
import { playerAction, playerActionRoles, type PlayerAction } from './screenplay-player-events.js';
import { mapContext, type MapContext } from './screenplay-map-context.js';
import {
  PgTranscriptCatalog,
  speakerPredicate,
  type TranscriptLine,
  type TranscriptScope,
} from './transcript-catalog.js';

export type PageKey = {
  session: string;
  demo: string;
  time: number;
  ordinal: number;
  type: string;
  id: string;
};
export type GameplayEvent = {
  map_context?: MapContext | null;
  event_id: string;
  demo_id: string;
  source_ordinal: number;
  kind: string;
  demo_time_ms: number | null;
  demo_tick: number | null;
  time_basis: string | null;
  round_number: number | null;
  round_time_ms: number | null;
  round_time_basis: string | null;
  recorded_at: string | null;
  recorded_at_basis: string | null;
  map: string | null;
  actor_steam_id: string | null;
  actor_handle: string | null;
  actor_identity_status: string | null;
  target_steam_id: string | null;
  target_handle: string | null;
  target_identity_status: string | null;
  team: string | null;
  player_class: string | null;
  actor_context_basis: string | null;
  x: number | null;
  y: number | null;
  z: number | null;
  callout: string | null;
  callout_basis: string | null;
  objective_name?: string | null;
  actor_is_world: boolean;
  participants: {
    role: string;
    steam_id: string | null;
    identity_status: string;
    handle: string | null;
  }[];
  environment_value: 'INT' | 'EXT' | null;
  environment_basis: string | null;
  environment_confidence: number | null;
  headshot: boolean | null;
  death_flags_known?: boolean | null;
  kill_detail?: 'headshot' | 'backstab' | null;
  weapon_log_classname?: string | null;
  weapon_icon?: string | null;
  weapon_def_index?: number | null;
  target_status: 'present' | 'none' | 'unknown' | null;
  object_type: 'dispenser' | 'teleporter' | 'sentrygun' | 'sapper' | null;
  location_basis: string | null;
  location_xy_tick: number | null;
  location_z_tick: number | null;
};
/** Safe unsigned rendering input; media locators remain in the media catalog. */
export type TranscriptRenderLine = Omit<TranscriptLine, 'audio_path' | 'session_order'>;
export type Entry =
  | { key: PageKey; type: 'voice'; role: 'own' | 'cue'; line: TranscriptRenderLine }
  | { key: PageKey; type: 'chat'; chat: PlayerChat }
  | { key: PageKey; type: 'event'; event: GameplayEvent | (PlayerAction & { map_context?: never; target_status?: never; object_type?: never }) };
/** Typed player text is independent of recorded speech and its media actions. */
export type PlayerChat = {
  chat_id: string;
  demo_id: string;
  source_ordinal: number;
  demo_time_ms: number | null;
  demo_tick: number | null;
  round_number: number | null;
  round_time_ms: number | null;
  recorded_at: string | null;
  map: string | null;
  steam_id: string;
  handle: string;
  channel: 'global' | 'team' | 'unknown';
  is_dead: boolean | null;
  text: string;
};
export type TextRow = { key: PageKey; clip_id: string; transcript: string };
type EntryKind = 'voice' | 'event' | 'chat' | 'player_event';
function entryScopeFilter(scope: TranscriptScope, add: (value: unknown) => string, alias: string, kind: EntryKind = 'voice') {
  const terms: string[] = [];
  const demo = scope.demoId ? add(scope.demoId) : undefined;
  if (demo) terms.push(`${alias}.demo_id=${demo}`);
  if (scope.day) {
    const p = add(scope.day + 'T00:00:00Z');
    terms.push(
      `${alias}.recorded_at>=${p}::timestamptz AND ${alias}.recorded_at<${p}::timestamptz+interval '24 hours'`,
    );
  }
  if (scope.steamId) {
    const p = add(scope.steamId);
    terms.push(
      kind === 'event'
        ? `(${alias}.actor_steam_id=${p} OR ${alias}.target_steam_id=${p} OR ${alias}.participants @> jsonb_build_array(jsonb_build_object('steam_id',${p}::text)))`
        : kind === 'player_event' ? `${alias}.participants @> jsonb_build_array(jsonb_build_object('steam_id',${p}::text))`
        : kind === 'chat' ? `${alias}.steam_id=${p}` : speakerPredicate(p, scope.sides),
    );
  }
  return terms.length ? ' AND ' + terms.join(' AND ') : '';
}
type NavigationKey = PageKey & { navigation_previous?: boolean; navigation_next?: boolean; demo_total?: number };

export type ScreenplayPage = {
  entries: Entry[]; previous: boolean; next: boolean; total?: number;
  /** Request-local capabilities from this page's sealed parent. Never reused
   * across requests; the guard must run after projection and before sending. */
  publication?: {
    gameplay: boolean; playerEvents: boolean; chats: boolean; mapContext: boolean;
    assertCurrent(): Promise<void>;
  };
};
export interface ScreenplayCatalog {
  wordCloud?(snapshot:string,scope:TranscriptScope):Promise<import('./word-index.js').PublishedCloud>;
  wordOccurrences?(snapshot:string,scope:TranscriptScope,word:string,key:PageKey|undefined,skip:number,limit:number):Promise<import('./word-index.js').PublishedOccurrences>;
  /** Complete bounded document from the prepared projection, in publication order. */
  document?(snapshot: string, scope: TranscriptScope, showEvents: boolean, compact?: boolean, signal?: AbortSignal): Promise<Entry[]>;
  /** Fresh protected sealed parent identity, enforcing the exact requested scope. */
  documentPublication?(snapshot: string, scope: TranscriptScope): Promise<string>;
  /** Effective serving grants and relation identities; changes invalidate a collected document. */
  contentAuthority?(): Promise<string>;
  credits?(snapshot: string, demo: string): Promise<Credits | undefined>;
  /** Recent own-voice page with request-local cursor bounds and parent guard. */
  recentEntriesPage?(snapshot: string, scope: TranscriptScope, key: PageKey | undefined, reverse: boolean, limit: number): Promise<ScreenplayPage>;
  entriesPage?(snapshot: string, scope: TranscriptScope, key: PageKey | undefined, reverse: boolean, limit: number, showEvents?: boolean, compact?: boolean): Promise<ScreenplayPage>;
  locateClip?(snapshot: string, scope: TranscriptScope, clipId: string, limit: number, showEvents?: boolean): Promise<{key?: PageKey; page_index: number} | undefined>;
  /** Exact public membership; unsupported scopes/capability races omit the total. */
  totalEntries?(snapshot: string, scope: TranscriptScope, showEvents?: boolean): Promise<number | undefined>;
  eventsAvailable?(): Promise<boolean>;
  playerEventsAvailable?(): Promise<boolean>;
  chatsAvailable?(): Promise<boolean>;
  mapContextAvailable?(): Promise<boolean>;
  exists?(
    snapshot: string, scope: TranscriptScope, key: PageKey, reverse: boolean,
    showEvents?: boolean,
  ): Promise<boolean>;
  entries(
    snapshot: string,
    scope: TranscriptScope,
    key: PageKey | undefined,
    reverse: boolean,
    limit: number,
    recent?: boolean,
    showEvents?: boolean,
    compact?: boolean,
  ): Promise<Entry[]>;
  texts(
    snapshot: string,
    scope: TranscriptScope,
    key: PageKey | undefined,
    limit: number,
  ): Promise<TextRow[]>;
  cloudTexts?(
    snapshot: string,
    scope: TranscriptScope,
    key: PageKey | undefined,
    limit: number,
  ): Promise<TextRow[]>;
}
type ScreenplayQuery = (sql: string, values: unknown[]) => Promise<Pick<QueryResult, 'rows'>>;

export class PgScreenplayCatalog implements ScreenplayCatalog {
  private transcript: PgTranscriptCatalog;
  constructor(private pool: Pool, private queryScreenplay: ScreenplayQuery = (sql, values) => readOnlyNoJitQuery(pool, sql, values)) {
    this.transcript = new PgTranscriptCatalog(pool);
  }
  async credits(snapshot: string, demo: string) { return credits(this.pool, snapshot, demo); }
  async contentAuthority(): Promise<string> {
    // Fixed allowlist covers all optional content, cast and ordering/hydration
    // relations used by this catalog. No protected records or repeated entry read.
    const result = await this.pool.query(`SELECT name, oid::text AS relation,
        CASE WHEN oid IS NULL THEN false ELSE
          has_schema_privilege(current_user, 'serve', 'USAGE') AND has_table_privilege(current_user, oid, 'SELECT') END AS readable,
        ARRAY(SELECT a.attnum::text || ':' || has_column_privilege(current_user, oid, a.attnum, 'SELECT')::text
          FROM pg_attribute a WHERE a.attrelid=oid AND a.attnum>0 AND NOT a.attisdropped ORDER BY a.attnum) AS columns
      FROM (SELECT name, to_regclass(name) AS oid FROM unnest($1::text[]) AS names(name)) relations
      ORDER BY name`, [[
      'serve.clips', 'serve.words', 'serve.gameplay_events', 'serve.player_events',
      'serve.player_chat', 'serve.gameplay_map_context', 'serve.session_roster',
      'serve.gameplay_kill_details', 'serve.session_round_intervals',
      'serve.gameplay_weapon_details', 'serve.gameplay_event_order',
      'serve.player_event_memberships', 'serve.player_event_sessions',
    ]]);
    return createHash('sha256').update(JSON.stringify(result.rows)).digest('hex');
  }
  async eventsAvailable() {
    return Boolean(
      (
        await this.pool.query(
          "SELECT coalesce(has_table_privilege(to_regclass('serve.gameplay_events'),'SELECT'),false) AS present",
        )
      ).rows[0]?.present,
    );
  }
  async playerEventsAvailable() {
    return Boolean(
      (await this.pool.query(
        "SELECT coalesce(has_table_privilege(to_regclass('serve.player_events'),'SELECT'),false) AS present",
      )).rows[0]?.present,
    );
  }
  private async nativeMembershipAvailable() {
    const result = await this.pool.query(`SELECT bool_and(CASE WHEN oid IS NULL THEN false ELSE has_table_privilege(current_user,oid,'SELECT') END) AS readable
      FROM (VALUES (to_regclass('serve.player_event_memberships')), (to_regclass('serve.player_event_sessions'))) relation(oid)`);
    return result.rows[0]?.readable === true;
  }
  private async conditionOrdering() {
    const row=(await this.pool.query("SELECT to_regclass('serve.gameplay_event_order') IS NOT NULL AS installed, coalesce(has_table_privilege(to_regclass('serve.gameplay_event_order'),'SELECT'),false) AS readable")).rows[0];
    return {installed:Boolean(row?.installed),readable:Boolean(row?.readable)};
  }
  async chatsAvailable() {
    return Boolean(
      (await this.pool.query(
        "SELECT coalesce(has_table_privilege(to_regclass('serve.player_chat'),'SELECT'),false) AS present",
      )).rows[0]?.present,
    );
  }
  async mapContextAvailable() {
    return Boolean(
      (await this.pool.query(
        "SELECT coalesce(has_table_privilege(to_regclass('serve.gameplay_map_context'),'SELECT'),false) AS present",
      )).rows[0]?.present,
    );
  }
  private async contexts(snapshot: string, events: GameplayEvent[], query: ScreenplayQuery) {
    const contexts = new Map<string, MapContext>();
    if (!events.length || !(await this.mapContextAvailable())) return contexts;
    try {
      // The redundant scalar key bound reaches the protected view before its
      // expanded policy joins. Keep the zipped tuple fence and left join: a
      // missing or unqualified map context must still leave the event intact.
      const result = await query(
        MAP_CONTEXT_HYDRATION_SQL,
        [snapshot, events.map((e) => e.demo_id), events.map((e) => e.event_id)],
      );
      for (const row of result.rows) {
        if (String(row.snapshot_id) !== snapshot ||
            !events.some((e) => e.demo_id === row.demo_id && e.event_id === row.event_id)) continue;
        const context = mapContext(row);
        if (context) contexts.set(JSON.stringify([row.demo_id, row.event_id]), context);
      }
    } catch (error) {
      // Optional view/grant can disappear during rollout. Never query private base tables.
      if (!['42P01', '42501'].includes(String((error as { code?: string }).code))) throw error;
    }
    return contexts;
  }
  private async page(
    snapshot: string,
    scope: TranscriptScope,
    key: PageKey | undefined,
    reverse: boolean,
    limit: number,
    mode: 'screenplay' | 'recent' | 'texts',
    showEvents = true,
    includeChat = true,
    existence = false,
    includePlayerEvents = true,
    locating?: {clipId: string; limit: number},
    navigation = false,
    allowMembership = true,
  ): Promise<(NavigationKey & { transcript: string | null; page_index?: number })[]> {
    const gameplay = mode === 'screenplay' && showEvents && (await this.eventsAvailable());
    const native = mode === 'screenplay' && showEvents && includePlayerEvents && (await this.playerEventsAvailable());
    const chat = mode === 'screenplay' && includeChat && (await this.chatsAvailable());
    const nativeMembership = native && !!scope.steamId && allowMembership && await this.nativeMembershipAvailable();
    const orderStatus=gameplay?await this.conditionOrdering():{installed:false,readable:false};
    if(orderStatus.installed&&!orderStatus.readable)throw Error('Condition ordering SELECT permission required');
    const conditionOrder=orderStatus.readable;
    const values: unknown[] = [snapshot];
    const add = (v: unknown) => {
      values.push(v);
      return `$${values.length}`;
    };
    const filters = (alias: string, kind: EntryKind = 'voice') => entryScopeFilter(scope, add, alias, kind);
    const voiceFilter = filters('c');
    const eventFilter = gameplay ? entryScopeFilter({...scope,steamId:undefined},add,'e','event') : '';
    const eventSpeaker = gameplay && scope.steamId ? add(scope.steamId) : undefined;
    const nativeFilter = native ? (nativeMembership
      ? entryScopeFilter({...scope,steamId:undefined},add,'n','player_event') + ` AND n.participant_steam_id=${add(scope.steamId)}::text`
      : filters('n','player_event')) + ` AND n.native_name=ANY(${add(Object.keys(playerActionRoles))}::text[])` : '';
    const chatFilter = chat ? filters('h', 'chat') : '';
    // Session order is the source listing timestamp, not a derived speech wall clock.
    let sessionFilter = '';
    let candidates = '';
    if (mode !== 'recent') {
      // Filter entry membership first, but NEVER use filtered timestamps for a session.
      // In particular a later day/speaker can belong to a session started by another
      // speaker, or even another enabled entry kind, on an earlier day.
      const materialized = scope.demoId ? '' : 'MATERIALIZED ';
      candidates = `, selected_voice AS ${materialized}(SELECT c.demo_id,c.demo_time_ms,c.source_ordinal,c.clip_id FROM serve.clips c WHERE c.snapshot_id=$1${voiceFilter})`;
      if (gameplay) {
        const publicEvents = `SELECT e.demo_id,e.demo_time_ms,e.source_ordinal,e.event_id FROM serve.gameplay_events e WHERE e.snapshot_id=$1${eventFilter}`;
        // Disjoint branches preserve OR multiplicity and NULL roles while each
        // existing role index can choose its own bounded access path.
        const selection = eventSpeaker ? `${publicEvents} AND e.actor_steam_id=${eventSpeaker}
          UNION ALL ${publicEvents} AND e.target_steam_id=${eventSpeaker} AND e.actor_steam_id IS DISTINCT FROM ${eventSpeaker}
          UNION ALL ${publicEvents} AND e.participants @> jsonb_build_array(jsonb_build_object('steam_id',${eventSpeaker}::text))
            AND e.actor_steam_id IS DISTINCT FROM ${eventSpeaker} AND e.target_steam_id IS DISTINCT FROM ${eventSpeaker}` : publicEvents;
        candidates += `, selected_events AS ${materialized}(${selection})`;
      }
      if (native) candidates += `, selected_player_events AS ${materialized}(SELECT n.demo_id,n.demo_time_ms,n.source_ordinal,n.event_id FROM ${nativeMembership ? 'serve.player_event_memberships' : 'serve.player_events'} n WHERE n.snapshot_id=$1${nativeFilter})`;
      if (chat) candidates += `, selected_chat AS ${materialized}(SELECT h.demo_id,h.demo_time_ms,h.source_ordinal,h.chat_id FROM serve.player_chat h WHERE h.snapshot_id=$1${chatFilter})`;
      if (scope.demoId) sessionFilter = ` AND demo_id=${add(scope.demoId)}`;
      else {
        candidates += `, selected_demos AS (SELECT demo_id FROM selected_voice ${gameplay ? 'UNION SELECT demo_id FROM selected_events' : ''} ${chat ? 'UNION SELECT demo_id FROM selected_chat' : ''} ${native ? 'UNION SELECT demo_id FROM selected_player_events' : ''})`;
        sessionFilter = ' AND demo_id IN (SELECT demo_id FROM selected_demos)';
      }
    }
    const actorAcrossDemos = mode === 'screenplay' && !!scope.steamId && !scope.demoId;
    let pageOrder = '';
    if (conditionOrder && actorAcrossDemos) {
      // Session and demo precede every intra-demo ordinal in the signed key.
      // Count possible page members by whole demo before evaluating protected
      // condition order. For a cursor include its entire demo plus enough
      // subsequent demos for a full page even if the cursor demo is exhausted.
      const kinds = ['selected_voice', 'selected_events'];
      if (chat) kinds.push('selected_chat');
      if (native) kinds.push('selected_player_events');
      const cursorDemo = key ? add(key.demo) : undefined;
      const boundary = key ? `WHERE (s.session COLLATE "C",s.demo_id COLLATE "C")${reverse ? '<' : '>'}
        (${add(key.session)}::text COLLATE "C",${cursorDemo}::text COLLATE "C")` : '';
      const direction = reverse ? 'DESC' : 'ASC';
      // Demos outside this page can only affect navigation by being before or
      // after a different demo. Their individual ordinal values cannot matter.
      pageOrder = `page_demos AS MATERIALIZED (
        SELECT DISTINCT demo_id FROM (
          SELECT s.demo_id FROM (${kinds.map(r => 'SELECT demo_id FROM ' + r).join(' UNION ALL ')}) k
          JOIN sessions s USING(demo_id) ${boundary}
          ORDER BY s.session COLLATE "C" ${direction},s.demo_id COLLATE "C" ${direction} LIMIT ${add(limit)}
        ) upcoming ${cursorDemo ? 'UNION SELECT ' + cursorDemo + '::text' : ''}
      ), condition_order AS MATERIALIZED (
        SELECT e.demo_id,e.event_id,o.order_numerator FROM selected_events e JOIN page_demos d USING(demo_id)
        CROSS JOIN LATERAL (
          SELECT order_numerator FROM serve.gameplay_event_order
          WHERE snapshot_id=$1 AND demo_id=e.demo_id AND event_id=e.event_id LIMIT 1
        ) o
      ), condition_demos AS MATERIALIZED (
        SELECT d.demo_id FROM page_demos d WHERE CASE WHEN EXISTS (
          SELECT 1 FROM condition_order o WHERE o.demo_id=d.demo_id
        ) THEN true ELSE EXISTS (
          SELECT 1 FROM serve.gameplay_event_order WHERE snapshot_id=$1 AND demo_id=d.demo_id
        ) END
      ), `;
    } else if (conditionOrder && scope.demoId) {
      // Probe the protected order view by exact selected event. Joining all
      // order rows first can repeatedly expand its protected event dependency.
      // A different, unselected event can still establish this demo's ordinal
      // scale, including voice-only pages and scopes with no selected events.
      const demo = add(scope.demoId);
      const selectedOrder = gameplay ? `SELECT e.demo_id,e.event_id,o.order_numerator FROM selected_events e
        CROSS JOIN LATERAL (
          SELECT order_numerator FROM serve.gameplay_event_order
          WHERE snapshot_id=$1 AND demo_id=e.demo_id AND event_id=e.event_id LIMIT 1
        ) o` : `SELECT NULL::text AS demo_id,NULL::text AS event_id,NULL::bigint AS order_numerator WHERE false`;
      candidates += `, condition_order AS MATERIALIZED (
        ${selectedOrder}
      ), condition_demos AS (
        SELECT ${demo}::text AS demo_id WHERE CASE WHEN EXISTS (
          SELECT 1 FROM condition_order
        ) THEN true ELSE EXISTS (
          SELECT 1 FROM serve.gameplay_event_order WHERE snapshot_id=$1 AND demo_id=${demo}
        ) END
      )`;
    } else if(conditionOrder)candidates+=`, condition_order AS MATERIALIZED (SELECT demo_id,event_id,order_numerator FROM serve.gameplay_event_order WHERE snapshot_id=$1${sessionFilter}), condition_demos AS (SELECT DISTINCT demo_id FROM condition_order)`;
    const rank=(expression:string,alias:string)=>conditionOrder?`CASE WHEN EXISTS(SELECT 1 FROM condition_demos cd WHERE cd.demo_id=${alias}.demo_id) THEN (${expression})::bigint*1048576 ELSE (${expression})::bigint END`:expression;
    // Format once per demo rather than once per entry being sorted/probed.
    const sessionValue = mode === 'recent'
      ? 'min(recorded_at) AS started'
      : `coalesce(to_char(min(recorded_at) AT TIME ZONE 'UTC','YYYY-MM-DD HH24:MI:SS.US'),'9999') AS session`;
    let sessions = `SELECT demo_id,${sessionValue} FROM (SELECT demo_id,recorded_at FROM serve.clips WHERE snapshot_id=$1${sessionFilter} ${gameplay ? `UNION ALL SELECT demo_id,recorded_at FROM serve.gameplay_events WHERE snapshot_id=$1${sessionFilter}` : ''} ${chat ? `UNION ALL SELECT demo_id,recorded_at FROM serve.player_chat WHERE snapshot_id=$1${sessionFilter}` : ''} ${native ? `UNION ALL SELECT demo_id,recorded_at FROM serve.${nativeMembership ? 'player_event_sessions' : 'player_events'} WHERE snapshot_id=$1${sessionFilter}` : ''}) s GROUP BY demo_id`;
    if (actorAcrossDemos) {
      // One visible voice timestamp bounds the true session minimum. A different
      // speaker or entry kind can be earlier, even on another day. With no
      // timestamped voice this checks each enabled relation without a bound.
      candidates += `, clock_witness AS MATERIALIZED (
        SELECT d.demo_id,w.recorded_at FROM selected_demos d LEFT JOIN LATERAL (
          SELECT recorded_at FROM serve.clips WHERE snapshot_id=$1 AND demo_id=d.demo_id
            AND recorded_at IS NOT NULL LIMIT 1
        ) w ON true
      )`;
      const clockSources = ['clips'];
      if (gameplay) clockSources.push('gameplay_events');
      if (chat) clockSources.push('player_chat');
      if (native) clockSources.push(nativeMembership ? 'player_event_sessions' : 'player_events');
      const earlier = clockSources.map(relation => `
        SELECT d.demo_id,e.recorded_at FROM clock_witness d CROSS JOIN LATERAL (
          SELECT recorded_at FROM serve.${relation} WHERE snapshot_id=$1 AND demo_id=d.demo_id
            AND (d.recorded_at IS NULL OR recorded_at<d.recorded_at)
          ORDER BY recorded_at LIMIT 1
        ) e`);
      sessions = `SELECT demo_id,${sessionValue} FROM (
        SELECT demo_id,recorded_at FROM clock_witness UNION ALL ${earlier.join(' UNION ALL ')}
      ) clocks GROUP BY demo_id`;
    }
    const session = mode === 'recent'
      ? `coalesce(to_char(s.started AT TIME ZONE 'UTC','YYYY-MM-DD HH24:MI:SS.US'),'0000')`
      : 's.session';
    const voice = `SELECT ${session} AS session,c.demo_id AS demo,coalesce(c.demo_time_ms,${mode === 'recent' ? -1 : 9007199254740991}) AS time,${rank(`coalesce(c.source_ordinal,${mode === 'recent' ? -1 : 2147483647})`,'c')} AS ordinal,'voice'::text AS type,c.clip_id AS id,NULL::text AS transcript FROM ${mode !== 'recent' ? 'selected_voice' : 'serve.clips'} c JOIN sessions s USING(demo_id) ${mode !== 'recent' ? '' : `WHERE c.snapshot_id=$1${voiceFilter}`} `;
    const events = gameplay
      ? ` UNION ALL SELECT ${session},e.demo_id,coalesce(e.demo_time_ms,9007199254740991),${conditionOrder?'coalesce(o.order_numerator,e.source_ordinal::bigint)':'e.source_ordinal'},'event',e.event_id,NULL::text FROM selected_events e JOIN sessions s USING(demo_id) ${conditionOrder?'LEFT JOIN condition_order o ON o.demo_id=e.demo_id AND o.event_id=e.event_id':''}`
      : '';
    const nativeEvents = native
      ? ` UNION ALL SELECT ${session},n.demo_id,n.demo_time_ms,${rank('n.source_ordinal','n')},'player_event',n.event_id,NULL::text FROM selected_player_events n JOIN sessions s USING(demo_id)`
      : '';
    const chats = chat
      ? ` UNION ALL SELECT ${session},h.demo_id,coalesce(h.demo_time_ms,9007199254740991),${rank('h.source_ordinal','h')},'chat',h.chat_id,NULL::text FROM selected_chat h JOIN sessions s USING(demo_id)`
      : '';
    const tuple =
      '(session COLLATE "C",demo COLLATE "C",time,ordinal,type COLLATE "C",id COLLATE "C")';
    const descending = mode === 'recent' ? !reverse : reverse;
    let after = '';
    if (key) {
      const p = [key.session, key.demo, key.time, key.ordinal, key.type, key.id].map(add);
      after = `WHERE ${tuple}${descending ? '<' : '>'}(${p[0]}::text COLLATE "C",${p[1]}::text COLLATE "C",${p[2]}::bigint,${p[3]}::bigint,${p[4]}::text COLLATE "C",${p[5]}::text COLLATE "C")`;
    }
    const direction = descending ? 'DESC' : 'ASC';
    const order = mode !== 'recent'
      ? ['session COLLATE "C"', 'demo COLLATE "C"', 'time', 'ordinal', 'type COLLATE "C"', 'id COLLATE "C"']
        .map((column) => `${column} ${direction}`).join(',')
      : `${tuple} ${direction}`;
    // Strict bounds are computed from the complete public key set, without
    // loading any unbounded transcript, word or event payloads.
    const countDemo = scope.demoId && !scope.steamId && !scope.day;
    const navigationCte = navigation ? `, navigation_entries AS (SELECT entries.*,
      ${tuple}>first_value(${tuple}) OVER complete AS navigation_previous,
      ${tuple}<last_value(${tuple}) OVER complete AS navigation_next
      ${countDemo ? ', count(*) OVER complete AS demo_total' : ''}
      FROM entries WINDOW complete AS (ORDER BY session COLLATE "C",demo COLLATE "C",time,ordinal,type COLLATE "C",id COLLATE "C"
        ROWS BETWEEN UNBOUNDED PRECEDING AND UNBOUNDED FOLLOWING))` : '';
    const selection = locating ? '' : `SELECT * FROM ${navigation ? 'navigation_entries' : 'entries'} ${after} ${existence ? '' : `ORDER BY ${order}`} LIMIT ${add(limit)}`;
    // A word scan needs text only for the bounded page, not in materialized keys
    // for every candidate line. Rejoin the serving view so withdrawals still apply.
    const delivery = locating
      ? `, ordered AS MATERIALIZED (SELECT *,row_number() OVER (ORDER BY ${order})-1 AS position FROM entries), target AS (SELECT position FROM ordered WHERE type='voice' AND id=${add(locating.clipId)} LIMIT 1), boundary AS (SELECT position/${add(locating.limit)}::bigint AS page_index FROM target) SELECT p.*,b.page_index FROM boundary b LEFT JOIN ordered p ON p.position=b.page_index*${add(locating.limit)}::bigint-1`
      : mode === 'texts'
      ? `, page AS MATERIALIZED (${selection}) SELECT p.session,p.demo,p.time,p.ordinal,p.type,p.id,coalesce(c.transcript,'') AS transcript FROM page p JOIN serve.clips c ON c.snapshot_id=$1 AND c.demo_id=p.demo AND c.clip_id=p.id ORDER BY ${order}`
      : ` ${selection}`;
    try {
      const query: ScreenplayQuery = actorAcrossDemos || (scope.demoId && navigation) ? this.queryScreenplay : this.pool.query.bind(this.pool);
      const result = await query(
        `WITH ${candidates ? candidates.slice(2) + ', ' : ''}sessions AS ${mode === 'recent' ? '' : 'MATERIALIZED '}(${sessions}), ${pageOrder}entries AS (${voice}${events}${chats}${nativeEvents})${navigationCte}${delivery}`,
        values,
      );
      return result.rows.map((r) => ({ ...r, time: Number(r.time), ordinal: Number(r.ordinal) }));
    } catch (error) {
      // Optional serving relations can disappear between discovery and read. Retry
      // only missing-relation/permission errors; all other SQL failures propagate.
      if (!['42P01', '42501'].includes(String((error as { code?: string }).code))) throw error;
      if (nativeMembership && /player_event_memberships|player_event_sessions/.test(String((error as Error).message)))
        return this.page(snapshot, scope, key, reverse, limit, mode, showEvents, includeChat, existence, includePlayerEvents, locating, navigation, false);
      if(conditionOrder&&(String((error as Error).message).includes('gameplay_event_order')||!(await this.conditionOrdering()).readable))throw Error('Condition ordering changed; retry after grants are restored');
      if (native && (String((error as Error).message).includes('player_events') || !(await this.playerEventsAvailable())))
        return this.page(snapshot, scope, key, reverse, limit, mode, showEvents, includeChat, existence, false, locating, navigation, allowMembership);
      if (chat)
        return this.page(snapshot, scope, key, reverse, limit, mode, showEvents, false, existence, includePlayerEvents, locating, navigation, allowMembership);
      if (native)
        return this.page(snapshot, scope, key, reverse, limit, mode, showEvents, includeChat, existence, false, locating, navigation, allowMembership);
      throw error;
    }
  }
  async locateClip(snapshot: string, scope: TranscriptScope, clipId: string, limit: number, showEvents = true) {
    if (!scope.demoId || !Number.isInteger(limit) || limit < 1 || limit > 100) throw Error('Bounded demo locator required');
    // Rank only permission-filtered keys in this demo. The predecessor opens the
    // same fixed-size page as ordinary forward pagination, without hydration or
    // walking cursors. Invisible condition-order witnesses are never entries.
    const [row] = await this.page(snapshot, scope, undefined, false, limit, 'screenplay', showEvents, true, false, true, {clipId, limit});
    if (!row) return undefined;
    const {session, demo, time, ordinal, type, id} = row;
    return {key: id == null ? undefined : {session, demo, time, ordinal, type, id}, page_index: Number(row.page_index)};
  }
  async totalEntries(snapshot: string, scope: TranscriptScope, showEvents = true): Promise<number | undefined> {
    // Demo-only: no cursor walk, session sorting, order rows, text or word hydration.
    // Public views retain snapshot, withdrawal, identity and current policy gates.
    if (!scope.demoId) return undefined;
    const capabilities = async () => ({
      gameplay: showEvents && await this.eventsAvailable(),
      native: showEvents && await this.playerEventsAvailable(),
      chat: await this.chatsAvailable(),
    });
    const before = await capabilities();
    const values: unknown[] = [snapshot];
    const add = (value: unknown) => { values.push(value); return `$${values.length}`; };
    const count = (relation: string, alias: string, kind: EntryKind) =>
      `SELECT count(*) AS n FROM serve.${relation} ${alias} WHERE ${alias}.snapshot_id=$1${entryScopeFilter(scope, add, alias, kind)}${kind === 'player_event' ? ` AND ${alias}.native_name=ANY(${add(Object.keys(playerActionRoles))}::text[])` : ''}`;
    const queries = [count('clips', 'c', 'voice')];
    if (before.gameplay) queries.push(count('gameplay_events', 'e', 'event'));
    if (before.native) queries.push(count('player_events', 'n', 'player_event'));
    if (before.chat) queries.push(count('player_chat', 'h', 'chat'));
    try {
      const result = await this.pool.query(`SELECT sum(n)::text AS total FROM (${queries.join(' UNION ALL ')}) public_counts`, values);
      // Grant removal during a request must not advertise the vanished family.
      if (JSON.stringify(before) !== JSON.stringify(await capabilities())) return undefined;
      const total = Number(result.rows[0].total);
      if (!Number.isSafeInteger(total) || total < 0) throw Error('Invalid screenplay total');
      return total;
    } catch (error) {
      // Optional capability loss or an expensive count leaves an otherwise valid
      // bounded page usable. Never substitute a page length or a partial count.
      if (['42P01', '42501', '57014'].includes(String((error as {code?: string}).code))) return undefined;
      throw error;
    }
  }
  async exists(snapshot: string, scope: TranscriptScope, key: PageKey, reverse: boolean, showEvents = true) {
    // Membership already comes from exclusion-safe serving views. No transcript,
    // alignment, event payload or optional map-context hydration for a cursor probe.
    return (await this.page(snapshot, scope, key, reverse, 1, 'screenplay', showEvents, true, true)).length > 0;
  }
  async texts(
    snapshot: string,
    scope: TranscriptScope,
    key: PageKey | undefined,
    limit: number,
  ): Promise<TextRow[]> {
    return (await this.page(snapshot, scope, key, false, limit, 'texts')).map((r) => ({
      key: {
        session: r.session,
        demo: r.demo,
        time: r.time,
        ordinal: r.ordinal,
        type: r.type,
        id: r.id,
      },
      clip_id: r.id,
      transcript: r.transcript ?? '',
    }));
  }
  async cloudTexts(
    snapshot: string,
    scope: TranscriptScope,
    key: PageKey | undefined,
    limit: number,
  ): Promise<TextRow[]> {
    // A cloud counts every spoken token; chronology and session timestamps do
    // not affect the result. Page the same permitted clips directly instead.
    // Occurrences and reader timelines retain their chronological text path.
    const values: unknown[] = [snapshot];
    const add = (value: unknown) => { values.push(value); return `$${values.length}`; };
    const terms = ['c.snapshot_id=$1'];
    if (scope.demoId) terms.push(`c.demo_id=${add(scope.demoId)}`);
    if (scope.day) {
      const day = add(scope.day + 'T00:00:00Z');
      terms.push(`c.recorded_at>=${day}::timestamptz AND c.recorded_at<${day}::timestamptz+interval '24 hours'`);
    }
    if (scope.steamId) terms.push(`c.steam_id=${add(scope.steamId)}`);
    if (key) terms.push(`(c.demo_id COLLATE "C",c.clip_id COLLATE "C")>(${add(key.demo)}::text COLLATE "C",${add(key.id)}::text COLLATE "C")`);
    const rows = (await this.pool.query(
      `SELECT c.demo_id,c.clip_id,coalesce(c.transcript,'') AS transcript FROM serve.clips c WHERE ${terms.join(' AND ')} ORDER BY c.demo_id COLLATE "C",c.clip_id COLLATE "C" LIMIT ${add(limit)}`,
      values,
    )).rows;
    return rows.map((row) => ({
      key: { session: '', demo: row.demo_id, time: 0, ordinal: 0, type: 'voice', id: row.clip_id },
      clip_id: row.clip_id,
      transcript: row.transcript,
    }));
  }
  async entriesPage(snapshot: string, scope: TranscriptScope, key: PageKey | undefined, reverse: boolean, limit: number, showEvents = true, compact = false) {
    if (!Number.isInteger(limit) || limit < 1 || limit > 250) throw Error('Bounded public page required');
    const capabilities = async () => JSON.stringify([showEvents && await this.eventsAvailable(),showEvents && await this.playerEventsAvailable(),await this.chatsAvailable()]);
    const before = await capabilities();
    const entries = await this.entries(snapshot,scope,key,reverse,limit+1,false,showEvents,compact,true);
    if (before !== await capabilities()) throw new HttpError(409,'Page visibility changed; reload the page');
    entries.splice(limit);
    if (reverse) entries.reverse();
    const previous = (entries[0]?.key as NavigationKey | undefined)?.navigation_previous === true;
    const next = (entries.at(-1)?.key as NavigationKey | undefined)?.navigation_next === true;
    // This count used the same protected membership and capability checks as the
    // page. An empty or legacy page can still use the separate bounded count.
    const total = (entries[0]?.key as NavigationKey | undefined)?.demo_total;
    for (const entry of entries) {
      const key = entry.key as NavigationKey;
      delete key.navigation_previous;
      delete key.navigation_next;
      delete key.demo_total;
    }
    return {entries,previous,next,...(Number.isSafeInteger(total) ? {total} : {})};
  }
  async entries(
    snapshot: string,
    scope: TranscriptScope,
    key: PageKey | undefined,
    reverse: boolean,
    limit: number,
    recent = false,
    showEvents = true,
    compact = false,
    navigation = false,
  ): Promise<Entry[]> {
    const rows = (
      await this.page(snapshot, scope, key, reverse, limit, recent ? 'recent' : 'screenplay', showEvents, true, false, true, undefined, navigation)
    ).map((r) => ({
      session: r.session,
      demo: r.demo,
      time: r.time,
      ordinal: r.ordinal,
      type: r.type,
      id: r.id,
      ...(navigation ? {navigation_previous:r.navigation_previous,navigation_next:r.navigation_next,...(r.demo_total == null ? {} : {demo_total:Number(r.demo_total)})} : {}),
    }));
    const query: ScreenplayQuery = !recent && ((!scope.demoId && scope.steamId) || (scope.demoId && navigation)) ? this.queryScreenplay : this.pool.query.bind(this.pool);
    const ids = rows.filter((r) => r.type === 'voice').map((r) => r.id);
    const lines = ids.length
      ? await this.transcript.lines(snapshot, scope, undefined, false, ids.length, ids, compact, query)
      : [];
    const eventKeys = rows.filter((r) => r.type === 'event');
    const events: GameplayEvent[] = eventKeys.length
      ? (
          await query(
            compact ? GAMEPLAY_COMPACT_HYDRATION_SQL : GAMEPLAY_HYDRATION_SQL,
            [snapshot, eventKeys.map((r) => r.id), eventKeys.map((r) => r.demo)],
          )
        ).rows
      : [];
    for (const e of events)
      for (const k of [
        'demo_time_ms',
        'demo_tick',
        'location_xy_tick',
        'location_z_tick',
        'environment_confidence',
        'round_time_ms',
        'source_ordinal',
        'round_number',
        'x',
        'y',
        'z',
      ] as const)
        (e as any)[k] = e[k] == null ? null : Number(e[k]);
    const contexts = compact ? new Map() : await this.contexts(snapshot, events, query);
    for (const event of events)
      event.map_context = contexts.get(JSON.stringify([event.demo_id, event.event_id])) ?? null;
    const nativeKeys = rows.filter((r) => r.type === 'player_event');
    const nativeEvents: PlayerAction[] = [];
    if (nativeKeys.length && await this.playerEventsAvailable()) {
      try {
        const result = await query(
          NATIVE_HYDRATION_SQL,
          [snapshot, nativeKeys.map((r) => r.demo), nativeKeys.map((r) => r.id)],
        );
        for (const row of result.rows) {
          const event = playerAction(row);
          if (event) nativeEvents.push(event);
        }
      } catch (error) {
        if (!['42P01', '42501'].includes(String((error as { code?: string }).code))) throw error;
      }
    }
    if (nativeEvents.length) {
      try {
        const demos=[...new Set(nativeEvents.map(e=>e.demo_id))];
        const intervals=await query(ROUND_INTERVAL_SQL,[snapshot,demos]);
        for (const event of nativeEvents) {
          const matches=intervals.rows.filter((r:any)=>r.demo_id===event.demo_id &&
            Number.isFinite(Number(r.start_ms)) && Number.isFinite(Number(r.end_ms)) &&
            event.demo_time_ms>=Number(r.start_ms) && event.demo_time_ms<Number(r.end_ms));
          if (matches.length !== 1) continue;
          const r=matches[0];
          const number=Number(r.round_number), start=Number(r.start_ms);
          if (r.is_complete !== true || !Number.isSafeInteger(start) || !Number.isSafeInteger(number) || number<1 || number>100000 ||
              !['round_start','round_active'].includes(r.start_kind)) continue;
          event.round_number=number;
          event.round_time_ms=event.demo_time_ms-start;
          event.round_time_basis=`round_intervals.${r.start_kind}` as PlayerAction['round_time_basis'];
        }
      } catch (error) {
        if (!['42P01','42501'].includes(String((error as {code?:string}).code)) ||
            !String((error as Error).message).includes('session_round_intervals')) throw error;
      }
    }
    // Weapon evidence is separately versioned so old receivers remain compatible.
    const weaponEvents = events.filter(e => ['player_death','player_feign_death'].includes(e.kind));
    if (weaponEvents.length) {
      try {
        const weapons = await query(GAMEPLAY_WEAPON_HYDRATION_SQL,
          [snapshot,weaponEvents.map(e=>e.demo_id),weaponEvents.map(e=>e.event_id)]);
        const byKey = new Map(weapons.rows.map((r:any)=>[JSON.stringify([r.demo_id,r.event_id]),r]));
        for (const e of weaponEvents) {
          const fact:any=byKey.get(JSON.stringify([e.demo_id,e.event_id]));
          if (!fact) continue;
          for (const key of ['weapon_log_classname','weapon_icon'] as const) {
            e[key]=typeof fact[key]==='string' && /^[A-Za-z0-9_]{1,96}$/.test(fact[key]) ? fact[key] : null;
          }
          e.weapon_def_index=Number.isInteger(fact.weapon_def_index) && fact.weapon_def_index>=0 && fact.weapon_def_index<=65534 ? fact.weapon_def_index : null;
        }
      } catch (error) {
        if (!['42P01','42501'].includes(String((error as {code?:string}).code)) ||
            !String((error as Error).message).includes('gameplay_weapon_details')) throw error;
      }
    }
    // Optional 019 facts are fetched only for already-visible page entries.
    const deaths = events.filter(e => ['player_death','player_feign_death'].includes(e.kind));
    if (deaths.length) {
      try {
        const details = await query(GAMEPLAY_KILL_HYDRATION_SQL,
          [snapshot,deaths.map(e=>e.demo_id),deaths.map(e=>e.event_id)]);
        const byKey = new Map(details.rows.map((r:any)=>[JSON.stringify([r.demo_id,r.event_id]),r]));
        for (const e of deaths) {
          const fact:any=byKey.get(JSON.stringify([e.demo_id,e.event_id]));
          if (fact) {
            e.death_flags_known=typeof fact.death_flags_known==='boolean' ? fact.death_flags_known : null;
            e.kill_detail=['headshot','backstab'].includes(fact.kill_detail) ? fact.kill_detail : null;
          }
        }
      } catch (error) {
        if (!['42P01','42501'].includes(String((error as {code?:string}).code)) ||
            !String((error as Error).message).includes('gameplay_kill_details')) throw error;
      }
    }
    // A roster handle is available without a preceding voice clip. Resolve
    // only already-corroborated identities, through the current-policy view
    // for the same snapshot and demo; never infer an identity from a name.
    const rosterKeys = new Map<string, [string, string]>();
    const remember = (demo: string, steam: string | null, valid: boolean) => {
      if (valid && steam) rosterKeys.set(JSON.stringify([demo, steam]), [demo, steam]);
    };
    for (const event of events) {
      remember(event.demo_id, event.actor_steam_id, event.actor_identity_status === 'corroborated');
      remember(event.demo_id, event.target_steam_id, event.target_identity_status === 'corroborated');
      for (const p of event.participants ?? [])
        remember(event.demo_id, p.steam_id, p.identity_status === 'corroborated');
    }
    for (const event of nativeEvents)
      for (const p of event.participants) remember(event.demo_id, p.steam_id, true);
    const handles = new Map<string, string>();
    if (rosterKeys.size) {
      const keys = [...rosterKeys.values()];
      try {
        const roster = await query(`SELECT demo_id,steam_id,first_seen_handle FROM serve.session_roster
          WHERE snapshot_id=$1 AND (demo_id,steam_id) IN (SELECT * FROM unnest($2::text[],$3::text[]))`,
          [snapshot, keys.map(k => k[0]), keys.map(k => k[1])]);
        for (const row of roster.rows)
          if (typeof row.first_seen_handle === 'string' && row.first_seen_handle.trim())
            handles.set(JSON.stringify([row.demo_id, row.steam_id]), row.first_seen_handle);
      } catch (error) {
        // Pre-018 catalogs have no roster. Continue with their existing handles.
        if (!['42P01', '42501'].includes(String((error as {code?: string}).code)) ||
            !String((error as Error).message).includes('session_roster')) throw error;
      }
    }
    const handle = (demo: string, steam: string | null, existing: string | null, valid: boolean) =>
      existing?.trim() ? existing : valid && steam ? handles.get(JSON.stringify([demo, steam])) ?? null : existing;
    for (const event of events) {
      event.actor_handle = handle(event.demo_id, event.actor_steam_id, event.actor_handle, event.actor_identity_status === 'corroborated');
      event.target_handle = handle(event.demo_id, event.target_steam_id, event.target_handle, event.target_identity_status === 'corroborated');
      for (const p of event.participants ?? [])
        p.handle = handle(event.demo_id, p.steam_id, p.handle, p.identity_status === 'corroborated');
    }
    for (const event of nativeEvents)
      for (const p of event.participants) p.handle = handle(event.demo_id, p.steam_id, p.handle, true);
    const chatKeys = rows.filter((r) => r.type === 'chat');
    let chats: PlayerChat[] = [];
    if (chatKeys.length && await this.chatsAvailable()) {
      try {
        chats = (await query(
          `SELECT chat_id,demo_id,source_ordinal,demo_time_ms,${compact ? '' : 'demo_tick,round_number,'}round_time_ms,recorded_at,${compact ? '' : 'map,'}steam_id,handle,channel,is_dead,text
           FROM serve.player_chat WHERE snapshot_id=$1 AND demo_id=ANY($2::text[]) AND (demo_id,chat_id) IN (SELECT * FROM unnest($2::text[],$3::text[]))`,
          [snapshot, chatKeys.map((r) => r.demo), chatKeys.map((r) => r.id)],
        )).rows;
      } catch (error) {
        if (!['42P01', '42501'].includes(String((error as { code?: string }).code))) throw error;
      }
    }
    for (const chat of chats) {
      chat.source_ordinal = Number(chat.source_ordinal);
      for (const field of ['demo_time_ms', 'demo_tick', 'round_number', 'round_time_ms'] as const)
        chat[field] = chat[field] == null ? null : Number(chat[field]);
    }
    return rows.flatMap((key): Entry[] => {
      if (key.type === 'player_event') {
        const event = nativeEvents.find((e) => e.event_id === key.id && e.demo_id === key.demo);
        return event ? [{ type: 'event', key, event }] : [];
      }
      if (key.type === 'chat') {
        const chat = chats.find((h) => h.chat_id === key.id && h.demo_id === key.demo);
        return chat ? [{ type: 'chat', key, chat }] : [];
      }
      const line = lines.find((l) => l.clip_id === key.id),
        event = events.find((e) => e.event_id === key.id && e.demo_id === key.demo);
      return key.type === 'voice' && line
        ? [
            {
              type: 'voice',
              key,
              line,
              role: scope.steamId && line.steam_id !== scope.steamId ? 'cue' : 'own',
            },
          ]
        : event
          ? [{ type: 'event', key, event }]
          : [];
    });
  }
}
