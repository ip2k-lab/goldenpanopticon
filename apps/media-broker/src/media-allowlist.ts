// Shared by apps/api and apps/media-broker. The two copies must stay byte-identical
// (apps/media-broker/test/broker.test.ts checks this).
//
// media.allow, version 1. The receiver writes one per generation.
//   bytes 0-7    magic, ASCII "TF2MALW1"
//   bytes 8-15   entry count, unsigned 64-bit big-endian
//   bytes 16-47  sha256 of the body (every entry byte), raw
//   body         count entries of 48 bytes: raw sha256 (32) then raw MD5 (16),
//                sorted strictly ascending by sha256 bytes
// The file size is exactly 48 + 48 * count.
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';

export const ALLOWLIST_MAGIC = 'TF2MALW1';
export const ALLOWLIST_HEADER_BYTES = 48;
export const ALLOWLIST_ENTRY_BYTES = 48;
export const ALLOWLIST_MAX_ENTRIES = 4_000_000;
const SHA = /^[a-f0-9]{64}$/;
const MD5 = /^[a-f0-9]{32}$/;

export class MediaAllowlist {
  readonly count: number;
  private constructor(private readonly body: Buffer) {
    this.count = body.length / ALLOWLIST_ENTRY_BYTES;
  }

  /** Parse and verify a whole file. Throws on any malformed, unsorted or duplicate content. */
  static parse(file: Buffer): MediaAllowlist {
    if (file.length < ALLOWLIST_HEADER_BYTES) throw new Error('media allowlist is truncated');
    if (file.toString('latin1', 0, 8) !== ALLOWLIST_MAGIC) throw new Error('media allowlist has the wrong format');
    const count = file.readBigUInt64BE(8);
    if (count > BigInt(ALLOWLIST_MAX_ENTRIES)) throw new Error('media allowlist is too large');
    if (file.length !== ALLOWLIST_HEADER_BYTES + Number(count) * ALLOWLIST_ENTRY_BYTES)
      throw new Error('media allowlist size does not match its count');
    const body = Buffer.from(file.subarray(ALLOWLIST_HEADER_BYTES));
    if (!createHash('sha256').update(body).digest().equals(file.subarray(16, 48)))
      throw new Error('media allowlist digest does not match');
    for (let at = ALLOWLIST_ENTRY_BYTES; at < body.length; at += ALLOWLIST_ENTRY_BYTES) {
      if (Buffer.compare(body.subarray(at - ALLOWLIST_ENTRY_BYTES, at - 16), body.subarray(at, at + 32)) >= 0)
        throw new Error('media allowlist is not strictly sorted');
    }
    return new MediaAllowlist(body);
  }

  static load(path: string): MediaAllowlist {
    return MediaAllowlist.parse(readFileSync(path));
  }

  /** The MD5 (lowercase hex) bound to this sha256, or undefined when it is not allowlisted. */
  md5(sha256: string): string | undefined {
    if (!SHA.test(sha256)) return undefined;
    const key = Buffer.from(sha256, 'hex');
    let low = 0;
    let high = this.count - 1;
    while (low <= high) {
      const middle = (low + high) >>> 1;
      const at = middle * ALLOWLIST_ENTRY_BYTES;
      const order = Buffer.compare(this.body.subarray(at, at + 32), key);
      if (order === 0) return this.body.toString('hex', at + 32, at + ALLOWLIST_ENTRY_BYTES);
      if (order < 0) low = middle + 1;
      else high = middle - 1;
    }
    return undefined;
  }

  has(sha256: string): boolean {
    return this.md5(sha256) !== undefined;
  }

  /** Every entry in file order. */
  *entries(): Generator<{ sha256: string; md5: string }> {
    for (let at = 0; at < this.body.length; at += ALLOWLIST_ENTRY_BYTES)
      yield {
        sha256: this.body.toString('hex', at, at + 32),
        md5: this.body.toString('hex', at + 32, at + ALLOWLIST_ENTRY_BYTES),
      };
  }
}

/** Build a version-1 file. The receiver is the production writer; this is for tests and tools. */
export function encodeAllowlist(entries: Iterable<{ sha256: string; md5: string }>): Buffer {
  const rows = [...entries].map((entry) => {
    if (!SHA.test(entry.sha256) || !MD5.test(entry.md5)) throw new Error('invalid allowlist entry');
    return Buffer.concat([Buffer.from(entry.sha256, 'hex'), Buffer.from(entry.md5, 'hex')]);
  });
  rows.sort((a, b) => Buffer.compare(a.subarray(0, 32), b.subarray(0, 32)));
  const body = Buffer.concat(rows);
  const header = Buffer.alloc(ALLOWLIST_HEADER_BYTES);
  header.write(ALLOWLIST_MAGIC, 0, 'latin1');
  header.writeBigUInt64BE(BigInt(rows.length), 8);
  createHash('sha256').update(body).digest().copy(header, 16);
  return Buffer.concat([header, body]);
}
