// Run only against an empty disposable PostgreSQL database owned by this test.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile, readdir, mkdtemp, writeFile, rm } from 'node:fs/promises';
import { randomBytes, createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { selectScreenplayOrderInputs } from './screenplay-order-catalog.mjs';
import { publishScreenplayOrder } from './screenplay-order.mjs';

const url = process.env.SCREENPLAY_ORDER_TEST_DATABASE_URL;
if (process.argv.includes('--require-pg') && !url) throw Error('SCREENPLAY_ORDER_TEST_DATABASE_URL required');

test('024: private receipt, revocation, and changed source fail closed', { skip: !url, timeout: 120000 }, async t => {
  const db = new pg.Client({ connectionString: url });
  const role = `order_reader_${randomBytes(6).toString('hex')}`;
  let connected = false, created = false, writerCreated = false, ownsSchemas = false, scratch, writer;
  try {
    await db.connect(); connected = true;
    const preflight = await db.query("SELECT to_regnamespace('catalog') c,to_regnamespace('serve') s,(SELECT rolsuper FROM pg_roles WHERE rolname=current_user) super");
    assert.equal(preflight.rows[0].c, null); assert.equal(preflight.rows[0].s, null);
    assert.equal(preflight.rows[0].super, true, 'requires disposable superuser database');
    await db.query('BEGIN; CREATE SCHEMA catalog; CREATE SCHEMA serve; COMMIT');
    ownsSchemas = true;
    await db.query(`CREATE ROLE ${role} NOLOGIN`); created = true;
    await db.query(`ALTER DEFAULT PRIVILEGES GRANT SELECT ON TABLES TO ${role}`);
    await db.query(`ALTER DEFAULT PRIVILEGES GRANT EXECUTE ON FUNCTIONS TO ${role}`);
    for (const name of (await readdir(new URL('../../db/', import.meta.url))).filter(n => /^0[0-2][0-9]_.*\.sql$/.test(n)).sort())
      await db.query(await readFile(new URL(`../../db/${name}`, import.meta.url), 'utf8'));
    assert.equal((await db.query(`SELECT has_table_privilege('${role}','catalog.screenplay_source_order_receipts','SELECT') allowed`)).rows[0].allowed, false);
    assert.equal((await db.query(`SELECT has_function_privilege('${role}','catalog.screenplay_order_entries_digest(bigint)','EXECUTE') allowed`)).rows[0].allowed, false);
    for (const fn of ['catalog.lock_screenplay_order_sources()', 'catalog.invalidate_screenplay_order()'])
      assert.equal((await db.query(`SELECT has_function_privilege('${role}','${fn}','EXECUTE') allowed`)).rows[0].allowed, false);
    await db.query(`GRANT USAGE ON SCHEMA catalog TO ${role}; SET ROLE ${role}`);
    try {
      await assert.rejects(db.query('SELECT * FROM catalog.screenplay_source_order_receipts'), /permission denied/);
      await assert.rejects(db.query('SELECT * FROM catalog.screenplay_order_entries'), /permission denied/);
      await assert.rejects(db.query("INSERT INTO catalog.screenplay_order_seals(order_revision_id,entry_count,entries_sha256) VALUES(1,0,repeat('a',64))"), /permission denied/);
      await assert.rejects(db.query('UPDATE catalog.screenplay_order_seals SET valid=false'), /permission denied/);
      await assert.rejects(db.query('SELECT catalog.screenplay_order_entries_digest(1)'), /permission denied/);
      await assert.rejects(db.query('SELECT catalog.lock_screenplay_order_sources()'), /permission denied/);
      await assert.rejects(db.query('SELECT catalog.invalidate_screenplay_order()'), /permission denied/);
    } finally { await db.query('RESET ROLE'); }
    // The production ingest login owns the existing catalog source tables; this
    // disposable role receives their equivalent read/row-lock permissions and
    // only the proposed 024 grants. It cannot mutate the extractor registry.
    await db.query("CREATE ROLE tf2_ingest LOGIN PASSWORD 'fixture-only'"); writerCreated = true;
    await db.query("ALTER ROLE tf2_ingest SET default_transaction_isolation='repeatable read'");
    await db.query(`GRANT USAGE ON SCHEMA catalog TO tf2_ingest;
      GRANT SELECT, UPDATE ON catalog.revisions,catalog.gameplay_revisions,catalog.player_event_revisions,catalog.player_chat_revisions TO tf2_ingest;
      GRANT SELECT ON catalog.clips,catalog.gameplay_events,catalog.player_events,catalog.player_chat_entries,catalog.screenplay_order_extractors TO tf2_ingest;
      GRANT SELECT, INSERT ON catalog.screenplay_order_revisions,catalog.screenplay_order_entries,catalog.screenplay_order_seals TO tf2_ingest;
      GRANT USAGE ON SEQUENCE catalog.screenplay_order_revisions_order_revision_id_seq TO tf2_ingest;
      GRANT EXECUTE ON FUNCTION catalog.screenplay_order_entries_digest(bigint) TO tf2_ingest`);
    const writerUrl = new URL(url); writerUrl.username = 'tf2_ingest'; writerUrl.password = 'fixture-only';
    writer = new pg.Client({ connectionString: writerUrl.toString() }); await writer.connect();
    await assert.rejects(writer.query("INSERT INTO catalog.screenplay_order_extractors VALUES(repeat('e',64),true)"), /permission denied/);
    await assert.rejects(writer.query('UPDATE catalog.screenplay_order_extractors SET enabled=false'), /permission denied/);
    await assert.rejects(writer.query('UPDATE catalog.screenplay_order_extractors SET extractor_sha256=extractor_sha256'), /permission denied/);
    const demo = 'a'.repeat(64), hash = bytes => createHash('sha256').update(bytes).digest('hex');
    await db.query('INSERT INTO catalog.screenplay_order_extractors VALUES($1,true)', ['4'.repeat(64)]);
    const manifest = { source: { sha256: demo, incomplete: false }, transmissions: [] };
    const manifestHash = hash(Buffer.from(JSON.stringify(manifest))), emptyAsr = Buffer.from('');
    const finality = { completeness: 'complete', last_certain_tick: null };
    await db.query('INSERT INTO catalog.snapshots(expires_at) VALUES(NULL)');
    await db.query('INSERT INTO catalog.revisions(demo_id,digest,valid_from,manifest) VALUES($1,$2,1,$3)', [demo, hash(JSON.stringify({ manifest: manifestHash, asr: [] })), manifest]);
    const missingInputs = { voice: { sha256: manifestHash }, gameplay: { missing: true }, native: { missing: true }, chat: { missing: true } };
    const selection = await selectScreenplayOrderInputs(db, demo, missingInputs, manifest, finality, emptyAsr);
    assert.deepEqual(selection.selected, { voice: [], gameplay: [], native: [], chat: [] });
    await assert.rejects(selectScreenplayOrderInputs(db, demo, missingInputs, { ...manifest, changed: true }, finality, emptyAsr), /voice source/);
    await db.query("INSERT INTO catalog.screenplay_order_revisions(demo_id,packet_sha256,manifest_sha256,speech_revision_id,completeness,order_extractor_sha256) VALUES($1,$2,$3,1,'complete',$4)", [demo, 'c'.repeat(64), 'd'.repeat(64), '4'.repeat(64)]);
    const epoch = async () => BigInt((await db.query('SELECT epoch FROM catalog.privacy_policy WHERE singleton')).rows[0].epoch);
    const before = await epoch();
    await assert.rejects(db.query("INSERT INTO catalog.screenplay_order_seals(order_revision_id,entry_count,entries_sha256) VALUES(1,1,$1)", [hash('')]), /incomplete screenplay order seal/);
    await assert.rejects(db.query("INSERT INTO catalog.screenplay_order_seals(order_revision_id,entry_count,entries_sha256) VALUES(1,0,$1)", ['9'.repeat(64)]), /incomplete screenplay order seal/);
    await db.query('INSERT INTO catalog.screenplay_order_seals(order_revision_id,entry_count,entries_sha256) VALUES(1,0,$1)', [hash('')]);
    assert.equal(await epoch(), before + 1n);
    assert.equal((await db.query('SELECT count(*)::int n FROM catalog.screenplay_source_order_receipts')).rows[0].n, 1, 'sealed empty is distinct from missing');
    assert.equal((await db.query('SELECT count(*)::int n FROM catalog.screenplay_source_order_builder')).rows[0].n, 0);
    await db.query("INSERT INTO catalog.screenplay_order_entries VALUES(1,1,'voice','fixture')");
    assert.equal((await db.query('SELECT count(*)::int n FROM catalog.screenplay_source_order_receipts')).rows[0].n, 0, 'late insert invalidates seal');
    assert.equal(await epoch(), before + 2n);
    await assert.rejects(db.query('UPDATE catalog.screenplay_order_seals SET valid=true WHERE order_revision_id=1'), /immutable/);
    await db.query("INSERT INTO catalog.gameplay_revisions(demo_id,digest,valid_from,parser_revision,generation,speech_revision_id) VALUES($1,$2,1,$3,1,1)", [demo, 'f'.repeat(64), '1'.repeat(64)]);
    await assert.rejects(selectScreenplayOrderInputs(db, demo, missingInputs, manifest, finality, emptyAsr), /conflicts with active revision/);
    const available = { ...missingInputs, gameplay: { sha256: 'f'.repeat(64), revision: '1'.repeat(64) } };
    await assert.rejects(selectScreenplayOrderInputs(db, demo, available, manifest, finality, emptyAsr), /gameplay source/, 'unattested gameplay is not source-order proof');
    await db.query("UPDATE catalog.gameplay_revisions SET completeness='complete' WHERE demo_id=$1",[demo]);
    assert.deepEqual((await selectScreenplayOrderInputs(db, demo, available, manifest, finality, emptyAsr)).selected.gameplay, [], 'available empty revision is accepted');

    const truncatedDemo = '3'.repeat(64);
    const truncatedManifest = { source: { sha256: truncatedDemo, incomplete: true }, transmissions: [] };
    const truncatedManifestHash = hash(JSON.stringify(truncatedManifest));
    const truncatedSpeech = (await db.query('INSERT INTO catalog.revisions(demo_id,digest,valid_from,manifest) VALUES($1,$2,1,$3) RETURNING revision_id',
      [truncatedDemo, hash(JSON.stringify({ manifest: truncatedManifestHash, asr: [] })), truncatedManifest])).rows[0].revision_id;
    await db.query('INSERT INTO catalog.gameplay_revisions(demo_id,digest,valid_from,parser_revision,generation,speech_revision_id) VALUES($1,$2,1,$3,1,$4)',
      [truncatedDemo, 'f'.repeat(64), '1'.repeat(64), truncatedSpeech]);
    const truncatedInputs = { ...available, voice: { sha256: truncatedManifestHash } };
    await assert.rejects(selectScreenplayOrderInputs(db,truncatedDemo,truncatedInputs,truncatedManifest,
      {completeness:'truncated',last_certain_tick:42},emptyAsr),/gameplay source/);
    await db.query("UPDATE catalog.gameplay_revisions SET completeness='truncated',last_certain_tick=42 WHERE demo_id=$1",[truncatedDemo]);
    assert.deepEqual((await selectScreenplayOrderInputs(db,truncatedDemo,truncatedInputs,truncatedManifest,
      {completeness:'truncated',last_certain_tick:42},emptyAsr)).selected.gameplay,[],'matching witnessed empty prefix is available');
    await assert.rejects(selectScreenplayOrderInputs(db,truncatedDemo,truncatedInputs,truncatedManifest,
      {completeness:'truncated',last_certain_tick:41},emptyAsr),/gameplay source/);
    for(const [completeness,tick] of [['complete',42],['truncated',null],[null,42],['guess',null]])
      await assert.rejects(db.query('UPDATE catalog.gameplay_revisions SET completeness=$1,last_certain_tick=$2 WHERE demo_id=$3',[completeness,tick,truncatedDemo]),/gameplay_finality/);
    await assert.rejects(selectScreenplayOrderInputs(db, truncatedDemo, { ...truncatedInputs, gameplay: { ...truncatedInputs.gameplay, sha256: 'e'.repeat(64) } },
      truncatedManifest, { completeness: 'truncated', last_certain_tick: 42 }, emptyAsr), /gameplay source/);

    // Finality is source authority: changing and restoring it revokes the
    // old seal permanently. A fresh source-bound order revision is required.
    const sealPrefix = async packetHash => {
      const id=(await db.query(`INSERT INTO catalog.screenplay_order_revisions
        (demo_id,packet_sha256,manifest_sha256,speech_revision_id,gameplay_revision_id,completeness,last_certain_tick,order_extractor_sha256)
        SELECT $1,$2,$3,$4,gameplay_revision_id,'truncated',42,$5
        FROM catalog.gameplay_revisions WHERE demo_id=$1 RETURNING order_revision_id`,
        [truncatedDemo,packetHash,truncatedManifestHash,truncatedSpeech,'4'.repeat(64)])).rows[0].order_revision_id;
      await db.query('INSERT INTO catalog.screenplay_order_seals(order_revision_id,entry_count,entries_sha256) VALUES($1,0,$2)',[id,hash('')]);
      return id;
    };
    const prefixSeal=await sealPrefix('a'.repeat(64));
    assert.equal((await db.query('SELECT count(*)::int n FROM catalog.screenplay_source_order_receipts WHERE demo_id=$1',[truncatedDemo])).rows[0].n,1);
    await db.query('UPDATE catalog.gameplay_revisions SET last_certain_tick=43 WHERE demo_id=$1',[truncatedDemo]);
    assert.equal((await db.query('SELECT valid FROM catalog.screenplay_order_seals WHERE order_revision_id=$1',[prefixSeal])).rows[0].valid,false);
    await db.query('UPDATE catalog.gameplay_revisions SET last_certain_tick=42 WHERE demo_id=$1',[truncatedDemo]);
    assert.equal((await db.query('SELECT count(*)::int n FROM catalog.screenplay_source_order_receipts WHERE demo_id=$1',[truncatedDemo])).rows[0].n,0,'restoring evidence cannot revive revoked authority');
    await assert.rejects(db.query('UPDATE catalog.screenplay_order_seals SET valid=true WHERE order_revision_id=$1',[prefixSeal]),/immutable/);
    await sealPrefix('b'.repeat(64));
    assert.equal((await db.query('SELECT count(*)::int n FROM catalog.screenplay_source_order_receipts WHERE demo_id=$1',[truncatedDemo])).rows[0].n,1,'fresh exact revision can be sealed after revalidation');

    const secondDemo = '2'.repeat(64);
    const secondManifest = { source: { sha256: secondDemo, incomplete: false }, transmissions: [{ id: 't1' }, { id: 't2' }] };
    const voice = Buffer.from(JSON.stringify(secondManifest));
    const audioHash = '5'.repeat(64);
    const predictions = secondManifest.transmissions.map(t => ({ schema_version: 1, status: 'ok', transmission_id: t.id, input_sha256: audioHash, text: '', words: [] }));
    const asrBytes = Buffer.from(predictions.map(p => JSON.stringify(p)).join('\n') + '\n');
    const speechDigest = hash(JSON.stringify({ manifest: hash(voice), asr: predictions.map(p => [p.transmission_id, audioHash, p]) }));
    await db.query('INSERT INTO catalog.revisions(demo_id,digest,valid_from,manifest) VALUES($1,$2,1,$3)', [secondDemo, speechDigest, secondManifest]);
    const secondSpeech = (await db.query('SELECT revision_id FROM catalog.revisions WHERE demo_id=$1', [secondDemo])).rows[0].revision_id;
    const selectedClip = `${secondDemo}_${speechDigest}_t2`;
    for (const [i, transmission] of secondManifest.transmissions.entries()) await db.query(`INSERT INTO catalog.clips(revision_id,clip_id,audio_path,duration_ms,audio_bytes,audio_sha256,source)
      VALUES($1,$2,'fixture.wav',1,1,$3,$4)`, [secondSpeech, `${secondDemo}_${speechDigest}_${transmission.id}`, audioHash, { transmission, asr: predictions[i] }]);
    const gameplay = Buffer.from(JSON.stringify({schema_version:2,source:{sha256:secondDemo,parser_revision:'6'.repeat(64),completeness:'complete',last_certain_tick:null}}));
    const gameplayId = (await db.query('INSERT INTO catalog.gameplay_revisions(demo_id,digest,valid_from,parser_revision,generation,speech_revision_id) VALUES($1,$2,1,$3,1,$4) RETURNING gameplay_revision_id', [secondDemo, hash(gameplay), '6'.repeat(64), secondSpeech])).rows[0].gameplay_revision_id;
    await db.query("UPDATE catalog.gameplay_revisions SET completeness='complete' WHERE gameplay_revision_id=$1",[gameplayId]);
    const extractor = '4'.repeat(64);
    const packet = { schema_version: 1, demo_sha256: secondDemo, order_extractor_sha256: extractor,
      completeness: 'complete', last_certain_tick: null,
      order_basis: 'parsed_command_message_frame_then_deterministic_family_id_v1',
      coordinate_basis: 'one_based_outer_command_and_non_nop_message_vector',
      same_message_tie_basis: 'deterministic_frame_then_family_and_id_not_physical_chronology',
      inputs: { voice: { sha256: hash(voice), revision: '0.3.0', count: 2 }, gameplay: { sha256: hash(gameplay), revision: '6'.repeat(64), count: 0 }, native: { missing: true }, chat: { missing: true } },
      entries: ['t1', 't2'].map((id, i) => ({ family: 'voice', id, source_event_order: i + 1,
        coordinate: { packet_index: i + 1, message_index: 1, demo_tick: i, packet_start_bit: i * 8, packet_end_bit: (i + 1) * 8 },
        frame_index: 0, basis: 'packet_arrival_not_speech_onset', tie_ordinal: 1 })) };
    const packetBytes = Buffer.from(JSON.stringify(packet));
    const args = { databaseUrl: writerUrl.toString(), packetBytes, sourceBytes: { voice, gameplay }, asrBytes, expectedAsrSha256: hash(asrBytes), expectedPacketSha256: hash(packetBytes),
      expectedDemoSha256: secondDemo, expectedExtractorSha256: extractor,
      expectedSelection: { speech_revision_id: secondSpeech, gameplay: { revision_id: gameplayId, digest: hash(gameplay), generation: 1, speech_revision_id: secondSpeech }, native: null, chat: null },
      expectedInputs: { voice: { sha256: hash(voice) }, gameplay: { sha256: hash(gameplay) }, native: { missing: true }, chat: { missing: true } } };
    // Hold the actual writer inside its seal INSERT after it has read the pin.
    // An administrator disabling the pin must wait for that entire publisher
    // transaction, then invalidate the freshly committed seal.
    const racedPacket = Buffer.from(`${packetBytes.toString('utf8')} `);
    const racedArgs = { ...args, packetBytes: racedPacket, expectedPacketSha256: hash(racedPacket) };
    await db.query(`CREATE FUNCTION catalog.order_test_seal_wait() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN PERFORM pg_advisory_xact_lock(11223344); RETURN NEW; END $$;
      CREATE TRIGGER order_test_seal_wait BEFORE INSERT ON catalog.screenplay_order_seals
      FOR EACH ROW EXECUTE FUNCTION catalog.order_test_seal_wait()`);
    await db.query('BEGIN');
    let sentinelHeld = true;
    const admin = new pg.Client({ connectionString: url }); await admin.connect();
    try {
      await db.query('SELECT pg_advisory_xact_lock(11223344)');
      const publishing = publishScreenplayOrder(racedArgs);
      let blocked = false;
      for (let i = 0; i < 120 && !blocked; i++) {
        blocked = (await db.query("SELECT EXISTS(SELECT FROM pg_locks WHERE locktype='advisory' AND objid=11223344 AND NOT granted) blocked")).rows[0].blocked;
        if (!blocked) await new Promise(resolve => setTimeout(resolve, 25));
      }
      assert.equal(blocked, true, 'actual publisher reaches seal with lock held');
      const disabling = admin.query('UPDATE catalog.screenplay_order_extractors SET enabled=false WHERE extractor_sha256=$1', [extractor]);
      blocked = false;
      for (let i = 0; i < 120 && !blocked; i++) {
        blocked = (await db.query("SELECT EXISTS(SELECT FROM pg_locks WHERE locktype='advisory' AND objid<>11223344 AND NOT granted) blocked")).rows[0].blocked;
        if (!blocked) await new Promise(resolve => setTimeout(resolve, 25));
      }
      assert.equal(blocked, true, 'admin waits for actual publisher');
      await db.query('COMMIT'); sentinelHeld = false;
      const raced = await publishing; assert.equal(raced.unchanged, false);
      await disabling;
      assert.equal((await db.query('SELECT valid FROM catalog.screenplay_order_seals WHERE order_revision_id=$1', [raced.orderRevisionId])).rows[0].valid, false);
      await db.query('UPDATE catalog.screenplay_order_extractors SET enabled=true WHERE extractor_sha256=$1', [extractor]);
      await assert.rejects(publishScreenplayOrder(racedArgs), /not sealed/, 'disabled receipt cannot revive');
    } finally {
      if (sentinelHeld) await db.query('ROLLBACK');
      await admin.end();
      await db.query('DROP TRIGGER order_test_seal_wait ON catalog.screenplay_order_seals; DROP FUNCTION catalog.order_test_seal_wait()');
    }
    assert.equal((await publishScreenplayOrder(args)).unchanged, false);
    assert.equal((await publishScreenplayOrder(args)).unchanged, true, 'retry is a no-op');
    assert.equal((await db.query('SELECT count(*)::int n FROM catalog.screenplay_source_order_receipts WHERE demo_id=$1', [secondDemo])).rows[0].n, 1);
    const placed = await db.query('SELECT persisted_id,source_event_order::int FROM catalog.screenplay_source_order_builder WHERE demo_id=$1 ORDER BY source_event_order', [secondDemo]);
    assert.deepEqual(placed.rows, [{ persisted_id: `${secondDemo}_${speechDigest}_t1`, source_event_order: 1 }, { persisted_id: selectedClip, source_event_order: 2 }]);
    await assert.rejects(publishScreenplayOrder({ ...args, sourceBytes: { voice: Buffer.from('changed') } }), /available voice/);
    const equivalentVoice = Buffer.from(`${voice.toString('utf8')}\n`);
    const equivalentPacket = Buffer.from(JSON.stringify({ ...packet, inputs: { ...packet.inputs, voice: { ...packet.inputs.voice, sha256: hash(equivalentVoice) } } }));
    await assert.rejects(publishScreenplayOrder({ ...args, packetBytes: equivalentPacket, expectedPacketSha256: hash(equivalentPacket),
      sourceBytes: { voice: equivalentVoice, gameplay }, expectedInputs: { ...args.expectedInputs, voice: { sha256: hash(equivalentVoice) } } }), /speech composite digest mismatch/);
    await assert.rejects(publishScreenplayOrder({ ...args, asrBytes: Buffer.from('changed') }), /pinned ASR/);
    scratch = await mkdtemp(join(process.cwd(), '.screenplay-order-fixture-'));
    const write = async (name, bytes) => { const path = join(scratch, name); await writeFile(path, bytes); return path; };
    const nativeDisposition = Buffer.from(JSON.stringify({ schema_version: 1, demo_sha256: secondDemo, family: 'native', state: 'unavailable', reason: 'unsupported_format', producer_revision: 'test' }));
    const chatDisposition = Buffer.from(JSON.stringify({ schema_version: 1, demo_sha256: secondDemo, family: 'chat', state: 'unavailable', reason: 'not_present_in_format', producer_revision: 'test' }));
    const receipt = { schema_version: 1, demo_sha256: secondDemo, source: { sha256: secondDemo, bytes: 1, verified_before: true, verified_after: true },
      producer: { image: 'fixture', source_revision: 'fixture', extractor_sha256: extractor, batch_sha256: '7'.repeat(64) },
      order: { sha256: hash(packetBytes) }, inputs: { voice: { sha256: hash(voice), asr_sha256: hash(asrBytes) }, gameplay: { state: 'available', sha256: hash(gameplay) },
        native: { state: 'missing', reason: 'unsupported_format', attestation_sha256: hash(nativeDisposition) },
        chat: { state: 'missing', reason: 'not_present_in_format', attestation_sha256: hash(chatDisposition) } }, selection: args.expectedSelection };
    const receiptBytes = Buffer.from(JSON.stringify(receipt));
    const receiptPath = await write('receipt.json', receiptBytes);
    const cliArgs = [fileURLToPath(new URL('./screenplay-order-cli.mjs', import.meta.url)), '--receipt', receiptPath, '--receipt-sha256', hash(receiptBytes),
      '--packet', await write('packet.json', packetBytes), '--voice', await write('voice.json', voice), '--asr', await write('asr.jsonl', asrBytes), '--gameplay', await write('gameplay.json', gameplay),
      '--native-unavailable', await write('native.json', nativeDisposition), '--chat-unavailable', await write('chat.json', chatDisposition)];
    const runCli = () => promisify(execFile)(process.execPath, cliArgs, { env: { ...process.env, DATABASE_URL: writerUrl.toString() } });
    assert.equal(JSON.parse((await runCli()).stdout).unchanged, true, 'trusted CLI receipt replays same order');
    await writeFile(join(scratch, 'gameplay.json'), 'mutated');
    await assert.rejects(runCli(), /invalid available gameplay/);
    const indexedRevision = (await db.query(`INSERT INTO catalog.screenplay_order_revisions
      (demo_id,packet_sha256,manifest_sha256,speech_revision_id,gameplay_revision_id,completeness,order_extractor_sha256)
      VALUES($1,$2,$3,$4,$5,'complete',$6) RETURNING order_revision_id`, [secondDemo, '8'.repeat(64), hash(voice), secondSpeech, gameplayId, extractor])).rows[0].order_revision_id;
    await db.query(`INSERT INTO catalog.screenplay_order_entries(order_revision_id,source_event_order,family,persisted_id)
      SELECT $1,n,'voice','synthetic-'||n FROM generate_series(1,10000) n`, [indexedRevision]);
    await db.query('ANALYZE catalog.screenplay_order_entries');
    const plan = (await db.query(`EXPLAIN (ANALYZE,BUFFERS,FORMAT JSON) SELECT persisted_id,source_event_order
      FROM catalog.screenplay_order_entries WHERE order_revision_id=$1 AND source_event_order>$2 ORDER BY source_event_order LIMIT 2`, [indexedRevision, 9000])).rows[0]['QUERY PLAN'][0].Plan;
    const nodes = function* walk(node) { yield node; for (const child of node.Plans ?? []) yield* walk(child); };
    const allNodes = [...nodes(plan)];
    assert.ok(allNodes.some(node => /Index.*Scan/.test(node['Node Type']) && /source_event_order/.test(node['Index Cond'] ?? '')), 'cursor uses indexed order range');
    assert.ok(!allNodes.some(node => node['Node Type'] === 'Sort'), 'range scan needs no sort');
    t.diagnostic(`synthetic 10,000-row cursor plan: ${JSON.stringify(plan)}`);
    await assert.rejects(publishScreenplayOrder({ ...args, expectedSelection: { ...args.expectedSelection, speech_revision_id: '999999' } }), /stale speech selection/);
    await db.query('BEGIN');
    let committedMutation = false;
    try {
      await db.query("UPDATE catalog.clips SET transcript='changed' WHERE clip_id=$1", [selectedClip]);
      const raced = publishScreenplayOrder(args).then(() => null, error => error);
      let blocked = false;
      for (let i = 0; i < 80 && !blocked; i++) {
        blocked = (await db.query("SELECT EXISTS(SELECT FROM pg_locks WHERE locktype='advisory' AND NOT granted) blocked")).rows[0].blocked;
        if (!blocked) await new Promise(resolve => setTimeout(resolve, 25));
      }
      assert.equal(blocked, true, 'publisher waits for concurrent source mutation');
      await db.query('COMMIT'); committedMutation = true;
      assert.match((await raced)?.message ?? '', /not sealed/, 'committed mutation invalidates before publisher proceeds');
    } finally {
      if (!committedMutation) await db.query('ROLLBACK');
    }
    assert.equal((await db.query('SELECT count(*)::int n FROM catalog.screenplay_source_order_receipts WHERE demo_id=$1', [secondDemo])).rows[0].n, 0, 'source mutation invalidates order');
    await assert.rejects(publishScreenplayOrder(args), /not sealed/);
    // An administrative disable wins first: the writer must wait on 024's
    // shared advisory lock and then observe the committed denial.
    await db.query('BEGIN');
    let disableCommitted = false;
    try {
      await db.query('UPDATE catalog.screenplay_order_extractors SET enabled=false WHERE extractor_sha256=$1', [extractor]);
      const pending = publishScreenplayOrder(args).then(() => null, error => error);
      let blocked = false;
      for (let i = 0; i < 80 && !blocked; i++) {
        blocked = (await db.query("SELECT EXISTS(SELECT FROM pg_locks WHERE locktype='advisory' AND NOT granted) blocked")).rows[0].blocked;
        if (!blocked) await new Promise(resolve => setTimeout(resolve, 25));
      }
      assert.equal(blocked, true, 'ingest waits while admin disables pin');
      await db.query('COMMIT'); disableCommitted = true;
      assert.match((await pending)?.message ?? '', /not approved/);
    } finally { if (!disableCommitted) await db.query('ROLLBACK'); }
    await db.query('UPDATE catalog.screenplay_order_extractors SET enabled=true WHERE extractor_sha256=$1', [extractor]);
    // In the other ordering, the writer's transaction reads while holding the
    // lock; the admin update must wait until that transaction commits.
    await writer.query('BEGIN ISOLATION LEVEL READ COMMITTED');
    let writerCommitted = false;
    try {
      await writer.query("SELECT pg_advisory_xact_lock(hashtext('tf2-catalog-publish'))");
      assert.equal((await writer.query('SELECT 1 FROM catalog.screenplay_order_extractors WHERE extractor_sha256=$1 AND enabled', [extractor])).rowCount, 1);
      const admin = new pg.Client({ connectionString: url }); await admin.connect();
      try {
        const pending = admin.query('UPDATE catalog.screenplay_order_extractors SET enabled=false WHERE extractor_sha256=$1', [extractor]);
        let blocked = false;
        for (let i = 0; i < 80 && !blocked; i++) {
          blocked = (await db.query("SELECT EXISTS(SELECT FROM pg_locks WHERE locktype='advisory' AND NOT granted) blocked")).rows[0].blocked;
          if (!blocked) await new Promise(resolve => setTimeout(resolve, 25));
        }
        assert.equal(blocked, true, 'admin waits for ingest allowlist read');
        await writer.query('COMMIT'); writerCommitted = true;
        await pending;
      } finally { await admin.end(); }
    } finally { if (!writerCommitted) await writer.query('ROLLBACK'); }
    await db.query('UPDATE catalog.screenplay_order_extractors SET enabled=true WHERE extractor_sha256=$1', [extractor]);
    // This private synthetic seal gives the extractor revocation a live target.
    await db.query('INSERT INTO catalog.screenplay_order_seals(order_revision_id,entry_count,entries_sha256) VALUES($1,10000,catalog.screenplay_order_entries_digest($1))', [indexedRevision]);
    await db.query('UPDATE catalog.screenplay_order_extractors SET enabled=false WHERE extractor_sha256=$1', [extractor]);
    assert.equal((await db.query('SELECT count(*)::int n FROM catalog.screenplay_source_order_receipts WHERE demo_id=$1', [secondDemo])).rows[0].n, 0);
    assert.equal((await db.query('SELECT valid FROM catalog.screenplay_order_seals WHERE order_revision_id=$1', [indexedRevision])).rows[0].valid, false);
    await assert.rejects(publishScreenplayOrder(args), /not approved/);
  } finally {
    if (scratch) await rm(scratch, { recursive: true, force: true });
    if (writer) await writer.end();
    if (connected) {
      if (ownsSchemas) await db.query('DROP SCHEMA serve CASCADE; DROP SCHEMA catalog CASCADE');
      if (created) {
        await db.query(`ALTER DEFAULT PRIVILEGES REVOKE SELECT ON TABLES FROM ${role}`);
        await db.query(`ALTER DEFAULT PRIVILEGES REVOKE EXECUTE ON FUNCTIONS FROM ${role}`);
        await db.query(`DROP ROLE ${role}`);
      }
      if (writerCreated) await db.query('DROP ROLE tf2_ingest');
      await db.end();
    }
  }
});
