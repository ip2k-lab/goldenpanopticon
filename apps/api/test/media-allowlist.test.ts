import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { encodeAllowlist, MediaAllowlist } from '../src/media-allowlist.js';

const entry = (seed: number) => ({
  sha256: createHash('sha256').update(String(seed)).digest('hex'),
  md5: createHash('md5').update(String(seed)).digest('hex'),
});

test('media.allow v1 round-trips and answers lookups by binary search', () => {
  const entries = Array.from({ length: 1000 }, (_, i) => entry(i));
  const file = encodeAllowlist(entries);
  assert.equal(file.length, 48 + 48 * 1000);
  assert.equal(file.toString('latin1', 0, 8), 'TF2MALW1');
  const list = MediaAllowlist.parse(file);
  assert.equal(list.count, 1000);
  for (const e of entries) assert.equal(list.md5(e.sha256), e.md5);
  assert.equal(list.has(entry(1001).sha256), false);
  assert.equal(list.has('A'.repeat(64)), false, 'uppercase is not a digest');
  assert.equal(list.has('../x'), false);
  const listed = [...list.entries()];
  assert.deepEqual(listed, [...entries].sort((a, b) => a.sha256.localeCompare(b.sha256)));
  const empty = MediaAllowlist.parse(encodeAllowlist([]));
  assert.equal(empty.count, 0);
  assert.equal(empty.has(entries[0]!.sha256), false);
});

test('media.allow rejects every malformed file', () => {
  const good = encodeAllowlist([entry(1), entry(2), entry(3)]);
  const mutate = (change: (b: Buffer) => Buffer | void) => {
    const copy = Buffer.from(good);
    return change(copy) ?? copy;
  };
  const cases: [string, Buffer, RegExp][] = [
    ['truncated header', good.subarray(0, 47), /truncated/],
    ['wrong magic', mutate((b) => { b.write('TF2MALW2'); }), /wrong format/],
    ['short body', good.subarray(0, good.length - 1), /does not match its count/],
    ['long body', Buffer.concat([good, Buffer.alloc(48)]), /does not match its count/],
    ['huge count', mutate((b) => { b.writeBigUInt64BE(4_000_001n, 8); }), /too large/],
    ['body digest', mutate((b) => { b[good.length - 1] ^= 1; }), /digest/],
  ];
  // Unsorted and duplicate bodies with a correct digest.
  const rows = (good.subarray(48));
  const swapped = Buffer.concat([rows.subarray(48, 96), rows.subarray(0, 48), rows.subarray(96)]);
  const duplicate = Buffer.concat([rows.subarray(0, 48), rows.subarray(0, 48), rows.subarray(96)]);
  for (const [name, body] of [['unsorted', swapped], ['duplicate', duplicate]] as const) {
    const header = Buffer.from(good.subarray(0, 48));
    createHash('sha256').update(body).digest().copy(header, 16);
    cases.push([name, Buffer.concat([header, body]), /strictly sorted/]);
  }
  for (const [name, file, message] of cases) assert.throws(() => MediaAllowlist.parse(file), message, name);
  assert.throws(() => encodeAllowlist([{ sha256: 'x', md5: entry(1).md5 }]), /invalid/);
});
