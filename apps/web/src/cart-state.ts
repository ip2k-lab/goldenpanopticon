import { ref } from 'vue';
export type CartSpeaker = { steam_id: string | null; speaker_name: string };
export type CartClip = {
  steam_id?: string | null;
  snapshot: string;
  clip_id: string;
  speaker_name: string;
  transcript: string;
};
export type CartScope = { demoId?: string; day?: string; steamId?: string; sides?: boolean };
export type CartWord = { clip_id: string; word_index: number };
export type CartExcerpt = {
  steam_id?: string | null;
  speakers?: CartSpeaker[];
  snapshot: string;
  token?: string;
  scope?: CartScope;
  words: CartWord[];
  transcript: string;
  speaker_name: string;
};
export type CartAddResult = 'added' | 'duplicate' | 'full';
export type CartEntry = CartClip & {
  revision: string;
  speakers?: CartSpeaker[];
  kind?: 'clip' | 'excerpt';
  words?: CartWord[];
  scope?: CartScope;
};
export const CART_KEY = 'panopticon.cart.v1';
export const CART_LIMIT = 100;
export const CART_WORD_LIMIT = 1000;
const validWords = (words: unknown): words is CartWord[] =>
  Array.isArray(words) && words.length > 0 && words.length <= CART_WORD_LIMIT &&
  words.every(w => !!w && typeof w.clip_id === 'string' && /^[A-Za-z0-9_-]{1,200}$/.test(w.clip_id) &&
    Number.isSafeInteger(w.word_index) && w.word_index >= 0 && w.word_index <= 1000000);
const validScope = (s: CartScope | undefined) => s === undefined || (!!s && typeof s === 'object' &&
  Object.keys(s).every(k => ['demoId', 'day', 'steamId', 'sides'].includes(k)) &&
  (s.demoId === undefined || (typeof s.demoId === 'string' && s.demoId.length > 0 && s.demoId.length <= 200)) &&
  (s.day === undefined || (typeof s.day === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(s.day) &&
    Number.isFinite(Date.parse(s.day)) && new Date(s.day).toISOString().slice(0, 10) === s.day)) &&
  (s.steamId === undefined || (typeof s.steamId === 'string' && /^\d{17}$/.test(s.steamId))) &&
  (s.sides === undefined || (typeof s.sides === 'boolean' && (!s.sides || !!s.steamId))));
const valid = (v: unknown): v is CartEntry => {
  const x = v as CartEntry;
  return (
    !!x &&
    typeof x === 'object' &&
    typeof x.snapshot === 'string' &&
    typeof x.clip_id === 'string' &&
    /^[1-9][0-9]{0,18}$/.test(x.snapshot) &&
    BigInt(x.snapshot) <= 9223372036854775807n &&
    /^[A-Za-z0-9_-]{1,200}$/.test(x.clip_id) &&
    typeof x.speaker_name === 'string' &&
    x.speaker_name.length <= 200 &&
    typeof x.transcript === 'string' &&
    x.transcript.length <= (x.kind === 'excerpt' ? 512 * 1024 : 1000) &&
    typeof x.revision === 'string' &&
    x.revision.length <= 100 &&
    (x.kind === undefined || x.kind === 'clip' ||
      (x.kind === 'excerpt' && validWords(x.words) && validScope(x.scope)))
  );
};
export const cartKey = (x: CartClip) => x.snapshot + ':' + x.clip_id;
function speakerMetadata(item: { steam_id?: string | null; speakers?: CartSpeaker[] }) {
  const metadata: { steam_id?: string; speakers?: CartSpeaker[] } = {};
  const steamId = (id: unknown) => typeof id === 'string' && /^\d{17}$/.test(id) &&
    id >= '76561197960265729' && id <= '76561202255233023' ? id : null;
  const id = steamId(item.steam_id);
  if (id) metadata.steam_id = id;
  if (Array.isArray(item.speakers) && item.speakers.length <= CART_WORD_LIMIT) {
    metadata.speakers = item.speakers.filter(s => s && typeof s.speaker_name === 'string')
      .map(s => ({ steam_id: steamId(s.steam_id), speaker_name: s.speaker_name.slice(0, 200) }));
  }
  return metadata;
}
const revision = () => Array.from(crypto.getRandomValues(new Uint32Array(4)), x => x.toString(16)).join('-');
const preview = (text: string, limit: number) => text.length > limit ? text.slice(0, limit - 1) + '…' : text;
export function readCart(raw: string | null): CartEntry[] {
  try {
    if (raw && raw.length > 1024 * 1024) return [];
    const parsed = JSON.parse(raw ?? '[]');
    if (!Array.isArray(parsed)) return [];
    const entries = new Map<string, CartEntry>();
    let words = 0;
    for (const x of parsed) {
      if (!valid(x) || entries.has(cartKey(x))) continue;
      const count = x.kind === 'excerpt' ? x.words!.length : 0;
      if (words + count > CART_WORD_LIMIT) continue;
      words += count;
      // Persist references and bounded labels only, never tokens, audio or unknown fields.
      const clean: CartEntry = { ...speakerMetadata(x), snapshot: x.snapshot, clip_id: x.clip_id,
        speaker_name: x.speaker_name, transcript: x.transcript, revision: x.revision };
      if (x.kind === 'excerpt') {
        clean.kind = 'excerpt'; clean.words = x.words!.map(w => ({ clip_id: w.clip_id, word_index: w.word_index }));
        if (x.scope) clean.scope = { ...x.scope };
      }
      entries.set(cartKey(clean), clean);
      if (entries.size === CART_LIMIT) break;
    }
    return [...entries.values()];
  } catch {
    return [];
  }
}
function load() {
  try {
    return readCart(localStorage.getItem(CART_KEY));
  } catch {
    return [];
  }
}
export const cart = ref<CartEntry[]>(typeof localStorage === 'undefined' ? [] : load());
export const cartNotice = ref('');
let persistence = true;
function save(items: CartEntry[]) {
  cart.value = items;
  try {
    localStorage.setItem(CART_KEY, JSON.stringify(items));
    cartNotice.value = '';
  } catch {
    persistence = false;
    cartNotice.value = 'Browser storage is unavailable. Keep this page open to retain your Cart.';
  }
}
// Web Locks serialize read/modify/write between same-origin Chrome tabs. Re-read
// storage inside the lock so a stale tab cannot resurrect a cleared selection.
async function mutate(change: (items: CartEntry[]) => CartEntry[]) {
  const run = () => {
    let current = cart.value;
    try {
      if (persistence) current = readCart(localStorage.getItem(CART_KEY));
    } catch {
      persistence = false;
    }
    const next = change(current);
    if (next !== current) save(next);
    else cart.value = current;
  };
  if (typeof navigator !== 'undefined' && navigator.locks)
    await navigator.locks.request(CART_KEY, run);
  else run();
}
export async function toggleCart(clip: CartClip) {
  let added = false;
  await mutate((items) => {
    const key = cartKey(clip);
    if (items.some((x) => cartKey(x) === key)) return items.filter((x) => cartKey(x) !== key);
    if (items.length >= CART_LIMIT) {
      cartNotice.value = 'Cart holds up to 100 recordings.';
      return items;
    }
    added = true;
    return [
      ...items,
      {
        ...speakerMetadata(clip),
        snapshot: clip.snapshot,
        clip_id: clip.clip_id,
        speaker_name: clip.speaker_name.slice(0, 200),
        transcript: preview(clip.transcript, 1000),
        revision: revision(),
      },
    ];
  });
  return added;
}
export async function addCartLine(clip: CartClip): Promise<CartAddResult> {
  return addEntry({ ...speakerMetadata(clip), snapshot: clip.snapshot, clip_id: clip.clip_id, speaker_name: preview(clip.speaker_name, 200),
    transcript: preview(clip.transcript, 1000), revision: revision() });
}
async function addEntry(entry: CartEntry): Promise<CartAddResult> {
  if (!valid(entry)) throw new Error('Invalid Cart selection');
  let result: CartAddResult = 'added';
  await mutate(items => {
    if (items.some(x => cartKey(x) === cartKey(entry))) { result = 'duplicate'; return items; }
    if (items.length >= CART_LIMIT || items.reduce((n, x) => n + (x.words?.length ?? 0), 0) +
      (entry.words?.length ?? 0) > CART_WORD_LIMIT) {
      result = 'full'; cartNotice.value = 'Cart holds up to 100 items and 1,000 selected words.'; return items;
    }
    return [...items, entry];
  });
  return result;
}
export async function addCartExcerpt(input: CartExcerpt): Promise<CartAddResult> {
  if (!validScope(input.scope)) throw new Error('Invalid excerpt scope');
  if (!validWords(input.words)) throw new Error('Invalid excerpt word references');
  const words = [...new Map(input.words.map(w => [w.clip_id + ':' + w.word_index,
    { clip_id: w.clip_id, word_index: w.word_index }])).values()]
    .sort((a, b) => a.clip_id < b.clip_id ? -1 : a.clip_id > b.clip_id ? 1 : a.word_index - b.word_index);
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(JSON.stringify(words)));
  const clip_id = 'excerpt_' + Array.from(new Uint8Array(digest), n => n.toString(16).padStart(2, '0')).join('');
  return addEntry({ ...speakerMetadata(input), snapshot: input.snapshot, clip_id, kind: 'excerpt', words,
    scope: input.scope ? { ...input.scope } : undefined, speaker_name: preview(input.speaker_name, 200),
    transcript: input.transcript, revision: revision() });
}
export async function removeCart(key: string) {
  await mutate((items) => items.filter((x) => cartKey(x) !== key));
}
export async function emptyCart() {
  await mutate(() => []);
}
export function remainingAfterDownload(current: CartEntry[], submitted: CartEntry[]) {
  const completed = new Set(submitted.map((x) => cartKey(x) + ':' + x.revision));
  return current.filter((x) => !completed.has(cartKey(x) + ':' + x.revision));
}
export async function completeCart(submitted: CartEntry[]) {
  await mutate((items) => remainingAfterDownload(items, submitted));
}
if (typeof window !== 'undefined')
  window.addEventListener('storage', (e) => {
    if (e.key === CART_KEY || e.key === null) cart.value = load();
  });
