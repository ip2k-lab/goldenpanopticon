import assert from 'node:assert/strict';
import test from 'node:test';
import { ServingAuthority, type AuthorityObservation } from '../src/serving-authority.js';

test('early same-visibility renewal preserves an active incarnation, a gap never revives it', async () => {
  let mono = 100, wall = 100_000;
  let row: AuthorityObservation = { visibility: 'sealed-a', databaseNow: 10_000, freshUntil: 20_000 };
  const authority = new ServingAuthority(async () => row, () => mono, () => wall);
  const first = await authority.current();
  assert.match(first, /^\d+$/);
  mono += 3000; wall += 3000;
  row = { ...row, databaseNow: 13_000, freshUntil: 23_000 };
  assert.equal(await authority.current(), first);
  mono += 10_001; wall += 10_001;
  row = { ...row, databaseNow: 23_001, freshUntil: 33_001 };
  const afterGap = await authority.current();
  assert.notEqual(afterGap, first);
  row = { ...row, visibility: 'sealed-b' };
  assert.notEqual(await authority.current(), afterGap);
});

test('slow, expired or failed reads close streams and never extend a stale lease', async () => {
  let mono = 100, wall = 100_000, fail = false, elapsed = 0;
  const authority = new ServingAuthority(async () => {
    mono += elapsed; wall += elapsed;
    if (fail) throw new Error('database unavailable');
    return { visibility: 'sealed', databaseNow: 1000, freshUntil: 2000 };
  }, () => mono, () => wall);
  const first = await authority.current();
  let stopped = 0;
  authority.registerStream(first, () => { stopped++; });
  elapsed = 1000;
  await assert.rejects(authority.current(), /expired/);
  assert.equal(stopped, 1);
  elapsed = 0;
  assert.notEqual(await authority.current(), first);
  fail = true;
  await assert.rejects(authority.current(), /database unavailable/);
});

test('delivery checks the original incarnation and closes every stream after expiry', async () => {
  let mono = 0, wall = 10_000;
  const authority = new ServingAuthority(async () => ({
    visibility: 'sealed', databaseNow: 1000, freshUntil: 2000,
  }), () => mono, () => wall);
  const epoch = await authority.current();
  let stopped = 0;
  authority.registerStream(epoch, () => { throw new Error('broken client'); });
  authority.registerStream(epoch, () => { stopped++; });
  mono += 1000; wall += 1000;
  assert.throws(() => authority.assertCurrent(epoch), /expired/);
  assert.equal(stopped, 1);
  const next = await authority.current();
  assert.notEqual(next, epoch);
  assert.throws(() => authority.assertCurrent(epoch), /changed/);
});

test('overlapping refreshes share one read; wall-clock rollback fails closed', async () => {
  let calls = 0, wall = 100_000;
  let finish!: (value: AuthorityObservation) => void;
  const authority = new ServingAuthority(() => {
    calls++;
    return new Promise(resolve => { finish = resolve; });
  }, () => 100, () => wall);
  const one = authority.current(), two = authority.current();
  assert.equal(calls, 1);
  finish({ visibility: 'sealed', databaseNow: 10, freshUntil: 1000 });
  assert.equal(await one, await two);
  wall--;
  const next = authority.current();
  finish({ visibility: 'sealed', databaseNow: 10, freshUntil: 1000 });
  await assert.rejects(next, /unavailable/);
});

test('active streams observe a changed projection even without another request', async () => {
  let visibility = 'first';
  const authority = new ServingAuthority(async () => ({
    visibility, databaseNow: 1000, freshUntil: 61_000,
  }), undefined, undefined, 10);
  const epoch = await authority.current();
  let stopped!: () => void;
  const ended = new Promise<void>(resolve => { stopped = resolve; });
  authority.registerStream(epoch, stopped);
  visibility = 'second';
  await Promise.race([ended, new Promise<never>((_, reject) =>
    setTimeout(() => reject(new Error('stream remained open')), 1000))]);
  assert.throws(() => authority.assertCurrent(epoch), /changed|expired/);
});

test('a serving-process restart never reuses an earlier authority identity', async () => {
  const read = async () => ({ visibility: 'sealed', databaseNow: 1000, freshUntil: 61_000 });
  const before = new ServingAuthority(read);
  const after = new ServingAuthority(read);
  assert.notEqual(await before.current(), await after.current());
});
