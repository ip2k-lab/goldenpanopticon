import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
if (!process.env.LOCAL_TIME_TEST_CHILD) {
  for (const TZ of ['America/Los_Angeles', 'Europe/Berlin']) {
    const run = spawnSync(process.execPath, ['--experimental-strip-types', import.meta.filename], {env:{...process.env, TZ, LOCAL_TIME_TEST_CHILD:'1'}, encoding:'utf8'});
    assert.equal(run.status, 0, run.stderr); process.stdout.write(run.stdout);
  }
} else {
  const {localTimestamp, localTimestampTitle, utcInstant, localDateBoundary, localDateInput, archiveDayInterval, searchDateParams} = await import('./src/local-time.ts');
  const expected = new Intl.DateTimeFormat(undefined,{year:'numeric',month:'short',day:'numeric',hour:'numeric',minute:'2-digit',second:'2-digit',timeZoneName:'short'});
  for (const instant of ['2026-01-01T00:30:00Z','2026-03-08T09:59:59Z','2026-03-08T10:00:00Z','2026-11-01T08:30:00Z','2026-11-01T09:30:00Z']) {
    assert.equal(localTimestamp(instant),expected.format(new Date(instant)));
    assert.ok(localTimestampTitle(instant).length > 10);
    assert.equal(utcInstant(instant),new Date(instant).toISOString());
  }
  for (const empty of [null,undefined,'','invalid']) {
    assert.equal(localTimestamp(empty),'Recording time unknown'); assert.equal(utcInstant(empty),undefined);
  }
  const west = process.env.TZ === 'America/Los_Angeles';
  const { transcriptFilename } = await import('./src/export-filename.ts');
  const session = {type: 'event' as const, event: {demo_id:'demo',event_id:'event',kind:'round_start',map:'../PL Frontier++',recorded_at:'2026-01-01T00:30:00Z',demo_time_ms:0}};
  const stem = west ? 'pl_frontier_2025_12_31_16_30' : 'pl_frontier_2026_01_01_01_30';
  assert.equal(transcriptFilename([session], 'pdf'), stem + '-screenplay.pdf');
  assert.equal(transcriptFilename([session], 'csv'), stem + '-transcript.csv');
  assert.equal(transcriptFilename([], 'csv'), 'unknown_map_unknown_datetime-transcript.csv');
  assert.equal(localDateInput('2026-01-01T00:30:00Z'), west ? '2025-12-31' : '2026-01-01');
  for (const [day,hours] of [[west ? '2026-03-08' : '2026-03-29',23],[west ? '2026-11-01' : '2026-10-25',25]] as const) {
    const start=localDateBoundary(day),end=localDateBoundary(day,true);
    assert.equal((Date.parse(end)-Date.parse(start))/3600000,hours);
    assert.equal(localDateInput(start),day);
    assert.equal(searchDateParams(new URLSearchParams({from:start,to:end}),true).toString(),new URLSearchParams({from:start,to:end}).toString());
  }
  assert.equal(searchDateParams(new URLSearchParams({from:'2026-11-01',to:'2026-11-01'}),true).get('to'),'2026-11-02T00:00:00.000Z');
  assert.equal(searchDateParams(new URLSearchParams({to:'2026-11-01'})).get('to'),'2026-11-01T00:00:00.000Z');
  assert.equal(archiveDayInterval('2026-01-01'),`${localTimestamp('2026-01-01T00:00:00Z')} – ${localTimestamp('2026-01-02T00:00:00Z')} (end exclusive)`);
  assert.throws(()=>localDateBoundary('2026-02-31'),RangeError);
  assert.equal(archiveDayInterval('2026-02-31'),'Archive interval unknown');
  console.log(`${process.env.TZ}: local format, rollover, DST, legacy scope and UTC wire checks passed`);
}
