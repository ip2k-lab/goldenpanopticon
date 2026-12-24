import { traceArchiveAction } from './telemetry-actions.ts';
import { BlobReader, BlobWriter, ZipReader, ZipWriter, TextWriter } from '@zip.js/zip.js';
import { CART_LIMIT, CART_WORD_LIMIT, cartKey, readCart, type CartClip, type CartEntry } from './cart-state.ts';
const MAX_ZIP = 132 * 1024 * 1024;
export class CartRateLimitError extends Error {
  retrySeconds?: number;
  constructor(retrySeconds?: number) {
    super(retrySeconds === undefined ? 'Rate limited; try again shortly' : `Rate limited; try again in ${retrySeconds} seconds`);
    this.name = 'CartRateLimitError';
    this.retrySeconds = retrySeconds;
  }
}
function rejectRateLimit(response: Response) {
  if (response.status !== 429) return;
  const header = response.headers.get('retry-after')?.trim();
  let seconds: number | undefined;
  if (header && /^\d+$/.test(header)) seconds = Number(header);
  else if (header) {
    const date = Date.parse(header);
    if (Number.isFinite(date)) seconds = Math.max(0, Math.ceil((date - Date.now()) / 1000));
  }
  if (seconds !== undefined && (!Number.isSafeInteger(seconds) || seconds > 86400)) seconds = undefined;
  throw new CartRateLimitError(seconds);
}

export async function receivePack(response: Response, signal?: AbortSignal): Promise<Blob> {
  rejectRateLimit(response);
  if (!response.ok) {
    let message = 'Pack could not be prepared';
    try {
      message = (await response.json()).error ?? message;
    } catch {}
    throw new Error(message);
  }
  if (!response.headers.get('content-type')?.startsWith('application/zip') || !response.body)
    throw new Error('Server did not return a ZIP');
  const reader = response.body.getReader();
  const chunks: Uint8Array<ArrayBuffer>[] = [];
  let size = 0;
  try {
    for (;;) {
      if (signal?.aborted) throw new Error('Cancelled');
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > MAX_ZIP) throw new Error('Pack exceeds browser download limit');
      chunks.push(value as Uint8Array<ArrayBuffer>);
    }
  } catch (e) {
    await reader.cancel();
    throw e;
  } finally {
    reader.releaseLock();
  }
  return new Blob(chunks, { type: 'application/zip' });
}
export async function validatePack(blob: Blob, submitted: CartClip[]) {
  if (blob.size > MAX_ZIP) throw new Error('Pack exceeds browser download limit');
  const zip = new ZipReader(new BlobReader(blob), {
    checkCrc32: true,
    useWebWorkers: false,
  });
  try {
    const entries = await zip.getEntries();
    const expected = new Set([
      'manifest.json',
      ...submitted.flatMap((x) => [
        `clips/${x.snapshot}/${x.clip_id}.wav`,
        `metadata/${x.snapshot}/${x.clip_id}.json`,
      ]),
    ]);
    if (entries.length !== expected.size) throw new Error('Incomplete recording pack');
    let total = 0;
    let manifest = '';
    for (const entry of entries) {
      if (
        entry.directory ||
        !expected.delete(entry.filename) ||
        entry.encrypted ||
        entry.compressionMethod !== 0 ||
        entry.uncompressedSize > 128 * 1024 * 1024
      )
        throw new Error('Unexpected recording pack entry');
      total += entry.uncompressedSize;
      if (total > MAX_ZIP) throw new Error('Pack exceeds browser download limit');
      if (entry.filename === 'manifest.json') {
        if (entry.uncompressedSize > 32768) throw new Error('Invalid manifest');
        manifest = (await entry.getData(new TextWriter(), {
          checkCrc32: true,
        })) as string;
      } else
        await entry.getData(new WritableStream({ write() {} }), {
          checkCrc32: true,
        });
    }
    const m = JSON.parse(manifest);
    if (
      m.count !== submitted.length ||
      !Array.isArray(m.items) ||
      m.items.length !== submitted.length ||
      m.items.some(
        (x: CartClip, i: number) =>
          x.snapshot !== submitted[i]?.snapshot || x.clip_id !== submitted[i]?.clip_id,
      )
    )
      throw new Error('Pack selection mismatch');
  } finally {
    await zip.close();
  }
}

// Audio is fetched anew through serving routes; only references persist.
export async function receiveExcerpt(response: Response, signal?: AbortSignal): Promise<Blob> {
  rejectRateLimit(response);
  if (!response.ok) {
    let message = 'Excerpt could not be prepared';
    try { message = (await response.json()).error ?? message; } catch {}
    throw new Error(message);
  }
  if (!response.headers.get('content-type')?.startsWith('audio/wav') || !response.body)
    throw new Error('Server did not return an excerpt WAV');
  const reader = response.body.getReader();
  const chunks: Uint8Array<ArrayBuffer>[] = [];
  let size = 0;
  try {
    for (;;) {
      signal?.throwIfAborted();
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > 44 + 120 * 24000 * 2) throw new Error('Excerpt exceeds duration limit');
      chunks.push(value as Uint8Array<ArrayBuffer>);
    }
  } catch (e) { await reader.cancel(); throw e; }
  finally { reader.releaseLock(); }
  const blob = new Blob(chunks, { type: 'audio/wav' });
  if (size < 46) throw new Error('Incomplete excerpt WAV');
  const h = new DataView(await blob.slice(0, 44).arrayBuffer());
  const tag = (n: number) => String.fromCharCode(...new Uint8Array(h.buffer, n, 4));
  if (tag(0) !== 'RIFF' || tag(8) !== 'WAVE' || tag(12) !== 'fmt ' ||
    tag(36) !== 'data' || h.getUint32(4, true) !== size - 8 || h.getUint32(16, true) !== 16 ||
    h.getUint16(20, true) !== 1 || h.getUint16(22, true) !== 1 ||
    h.getUint32(24, true) !== 24000 || h.getUint32(28, true) !== 48000 ||
    h.getUint16(32, true) !== 2 || h.getUint16(34, true) !== 16 ||
    h.getUint32(40, true) !== size - 44 || (size - 44) % 2)
    throw new Error('Incomplete excerpt WAV');
  return blob;
}
export async function fetchCartExcerpt(item: CartEntry, signal: AbortSignal, request: typeof fetch = fetch) {
  if (item.kind !== 'excerpt' || !item.words?.length) throw new Error('Invalid excerpt');
  return receiveExcerpt(await request('/api/transcript/selection', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ snapshot: item.snapshot, scope: item.scope, words: item.words }), signal,
  }), signal);
}
export function prepareCartPack(submitted: CartEntry[], signal: AbortSignal, request: typeof fetch = fetch) {
  return traceArchiveAction('cart.zip', actionRequest => prepareCartPackBytes(submitted, signal, request === fetch ? actionRequest : request));
}
async function prepareCartPackBytes(submitted: CartEntry[], signal: AbortSignal, request: typeof fetch) {
  if (!submitted.length || submitted.length > CART_LIMIT ||
    new Set(submitted.map(cartKey)).size !== submitted.length ||
    submitted.reduce((n, x) => n + (x.kind === 'excerpt' ? x.words?.length ?? 1001 : 0), 0) > CART_WORD_LIMIT ||
    readCart(JSON.stringify(submitted)).length !== submitted.length)
    throw new Error('Invalid Cart selection');
  const bounded = AbortSignal.any([signal, AbortSignal.timeout(120000)]);
  async function witness(token?: string) {
    const path = '/api/cart/witness' + (token ? '?' + new URLSearchParams({ token }) : '');
    const response = await request(path, { signal: bounded });
    rejectRateLimit(response);
    if (!response.ok) throw new Error('Archive policy changed or unavailable; retry the pack');
    const result = await response.json();
    if (typeof result.token !== 'string' || !result.token) throw new Error('Archive authorization unavailable');
    return result.token as string;
  }
  const clips = submitted.filter(x => x.kind !== 'excerpt');
  const clipsOnly = clips.length === submitted.length;
  let policy = clipsOnly ? null : await witness();
  let normal: Blob | undefined;
  if (clips.length) {
    const response = await request('/api/cart/export', {
      method: 'POST', headers: { 'content-type': 'application/json' }, signal: bounded,
      body: JSON.stringify({ items: clips.map(({ snapshot, clip_id }) => ({ snapshot, clip_id })) }),
    });
    normal = await receivePack(response, bounded);
    if (clipsOnly) policy = response.headers.get('X-Cart-Witness');
    await validatePack(normal, clips);
  }
  let blob: Blob;
  if (clipsOnly) blob = normal!;
  else {
    const zip = new ZipWriter(new BlobWriter('application/zip'), { level: 0, zip64: true, useWebWorkers: false });
    let audioBytes = 0;
    const add = async (name: string, value: Blob) => {
      bounded.throwIfAborted();
      if (name.startsWith('clips/')) audioBytes += value.size;
      if (audioBytes > 128 * 1024 * 1024) throw new Error('Pack exceeds 128 MiB audio limit');
      await zip.add(name, new BlobReader(value), { signal: bounded });
    };
    try {
      if (normal) {
        const reader = new ZipReader(new BlobReader(normal), { checkCrc32: true, useWebWorkers: false });
        try {
          for (const entry of await reader.getEntries()) if (!entry.directory && entry.filename !== 'manifest.json')
            await add(entry.filename, await entry.getData(new BlobWriter(), { checkCrc32: true, signal: bounded }) as Blob);
        } finally { await reader.close(); }
      }
      for (const item of submitted) if (item.kind === 'excerpt') {
        await add(`clips/${item.snapshot}/${item.clip_id}.wav`, await fetchCartExcerpt(item, bounded, request));
        await add(`metadata/${item.snapshot}/${item.clip_id}.json`, new Blob([JSON.stringify({
          kind: 'excerpt', snapshot: item.snapshot, words: item.words, scope: item.scope,
          speaker_name: item.speaker_name, transcript_preview: item.transcript,
        })], { type: 'application/json' }));
      }
      await add('manifest.json', new Blob([JSON.stringify({ count: submitted.length,
        bytes: audioBytes, items: submitted.map(({ snapshot, clip_id }) => ({ snapshot, clip_id })) })]));
      blob = await zip.close() as Blob;
    } catch (error) { await zip.close().catch(() => {}); throw error; }
    await validatePack(blob, submitted);
  }
  // Revalidate the same policy witness after all audio and ZIP verification.
  if (!policy) throw new Error('Archive authorization unavailable');
  await witness(policy);
  bounded.throwIfAborted();
  return blob;
}
