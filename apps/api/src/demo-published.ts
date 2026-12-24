// demos.published, version 1: the demo objects the sender has uploaded to the
// public demo bucket and verified (its demo ledger). The receiver copies the
// ledger into each generation; the API names a demo's public URL only for an entry here.
//   bytes 0-7    magic, ASCII "TF2DPUB1"
//   bytes 8-15   entry count, unsigned 64-bit big-endian
//   bytes 16-47  sha256 of the body (every entry byte), raw
//   body         count entries of 56 bytes: raw sha256 (32), raw MD5 (16), then
//                the object's byte length as unsigned 64-bit big-endian (8),
//                sorted strictly ascending by sha256 bytes
// The file size is exactly 48 + 56 * count.
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';

export const DEMO_PUBLISHED_MAGIC = 'TF2DPUB1';
export const DEMO_PUBLISHED_HEADER_BYTES = 48;
export const DEMO_PUBLISHED_ENTRY_BYTES = 56;
export const DEMO_PUBLISHED_MAX_ENTRIES = 100_000;
/** The archive refuses a demo larger than this (apps/archive/archive.py MAX_DEMO). */
export const MAX_DEMO_BYTES = 2 * 1024 * 1024 * 1024;
/** The smallest file the archive accepts: a complete 1072-byte demo header. */
export const MIN_DEMO_BYTES = 1072;
const SHA = /^[a-f0-9]{64}$/;
const MD5 = /^[a-f0-9]{32}$/;

export type DemoObject = { sha256: string; md5: string; bytes: number };

export class DemoPublished {
  readonly count: number;
  private constructor(private readonly body: Buffer) {
    this.count = body.length / DEMO_PUBLISHED_ENTRY_BYTES;
  }

  /** No demo is named. The state when the class is off or its file is absent. */
  static empty(): DemoPublished {
    return new DemoPublished(Buffer.alloc(0));
  }

  /** Parse and verify a whole file. Throws on any malformed, unsorted or duplicate content. */
  static parse(file: Buffer): DemoPublished {
    if (file.length < DEMO_PUBLISHED_HEADER_BYTES) throw new Error('demo list is truncated');
    if (file.toString('latin1', 0, 8) !== DEMO_PUBLISHED_MAGIC) throw new Error('demo list has the wrong format');
    const count = file.readBigUInt64BE(8);
    if (count > BigInt(DEMO_PUBLISHED_MAX_ENTRIES)) throw new Error('demo list is too large');
    if (file.length !== DEMO_PUBLISHED_HEADER_BYTES + Number(count) * DEMO_PUBLISHED_ENTRY_BYTES)
      throw new Error('demo list size does not match its count');
    const body = Buffer.from(file.subarray(DEMO_PUBLISHED_HEADER_BYTES));
    if (!createHash('sha256').update(body).digest().equals(file.subarray(16, 48)))
      throw new Error('demo list digest does not match');
    for (let at = 0; at < body.length; at += DEMO_PUBLISHED_ENTRY_BYTES) {
      const bytes = body.readBigUInt64BE(at + 48);
      if (bytes < BigInt(MIN_DEMO_BYTES) || bytes > BigInt(MAX_DEMO_BYTES)) throw new Error('demo list entry has an invalid length');
      if (at > 0 && Buffer.compare(body.subarray(at - DEMO_PUBLISHED_ENTRY_BYTES, at - DEMO_PUBLISHED_ENTRY_BYTES + 32), body.subarray(at, at + 32)) >= 0)
        throw new Error('demo list is not strictly sorted');
    }
    return new DemoPublished(body);
  }

  /**
   * The demo class is optional: an unset path, an absent or empty file or a
   * malformed one names no demo and never stops the API. `onUnavailable`
   * receives a fixed reason, never the path.
   */
  static loadOptional(path: string | undefined, onUnavailable?: (reason: 'absent' | 'invalid') => void): DemoPublished {
    if (!path) return DemoPublished.empty();
    let file: Buffer;
    try {
      file = readFileSync(path);
    } catch {
      onUnavailable?.('absent');
      return DemoPublished.empty();
    }
    if (file.length === 0) {
      onUnavailable?.('absent');
      return DemoPublished.empty();
    }
    try {
      return DemoPublished.parse(file);
    } catch {
      onUnavailable?.('invalid');
      return DemoPublished.empty();
    }
  }

  /** The uploaded object for this sha256, or undefined. */
  get(sha256: string): DemoObject | undefined {
    if (!SHA.test(sha256)) return undefined;
    const key = Buffer.from(sha256, 'hex');
    let low = 0;
    let high = this.count - 1;
    while (low <= high) {
      const middle = (low + high) >>> 1;
      const at = middle * DEMO_PUBLISHED_ENTRY_BYTES;
      const order = Buffer.compare(this.body.subarray(at, at + 32), key);
      if (order === 0)
        return {
          sha256,
          md5: this.body.toString('hex', at + 32, at + 48),
          bytes: Number(this.body.readBigUInt64BE(at + 48)),
        };
      if (order < 0) low = middle + 1;
      else high = middle - 1;
    }
    return undefined;
  }

  has(sha256: string): boolean {
    return this.get(sha256) !== undefined;
  }
}

/** Build a version-1 file. The receiver is the production writer; this is for tests and tools. */
export function encodeDemoPublished(entries: Iterable<DemoObject>): Buffer {
  const rows = [...entries].map((entry) => {
    if (!SHA.test(entry.sha256) || !MD5.test(entry.md5) || !Number.isSafeInteger(entry.bytes) ||
        entry.bytes < MIN_DEMO_BYTES || entry.bytes > MAX_DEMO_BYTES)
      throw new Error('invalid demo list entry');
    const row = Buffer.alloc(DEMO_PUBLISHED_ENTRY_BYTES);
    Buffer.from(entry.sha256, 'hex').copy(row, 0);
    Buffer.from(entry.md5, 'hex').copy(row, 32);
    row.writeBigUInt64BE(BigInt(entry.bytes), 48);
    return row;
  });
  rows.sort((a, b) => Buffer.compare(a.subarray(0, 32), b.subarray(0, 32)));
  for (let i = 1; i < rows.length; i++)
    if (Buffer.compare(rows[i - 1]!.subarray(0, 32), rows[i]!.subarray(0, 32)) === 0) throw new Error('duplicate demo list entry');
  const body = Buffer.concat(rows);
  const header = Buffer.alloc(DEMO_PUBLISHED_HEADER_BYTES);
  header.write(DEMO_PUBLISHED_MAGIC, 0, 'latin1');
  header.writeBigUInt64BE(BigInt(rows.length), 8);
  createHash('sha256').update(body).digest().copy(header, 16);
  return Buffer.concat([header, body]);
}
