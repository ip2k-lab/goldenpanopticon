import { constants } from 'node:fs';
import { open, realpath } from 'node:fs/promises';
import path from 'node:path';
import type { FastifyInstance } from 'fastify';
import type { Pool } from 'pg';
import { servingAuthorityFromDatabase } from './serving-authority-db.js';
import type { ServingAuthority } from './serving-authority.js';
import { HttpError } from './catalog.js';
import { hasPlayerRoster, publishedRosterMember } from './player-presence.js';
import { publishedPlayerProfile } from './player-directory.js';

/** Roster checks that may wait behind the one running check; more get a 503. */
export const ROSTER_CHECK_QUEUE = 32;

/** Runs one task at a time with a bounded wait queue. */
export class SerialGate {
  private tail: Promise<unknown> = Promise.resolve();
  private pending = 0;
  constructor(private readonly queue: number) {}
  async run<T>(task: () => Promise<T>): Promise<T> {
    if (this.pending > this.queue) throw new HttpError(503, 'Avatar check busy');
    this.pending++;
    const result = this.tail.then(task);
    this.tail = result.then(() => undefined, () => undefined);
    try { return await result; } finally { this.pending--; }
  }
}

// Public individual desktop accounts only; preserve uint64 precision as strings.
export function canonicalSteamId(value: unknown): string | null {
  if (typeof value !== 'string' || !/^\d{17}$/.test(value)) return null;
  const account = BigInt(value) - 76561197960265728n;
  return account > 0n && account <= 4294967295n ? value : null;
}
export function steamProfileUrl(id: unknown): string | null {
  const canonical = canonicalSteamId(id);
  return canonical ? `https://steamcommunity.com/profiles/${canonical}` : null;
}
const EOTL_STATS = 'https://limoncellostats.com/hlstats.php';
/** EotL (HLstatsZ) Steam ID search; the fallback when the player number is unknown. */
export function eotlSearchUrl(id: string): string {
  return `${EOTL_STATS}?mode=search&q=${id}&st=uniqueid&game=tf`;
}
export type ProfileAlias = { name: string; clip_count: number; session_count: number };
export type ProfileSession = {
  demo_id: string;
  map: string | null;
  recorded_at: string | null;
  clip_count: number;
  transcript_href: string;
};
export type SpeakerProfile = {
  steam_id: string;
  steam_url: string;
  /** EotL stats page: the player's own page when the refresh worker resolved it, else the Steam ID search. */
  eotl_stats_url: string;
  avatar_url: string;
  snapshot: string;
  first_seen: {
    name: string;
    steam_id: string | null;
    demo_id: string;
    recorded_at: string | null;
    basis: string;
  };
  latest_name: string;
  clip_count: number;
  session_count: number;
  alias_count: number;
  alias_offset: number;
  next_alias_offset: number | null;
  aliases: ProfileAlias[];
  sessions: ProfileSession[];
  offset: number;
  next_offset: number | null;
};
/** What a catalog supplies; the route adds the local, cache-derived fields. */
export type CatalogProfile = Omit<SpeakerProfile, 'eotl_stats_url'>;
export interface ProfileCatalog {
  policyEpoch?(): Promise<string>;
  profile(id: string, offset: number, aliasOffset?: number, snapshot?: string): Promise<CatalogProfile | undefined>;
  exists(id: string): Promise<boolean>;
}
export class PgProfileCatalog implements ProfileCatalog {
  constructor(private pool: Pool, private authority: ServingAuthority = servingAuthorityFromDatabase(pool)) {}
  async policyEpoch(): Promise<string> {
    return this.authority.current();
  }
  private async snapshot(): Promise<string | undefined> {
    return (
      await this.pool.query(
        'SELECT snapshot_id::text FROM serve.snapshots WHERE expires_at IS NULL OR expires_at > now() ORDER BY serve.snapshots.snapshot_id DESC LIMIT 1',
      )
    ).rows[0]?.snapshot_id;
  }
  async exists(id: string): Promise<boolean> {
    const snapshot = await this.snapshot();
    if (!snapshot) return false;
    // Plan the much larger protected roster query only for a player without
    // visible speech. UNION plans both branches even when clips already suffice.
    if ((await this.pool.query(
      'SELECT 1 FROM serve.clips WHERE snapshot_id=$1 AND steam_id=$2 LIMIT 1',
      [snapshot, id],
    )).rowCount) return true;
    if (!(await hasPlayerRoster(this.pool))) return false;
    // The current snapshot publication holds the same roster as published cast.
    const published = await publishedRosterMember(this.pool, snapshot, id);
    if (published !== undefined) return published;
    // Without one, each check plans every protected evidence view behind
    // serve.session_roster (about 120 MB on the cloud overlay). Run one at a
    // time so a credits page cannot hold a backend per cast member (2026-12-01),
    // and close that backend afterwards: it keeps the planner's memory otherwise.
    return this.rosterChecks.run(async () => {
      const client = await this.pool.connect();
      try {
        return !!(await client.query(
          'SELECT 1 FROM serve.session_roster WHERE snapshot_id=$1 AND steam_id=$2 LIMIT 1',
          [snapshot, id],
        )).rowCount;
      } finally { client.release(true); }
    });
  }
  private rosterChecks = new SerialGate(ROSTER_CHECK_QUEUE);
  async profile(id: string, offset = 0, aliasOffset = 0, requestedSnapshot?: string): Promise<CatalogProfile | undefined> {
    const result = await publishedPlayerProfile(this.pool, requestedSnapshot, id, offset, aliasOffset);
    if (!result.profile) return undefined;
    const row = result.profile;
    return {
      ...row,steam_id:id,steam_url:steamProfileUrl(id)!,avatar_url:`/api/speakers/${id}/avatar`,snapshot:result.snapshot,
      alias_offset:aliasOffset,next_alias_offset:row.aliases.length>25 ? aliasOffset+25 : null,
      aliases:row.aliases.slice(0,25),offset,next_offset:row.sessions.length>50 ? offset+50 : null,
      sessions:row.sessions.slice(0,50).map(session => ({...session,
        transcript_href:`#transcript?${new URLSearchParams({demoId:session.demo_id,highlightSteamId:id})}`})),
    };
  }


}

// Web process reads only. Refreshing these files is a separate private worker.
export async function cachedAvatar(root: string, id: string): Promise<Buffer | null> {
  return readAvatar(root, id, false);
}

async function readAvatar(root: string, id: string, signatureOnly: boolean): Promise<Buffer | null> {
  if (!canonicalSteamId(id)) return null;
  let file;
  try {
    const base = await realpath(root);
    const filename = path.join(base, `${id}.jpg`);
    if ((await realpath(filename)) !== filename) return null;
    file = await open(filename, constants.O_RDONLY | constants.O_NOFOLLOW);
    const stat = await file.stat();
    if (
      !stat.isFile() ||
      stat.size > 131072 ||
      stat.size < 4 ||
      Date.now() - stat.mtimeMs > 30 * 86400000
    )
      return null;
    // Availability needs only the same framing bytes used by full validation.
    // Positional reads cannot pull the intervening image onto the credits path.
    let bytes: Buffer;
    if (signatureOnly) {
      bytes = Buffer.alloc(5);
      if ((await file.read(bytes, 0, 3, 0)).bytesRead !== 3 ||
          (await file.read(bytes, 3, 2, stat.size - 2)).bytesRead !== 2) return null;
      const after = await file.stat();
      if (after.size !== stat.size || after.mtimeMs !== stat.mtimeMs) return null;
    } else bytes = await file.readFile();
    return bytes.length <= 131072 &&
      bytes[0] === 255 &&
      bytes[1] === 216 &&
      bytes[2] === 255 &&
      bytes.at(-2) === 255 &&
      bytes.at(-1) === 217
      ? bytes
      : null;
  } catch (error) {
    if (
      ['ENOENT', 'ELOOP', 'ENOTDIR', 'EACCES'].includes((error as NodeJS.ErrnoException).code ?? '')
    )
      return null;
    throw error;
  } finally {
    await file?.close();
  }
}

/** The EotL stats link for a canonical ID. The refresh worker may record the HLstatsZ player
 * number as `eotl_player` in `<id>.json` beside the avatar; read it with the avatar's path
 * safety and fall back to the search URL on any doubt. Never throws for a canonical ID. */
export async function eotlStatsUrl(root: string | undefined, id: string): Promise<string> {
  const canonical = canonicalSteamId(id);
  if (!canonical) throw new HttpError(404, 'Speaker unavailable');
  const search = eotlSearchUrl(canonical);
  if (!root) return search;
  let file;
  try {
    const base = await realpath(root);
    const filename = path.join(base, `${canonical}.json`);
    if ((await realpath(filename)) !== filename) return search;
    // O_NONBLOCK: a FIFO planted here must not hang the profile route; it fails isFile below.
    file = await open(filename, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const stat = await file.stat();
    if (!stat.isFile() || stat.size > 2048) return search;
    const bytes = Buffer.alloc(stat.size);
    const { bytesRead } = await file.read(bytes, 0, stat.size, 0);
    const metadata: unknown = JSON.parse(bytes.subarray(0, bytesRead).toString('utf8'));
    const player = (metadata as { eotl_player?: unknown } | null)?.eotl_player;
    return typeof player === 'number' && Number.isSafeInteger(player) && player > 0
      ? `${EOTL_STATS}?mode=playerinfo&player=${player}`
      : search;
  } catch {
    return search;
  } finally {
    await file?.close().catch(() => undefined);
  }
}

/** Optional hints for an already authorized cast, never a public avatar index.
 * Reuse the serving JPEG checks; bounded local IO adds no catalog queries. */
export async function castAvatarAvailability(root: string, ids: string[]): Promise<Record<string, boolean>> {
  const available: Record<string, boolean> = {};
  const queue = [...new Set(ids.filter(id => canonicalSteamId(id)))].slice(0, 128);
  const worker = async () => {
    while (queue.length) {
      const id = queue.shift()!;
      try { available[id] = (await readAvatar(root, id, true)) !== null; }
      catch { /* Unknown local IO failures omit the hint and preserve live fallback. */ }
    }
  };
  await Promise.all(Array.from({ length: 4 }, worker));
  return available;
}

export function registerProfiles(
  app: FastifyInstance,
  catalog: ProfileCatalog,
  avatarRoot?: string,
): void {
  const params = {
    type: 'object',
    required: ['id'],
    properties: { id: { type: 'string', pattern: '^[0-9]{17}$' } },
  };
  app.get(
    '/api/speakers/:id',
    {
      preValidation: async (req) => {
        if (Object.keys(req.query as object).some((key) => !['offset', 'aliasOffset', 'snapshot'].includes(key)))
          throw new HttpError(400, 'Invalid profile query');
      },
      schema: {
        params,
        querystring: {
          type: 'object',
          additionalProperties: false,
          properties: { offset: { type: 'integer', minimum: 0, maximum: 100000, default: 0 }, aliasOffset: { type: 'integer', minimum: 0, maximum: 100000, default: 0 }, snapshot: { type: 'string', pattern: '^[0-9]{1,20}$' } },
        },
      },
    },
    async (req, reply) => {
      reply.header('Cache-Control', 'no-store');
      const { id } = req.params as { id: string };
      if (!canonicalSteamId(id)) throw new HttpError(404, 'Speaker unavailable');
      const { offset, aliasOffset, snapshot } = req.query as { offset: number; aliasOffset: number; snapshot?: string };
      const epoch = await catalog.policyEpoch?.();
      const profile = await catalog.profile(id, offset, aliasOffset, snapshot);
      if (epoch !== await catalog.policyEpoch?.()) throw new HttpError(409, 'Archive policy changed; refresh the profile');
      if (!profile) throw new HttpError(404, 'Speaker unavailable');
      return { ...profile, eotl_stats_url: await eotlStatsUrl(avatarRoot, id) } satisfies SpeakerProfile;
    },
  );
  app.get(
    '/api/speakers/:id/avatar',
    {
      preValidation: async (req) => {
        if (Object.keys(req.query as object).length)
          throw new HttpError(400, 'Invalid avatar query');
      },
      schema: {
        params,
        querystring: { type: 'object', additionalProperties: false, properties: {} },
      },
    },
    async (req, reply) => {
      const { id } = req.params as { id: string };
      const epoch = await catalog.policyEpoch?.();
      if (!canonicalSteamId(id) || !avatarRoot || !(await catalog.exists(id)))
        throw new HttpError(404, 'Avatar unavailable');
      const avatar = await cachedAvatar(avatarRoot, id);
      if (epoch !== await catalog.policyEpoch?.()) throw new HttpError(409, 'Archive policy changed; refresh the profile');
      if (!avatar) throw new HttpError(404, 'Avatar unavailable');
      return reply
        .type('image/jpeg')
        .header('X-Content-Type-Options', 'nosniff')
        .header('Cache-Control', 'private, no-cache, must-revalidate')
        .send(avatar);
    },
  );
}
