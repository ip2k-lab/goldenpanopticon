import {
  createHash,
  createHmac,
  randomBytes,
  randomInt,
  timingSafeEqual,
} from 'node:crypto';
import { HttpError } from './catalog.js';
import type { RemixWord } from './remix-catalog.js';
import { normalizeRemixWord, type RemixToken } from './remix-tokenize.js';

const digest = (value: string) => createHash('sha256').update(value).digest('base64url');
type Context = { snapshot: string; steamid: string; text: string; picks?: { position: number; occurrence_id: string }[] };
type Previous = { fingerprints: string[]; audio: string };
const contextKey = (c: Context) =>
  digest(JSON.stringify([c.snapshot, c.steamid, c.text,
    ...(c.picks?.length ? [[...c.picks].sort((a, b) => a.position - b.position)
      .map(({ position, occurrence_id }) => [position, occurrence_id])] : []),
  ]));
/** A selection receipt, never an authorization grant. All sources are reauthorized. */
export class SelectionTickets {
  private readonly key = randomBytes(32);
  issue(context: Context, fingerprints: string[], audio: string) {
    const payload = Buffer.from(
      JSON.stringify({
        v: 1,
        c: contextKey(context),
        at: Date.now(),
        n: randomBytes(12).toString('base64url'),
        fingerprints,
        audio,
      }),
    ).toString('base64url');
    return (
      payload + '.' + createHmac('sha256', this.key).update(payload).digest('base64url')
    );
  }
  read(ticket: string, context: Context, count: number): Previous {
    const invalid = () =>
      new HttpError(409, 'This selection expired or changed. Generate a preview again.');
    if (ticket.length > 8192 || !/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]{43}$/.test(ticket))
      throw invalid();
    const [payload, signature] = ticket.split('.');
    const expected = createHmac('sha256', this.key).update(payload).digest();
    const actual = Buffer.from(signature, 'base64url');
    if (actual.length !== expected.length || !timingSafeEqual(actual, expected))
      throw invalid();
    let value;
    try {
      value = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
    } catch {
      throw invalid();
    }
    if (
      value?.v !== 1 ||
      value.c !== contextKey(context) ||
      !Number.isSafeInteger(value.at) ||
      Date.now() - value.at > 3600000 ||
      value.at > Date.now() + 60000 ||
      !Array.isArray(value.fingerprints) ||
      value.fingerprints.length !== count ||
      count > 100 ||
      !value.fingerprints.every(
        (x: unknown) => typeof x === 'string' && /^[A-Za-z0-9_-]{43}$/.test(x),
      ) ||
      typeof value.audio !== 'string' ||
      !/^[A-Za-z0-9_-]{43}$/.test(value.audio)
    )
      throw invalid();
    return { fingerprints: value.fingerprints, audio: value.audio };
  }
}
/** Balance repeated words by audible PCM identity, honoring every explicit pick. */
export function rerollWords(
  tokens: RemixToken[],
  rows: RemixWord[],
  fingerprints: string[],
  previous: string[] | undefined,
  choose: (max: number) => number = randomInt,
  pinned = new Map<number, [string, RemixWord]>(),
) {
  const vocabulary = new Map<string, Map<string, RemixWord>>();
  rows.forEach((word, i) => {
    const token = normalizeRemixWord(word.text);
    if (!token) return;
    const takes = vocabulary.get(token) ?? new Map<string, RemixWord>();
    if (!takes.has(fingerprints[i])) takes.set(fingerprints[i], word);
    vocabulary.set(token, takes);
  });
  const pools = tokens.map((token, i) => {
    const exact = pinned.get(i);
    return exact ? [exact] : [...(vocabulary.get(token.normalized) ?? [])];
  });
  if (pools.some((pool) => !pool.length))
    throw new HttpError(409, 'A recorded word is no longer available');

  // Count all pinned positions first, even when they occur later in the text.
  const counts = new Map<string, Map<string, number>>();
  const used = (token: string) => {
    let group = counts.get(token);
    if (!group) counts.set(token, group = new Map());
    return group;
  };
  for (const [i, [hash]] of pinned) {
    const group = used(tokens[i].normalized);
    group.set(hash, (group.get(hash) ?? 0) + 1);
  }
  const chosen = pools.map((pool, i) => {
    if (pinned.has(i)) return pool[0];
    const group = used(tokens[i].normalized);
    const min = Math.min(...pool.map(([hash]) => group.get(hash) ?? 0));
    const least = pool.filter(([hash]) => (group.get(hash) ?? 0) === min);
    const different = previous ? least.filter(([hash]) => hash !== previous[i]) : [];
    const choices = different.length ? different : least;
    const selected = choices[choose(choices.length)];
    group.set(selected[0], (group.get(selected[0]) ?? 0) + 1);
    return selected;
  });
  if (previous && chosen.every(([hash], i) => hash === previous[i])) {
    // Swap two flexible positions of the same word without disturbing balance.
    for (let i = 0; i < chosen.length; i++) {
      if (pinned.has(i)) continue;
      for (let j = i + 1; j < chosen.length; j++) {
        if (!pinned.has(j) && tokens[i].normalized === tokens[j].normalized &&
            chosen[i][0] !== chosen[j][0]) {
          [chosen[i], chosen[j]] = [chosen[j], chosen[i]];
          return { words: chosen.map(([, word]) => word), fingerprints: chosen.map(([hash]) => hash) };
        }
      }
    }
    // Any other replacement would reuse a more common take before an
    // available less-used take; preserve balance and report no change.
    return undefined;
  }
  return { words: chosen.map(([, word]) => word), fingerprints: chosen.map(([hash]) => hash) };
}
