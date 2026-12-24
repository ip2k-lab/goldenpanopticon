import { benchmarkLimitersDisabled } from './benchmark-limiters.js';
import type { FastifyInstance } from 'fastify';
import { HttpError, NoCatalogError, tokens, type Filters } from './catalog.js';
import {
  boundaryStatus,
  renderTranscriptSelection,
  type WordReference,
} from './transcript-media.js';
import {
  transcriptKey,
  type TranscriptCatalog,
  type TranscriptScope,
  type TranscriptKey,
} from './transcript-catalog.js';
import { RequestMediaCache } from './media-cache.js';
import type { Media } from './media-store.js';
type Bound = {
  kind: 'transcript';
  snapshot: string;
  expires: string;
  epoch: string;
  scope: TranscriptScope;
  filters: Filters;
};
const scopeProperties = {
  demoId: { type: 'string', minLength: 1, maxLength: 200 },
  day: { type: 'string', pattern: '^[0-9]{4}-[0-9]{2}-[0-9]{2}$' },
  steamId: { type: 'string', pattern: '^[0-9]{17}$' },
};
export function registerTranscriptRoutes(
  app: FastifyInstance,
  catalog: TranscriptCatalog,
  media: Media,
  secret: string,
) {
  if (secret.length < 32) throw new Error('TOKEN_SECRET must contain at least 32 characters');
  const token = tokens(secret);
  const limitsDisabled = benchmarkLimitersDisabled();
  let active = 0;
  const clients = new Set<string>();
  const attempts = new Map<string, { start: number; count: number }>();
  async function bound(raw: string): Promise<Bound> {
    const b = token.read<Bound>(raw);
    if (
      b.kind !== 'transcript' ||
      !b.scope ||
      !b.snapshot ||
      !Number.isFinite(Date.parse(b.expires))
    )
      throw new HttpError(400, 'Invalid transcript token');
    if (b.epoch !== (await catalog.policy()))
      throw new HttpError(409, 'Archive policy changed; open the transcript again');
    if (Date.parse(b.expires) <= Date.now() || !(await catalog.snapshot(b.snapshot)))
      throw new HttpError(410, 'Transcript expired; open it again');
    return b;
  }
  app.get(
    '/api/transcript',
    {
      schema: {
        querystring: {
          type: 'object',
          additionalProperties: false,
          properties: {
            ...scopeProperties,
            token: { type: 'string', maxLength: 4096 },
            cursor: { type: 'string', maxLength: 8192 },
            limit: { type: 'integer', minimum: 1, maximum: 100, default: 100 },
          },
        },
      },
    },
    async (req) => {
      const q = req.query as TranscriptScope & { token?: string; cursor?: string; limit: number };
      let b: Bound;
      if (q.token) {
        b = await bound(q.token);
        for (const k of ['demoId', 'day', 'steamId'] as const)
          if (q[k] !== undefined && q[k] !== b.scope[k])
            throw new HttpError(400, 'Scope does not match transcript');
      } else {
        const scope: TranscriptScope = {};
        for (const k of ['demoId', 'day', 'steamId'] as const) if (q[k]) scope[k] = q[k];
        if (!Object.keys(scope).length)
          throw new HttpError(400, 'Choose a demo, day or Steam speaker');
        if (
          scope.day &&
          (!Number.isFinite(Date.parse(scope.day)) ||
            new Date(scope.day).toISOString().slice(0, 10) !== scope.day)
        )
          throw new HttpError(400, 'Invalid UTC day');
        const snapshot = await catalog.snapshot();
        if (!snapshot) throw new NoCatalogError();
        const expires = new Date(
          Math.min(
            Date.now() + 3600000,
            snapshot.expires_at ? Date.parse(snapshot.expires_at) : Infinity,
          ),
        ).toISOString();
        const filters: Filters = { demoId: scope.demoId, steamId: scope.steamId };
        if (scope.day) {
          filters.from = scope.day + 'T00:00:00.000Z';
          filters.to = new Date(Date.parse(scope.day) + 86400000).toISOString();
        }
        b = {
          kind: 'transcript',
          snapshot: snapshot.snapshot_id,
          expires,
          epoch: await catalog.policy(),
          scope,
          filters,
        };
      }
      let key: TranscriptKey | undefined,
        reverse = false;
      if (q.cursor) {
        const c = token.read<{ bound: Bound; key: TranscriptKey; reverse: boolean }>(q.cursor);
        if (JSON.stringify(c.bound) !== JSON.stringify(b) || !c.key)
          throw new HttpError(400, 'Cursor does not match transcript');
        key = c.key;
        reverse = c.reverse;
      }
      const rows = await catalog.lines(b.snapshot, b.scope, key, reverse, q.limit + 1);
      // The extra row already answers whether the page continues in the
      // direction it was read; only the opposite direction needs a probe.
      const more = rows.length > q.limit;
      rows.splice(q.limit);
      if (reverse) rows.reverse();
      const cursor = (key: TranscriptKey, reverse: boolean) =>
        token.sign({ bound: b, key, reverse });
      const first = rows[0],
        last = rows.at(-1);
      const hasPrevious = first
          ? reverse
            ? more
            : (await catalog.lines(b.snapshot, b.scope, transcriptKey(first), true, 1)).length > 0
          : false,
        hasNext = last
          ? reverse
            ? (await catalog.lines(b.snapshot, b.scope, transcriptKey(last), false, 1)).length > 0
            : more
          : false;
      await bound(token.sign(b));
      const signed = token.sign(b);
      return {
        snapshot: b.snapshot,
        expires: b.expires,
        scope: b.scope,
        token: signed,
        previous: hasPrevious ? cursor(transcriptKey(first!), true) : null,
        next: hasNext ? cursor(transcriptKey(last!), false) : null,
        lines: rows.map(({ audio_path, session_order, ...line }) => ({
          ...line,
          audio_url: `/api/clips/${encodeURIComponent(line.clip_id)}/audio?token=${encodeURIComponent(signed)}`,
          words: line.words.map((w) => {
            const status = boundaryStatus(w);
            return {
              ...w,
              boundary_status: status,
              playable: status === 'exact',
              start_seconds: status === 'exact' ? w.start_sample! / w.sample_rate! : null,
            };
          }),
        })),
      };
    },
  );
  app.post(
    '/api/transcript/selection',
    {
      bodyLimit: 262144,
      schema: {
        body: {
          type: 'object',
          additionalProperties: false,
          required: ['words'],
          oneOf: [{ required: ['token'], not: { required: ['snapshot'] } },
            { required: ['snapshot'], not: { required: ['token'] } }],
          properties: {
            token: { type: 'string', maxLength: 4096 },
            snapshot: { type: 'string', pattern: '^[1-9][0-9]{0,18}$' },
            scope: { type: 'object', additionalProperties: false, properties: {
              ...scopeProperties, sides: { type: 'boolean' },
            } },
            download: { type: 'boolean' },
            words: {
              type: 'array',
              minItems: 1,
              maxItems: 1000,
              items: {
                type: 'object',
                additionalProperties: false,
                required: ['clip_id', 'word_index'],
                properties: {
                  clip_id: { type: 'string', pattern: '^[A-Za-z0-9_-]{1,200}$' },
                  word_index: { type: 'integer', minimum: 0, maximum: 1000000 },
                },
              },
            },
          },
        },
      },
    },
    async (req, reply) => {
      const body = req.body as { token?: string; snapshot?: string; scope?: TranscriptScope;
        words: WordReference[]; download?: boolean };
      const now = Date.now();
      for (const [ip, entry] of attempts) if (now - entry.start >= 60000) attempts.delete(ip);
      const attempt = attempts.get(req.ip) ?? { start: now, count: 0 };
      if (!limitsDisabled && ((attempts.size >= 10000 && !attempts.has(req.ip)) || ++attempt.count > 120)) {
        reply.header('Retry-After', '60');
        throw new HttpError(429, 'Too many selection requests; retry shortly');
      }
      attempts.set(req.ip, attempt);
      let b: Bound;
      if (body.token !== undefined) {
        if (body.scope) throw new HttpError(400, 'Scope is already bound by token');
        b = await bound(body.token);
      } else {
        if (BigInt(body.snapshot!) > 9223372036854775807n)
          throw new HttpError(400, 'Invalid snapshot');
        const scope = body.scope ?? {};
        if (scope.sides && !scope.steamId) throw new HttpError(400, 'Sides requires a speaker');
        if (scope.day && (!Number.isFinite(Date.parse(scope.day)) ||
          new Date(scope.day).toISOString().slice(0, 10) !== scope.day))
          throw new HttpError(400, 'Invalid UTC day');
        const snapshot = await catalog.snapshot(body.snapshot);
        if (!snapshot) throw new HttpError(410, 'Excerpt snapshot is no longer retained');
        b = { kind: 'transcript', snapshot: body.snapshot!, scope, filters: {},
          epoch: await catalog.policy(), expires: new Date(Math.min(now + 3600000,
            snapshot.expires_at ? Date.parse(snapshot.expires_at) : Infinity)).toISOString() };
      }
      // Reauthorize the original retained snapshot; never reinterpret word indices
      // against the latest speech revision.
      const authorize = () => bound(token.sign(b));
      await authorize();
      if (!limitsDisabled && (active >= 2 || clients.has(req.ip))) {
        reply.header('Retry-After', '10');
        throw new HttpError(429, 'Selection renderer busy; retry shortly');
      }
      active++;
      clients.add(req.ip);
      const abort = new AbortController();
      const timeout = setTimeout(() => abort.abort(), 30000);
      timeout.unref();
      const close = () => {
        if (!reply.raw.writableFinished) abort.abort();
      };
      reply.raw.on('close', close);
      const sources = new RequestMediaCache(media);
      try {
        const refs = [
            ...new Map(body.words.map((w) => [w.clip_id + ':' + w.word_index, w])).values(),
          ],
          ids = [...new Set(refs.map((w) => w.clip_id))];
        const rows = await catalog.lines(b.snapshot, b.scope, undefined, false, ids.length, ids);
        if (rows.length !== ids.length)
          throw new HttpError(409, 'Selection contains unavailable clips');
        const wav = await renderTranscriptSelection(sources, rows, refs, abort.signal);
        await authorize();
        const available = await catalog.lines(
          b.snapshot,
          b.scope,
          undefined,
          false,
          ids.length,
          ids,
        );
        if (available.length !== ids.length)
          throw new HttpError(409, 'Selection contains withdrawn clips');
        await authorize();
        reply
          .type('audio/wav')
          .header('Cache-Control', 'no-store')
          .header('X-Content-Type-Options', 'nosniff')
          .header('Content-Length', wav.length);
        if (body.download)
          reply.header('Content-Disposition', 'attachment; filename="transcript-selection.wav"');
        return wav;
      } finally {
        sources.close();
        clearTimeout(timeout);
        reply.raw.off('close', close);
        active--;
        clients.delete(req.ip);
      }
    },
  );
}
