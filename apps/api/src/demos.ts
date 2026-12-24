// Demo publication: GET /api/demos/:id, the viewer's record of one demo.
//
// Demo bytes are public objects on the demo CDN: this API
// never serves or proxies them. It names a demo's public URL,
// DEMO_PUBLIC_BASE/<sha256>.dem, only when, on this request,
//   - the demo's session is in the current sealed publication
//     (serve.screenplay_sessions, which a withdrawal, a block or a lapsed
//     policy removes), and
//   - the generation's demos.published lists it (the sender uploaded and
//     verified the object).
// Excluded participants do not affect publication.
// Removal is the sender's delete at the origin; see the states x events table.
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type {} from '@fastify/rate-limit';
import type { Pool } from 'pg';
import { HttpError, NoCatalogError, PgCatalog, type Snapshot } from './catalog.js';
import { DemoPublished } from './demo-published.js';
import type { ServingAuthority } from './serving-authority.js';

export type DemoMedia = {
  published: DemoPublished;
  /** Where visitors fetch demo objects, without a trailing slash; undefined names no URL. */
  base: string | undefined;
  /** Show the Watch link in the session list (DEMO_WATCH_LINK=1). Off by default. */
  watchLink: boolean;
};

/** DEMO_WATCH_LINK: unset or "0" off, "1" on, anything else refuses to start. */
export function watchLinkFromEnvironment(env: NodeJS.ProcessEnv = process.env): boolean {
  const value = env.DEMO_WATCH_LINK;
  if (value === undefined || value === '' || value === '0') return false;
  if (value === '1') return true;
  throw new Error('DEMO_WATCH_LINK must be 0 or 1');
}

const SAME_ORIGIN_BASE = /^\/(?!\/)[A-Za-z0-9._~-]+(?:\/[A-Za-z0-9._~-]+)*$/;
const HTTPS_BASE = /^https:\/\/[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?(?::[0-9]{1,5})?(?:\/[A-Za-z0-9._~-]+)*$/;

/**
 * DEMO_PUBLIC_BASE: unset or empty names no demo URL. Otherwise a same-origin
 * path (/watch/demo) or an https origin with an optional path
 * (https://demos.example.test). Production uses the demo CDN host,
 * https://demos.goldenpanopticon.com (the viewer fetches it directly). A
 * trailing slash is dropped; anything else refuses to start.
 */
export function demoBaseFromEnvironment(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const raw = env.DEMO_PUBLIC_BASE;
  if (raw === undefined || raw === '') return undefined;
  const base = raw.length > 1 ? raw.replace(/\/$/, '') : raw;
  if ((!SAME_ORIGIN_BASE.test(base) && !HTTPS_BASE.test(base)) || base.split('/').some((part) => part === '..' || part === '.'))
    throw new Error('DEMO_PUBLIC_BASE must be a same-origin path or an https origin');
  return base;
}

/** The demo class from MEDIA_DEMO_PUBLISHED, DEMO_PUBLIC_BASE and DEMO_WATCH_LINK; never refuses to start for the list. */
export function demoMediaFromEnvironment(env = process.env): DemoMedia {
  return {
    published: DemoPublished.loadOptional(env.MEDIA_DEMO_PUBLISHED,
      (reason) => console.error(JSON.stringify({ event: 'demo_list_unavailable', reason }))),
    base: demoBaseFromEnvironment(env),
    watchLink: watchLinkFromEnvironment(env),
  };
}

/** The public URL of one demo object. */
export const demoUrl = (base: string, id: string) => `${base}/${id}.dem`;

/** The demo's public URL when it is uploaded and a base is set; the caller has already checked publication. */
export function publishedDemoUrl(demos: { published: { has(id: string): boolean }; base: string | undefined } | undefined, id: string): string | undefined {
  return demos?.base !== undefined && demos.published.has(id) ? demoUrl(demos.base, id) : undefined;
}

export type DemoSession = { demo_id: string; recorded_at: string | null; map: string | null };

export interface DemoCatalog {
  snapshot(id?: string): Promise<Snapshot | undefined>;
  /** The demo's session in this snapshot's current sealed publication, or undefined. */
  session(snapshot: string, demoId: string): Promise<DemoSession | undefined>;
}

export class PgDemoCatalog implements DemoCatalog {
  private catalog: PgCatalog;
  constructor(private pool: Pool, authority?: ServingAuthority) { this.catalog = new PgCatalog(pool, authority); }
  snapshot(id?: string) { return this.catalog.snapshot(id); }
  async session(snapshot: string, demoId: string): Promise<DemoSession | undefined> {
    // The same publication gate as the session list (sessions.ts).
    const sql = `WITH ready AS MATERIALIZED (
      SELECT FROM serve.screenplay_publications WHERE snapshot_id=$1 AND schema_version=1 AND build_scope->>'kind'='snapshot'
    ) SELECT (SELECT count(*)::int FROM ready) AS ready_count,
      (SELECT json_build_object('demo_id',demo_id,'recorded_at',recorded_at,'map',map) FROM serve.screenplay_sessions
        WHERE snapshot_id=$1 AND demo_id=$2 AND entry_count>0 AND (SELECT count(*) FROM ready)=1 LIMIT 1) AS session`;
    try {
      const row = (await this.pool.query(sql, [snapshot, demoId])).rows[0];
      if (row?.ready_count !== 1) throw new HttpError(503, 'Session directory publication is not ready');
      return row.session ?? undefined;
    } catch (error) {
      if (['42P01', '42501', '42703'].includes(String((error as { code?: string }).code)))
        throw new HttpError(503, 'Session directory publication is not ready');
      throw error;
    }
  }
}

/** A download name from public session fields only: map and UTC minute. */
export function demoFileName(session: DemoSession): string {
  const map = (session.map ?? 'demo').replace(/[^A-Za-z0-9_.-]+/g, '_').slice(0, 64) || 'demo';
  const at = session.recorded_at ? new Date(session.recorded_at) : undefined;
  const stamp = at && Number.isFinite(at.getTime())
    ? at.toISOString().slice(0, 16).replace(/[-:]/g, '').replace('T', '-') + 'Z' : 'undated';
  return `${map}-${stamp}.dem`;
}

const params = { type: 'object', required: ['id'], properties: { id: { type: 'string', pattern: '^[a-f0-9]{64}$' } } };
const noQuery = { type: 'object', additionalProperties: false, properties: {} };

/** Per-client budget: 120 records per 60 s. */
export const DEMO_RECORD_RATE = 120;

type Limiter = (req: FastifyRequest) => Promise<{ isAllowed: boolean; isExceeded: boolean; max: number; remaining: number; ttl: number }>;

async function spend(limiter: Limiter | undefined, req: FastifyRequest, reply: FastifyReply) {
  if (!limiter) throw new Error('demo rate limiter is not ready');
  const rate = await limiter(req);
  if (rate.isAllowed) return;
  reply.header('X-RateLimit-Limit', rate.max);
  reply.header('X-RateLimit-Remaining', Math.max(0, rate.remaining));
  reply.header('X-RateLimit-Reset', Math.max(1, Math.ceil(rate.ttl / 1000)));
  if (rate.isExceeded) {
    reply.header('Retry-After', String(Math.max(1, Math.ceil(rate.ttl / 1000))));
    throw new HttpError(429, 'Demo rate limit; retry shortly');
  }
}

/** Needs @fastify/rate-limit registered on `app` (buildServer does). */
export function registerDemoRoutes(app: FastifyInstance, catalog: DemoCatalog, demos: DemoMedia) {
  let recordRate: Limiter | undefined;
  app.after(() => {
    recordRate = app.createRateLimit({ max: DEMO_RECORD_RATE, timeWindow: 60_000, keyGenerator: (req) => 'demo-record:' + req.ip }) as Limiter;
  });

  app.get('/api/demos/:id', { schema: { params, querystring: noQuery } }, async (req, reply) => {
    await spend(recordRate, req, reply);
    const { id } = req.params as { id: string };
    const snapshot = await catalog.snapshot();
    if (!snapshot) throw new NoCatalogError();
    const session = await catalog.session(snapshot.snapshot_id, id);
    if (!session) throw new HttpError(404, 'Demo unavailable');
    const base = { id, name: demoFileName(session), map: session.map, recorded_at: session.recorded_at };
    const url = publishedDemoUrl(demos, id);
    if (!url) return { ...base, watchable: false };
    return { ...base, watchable: true, url, bytes: demos.published.get(id)!.bytes };
  });
}
