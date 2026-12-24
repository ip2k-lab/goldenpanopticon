import { cartStreamTiming } from './cart-stream-timing.js';
import { benchmarkLimitersDisabled } from './benchmark-limiters.js';
import { startSpan } from '@sentry/node';
import rateLimit from '@fastify/rate-limit';
import Fastify, { type FastifyRequest, type FastifyReply } from 'fastify';
import formbody from '@fastify/formbody';
import { ZipArchive } from 'archiver';
import { once } from 'node:events';
import { PassThrough, type Readable } from 'node:stream';
import { HttpError, NoCatalogError, tokens, type Catalog, type Clip, type Filters, type NewestKey, type SearchOrder, type SuggestionKind } from './catalog.js';
import { byteRange } from './media.js';
import { logMediaError, mediaRef, pooledReadable, requireAllowed, sameMedia, SEND_DEADLINE_MS, type Media, type PooledBuffer } from './media-store.js';
import { installServingAuthority } from './serving-authority-hook.js';
import type { ServingAuthority } from './serving-authority.js';
import { installBenchmarkTelemetry } from './telemetry-request.js';
import { publicError, serverErrorLine } from './error-response.js';
const text = { type: 'string', maxLength: 300 };
const filters = {
  type: 'object',
  additionalProperties: false,
  properties: {
    q: text,
    speaker: text,
    steamId: { type: 'string', pattern: '^[0-9]{17}$' },
    from: { type: 'string', format: 'date-time' },
    to: { type: 'string', format: 'date-time' },
    roundFrom: { type: 'integer', minimum: 0 },
    roundTo: { type: 'integer', minimum: 0 },
    map: text,
    demoId: text,
    unknownDate: { type: 'boolean' },
  },
};
type Bound = {
  epoch: string;
  snapshot: string;
  expires: string;
  filters: Filters;
  /** Signed with the search, so a cursor cannot change order mid-stream. */
  order?: SearchOrder;
};
function newestKey(value: unknown): NewestKey {
  const k = value as Partial<NewestKey> | undefined;
  if (!k || typeof k.at !== 'string' || typeof k.offset !== 'string' || typeof k.clip_id !== 'string' ||
      !/^-?\d{1,19}$/.test(k.offset))
    throw new HttpError(400, 'Cursor does not match search');
  return { at: k.at, offset: k.offset, clip_id: k.clip_id };
}
export function buildServer(catalog: Catalog, media: Media, secret: string, authority?: ServingAuthority) {
  const limitsDisabled = benchmarkLimitersDisabled();
  if (secret.length < 32) throw new Error('TOKEN_SECRET must contain at least 32 characters');
  const app = Fastify({
    // Only the local reverse proxy may supply forwarding metadata. Stop at the
    // first non-proxy address; direct LAN clients cannot choose their quota key.
    trustProxy: (address, hop) => hop === 0 &&
      ['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(address),
    routerOptions: { maxParamLength: 200 },
    bodyLimit: 65536,
    ajv: { customOptions: { removeAdditional: false } },
  });
  installBenchmarkTelemetry(app);
  if (authority) installServingAuthority(app, authority);
  const token = tokens(secret);
  let exports = 0;
  const clients = new Map<string, number>();
  app.register(formbody);
  app.register(rateLimit, { global: false, cache: 10000 });
  let exportRate: ReturnType<typeof app.createRateLimit>;
  app.after(() => {
    exportRate = app.createRateLimit({
      max: (req) => exportSize(req) === 'single' ? 60 : 12,
      timeWindow: 60000,
      keyGenerator: (req) => exportSize(req) + ':' + req.ip,
    });
  });
  function exportSize(req: FastifyRequest): 'single' | 'bulk' {
    const body = req.body as { ids?: string[]; items?: unknown[] };
    return (body.items ?? body.ids)?.length === 1 ? 'single' : 'bulk';
  }
  app.addHook('onSend', async (_req, reply) => {
    reply.header('Cache-Control', 'no-store').header('X-Content-Type-Options', 'nosniff');
  });
  app.setErrorHandler((err, req, reply) => {
    const result = publicError(err);
    logMediaError(err);
    if (result.status >= 500) console.error(serverErrorLine(req.method, req.routeOptions.url, result, err));
    if (result.retryAfter) reply.header('Retry-After', String(result.retryAfter));
    reply.code(result.status).send({ error: result.error });
  });
  async function bound(raw?: string): Promise<Bound> {
    if (raw) {
      const b = token.read<Bound>(raw);
      if (b.epoch !== (await catalog.policy()))
        throw new HttpError(409, 'Archive policy changed; run a new search');
      if (Date.parse(b.expires) <= Date.now() || !(await catalog.snapshot(b.snapshot)))
        throw new HttpError(410, 'Search expired; run it again');
      return b;
    }
    const s = await catalog.snapshot();
    if (!s) throw new NoCatalogError();
    return {
      epoch: await catalog.policy(),
      snapshot: s.snapshot_id,
      expires: new Date(s.expires_at).toISOString(),
      filters: {},
    };
  }
  app.get('/api/cart/witness', {
    schema: { querystring: {
      type: 'object', additionalProperties: false,
      properties: { token: { type: 'string', minLength: 1, maxLength: 4096 } },
    } },
  }, async (req) => {
    const { token: previous } = req.query as { token?: string };
    const b = await bound(previous);
    if (b.epoch !== await catalog.policy())
      throw new HttpError(409, 'Archive policy changed; retry the pack');
    return { token: previous ?? token.sign(b) };
  });
  app.get(
    '/api/search',
    {
      schema: {
        querystring: {
          type: 'object',
          additionalProperties: false,
          properties: {
            ...filters.properties,
            token: { type: 'string', minLength: 1, maxLength: 4096 },
            cursor: { type: 'string', maxLength: 4096 },
            limit: { type: 'integer', minimum: 1, maximum: 100, default: 100 },
            order: { enum: ['newest'] },
          },
        },
      },
    },
    async (req) => {
      const q = req.query as Filters & {
        token?: string;
        cursor?: string;
        limit: number;
        order?: SearchOrder;
      };
      if (!q.token && !(await catalog.snapshot()))
        return {
          status: 'empty',
          count: 0,
          bytes: 0,
          snapshot: '',
          expires: '',
          token: '',
          next: null,
          clips: [],
        };
      let b = await bound(q.token);
      if (!q.token) {
        const { token: _t, cursor: _c, limit: _l, order, ...f } = q;
        b = { ...b, filters: f, ...(order ? { order } : {}) };
      } else if (q.order && q.order !== b.order) {
        throw new HttpError(400, 'Order does not match search');
      }
      let cursor: { bound: Bound; after?: unknown; key?: unknown } | undefined;
      if (q.cursor) {
        cursor = token.read<{ bound: Bound; after?: unknown; key?: unknown }>(q.cursor);
        if (JSON.stringify(cursor.bound) !== JSON.stringify(b))
          throw new HttpError(400, 'Cursor does not match search');
      }
      let rows: Clip[];
      let next: string | null = null;
      let firstTextPage: Awaited<ReturnType<NonNullable<Catalog['firstTextPage']>>> | undefined;
      if (b.order === 'newest') {
        if (!catalog.newest) throw new HttpError(400, 'Order unavailable');
        const page = await catalog.newest(b.snapshot, b.filters, cursor && newestKey(cursor.key), q.limit + 1);
        if (page.length > q.limit) next = token.sign({ bound: b, key: page[q.limit - 1].key });
        rows = page.slice(0, q.limit).map((row) => row.clip);
      } else {
        if (cursor && typeof cursor.after !== 'string')
          throw new HttpError(400, 'Cursor does not match search');
        const after = (cursor?.after as string | undefined) ?? '';
        firstTextPage = !after && q.limit > 30 && b.filters.q && Object.keys(b.filters).length === 1
          ? await catalog.firstTextPage?.(b.snapshot, b.filters.q, q.limit + 1)
          : undefined;
        rows = firstTextPage?.rows ?? await catalog.search(b.snapshot, b.filters, after, q.limit + 1);
        if (rows.length > q.limit) next = token.sign({ bound: b, after: rows[q.limit - 1].clip_id });
        rows.splice(q.limit);
      }
      const { count, bytes } = firstTextPage ?? await catalog.summary(b.snapshot, b.filters);
      if (b.epoch !== (await catalog.policy()))
        throw new HttpError(409, 'Archive policy changed; run a new search');
      return {
        count, bytes,
        snapshot: b.snapshot,
        expires: b.expires,
        token: token.sign(b),
        next,
        clips: rows.map(({ audio_path, ...row }) => row),
      };
    },
  );
  app.get('/api/search/suggest', {
    schema: {querystring: {type:'object', additionalProperties:false, required:['kind','q'], properties: {
      kind: {enum:['speaker','steamId','demoId','map']}, q:{type:'string', minLength:2, maxLength:100},
    }}},
  }, async (req) => {
    const {kind, q} = req.query as {kind: SuggestionKind; q: string};
    const prefix = q.trim();
    if (prefix.length < 2 || (kind === 'steamId' && !/^[0-9]{2,17}$/.test(prefix))) return {suggestions: []};
    const b = await bound();
    if (!catalog.suggest) return {suggestions: []};
    const suggestions = await catalog.suggest(b.snapshot, kind, prefix);
    if (b.epoch !== await catalog.policy()) throw new HttpError(409, 'Archive policy changed; retry');
    if (!(await catalog.snapshot(b.snapshot))) throw new HttpError(410, 'Search expired; retry');
    return {suggestions};
  });
  const mediaSchema = {
    params: {
      type: 'object',
      required: ['id'],
      properties: { id: { type: 'string', pattern: '^[A-Za-z0-9_-]{1,200}$' } },
    },
    querystring: {
      type: 'object',
      additionalProperties: false,
      required: ['token'],
      properties: {
        token: { type: 'string', minLength: 1, maxLength: 4096 },
        download: { type: 'boolean' },
      },
    },
  };
  async function serveAudio(req: FastifyRequest, reply: FastifyReply, id: string, row: Clip, download?: boolean) {
    const ref = mediaRef(row);
    const size = ref.audio_bytes;
    requireAllowed(media, ref);
    let range;
    try {
      range = byteRange(req.headers.range, size);
    } catch (err) {
      reply.header('Content-Range', `bytes */${size}`);
      throw err;
    }
    const cancellation = new AbortController();
    const gone = () => { if (!reply.raw.writableFinished) cancellation.abort(); };
    reply.raw.once('close', gone);
    let body: Readable | undefined;
    try {
      if (req.method === 'HEAD') await media.store.head(ref, cancellation.signal);
      else body = pooledReadable(await media.store.read(ref, range, media.play, cancellation.signal));
    } catch (err) {
      // The client left during the read: nothing to send and nothing failed (E14 in S3).
      if (cancellation.signal.aborted) return reply.hijack();
      throw err;
    } finally {
      reply.raw.off('close', gone);
    }
    reply
      .type('audio/wav')
      .header('Accept-Ranges', 'bytes')
      .header('Content-Length', range ? range.end - range.start + 1 : size);
    if (download) reply.header('Content-Disposition', `attachment; filename="${id}.wav"`);
    if (range)
      reply.code(206).header('Content-Range', `bytes ${range.start}-${range.end}/${size}`);
    if (!body) return reply.send();
    const held = body;
    // Release the buffer however the response ends, even if a hook replaces the payload.
    const deadline = setTimeout(() => { held.destroy(); reply.raw.destroy(); }, media.sendDeadlineMs ?? SEND_DEADLINE_MS);
    deadline.unref();
    const finish = () => { clearTimeout(deadline); held.destroy(); };
    reply.raw.once('close', finish);
    held.once('close', () => clearTimeout(deadline));
    if (reply.raw.destroyed) finish();
    return reply.send(held);
  }
  app.route({
    method: ['GET', 'HEAD'],
    url: '/api/clips/:id/audio',
    schema: mediaSchema,
    handler: async (req, reply) => {
      const { id } = req.params as { id: string };
      const q = req.query as { token: string; download?: boolean };
      const b = await bound(q.token);
      const row = (await catalog.search(b.snapshot, b.filters, '', 1, [id]))[0];
      if (!row) throw new HttpError(404, 'Clip unavailable');
      return serveAudio(req, reply, id, row, q.download);
    },
  });
  app.route({
    method: ['GET', 'HEAD'],
    url: '/api/cart/clips/:id/audio',
    schema: {
      params: mediaSchema.params,
      querystring: { type: 'object', additionalProperties: false, required: ['snapshot'], properties: {
        snapshot: { type: 'string', pattern: '^[1-9][0-9]{0,18}$' },
      } },
    },
    handler: async (req, reply) => {
      const { id } = req.params as { id: string };
      const { snapshot } = req.query as { snapshot: string };
      if (BigInt(snapshot) > 9223372036854775807n) throw new HttpError(400, 'Invalid snapshot reference');
      const epoch = await catalog.policy();
      if (!(await catalog.snapshot(snapshot))) throw new HttpError(410, 'Selection expired');
      const row = (await catalog.search(snapshot, {}, '', 1, [id]))[0];
      if (epoch !== await catalog.policy()) throw new HttpError(409, 'Archive policy changed; try again');
      if (!(await catalog.snapshot(snapshot))) throw new HttpError(410, 'Selection expired');
      if (!row) throw new HttpError(404, 'Clip unavailable');
      return serveAudio(req, reply, id, row);
    },
  });
  const exportHandler = async (req: FastifyRequest, reply: FastifyReply) => {
    const body = req.body as {
      token?: string;
      mode?: string;
      ids?: string[];
      items?: { snapshot: string; clip_id: string }[];
    };
    const cart = Array.isArray(body.items);
    if (cart && body.items!.some((item) => BigInt(item.snapshot) > 9223372036854775807n))
      throw new HttpError(400, 'Invalid snapshot reference');
    if (!cart && (!body.token?.trim() || new Set(body.ids).size !== body.ids?.length))
      throw new HttpError(400, 'A signed search token and distinct selected IDs are required');
    if (
      cart
        ? !body.items!.length || body.items!.length > 100
        : body.mode !== 'selected' ||
          !Array.isArray(body.ids) ||
          !body.ids.length ||
          body.ids.length > 100
    )
      throw new HttpError(400, 'Select between 1 and 100 clips');
    if (!limitsDisabled && (exports >= 2 || (clients.get(req.ip) ?? 0) >= 1)) {
      reply.header('Retry-After', '10');
      throw new HttpError(429, 'Exports busy; retry shortly');
    }
    // Reserve before any awaited catalog work; resolution is part of the budget.
    exports++;
    clients.set(req.ip, (clients.get(req.ip) ?? 0) + 1);
    let released = false;
    const release = () => {
      if (!released) {
        released = true;
        exports--;
        clients.delete(req.ip);
      }
    };
    let handedOff = false;
    let zip: ZipArchive | undefined;
    let output: PassThrough | undefined;
    // `pending` is member 1's verified buffer until its entry is appended; `active` is the entry body.
    let pending: PooledBuffer | undefined;
    let active: Readable | undefined;
    let cancelled = false;
    const cancellation = new AbortController();
    const abort = () => {
      cancelled = true;
      cancellation.abort();
      pending?.release();
      active?.destroy();
      zip?.abort();
      output?.destroy();
    };
    const closed = () => {
      if (!reply.raw.writableFinished) abort();
    };
    // Watch for the client leaving from the moment the slot is held, so one gone
    // during catalog resolution never reaches the store (DESIGN 3.1 E14, S0/S1).
    reply.raw.on('close', closed);
    try {
      // Concurrency refusals do not spend the caller's request budget. Reserve
      // synchronously before the limiter or any catalog await.
      const rate = limitsDisabled
        ? { isAllowed: true, isExceeded: false, max: 0, remaining: 0, ttl: 0 }
        : await exportRate(req);
      if (!rate.isAllowed) {
        reply.header('X-RateLimit-Limit', rate.max);
        reply.header('X-RateLimit-Remaining', Math.max(0, rate.remaining));
        reply.header('X-RateLimit-Reset', Math.max(1, Math.ceil(rate.ttl / 1000)));
      }
      if (!rate.isAllowed && rate.isExceeded) {
        reply.header('Retry-After', String(Math.max(1, Math.ceil(rate.ttl / 1000))));
        throw new HttpError(429, 'Export rate limit; retry shortly');
      }
      const b = cart ? await bound() : await bound(body.token);
      const picks = cart
        ? [...new Map(body.items!.map((i) => [i.snapshot + ':' + i.clip_id, i])).values()]
        : [...new Set(body.ids!)].map((clip_id) => ({
            snapshot: b.snapshot,
            clip_id,
          }));
      const snapshots = [...new Set(picks.map((i) => i.snapshot))];
      const preparationDeadline = Date.now() + 30000;
      const checkPreparation = () => {
        if (Date.now() >= preparationDeadline)
          throw new HttpError(408, 'Pack preparation timed out; try fewer recordings');
      };
      let expires = Date.parse(b.expires);
      for (const snapshot of snapshots) {
        checkPreparation();
        const retained = await catalog.snapshot(snapshot);
        if (!retained)
          throw new HttpError(
            410,
            'Cart contains an expired recording; remove it and select again',
          );
        expires = Math.min(expires, Date.parse(retained.expires_at));
      }
      const authorizePolicy = async () => {
        if (b.epoch !== (await catalog.policy()))
          throw new HttpError(409, 'Archive policy changed; try again');
        if (expires <= Date.now()) throw new HttpError(410, 'Selection expired');
      };
      const authorize = async (selectedSnapshot?: string) => {
        await authorizePolicy();
        // The committed content revision includes every retained snapshot and
        // clip-selection input; wall-clock expiry is still checked above.
        if (catalog.reusableExportSelection) return;
        for (const snapshot of selectedSnapshot ? [selectedSnapshot] : snapshots) {
          if (!handedOff) checkPreparation();
          if (!(await catalog.snapshot(snapshot))) throw new HttpError(410, 'Selection expired');
        }
      };
      const selectedRows = new Map<string, Map<string, Clip>>();
      for (const snapshot of snapshots) {
        checkPreparation();
        const ids = picks.filter((pick) => pick.snapshot === snapshot).map((pick) => pick.clip_id);
        const rows = await catalog.search(snapshot, cart ? {} : b.filters, '', ids.length, ids);
        selectedRows.set(snapshot, new Map(rows.map((row) => [row.clip_id, row])));
      }
      const plan = picks.map((pick) => {
        const row = selectedRows.get(pick.snapshot)?.get(pick.clip_id);
        if (!row)
          throw new HttpError(
            409,
            'Cart contains unavailable recordings; remove them and select again',
          );
        return { ...pick, row };
      });
      const summary = {
        count: plan.length,
        bytes: plan.reduce((sum, p) => sum + Number(p.row.audio_bytes), 0),
      };
      if (
        !Number.isSafeInteger(summary.bytes) ||
        summary.bytes < 0 ||
        summary.bytes > 128 * 1024 * 1024
      )
        throw new HttpError(413, 'Selected audio exceeds 128 MiB');
      await authorize();
      checkPreparation();
      if (expires - Date.now() < 60000)
        throw new HttpError(410, 'Selection expires soon; select it again');
      const plannedRefs = plan.map((pick) => mediaRef(pick.row));
      for (const ref of plannedRefs) requireAllowed(media, ref);
      // The client left during catalog resolution: no store read, nothing to send.
      if (cancelled || reply.raw.destroyed) {
        reply.raw.off('close', closed);
        release();
        return reply.hijack();
      }
      // Member 1 is read before any ZIP header, so an unreachable store is a clean 503.
      const readStarted = performance.now();
      try {
        pending = await media.store.read(plannedRefs[0], undefined, media.bulk, cancellation.signal);
      } catch (error) {
        reply.raw.off('close', closed);
        // The client left during the pre-read: nothing to send and nothing failed.
        if (cancelled) {
          release();
          return reply.hijack();
        }
        throw error;
      }
      if (cancelled) {
        reply.raw.off('close', closed);
        pending.release();
        release();
        return reply.hijack();
      }
      const firstReadMs = performance.now() - readStarted;
      zip = new ZipArchive({
        forceZip64: true,
        store: true,
        statConcurrency: 1,
      });
      output = new PassThrough();
      const archive = zip;
      const stream = output;
      const deadline = setTimeout(abort, Math.min(120000, expires - Date.now()));
      deadline.unref();
      stream.on('close', () => {
        clearTimeout(deadline);
        release();
        cancellation.abort();
        pending?.release();
        active?.destroy();
        archive.abort();
      });
      archive.on('error', (e) => stream.destroy(e));
      archive.pipe(stream);
      // The browser verifies this exact pre-stream binding after receiving and checking the ZIP.
      if (cart) reply.header('X-Cart-Witness', token.sign(b));
      handedOff = true;
      reply
        .type('application/zip')
        .header('Content-Disposition', 'attachment; filename="tf2-voice.zip"')
        .send(stream);
      let elapsed: ReturnType<typeof cartStreamTiming> | undefined;
      void startSpan({ name: 'cart.zip.stream', op: 'archive.export' }, async (span) => {
        elapsed = span.isRecording() ? cartStreamTiming(undefined, true) : undefined;
        let delivered = 0;
        for (const [index, pick] of plan.entries()) {
          if (cancelled) return;
          let row: Clip | undefined;
          const filters = cart ? {} : b.filters;
          if (catalog.reusableExportSelection) {
            await authorizePolicy();
            row = pick.row;
          } else if (catalog.retainedClip) {
            await authorizePolicy();
            if (cancelled) return;
            row = await catalog.retainedClip(pick.snapshot, filters, pick.clip_id);
          } else {
            await authorize(pick.snapshot);
            if (cancelled) return;
            [row] = await catalog.search(pick.snapshot, filters, '', 1, [pick.clip_id]);
          }
          if (!row || !sameMedia(mediaRef(row), plannedRefs[index]))
            throw new Error('Clip withdrawn or changed');
          if (cancelled) return;
          elapsed?.finishPhase('cart.zip.authorization_ms');
          let held: PooledBuffer;
          if (index === 0) {
            // Use the pre-read only after member 1 was re-authorized and still names the same object.
            held = pending!;
            pending = undefined;
            if (elapsed) elapsed.totals['cart.zip.media_read_ms'] = firstReadMs;
          } else {
            held = await media.store.read(plannedRefs[index], undefined, media.bulk, cancellation.signal);
            elapsed?.finishPhase('cart.zip.media_read_ms');
          }
          // The buffer's length and sha256 were verified before any byte of this entry is written.
          active = pooledReadable(held);
          if (cancelled) {
            active.destroy();
            return;
          }
          active.on('error', (e) => stream.destroy(e));
          const done = once(archive, 'entry', { signal: cancellation.signal });
          archive.append(active, {
            name: `clips/${pick.snapshot}/${row.clip_id}.wav`,
          });
          await done;
          elapsed?.finishPhase('cart.zip.wav_entry_ms');
          active = undefined;
          await authorize(pick.snapshot);
          elapsed?.finishPhase('cart.zip.authorization_ms');
          const { audio_path, ...metadata } = row;
          const doneMeta = once(archive, 'entry', { signal: cancellation.signal });
          archive.append(
            JSON.stringify({
              ...metadata,
              snapshot: pick.snapshot,
              entry: `clips/${pick.snapshot}/${row.clip_id}.wav`,
            }) + '\n',
            { name: `metadata/${pick.snapshot}/${row.clip_id}.json` },
          );
          await doneMeta;
          elapsed?.finishPhase('cart.zip.metadata_entry_ms');
          delivered++;
        }
        if (!cancelled) {
          await authorize();
          if (delivered !== summary.count) throw new Error('Catalog changed during export');
          elapsed?.finishPhase('cart.zip.authorization_ms');
          archive.append(JSON.stringify({ ...summary, items: picks }), {
            name: 'manifest.json',
          });
          await archive.finalize();
          if (elapsed) {
            elapsed.finishPhase('cart.zip.finalize_ms');
            elapsed.finishDiagnostics();
            span.setAttributes(elapsed.totals);
          }
        }
      }).catch((e) => {
        logMediaError(e);
        pending?.release();
        active?.destroy();
        archive.abort();
        stream.destroy(e);
      }).finally(() => elapsed?.finishDiagnostics());
      return reply;
    } catch (error) {
      if (!handedOff) {
        reply.raw.off('close', closed);
        release();
      }
      throw error;
    }
  };
  app.post(
    '/api/cart/export',
    {
      bodyLimit: 32 * 1024,
      schema: {
        body: {
          type: 'object',
          additionalProperties: false,
          required: ['items'],
          properties: {
            items: {
              type: 'array',
              uniqueItems: true,
              minItems: 1,
              maxItems: 100,
              items: {
                type: 'object',
                additionalProperties: false,
                required: ['snapshot', 'clip_id'],
                properties: {
                  snapshot: { type: 'string', pattern: '^[1-9][0-9]{0,18}$' },
                  clip_id: {
                    type: 'string',
                    pattern: '^[A-Za-z0-9_-]{1,200}$',
                  },
                },
              },
            },
          },
        },
      },
    },
    exportHandler,
  );
  app.post(
    '/api/export',
    {
      bodyLimit: 32 * 1024,
      schema: {
        body: {
          type: 'object',
          additionalProperties: false,
          required: ['token', 'mode', 'ids'],
          properties: {
            token: { type: 'string', minLength: 1, maxLength: 4096 },
            mode: { enum: ['selected'] },
            ids: {
              type: 'array',
              uniqueItems: true,
              minItems: 1,
              maxItems: 100,
              items: { type: 'string', pattern: '^[A-Za-z0-9_-]{1,200}$' },
            },
          },
        },
      },
    },
    exportHandler,
  );

  app.post(
    '/api/export-form',
    {
      bodyLimit: 32 * 1024,
      schema: {
        body: {
          type: 'object',
          additionalProperties: false,
          required: ['token', 'mode', 'ids'],
          properties: {
            token: { type: 'string', minLength: 1, maxLength: 4096 },
            mode: { enum: ['selected'] },
            ids: {
              type: 'string',
              maxLength: 20099,
              pattern: '^[A-Za-z0-9_,-]*$',
            },
          },
        },
      },
    },
    async (req, reply) => {
      const b = req.body as { token: string; mode: string; ids: string };
      const ids = b.ids ? b.ids.split(',') : [];
      if (!ids.length || ids.length > 100 || ids.some((id) => !/^[A-Za-z0-9_-]{1,200}$/.test(id)))
        throw new HttpError(400, 'Invalid selection');
      req.body = { ...b, ids };
      return exportHandler(req, reply);
    },
  );
  return app;
}
