import type { FastifyInstance } from 'fastify';
import type { Pool } from 'pg';
import type { ServingAuthority } from './serving-authority.js';
import { publishedDemoUrl } from './demos.js';
import { HttpError, NoCatalogError, PgCatalog, tokens, type Snapshot } from './catalog.js';

type Dates = { from?: string; to?: string };
type Bound = { kind: 'sessions'; snapshot: string; epoch: string; expires: string; dates: Dates; page_size: number };
export type SessionRow = { demo_id: string; recorded_at: string | null; map: string | null; active_players: number | null;
  /** Typical players on at once; null without timed gameplay. */
  average_players: number | null;
  /** Published voice clips in the demo. */
  lines: number | null;
  /** The demo's object is public (demos.published) and a base is set; added by the route, not the query. */
  watchable?: boolean;
  /** The demo object's public URL when watchable. */
  demo_url?: string };
/** players_scale is the largest average_players in the whole publication, so the
 * meter does not move with date filters or pages. */
export type SessionList = { sessions: SessionRow[]; total: number; players_scale: number | null };
export interface SessionCatalog {
  policy(): Promise<string>;
  snapshot(id?: string): Promise<Snapshot | undefined>;
  list(snapshot: string, dates: Dates, page: number, pageSize?: number): Promise<SessionList>;
}
function validDay(day: string) {
  return /^\d{4}-\d{2}-\d{2}$/.test(day) && !day.startsWith('0000-') && Number.isFinite(Date.parse(day)) && new Date(day).toISOString().slice(0, 10) === day;
}
/** Date-only callers retain inclusive UTC days; ISO callers use half-open instants. */
export function sessionBoundary(value: string | undefined, end = false): string | null {
  if (!value) return null;
  if (validDay(value)) {
    const date = new Date(value + 'T00:00:00.000Z');
    if (end) date.setUTCDate(date.getUTCDate() + 1);
    return date.toISOString();
  }
  // Require canonical UTC ISO: no ambiguous timezone-less strings or normalized invalid dates.
  if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(value) && !value.startsWith('0000-') && Number.isFinite(Date.parse(value)) && new Date(value).toISOString() === value) return value;
  throw new HttpError(400, 'Choose valid dates or UTC instants');
}
export class PgSessionCatalog implements SessionCatalog {
  private catalog: PgCatalog;
  constructor(private pool: Pool, authority?: ServingAuthority) { this.catalog = new PgCatalog(pool, authority); }
  policy() { return this.catalog.policy(); }
  snapshot(id?: string) { return this.catalog.snapshot(id); }
  async list(snapshot: string, dates: Dates, page: number, pageSize = 20): Promise<SessionList> {
    if (![10, 20, 100].includes(pageSize)) throw new HttpError(400, 'Invalid session page size');
    // Only the sealed, policy-current full publication can enumerate sessions.
    // Its per-demo projection includes voice, events and chats without event scans.
    const sql = `WITH ready AS MATERIALIZED (
      SELECT FROM serve.screenplay_publications WHERE snapshot_id=$1 AND schema_version=1 AND build_scope->>'kind'='snapshot'
    ), filtered AS (
      SELECT demo_id,recorded_at,map,active_players,average_players,lines FROM serve.screenplay_sessions
      WHERE snapshot_id=$1 AND entry_count>0 AND (SELECT count(*) FROM ready)=1
      AND ($2::timestamptz IS NULL OR recorded_at >= $2::timestamptz)
      AND ($3::timestamptz IS NULL OR recorded_at < $3::timestamptz)
    ), selected AS (
      SELECT * FROM filtered ORDER BY recorded_at DESC NULLS LAST,demo_id COLLATE "C" ASC LIMIT $5 OFFSET $4
    ) SELECT (SELECT count(*)::int FROM ready) AS ready_count,
      (SELECT count(*)::int FROM filtered) AS total,
      (SELECT max(average_players)::int FROM serve.screenplay_sessions
        WHERE snapshot_id=$1 AND entry_count>0 AND (SELECT count(*) FROM ready)=1) AS players_scale,
      coalesce(json_agg(selected ORDER BY selected.recorded_at DESC NULLS LAST,selected.demo_id COLLATE "C")
        FILTER (WHERE selected.demo_id IS NOT NULL),'[]'::json) AS sessions FROM selected`;
    try {
      const row = (await this.pool.query(sql, [snapshot, sessionBoundary(dates.from), sessionBoundary(dates.to, true), page * pageSize, pageSize])).rows[0];
      if (row?.ready_count !== 1) throw new HttpError(503, 'Session directory publication is not ready');
      const scale = row.players_scale as number | null;
      return { total: row.total as number, sessions: row.sessions as SessionRow[], players_scale: scale != null && scale > 0 ? scale : null };
    } catch (error) {
      // Current V1 requires both public projections. Never fall back to raw events
      // or a voice-only directory when a deployment or grant is incomplete.
      if (['42P01', '42501', '42703'].includes(String((error as {code?: string}).code))) {
        throw new HttpError(503, 'Session directory publication is not ready');
      }
      throw error;
    }
  }
}
/** What the session list needs of the demo class (demos.ts DemoMedia). */
export type SessionDemos = { published: { has(sha256: string): boolean }; base: string | undefined; watchLink: boolean };

export function registerSessionRoutes(app: FastifyInstance, catalog: SessionCatalog, secret: string, demos?: SessionDemos) {
  if (secret.length < 32) throw new Error('TOKEN_SECRET must contain at least 32 characters');
  const token = tokens(secret);
  app.get('/api/sessions', { schema: { querystring: { type:'object', additionalProperties:false, properties: {
    from:{type:'string', maxLength:24}, to:{type:'string', maxLength:24},
    token:{type:'string', minLength:1, maxLength:4096}, page:{type:'integer', minimum:0, maximum:9999, default:0}
  } } } }, async req => {
    const q = req.query as Dates & {token?:string; page:number};
    const start = sessionBoundary(q.from), end = sessionBoundary(q.to, true);
    if (start && end && start >= end) throw new HttpError(400,'Choose valid dates in order');
    const dates: Dates = {}; if (q.from) dates.from = q.from; if (q.to) dates.to = q.to;
    let b: Bound;
    if (q.token) {
      b = token.read<Bound>(q.token);
      if ((b.page_size !== 10 && b.page_size !== 20 && b.page_size !== 100) || b.kind !== 'sessions' || !b.snapshot || !b.dates || !Number.isFinite(Date.parse(b.expires)) || JSON.stringify(b.dates) !== JSON.stringify(dates)) throw new HttpError(400,'Invalid session directory token');
      if (b.epoch !== await catalog.policy()) throw new HttpError(409,'Archive policy changed; refresh sessions');
      if (Date.parse(b.expires) <= Date.now() || !await catalog.snapshot(b.snapshot)) throw new HttpError(410,'Session directory expired; refresh sessions');
    } else {
      if (q.page !== 0) throw new HttpError(400,'A session token is required for later pages');
      const snapshot = await catalog.snapshot(); if (!snapshot) throw new NoCatalogError();
      b = { kind:'sessions', snapshot:snapshot.snapshot_id, epoch:await catalog.policy(), expires:new Date(Math.min(Date.now()+3600000, Date.parse(snapshot.expires_at))).toISOString(), dates, page_size:20 };
    }
    const pageSize = b.page_size;
    let page = q.page;
    let result = await catalog.list(b.snapshot, b.dates, page, pageSize);
    if (page > 0 && !result.sessions.length) {
      page = Math.min(9999, Math.max(0, Math.ceil(result.total / pageSize) - 1));
      if (page !== q.page) result = await catalog.list(b.snapshot, b.dates, page, pageSize);
    }
    if (b.epoch !== await catalog.policy()) throw new HttpError(409,'Archive policy changed; refresh sessions');
    // A listed session is published, not withdrawn and not blocked; watchable adds that its object is public.
    const sessions = result.sessions.map((row) => {
      const demo_url = publishedDemoUrl(demos, row.demo_id);
      return demo_url ? { ...row, watchable: true, demo_url } : { ...row, watchable: false };
    });
    return { ...result, sessions, watch_link: demos?.watchLink ?? false, scope:'visible_screenplays', page, page_size:pageSize, next:(page + 1) * pageSize < result.total && page < 9999, token:token.sign(b), expires:b.expires };
  });
}
