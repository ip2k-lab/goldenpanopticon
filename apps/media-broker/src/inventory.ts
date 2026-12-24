// `inventory <nonce>`: one bucket listing plus a live probe, for one receiver
// commit (tf2-media-inventory@<nonce>.service). The receiver parses the output
// strictly (receiver.py read_media_inventory):
//   line 1   {"version":1,"nonce","started_at","count","probe":{"live","if_match_412"}}
//   then     one ["<sha256>",<size>,"<etag>"] per listed blobs/<sha256>.wav object
// The file is gzip (a header member followed by a rows member), mode 0600, and
// appears under its final name only when complete.
import { randomInt } from 'node:crypto';
import { once } from 'node:events';
import { createReadStream, createWriteStream } from 'node:fs';
import { open, rename, rm } from 'node:fs/promises';
import { join } from 'node:path';
import type { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { createGzip, gzipSync } from 'node:zlib';
import { GetObjectCommand, ListObjectsV2Command } from '@aws-sdk/client-s3';
import { etagMd5, s3Failure, type S3Like } from './broker.js';

export const INVENTORY_PROBES = 8;
export const NONCE = /^[A-Za-z0-9_-]{8,128}$/;
const MAX_OBJECTS = 4_000_000;

export type InventoryOptions = {
  s3: S3Like;
  bucket: string;
  prefix: string;
  nonce: string;
  directory: string;
  now?: () => Date;
  /** Uniform integer in [0, n); replaceable for tests. */
  pick?: (n: number) => number;
};

export type InventoryResult = { count: number; probe: { live: number; if_match_412: boolean } };
type Listed = { sha256: string; size: number; etag: string };

/** A failure with fixed text, safe to print. */
export class InventoryFailure extends Error {
  override readonly name = 'InventoryFailure';
}

/** The ETag as the receiver compares it: unquoted lowercase (a single-part ETag is the MD5). */
function listedEtag(etag: unknown) {
  if (typeof etag !== 'string') throw new InventoryFailure('listing entry without an ETag');
  const value = etag.replace(/^"|"$/g, '').toLowerCase();
  if (!value || value.length > 128 || !/^[a-z0-9-]+$/.test(value)) throw new InventoryFailure('listing entry with an unusable ETag');
  return value;
}

async function drain(body: Readable | undefined) {
  let bytes = 0;
  if (body) for await (const chunk of body) bytes += (chunk as Buffer).length;
  return bytes;
}

/** GetObject of the first bytes with If-Match the listed ETag: 206, the exact bytes, and the same ETag. */
async function probe(s3: S3Like, bucket: string, key: string, object: Listed) {
  if (object.size < 1) throw new InventoryFailure('probe of an empty object');
  const end = Math.min(43, object.size - 1);
  const out = await s3.send(new GetObjectCommand({ Bucket: bucket, Key: key, IfMatch: `"${object.etag}"`, Range: `bytes=0-${end}` }));
  const body = out.Body as Readable | undefined;
  try {
    const status = out.$metadata?.httpStatusCode;
    if (status !== 206 || out.ContentRange !== `bytes 0-${end}/${object.size}` || out.ContentLength !== end + 1
        || etagMd5(out.ETag) === undefined || etagMd5(out.ETag) !== object.etag)
      throw new InventoryFailure('live probe mismatch');
    if (await drain(body) !== end + 1) throw new InventoryFailure('live probe body length');
  } finally {
    body?.destroy();
  }
}

/** Whether the store refuses a wrong If-Match with 412. Informational: the ETag check does not depend on it. */
async function wrongIfMatch(s3: S3Like, bucket: string, key: string, object: Listed) {
  const wrong = object.etag === '0'.repeat(32) ? 'f'.repeat(32) : '0'.repeat(32);
  try {
    const out = await s3.send(new GetObjectCommand({ Bucket: bucket, Key: key, IfMatch: `"${wrong}"`, Range: 'bytes=0-0' }));
    (out.Body as Readable | undefined)?.destroy();
    return false;
  } catch (error) {
    if ((error as { $metadata?: { httpStatusCode?: number } })?.$metadata?.httpStatusCode === 412) return true;
    throw error;
  }
}

export async function runInventory(options: InventoryOptions): Promise<InventoryResult> {
  const { s3, bucket, prefix, nonce, directory } = options;
  if (!NONCE.test(nonce)) throw new InventoryFailure('invalid nonce');
  const pick = options.pick ?? ((n: number) => randomInt(n));
  // Python's datetime.fromisoformat accepts this on every supported version.
  const startedAt = (options.now ?? (() => new Date()))().toISOString().replace('Z', '+00:00');
  const key = new RegExp(`^${prefix.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&')}([a-f0-9]{64})\\.wav$`);
  const rowsPath = join(directory, `${nonce}.rows.partial`);
  const partial = join(directory, `${nonce}.partial`);
  const final = join(directory, `${nonce}.jsonl.gz`);
  try {
    // Rows stream to disk compressed, so memory does not grow with the bucket.
    const gzip = createGzip({ level: 6 });
    const rowsFile = createWriteStream(rowsPath, { mode: 0o600, flags: 'wx' });
    // Handled from creation: a disk failure (ENOSPC, EIO) during the listing is
    // fixed text without a path, never an unhandled rejection, and the drain
    // wait below races it because a failed pipeline never drains.
    const written = pipeline(gzip, rowsFile).catch(() => {
      throw new InventoryFailure('inventory file write failed');
    });
    written.catch(() => {});
    const sample: Listed[] = [];
    let count = 0;
    let token: string | undefined;
    try {
      do {
        const page = await s3.send(new ListObjectsV2Command({ Bucket: bucket, Prefix: prefix, ContinuationToken: token }));
        for (const entry of page.Contents ?? []) {
          const match = key.exec(String(entry.Key ?? ''));
          if (!match) continue; // not a published blob name; the receiver never sees it
          const size = entry.Size;
          if (typeof size !== 'number' || !Number.isSafeInteger(size) || size < 0) throw new InventoryFailure('listing entry without a size');
          const listed = { sha256: match[1]!, size, etag: listedEtag(entry.ETag) };
          if (++count > MAX_OBJECTS) throw new InventoryFailure('too many objects');
          // Reservoir sample for the live probe.
          if (sample.length < INVENTORY_PROBES) sample.push(listed);
          else {
            const slot = pick(count);
            if (slot < INVENTORY_PROBES) sample[slot] = listed;
          }
          if (!gzip.write(JSON.stringify([listed.sha256, listed.size, listed.etag]) + '\n'))
            await Promise.race([once(gzip, 'drain'), written]);
        }
        token = page.IsTruncated ? page.NextContinuationToken : undefined;
        if (page.IsTruncated && !token) throw new InventoryFailure('truncated listing without a continuation token');
      } while (token);
    } finally {
      gzip.end();
      await written;
    }
    for (const object of sample) await probe(s3, bucket, `${prefix}${object.sha256}.wav`, object);
    const ifMatch412 = sample.length ? await wrongIfMatch(s3, bucket, `${prefix}${sample[0]!.sha256}.wav`, sample[0]!) : false;
    const result: InventoryResult = { count, probe: { live: sample.length, if_match_412: ifMatch412 } };
    const header = { version: 1, nonce, started_at: startedAt, count, probe: result.probe };
    const out = createWriteStream(partial, { mode: 0o600, flags: 'wx' });
    out.write(gzipSync(JSON.stringify(header) + '\n'));
    await pipeline(createReadStream(rowsPath), out);
    const handle = await open(partial, 'r');
    try { await handle.sync(); } finally { await handle.close(); }
    await rename(partial, final);
    const parent = await open(directory, 'r');
    try { await parent.sync(); } finally { await parent.close(); }
    return result;
  } catch (error) {
    await rm(partial, { force: true });
    throw error instanceof InventoryFailure ? error : new InventoryFailure(`store ${s3Failure(error)}`);
  } finally {
    await rm(rowsPath, { force: true });
  }
}
