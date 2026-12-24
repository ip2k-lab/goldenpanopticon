import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, readdir, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { gunzipSync } from 'node:zlib';
import { runInventory } from '../src/inventory.js';

const sha256 = (b: Buffer) => createHash('sha256').update(b).digest('hex');
const md5 = (b: Buffer) => createHash('md5').update(b).digest('hex');

class ListingS3 {
  probes: Record<string, unknown>[] = [];
  lists = 0;
  probeEtag?: string;
  ifMatch412 = true;
  failList = false;
  constructor(readonly objects: Map<string, Buffer>, readonly pageSize = 3) {}
  async send(command: { input: Record<string, unknown> }) {
    const input = command.input;
    if (command.constructor.name === 'ListObjectsV2Command') {
      if (this.failList) throw Object.assign(new Error('getaddrinfo ENOTFOUND synthetic-bucket.example.invalid'), { $metadata: {} });
      this.lists++;
      const keys = [...this.objects.keys()].filter((k) => k.startsWith(String(input.Prefix))).sort();
      const start = input.ContinuationToken ? Number(input.ContinuationToken) : 0;
      const page = keys.slice(start, start + this.pageSize);
      const more = start + this.pageSize < keys.length;
      return {
        Contents: page.map((Key) => ({ Key, Size: this.objects.get(Key)!.length, ETag: `"${md5(this.objects.get(Key)!)}"` })),
        IsTruncated: more,
        ...(more ? { NextContinuationToken: String(start + this.pageSize) } : {}),
      };
    }
    const object = this.objects.get(String(input.Key))!;
    if (input.IfMatch !== `"${md5(object)}"`) {
      if (this.ifMatch412) throw Object.assign(new Error('PreconditionFailed'), { $metadata: { httpStatusCode: 412 } });
    } else this.probes.push(input);
    const [, a, b] = /^bytes=(\d+)-(\d+)$/.exec(String(input.Range))!;
    const data = object.subarray(Number(a), Number(b) + 1);
    return {
      $metadata: { httpStatusCode: 206 }, ETag: `"${this.probeEtag ?? md5(object)}"`, ContentLength: data.length,
      ContentRange: `bytes ${a}-${b}/${object.length}`, Body: Readable.from([data]),
    };
  }
}

/** Parse the file the way receiver.py read_media_inventory does. */
async function parse(path: string) {
  const info = await stat(path);
  assert.equal(info.mode & 0o777, 0o600);
  assert.equal(info.nlink, 1);
  const lines = gunzipSync(await readFile(path)).toString('utf8').split('\n');
  assert.equal(lines.pop(), '', 'every line ends with a newline');
  const header = JSON.parse(lines[0]!);
  assert.deepEqual(Object.keys(header).sort(), ['count', 'nonce', 'probe', 'started_at', 'version']);
  assert.deepEqual(Object.keys(header.probe).sort(), ['if_match_412', 'live']);
  assert.equal(header.version, 1);
  assert.match(header.started_at, /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}\+00:00$/);
  for (const line of lines) assert.ok(Buffer.byteLength(line) < 4096);
  const rows = lines.slice(1).map((l) => JSON.parse(l) as [string, number, string]);
  assert.equal(rows.length, header.count);
  return { header, rows };
}

function bucket(n: number, extra: Record<string, Buffer> = {}) {
  const objects = new Map<string, Buffer>();
  for (let i = 0; i < n; i++) {
    const bytes = Buffer.alloc(100 + i, i);
    objects.set(`blobs/${sha256(bytes)}.wav`, bytes);
  }
  for (const [key, bytes] of Object.entries(extra)) objects.set(key, bytes);
  return objects;
}

test('the inventory lists every blob across pages, probes eight and records the If-Match result', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'tf2-inventory-'));
  try {
    const objects = bucket(20, {
      'blobs/README.txt': Buffer.from('not a blob'),
      [`blobs/${'a'.repeat(64)}.WAV`]: Buffer.alloc(50),
      [`other/${'b'.repeat(64)}.wav`]: Buffer.alloc(50),
    });
    const s3 = new ListingS3(objects);
    const result = await runInventory({ s3, bucket: 'synthetic', prefix: 'blobs/', nonce: 'a1b2c3d4e5f6a7b8', directory: dir,
      now: () => new Date('2026-11-26T10:00:00.000Z') });
    assert.deepEqual(result, { count: 20, probe: { live: 8, if_match_412: true } });
    assert.equal(s3.lists, 8, 'paginated listing (21 keys under blobs/, 3 per page)');
    assert.deepEqual(await readdir(dir), ['a1b2c3d4e5f6a7b8.jsonl.gz'], 'no partial files remain');
    const { header, rows } = await parse(join(dir, 'a1b2c3d4e5f6a7b8.jsonl.gz'));
    assert.equal(header.nonce, 'a1b2c3d4e5f6a7b8');
    assert.equal(header.started_at, '2026-11-26T10:00:00.000+00:00');
    const expected = [...objects].filter(([k]) => /^blobs\/[a-f0-9]{64}\.wav$/.test(k))
      .map(([k, v]) => [k.slice(6, 70), v.length, md5(v)]).sort();
    assert.deepEqual([...rows].sort(), expected);
    assert.equal(s3.probes.length, 8);
    for (const p of s3.probes) assert.match(String(p.Range), /^bytes=0-43$/);
    assert.equal(new Set(s3.probes.map((p) => p.Key)).size, 8, 'eight distinct objects');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('an empty bucket and a store that ignores If-Match are both reported, not refused', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'tf2-inventory-'));
  try {
    assert.deepEqual(await runInventory({ s3: new ListingS3(new Map()), bucket: 's', prefix: 'blobs/', nonce: 'emptyemptyempty1', directory: dir }),
      { count: 0, probe: { live: 0, if_match_412: false } });
    assert.equal((await parse(join(dir, 'emptyemptyempty1.jsonl.gz'))).rows.length, 0);
    const s3 = new ListingS3(bucket(3));
    s3.ifMatch412 = false;
    assert.deepEqual(await runInventory({ s3, bucket: 's', prefix: 'blobs/', nonce: 'ignoresifmatch01', directory: dir }),
      { count: 3, probe: { live: 3, if_match_412: false } });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('a failed probe or listing leaves no inventory file and prints no store identifiers', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'tf2-inventory-'));
  try {
    const s3 = new ListingS3(bucket(10));
    s3.probeEtag = '0'.repeat(32);
    await assert.rejects(runInventory({ s3, bucket: 's', prefix: 'blobs/', nonce: 'probefailure0001', directory: dir }), /live probe/);
    const down = new ListingS3(bucket(2));
    down.failList = true;
    await assert.rejects(runInventory({ s3: down, bucket: 's', prefix: 'blobs/', nonce: 'listfailure00001', directory: dir }),
      (error: Error) => error.message === 'store unavailable' && !error.message.includes('synthetic-bucket'));
    await assert.rejects(runInventory({ s3, bucket: 's', prefix: 'blobs/', nonce: '../escape', directory: dir }), /invalid nonce/);
    assert.deepEqual(await readdir(dir), []);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('a rows file that cannot be written fails the inventory with fixed text, not a crash or a hang', { timeout: 10_000 }, async () => {
  // Pages arrive on later ticks, as from a real store, so the rows file has
  // already failed when the listing writes into it.
  class SlowListing extends ListingS3 {
    override async send(command: { input: Record<string, unknown> }) {
      await new Promise((resolve) => setTimeout(resolve, 5));
      return super.send(command);
    }
  }
  const dir = await mkdtemp(join(tmpdir(), 'tf2-inventory-'));
  try {
    const missing = join(dir, 'gone');
    await assert.rejects(
      runInventory({ s3: new SlowListing(bucket(20)), bucket: 's', prefix: 'blobs/', nonce: 'rowsfailure00001', directory: missing }),
      (error: Error) => error.name === 'InventoryFailure' && error.message === 'inventory file write failed' && !error.message.includes(dir));
    assert.deepEqual(await readdir(dir), [], 'no inventory or partial file');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
