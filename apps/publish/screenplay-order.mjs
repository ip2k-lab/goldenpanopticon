import pg from 'pg';
import { createHash } from 'node:crypto';
import { verifyScreenplayOrderPacket } from './screenplay-order-packet.mjs';
import { selectScreenplayOrderInputs } from './screenplay-order-catalog.mjs';
import { matchScreenplayOrder } from './screenplay-order-match.mjs';

// Caller supplies independently trusted packet, extractor and readiness pins.
// No catalog changes are made unless every selected source has one witness.
export async function publishScreenplayOrder({ databaseUrl, packetBytes, sourceBytes, asrBytes, expectedAsrSha256, expectedPacketSha256, expectedDemoSha256, expectedExtractorSha256, expectedInputs, expectedSelection }) {
  if (!databaseUrl || !Buffer.isBuffer(asrBytes) || !/^[a-f0-9]{64}$/.test(expectedAsrSha256 ?? '') ||
      createHash('sha256').update(asrBytes).digest('hex') !== expectedAsrSha256) throw Error('database URL and pinned ASR required');
  const packet = verifyScreenplayOrderPacket({ packetBytes, sourceBytes, expectedPacketSha256, expectedDemoSha256, expectedExtractorSha256, expectedInputs });
  const manifest = JSON.parse(sourceBytes.voice.toString('utf8'));
  const client = new pg.Client({ connectionString: databaseUrl });
  await client.connect();
  try {
    // The allowlist read must see commits made while waiting for the lock, even
    // when the ingest login has a stronger default isolation level.
    await client.query('BEGIN ISOLATION LEVEL READ COMMITTED');
    await client.query("SELECT pg_advisory_xact_lock(hashtext('tf2-catalog-publish'))");
    // Extractor mutations take the same transaction advisory lock in 024.
    // A plain read avoids granting the ingest role authority to update pins.
    const approved = await client.query('SELECT 1 FROM catalog.screenplay_order_extractors WHERE extractor_sha256=$1 AND enabled', [expectedExtractorSha256]);
    if (approved.rowCount !== 1) throw Error('order extractor is not approved');
    const { selected, revisionIds, bindings } = await selectScreenplayOrderInputs(client, expectedDemoSha256, packet.inputs, manifest, packet, asrBytes);
    if (!expectedSelection || String(expectedSelection.speech_revision_id) !== String(revisionIds.voice))
      throw Error('stale speech selection');
    for (const family of ['gameplay', 'native', 'chat']) {
      const expected = expectedSelection[family], actual = bindings[family];
      if ((expected === null) !== (actual === null) || (actual !== null &&
          (!expected || ['revision_id', 'digest', 'generation', 'speech_revision_id'].some(key => String(expected[key]) !== String(actual[key])))))
        throw Error(`stale ${family} selection`);
    }
    const entries = matchScreenplayOrder(packet.entries, selected);
    const binding = [expectedDemoSha256, expectedPacketSha256, packet.inputs.voice.sha256, revisionIds.voice,
      revisionIds.gameplay, revisionIds.native, revisionIds.chat];
    const existing = await client.query(`SELECT o.order_revision_id,s.valid FROM catalog.screenplay_order_revisions o
      LEFT JOIN catalog.screenplay_order_seals s USING(order_revision_id)
      WHERE o.demo_id=$1 AND o.packet_sha256=$2 AND o.manifest_sha256=$3 AND o.speech_revision_id=$4
        AND o.gameplay_revision_id IS NOT DISTINCT FROM $5::bigint
        AND o.player_event_revision_id IS NOT DISTINCT FROM $6::bigint AND o.chat_revision_id IS NOT DISTINCT FROM $7::bigint`, binding);
    if (existing.rowCount) {
      if (existing.rowCount !== 1 || existing.rows[0].valid !== true) throw Error('existing order receipt is not sealed');
      const stored = await client.query(`SELECT family,persisted_id,source_event_order::text FROM catalog.screenplay_order_entries
        WHERE order_revision_id=$1 ORDER BY source_event_order`, [existing.rows[0].order_revision_id]);
      if (stored.rows.length !== entries.length || stored.rows.some((row, i) => row.family !== entries[i].family ||
          row.persisted_id !== entries[i].persistedId || row.source_event_order !== String(entries[i].sourceEventOrder)))
        throw Error('existing order receipt does not match witnesses');
      await client.query('COMMIT');
      return { unchanged: true, orderRevisionId: existing.rows[0].order_revision_id };
    }
    const conflict = await client.query(`SELECT 1 FROM catalog.screenplay_order_revisions o
      JOIN catalog.screenplay_order_seals s USING(order_revision_id)
      WHERE s.valid AND o.demo_id=$1 AND o.speech_revision_id=$2
        AND o.gameplay_revision_id IS NOT DISTINCT FROM $3::bigint
        AND o.player_event_revision_id IS NOT DISTINCT FROM $4::bigint AND o.chat_revision_id IS NOT DISTINCT FROM $5::bigint`,
      [expectedDemoSha256, revisionIds.voice, revisionIds.gameplay, revisionIds.native, revisionIds.chat]);
    if (conflict.rowCount) throw Error('another sealed order already binds these source revisions');
    const inserted = await client.query(`INSERT INTO catalog.screenplay_order_revisions
      (demo_id,packet_sha256,manifest_sha256,speech_revision_id,gameplay_revision_id,player_event_revision_id,chat_revision_id,completeness,last_certain_tick,order_extractor_sha256)
      VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING order_revision_id`, [...binding, packet.completeness, packet.last_certain_tick, expectedExtractorSha256]);
    const id = inserted.rows[0].order_revision_id;
    await client.query(`INSERT INTO catalog.screenplay_order_entries(order_revision_id,source_event_order,family,persisted_id)
      SELECT $1,e.source_event_order,e.family,e.persisted_id FROM jsonb_to_recordset($2::jsonb)
      AS e(source_event_order bigint,family text,persisted_id text)`, [id, JSON.stringify(entries.map(e => ({ source_event_order: e.sourceEventOrder, family: e.family, persisted_id: e.persistedId })))]);
    const entriesDigest = createHash('sha256').update(entries.map(e => `${e.sourceEventOrder}:${e.family}:${e.persistedId}\n`).join('')).digest('hex');
    await client.query('INSERT INTO catalog.screenplay_order_seals(order_revision_id,entry_count,entries_sha256) VALUES($1,$2,$3)', [id, entries.length, entriesDigest]);
    await client.query('COMMIT');
    return { unchanged: false, orderRevisionId: id };
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    throw error;
  } finally {
    await client.end();
  }
}
