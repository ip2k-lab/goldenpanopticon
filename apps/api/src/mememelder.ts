import { benchmarkLimitersDisabled } from './benchmark-limiters.js';
import { startSpan } from '@sentry/node';
import { registerRecordedTakes, type WordPick } from './mememelder-occurrences.js';
import { remixDisposition, remixFilename } from './remix-filename.js';
import { createHash } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { HttpError, NoCatalogError } from './catalog.js';
import type { RemixCatalog, RemixWord } from './remix-catalog.js';
import { tokenizeRemix, normalizeRemixWord, type RemixToken } from './remix-tokenize.js';
import { renderRemix, fingerprintNativeSlices } from './remix-media.js';
import { RequestMediaCache } from './media-cache.js';
import type { Media } from './media-store.js';
import { SelectionTickets, rerollWords } from './mememelder-reroll.js';
export { tokenizeRemix, normalizeRemixWord } from './remix-tokenize.js';
export type RemixInput = {
  steamid: string;
  snapshot?: string;
  text: string;
  selection?: boolean;
  reroll?: string;
  picks?: WordPick[];
};
function eligible(w: RemixWord) {
  return (
    w.alignment_status === 'aligned' &&
    [w.start_sample, w.end_sample, w.sample_rate, w.frame_count, w.word_index].every(
      Number.isSafeInteger,
    ) &&
    w.sample_rate >= 8000 &&
    w.sample_rate <= 192000 &&
    w.start_sample >= 0 &&
    w.end_sample > w.start_sample &&
    w.end_sample <= w.frame_count &&
    w.end_sample - w.start_sample <= w.sample_rate * 15
  );
}
function quality(w: RemixWord) {
  return (
    (Number.isFinite(w.alignment_confidence) ? w.alignment_confidence! : -1e6) +
    (w.quality === 'clean' ? 1 : 0)
  );
}
/** Longest original runs first, then alignment confidence, then stable catalog IDs. */
export function planRemix(tokens: RemixToken[], rows: RemixWord[], pinned = new Map<number, RemixWord>()) {
  const vocabulary = new Map<string, RemixWord[]>();
  for (const w of rows) {
    if (!eligible(w)) continue;
    const normalized = normalizeRemixWord(w.text);
    if (normalized) {
      const list = vocabulary.get(normalized) ?? [];
      list.push(w);
      vocabulary.set(normalized, list);
    }
  }
  const indexed = new Map(
    rows.filter(eligible).map((w) => [`${w.clip_id}:${w.word_index}`, w]),
  );
  const chosen: RemixWord[] = [];
  for (let i = 0; i < tokens.length; ) {
    const exact = pinned.get(i);
    if (exact) {
      chosen.push(exact);
      i++;
      continue;
    }
    const choices = (vocabulary.get(tokens[i].normalized) ?? []).map((first) => {
      const run = [first];
      for (let j = i + 1; j < tokens.length; j++) {
        const previous = run.at(-1)!,
          next = indexed.get(`${first.clip_id}:${first.word_index + j - i}`);
        if (
          pinned.has(j) || !next ||
          normalizeRemixWord(next.text) !== tokens[j].normalized ||
          next.start_sample < previous.start_sample ||
          next.end_sample < previous.end_sample ||
          next.start_sample > previous.end_sample + previous.sample_rate / 4 ||
          next.sample_rate !== previous.sample_rate
        )
          break;
        run.push(next);
      }
      return run;
    });
    choices.sort(
      (a, b) =>
        b.length - a.length ||
        quality(b[0]) - quality(a[0]) ||
        a[0].clip_id.localeCompare(b[0].clip_id, 'en') ||
        a[0].word_index - b[0].word_index,
    );
    const best = choices[0];
    if (best) {
      chosen.push(...best);
      i += best.length;
    } else i++;
  }
  const checked = tokens.map((token, i) => ({
    ...token,
    available: pinned.has(i) || vocabulary.has(token.normalized),
  }));
  return {
    tokens: checked,
    missing: [...new Set(checked.filter((t) => !t.available).map((t) => t.normalized))],
    words: chosen,
  };
}
const snapshotSchema = { type: 'string', pattern: '^[1-9][0-9]{0,17}$' };
const bodySchema = {
  type: 'object',
  additionalProperties: false,
  required: ['steamid', 'text'],
  properties: {
    steamid: { type: 'string', pattern: '^[0-9]{17}$' },
    snapshot: snapshotSchema,
    text: { type: 'string', maxLength: 1000 },
    selection: { type: 'boolean' },
    picks: { type: 'array', maxItems: 100, items: {
      type: 'object', additionalProperties: false, required: ['position','occurrence_id'],
      properties: { position: { type: 'integer', minimum: 0, maximum: 99 },
        occurrence_id: { type: 'string', minLength: 1, maxLength: 4096 } },
    } },
    reroll: { type: 'string', minLength: 1, maxLength: 8192 },
  },
};
export function registerMememelderRoutes(
  app: FastifyInstance,
  catalog: RemixCatalog,
  media: Media,
  occurrenceSecret?: string,
) {
  const limitsDisabled = benchmarkLimitersDisabled();
  const resolvePicks = registerRecordedTakes(app, catalog, occurrenceSecret);
  // One bounded receipt per word can exceed the default 64 KiB search limit.
  const phraseRoute = { schema: { body: bodySchema }, bodyLimit: 448 * 1024 };
  async function unchanged(epoch: string) {
    if ((await catalog.policyEpoch()) !== epoch)
      throw new HttpError(409, 'Archive policy changed; check the phrase again');
  }
  const tickets = new SelectionTickets();
  let active = 0;
  const clients = new Set<string>();
  async function snapshot(id?: string) {
    const found = await catalog.snapshot(id);
    if (!found)
      throw id ? new HttpError(410, 'Snapshot expired; check the phrase again') : new NoCatalogError();
    return found.snapshot_id;
  }
  async function check(body: RemixInput, epoch: string) {
    const s = await snapshot(body.snapshot),
      tokens = tokenizeRemix(body.text);
    if (tokens.length > 100) throw new HttpError(413, 'Use at most 100 words');
    const pinned = await resolvePicks(body.picks ?? [], s, body.steamid, epoch, tokens);
    const candidates = await catalog.words(
      s,
      body.steamid,
      [...new Set(tokens.filter((_, i) => !pinned.has(i)).map((t) => t.normalized))],
      false,
    );
    const plan = planRemix(tokens, candidates, pinned);

    return {
      ...plan,
      candidates, pinned,
      snapshot: s,
      steamid: body.steamid,
      text: body.text,
      can_generate: tokens.length > 0 && plan.missing.length === 0,
    };
  }
  app.get('/api/players', {
    schema: { querystring: { type: 'object', additionalProperties: false, properties: {
      q: { type: 'string', maxLength: 100, default: '' }, snapshot: snapshotSchema,
      page: { type: 'integer', minimum: 0, maximum: 10000, default: 0 },
    } } },
  }, async (req, reply) => {
    reply.header('Cache-Control', 'no-store');
    const query = req.query as { q: string; snapshot?: string; page: number };
    const epoch = await catalog.policyEpoch();
    const retained = await catalog.snapshot(query.snapshot);
    if (!retained && query.snapshot) throw new HttpError(410, 'Player list expired');
    if (!retained) return { players: [], snapshot: null, next: false };
    const rows = await catalog.speakers(retained.snapshot_id, query.q.trim(), 101, 'directory', query.page * 100);
    await unchanged(epoch);
    return { players: rows.slice(0, 100), snapshot: retained.snapshot_id, next: rows.length > 100 };
  });
  {
    const prefix = '/api/mememelder';
    app.get(
      prefix + '/speakers',
      {
        schema: {
          querystring: {
            type: 'object',
            additionalProperties: false,
            properties: {
              snapshot: snapshotSchema,
              q: { type: 'string', maxLength: 100, default: '' },
              limit: { type: 'integer', minimum: 1, maximum: 50, default: 25 },
              purpose: { enum: ['remix', 'cloud'], default: 'remix' },
            },
          },
        },
      },
      async (req) => {
        const q = req.query as { snapshot?: string; q: string; limit: number; purpose: 'remix' | 'cloud' },
          s = await snapshot(q.snapshot);
        return {
          snapshot: s,
          speakers: await catalog.speakers(s, q.q, q.limit, q.purpose),
        };
      },
    );
    app.post(prefix + '/check', phraseRoute, async (req) => {
      const epoch = await catalog.policyEpoch();
      const { words, candidates, pinned, ...response } = await check(req.body as RemixInput, epoch);
      await unchanged(epoch);
      return response;
    });
    app.post(prefix, phraseRoute, async (req, reply) => {
      if (!limitsDisabled && (active >= 2 || clients.has(req.ip))) {
        reply.header('Retry-After', '5');
        throw new HttpError(429, 'Remixes busy; retry shortly');
      }
      active++;
      clients.add(req.ip);
      const cancellation = new AbortController();
      const abort = () => {
        if (!reply.raw.writableFinished) cancellation.abort();
      };
      reply.raw.on('close', abort);
      const deadline = setTimeout(() => cancellation.abort(), 15000);
      deadline.unref();
      // Verified sources for this request only: pinned words, probes and the render share it.
      const sources = new RequestMediaCache(media);
      try {
        const epoch = await catalog.policyEpoch();
        const body = req.body as RemixInput;
        const checked = await check(body, epoch),
          { words: originalWords, candidates, pinned, ...response } = checked;
        let words = originalWords;
        let fingerprints: string[] | undefined;
        const budget = { sourceBytes: 0, pcmBytes: 0 };
        const selectionContext = { ...checked, picks: body.picks };
        const previous = body.reroll
          ? tickets.read(body.reroll, selectionContext, checked.tokens.length)
          : undefined;
        if (!checked.can_generate)
          return reply.code(422).send({
            ...response,
            error: checked.tokens.length
              ? 'Some words have no aligned recording'
              : 'Enter at least one word',
          });
        await unchanged(epoch);
        if (previous) {
          // Draw randomized candidates per word across the complete visible catalog.
          // Inspect in small batches until there are enough distinct audible takes;
          // only declare exhaustion after every candidate was actually inspected.
          const pinnedEntries = [...pinned.entries()];
          const pinnedHashes = await fingerprintNativeSlices(
            sources, pinnedEntries.map(([, row]) => row), cancellation.signal, budget,
          );
          const pinnedByPosition = new Map(pinnedEntries.map(([index, row], j) =>
            [index, [pinnedHashes[j], row] as [string, RemixWord]]));
          const eligibleRows: RemixWord[] = [];
          const hashes: string[] = [];
          let probed = pinnedEntries.length;
          const groups = new Map<string, number[]>();
          checked.tokens.forEach((token, i) => {
            const positions = groups.get(token.normalized) ?? [];
            positions.push(i);
            groups.set(token.normalized, positions);
          });
          const flexibleTokens = [...groups].filter(([, positions]) => positions.some((i) => !pinned.has(i))).map(([token]) => token);
          const draws = await catalog.words(checked.snapshot, checked.steamid, flexibleTokens, true);
          const truncated = draws.length > 6400;
          const boundedDraws = draws.slice(0, 6400);
          for (const [token, positions] of groups) {
            const flexible = positions.filter((i) => !pinned.has(i));
            if (!flexible.length) continue;
            const groupDraws = boundedDraws.filter((row) => normalizeRemixWord(row.text) === token);
            const count = groupDraws[0]?.discovery_count;
            const groupTruncated = truncated && (count === undefined || !Number.isSafeInteger(count) || count > groupDraws.length);
            const available = groupDraws.filter(eligible);
            const found = new Set(positions.flatMap((i) => pinnedByPosition.has(i) ? [pinnedByPosition.get(i)![0]] : []));
            // One more take permits a changed reroll for a single position.
            const target = found.size + flexible.length + 1;
            for (let offset = 0; offset < available.length && found.size < target;) {
              // Keep up to 8 upcoming candidates in flight. Batches, their order and
              // their charging are unchanged; prefetch only warms the request cache.
              sources.prefetch(available.slice(offset, offset + sources.window));
              const batch = available.slice(offset, offset + Math.min(8, target - found.size));
              offset += batch.length;
              probed += batch.length;
              if (probed > 6400) throw new HttpError(413, 'Reroll discovery budget exceeded');
              const batchHashes = await fingerprintNativeSlices(sources, batch, cancellation.signal, budget);
              eligibleRows.push(...batch);
              hashes.push(...batchHashes);
              for (const hash of batchHashes) found.add(hash);
            }
            sources.cancelPrefetch();
            if (found.size < target && groupTruncated)
              throw new HttpError(413, 'Reroll discovery budget exceeded');
          }
          const alternative = rerollWords(
            checked.tokens,
            eligibleRows,
            hashes,
            previous?.fingerprints,
            undefined,
            pinnedByPosition,
          );
          if (!alternative) {
            await unchanged(epoch);
            await snapshot(checked.snapshot);
            cancellation.signal.throwIfAborted();
            return reply.code(204).send();
          }
          words = alternative.words;
          if (body.selection || previous) fingerprints = alternative.fingerprints;
        } else if (body.selection) {
          fingerprints = await fingerprintNativeSlices(
            sources,
            words,
            cancellation.signal,
            budget,
          );
        }
        const ids = [...new Set(words.map((w) => w.clip_id))];
        const wav = await startSpan({ name: 'remix.render', op: 'archive.remix' }, () => renderRemix(sources, words, cancellation.signal, budget, new Set(pinned.keys())));
        await unchanged(epoch);
        await snapshot(checked.snapshot);
        const allowed = new Set(
          await catalog.current(checked.snapshot, checked.steamid, ids),
        );
        if (ids.some((id) => !allowed.has(id)))
          throw new HttpError(409, 'A source was withdrawn; check the phrase again');
        const handle = await catalog.speakerHandle(checked.snapshot, checked.steamid);
        const filename = remixFilename(handle || checked.steamid, checked.text);
        await unchanged(epoch);
        cancellation.signal.throwIfAborted();
        const audio = createHash('sha256').update(wav).digest('base64url');
        if (previous?.audio === audio) return reply.code(204).send();
        if (fingerprints)
          reply.header(
            'X-Mememelder-Selection',
            tickets.issue(selectionContext, fingerprints, audio),
          );
        return reply
          .type('audio/wav')
          .header(
            'Content-Disposition',
            remixDisposition(filename),
          )
          .header('Content-Length', wav.length)
          .header('X-Mememelder-Snapshot', checked.snapshot)
          .send(wav);
      } finally {
        sources.close();
        clearTimeout(deadline);
        reply.raw.off('close', abort);
        active--;
        clients.delete(req.ip);
      }
    });
  }
}
