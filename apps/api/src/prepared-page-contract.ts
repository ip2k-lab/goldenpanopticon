/** Default-off building blocks for a prepared screenplay. No route registers them.
 * Publication identity must be injected by the trusted receiver into the
 * selected database after the dump itself has been verified and restored. */
import { createHash } from 'node:crypto';
import type { PageKey } from './screenplay-catalog.js';

export type PreparedPageBinding = {
  dumpSha256: string;
  snapshot: string;
  snapshotExpires: string;
  policyEpoch: string;
  contentAuthority: string;
  demoId: string;
  showEvents: boolean;
  projection: 'full' | 'compact';
  sourceRevision: string;
};
export type PreparedRow = { key: PageKey; value: unknown };
export type ChunkDescriptor = {
  index: number;
  offset: number;
  count: number;
  first: PageKey;
  last: PageKey;
  bytes: number;
  sha256: string;
};
export type PreparedPageManifest = {
  format: 1;
  binding: PreparedPageBinding;
  total: number;
  chunks: ChunkDescriptor[];
};
const MAX_ROWS = 100_000,
  MAX_TOTAL_BYTES = 128 * 1024 * 1024,
  MAX_CHUNK_BYTES = 1024 * 1024,
  MAX_CHUNK_ROWS = 100,
  MAX_PAGE_BYTES = 4 * 1024 * 1024;
const sha = (s: string) => createHash('sha256').update(s).digest('hex');
const byteCompare = (a: string, b: string) =>
  Buffer.compare(Buffer.from(a), Buffer.from(b));
const text = (x: unknown): x is string =>
  typeof x === 'string' && x.length > 0 && Buffer.byteLength(x) <= 4096;

function validateKey(k: PageKey, demo: string): void {
  if (
    !k ||
    !text(k.session) ||
    k.demo !== demo ||
    !text(k.type) ||
    !text(k.id) ||
    !Number.isSafeInteger(k.time) ||
    !Number.isSafeInteger(k.ordinal)
  )
    throw new Error('Invalid entry key');
}
/** Matches PostgreSQL COLLATE "C" UTF-8 tuple ordering in screenplay-catalog. */
export function comparePreparedKeys(a: PageKey, b: PageKey): number {
  return (
    byteCompare(a.session, b.session) ||
    byteCompare(a.demo, b.demo) ||
    Math.sign(a.time - b.time) ||
    Math.sign(a.ordinal - b.ordinal) ||
    byteCompare(a.type, b.type) ||
    byteCompare(a.id, b.id)
  );
}
function validateBinding(b: PreparedPageBinding): void {
  if (
    !b ||
    !/^[a-f0-9]{64}$/.test(b.dumpSha256) ||
    !text(b.snapshot) ||
    !text(b.policyEpoch) ||
    !text(b.contentAuthority) ||
    !text(b.demoId) ||
    !text(b.sourceRevision) ||
    !Number.isFinite(Date.parse(b.snapshotExpires)) ||
    typeof b.showEvents !== 'boolean' ||
    !['full', 'compact'].includes(b.projection)
  )
    throw new Error('Invalid prepared binding');
}
export function preparedPageBindingKey(b: PreparedPageBinding): string {
  validateBinding(b);
  return sha(
    JSON.stringify([
      1,
      b.dumpSha256,
      b.snapshot,
      b.snapshotExpires,
      b.policyEpoch,
      b.contentAuthority,
      b.demoId,
      b.showEvents,
      b.projection,
      b.sourceRevision,
    ]),
  );
}
function assertCanonical(v: unknown): void {
  if (Array.isArray(v)) {
    for (const x of v) assertCanonical(x);
    return;
  }
  if (!v || typeof v !== 'object') return;
  for (const [k, x] of Object.entries(v)) {
    if (['token', 'audio_url', 'audio_path', 'previous', 'next'].includes(k))
      throw new Error('Capability or private path in artifact');
    assertCanonical(x);
  }
}
/** Pure producer: stage all chunks privately, then publish their complete manifest atomically. */
export function buildPreparedChunks(
  binding: PreparedPageBinding,
  rows: PreparedRow[],
): {
  manifest: PreparedPageManifest;
  manifestJson: string;
  manifestSha256: string;
  chunks: string[];
} {
  validateBinding(binding);
  if (rows.length > MAX_ROWS) throw new Error('Too many entries');
  const chunks: string[] = [],
    descriptors: ChunkDescriptor[] = [];
  let pending: { row: PreparedRow; json: string }[] = [],
    pendingBytes = 2,
    bytes = 0,
    previous: PageKey | undefined,
    offset = 0;
  const flush = () => {
    if (!pending.length) return;
    const body = '[' + pending.map((item) => item.json).join(',') + ']',
      size = Buffer.byteLength(body);
    if (size !== pendingBytes || (bytes += size) > MAX_TOTAL_BYTES)
      throw new Error('Prepared byte budget exceeded');
    descriptors.push({
      index: chunks.length,
      offset,
      count: pending.length,
      first: pending[0].row.key,
      last: pending[pending.length - 1].row.key,
      bytes: size,
      sha256: sha(body),
    });
    offset += pending.length;
    chunks.push(body);
    pending = [];
    pendingBytes = 2;
  };
  for (const row of rows) {
    validateKey(row.key, binding.demoId);
    if (previous && comparePreparedKeys(previous, row.key) >= 0)
      throw new Error('Entries must be strictly ordered');
    previous = row.key;
    const json = JSON.stringify(row),
      rowBytes = Buffer.byteLength(json);
    const serialized = JSON.parse(json) as PreparedRow;
    validateKey(serialized.key, binding.demoId);
    if (comparePreparedKeys(serialized.key, row.key) !== 0)
      throw new Error('Serialized entry key differs');
    assertCanonical(serialized);
    if (rowBytes + 2 > MAX_CHUNK_BYTES)
      throw new Error('Prepared row byte budget exceeded');
    if (
      pending.length === MAX_CHUNK_ROWS ||
      pendingBytes + 1 + rowBytes > MAX_CHUNK_BYTES
    )
      flush();
    pendingBytes += rowBytes + (pending.length ? 1 : 0);
    pending.push({ row: serialized, json });
  }
  flush();
  const manifest: PreparedPageManifest = {
    format: 1,
    binding,
    total: rows.length,
    chunks: descriptors,
  };
  const manifestJson = JSON.stringify(manifest);
  return { manifest, manifestJson, manifestSha256: sha(manifestJson), chunks };
}

/** Fetch only chunks intersecting the requested keyset page. The verified
 * manifest digest comes from the independently checked publication receipt;
 * observedBinding comes from fresh authoritative reads, never the request. The
 * caller must verify the current policy lease against the database clock. The
 * stored-page limit does not replace the final materialized HTTP response cap. */
export async function readPreparedPage(
  manifestJson: string,
  manifestSha256: string,
  observedBinding: PreparedPageBinding,
  load: (index: number) => Promise<string>,
  cursor: PageKey | undefined,
  reverse: boolean,
  limit: number,
) {
  validateBinding(observedBinding);
  if (
    Date.parse(observedBinding.snapshotExpires) <= Date.now() ||
    !Number.isInteger(limit) ||
    limit < 1 ||
    limit > 250
  )
    throw new Error('Invalid or expired page');
  if (
    !/^[a-f0-9]{64}$/.test(manifestSha256) ||
    Buffer.byteLength(manifestJson) > MAX_TOTAL_BYTES ||
    sha(manifestJson) !== manifestSha256
  )
    throw new Error('Prepared authority mismatch');
  const manifest = JSON.parse(manifestJson) as PreparedPageManifest;
  if (
    manifest.format !== 1 ||
    preparedPageBindingKey(manifest.binding) !==
      preparedPageBindingKey(observedBinding)
  )
    throw new Error('Prepared authority mismatch');
  if (
    !Number.isSafeInteger(manifest.total) ||
    manifest.total < 0 ||
    manifest.total > MAX_ROWS ||
    !Array.isArray(manifest.chunks)
  )
    throw new Error('Invalid manifest');
  if (cursor) validateKey(cursor, observedBinding.demoId);
  let expected = 0,
    prev: PageKey | undefined,
    totalBytes = 0;
  for (const [i, d] of manifest.chunks.entries()) {
    validateKey(d.first, observedBinding.demoId);
    validateKey(d.last, observedBinding.demoId);
    if (
      d.index !== i ||
      d.offset !== expected ||
      !Number.isInteger(d.count) ||
      d.count < 1 ||
      d.count > MAX_CHUNK_ROWS ||
      !Number.isInteger(d.bytes) ||
      d.bytes < 1 ||
      d.bytes > MAX_CHUNK_BYTES ||
      !/^[a-f0-9]{64}$/.test(d.sha256) ||
      comparePreparedKeys(d.first, d.last) > 0 ||
      (prev && comparePreparedKeys(prev, d.first) >= 0)
    )
      throw new Error('Invalid chunk descriptor');
    expected += d.count;
    totalBytes += d.bytes;
    prev = d.last;
  }
  if (expected !== manifest.total || totalBytes > MAX_TOTAL_BYTES)
    throw new Error('Incomplete manifest');
  const found: { row: PreparedRow; position: number }[] = [];
  let pageBytes = 2;
  const order = reverse ? [...manifest.chunks].reverse() : manifest.chunks;
  for (const d of order) {
    if (
      cursor &&
      (reverse
        ? comparePreparedKeys(d.first, cursor) >= 0
        : comparePreparedKeys(d.last, cursor) <= 0)
    )
      continue;
    const body = await load(d.index);
    if (Buffer.byteLength(body) !== d.bytes || sha(body) !== d.sha256)
      throw new Error('Corrupt prepared chunk');
    const rows = JSON.parse(body) as PreparedRow[];
    if (!Array.isArray(rows) || rows.length !== d.count)
      throw new Error('Invalid chunk');
    let last: PageKey | undefined;
    for (const row of rows) {
      validateKey(row.key, observedBinding.demoId);
      assertCanonical(row);
      if (last && comparePreparedKeys(last, row.key) >= 0)
        throw new Error('Unordered chunk');
      last = row.key;
    }
    if (
      comparePreparedKeys(rows[0].key, d.first) !== 0 ||
      comparePreparedKeys(rows[rows.length - 1].key, d.last) !== 0
    )
      throw new Error('Chunk boundaries differ');
    const values = rows.map((row, j) => ({ row, position: d.offset + j }));
    if (reverse) values.reverse();
    for (const item of values) {
      if (
        cursor &&
        (reverse
          ? comparePreparedKeys(item.row.key, cursor) >= 0
          : comparePreparedKeys(item.row.key, cursor) <= 0)
      )
        continue;
      pageBytes +=
        Buffer.byteLength(JSON.stringify(item.row)) + (found.length ? 1 : 0);
      if (pageBytes > MAX_PAGE_BYTES)
        throw new Error('Prepared page byte budget exceeded');
      found.push(item);
      if (found.length === limit) break;
    }
    if (found.length === limit) break;
  }
  if (reverse) found.reverse();
  const start = found[0]?.position,
    end = found.at(-1)?.position;
  return {
    entries: found.map((x) => x.row),
    entryOffset: start,
    totalEntries: manifest.total,
    previous: start !== undefined && start > 0,
    next: end !== undefined && end + 1 < manifest.total,
  };
}
