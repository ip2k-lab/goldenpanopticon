import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';

// Called inside the shared catalog-publisher advisory lock and transaction.
// Packet bytes and independent producer pins must already be validated.
export async function selectScreenplayOrderInputs(client, demoId, inputs, manifest, finality, asrBytes) {
  if (!finality || !['complete', 'truncated'].includes(finality.completeness) ||
      (finality.completeness === 'complete' && finality.last_certain_tick !== null) ||
      (finality.completeness === 'truncated' && (!Number.isSafeInteger(finality.last_certain_tick) ||
        finality.last_certain_tick < 0 || finality.last_certain_tick > 4294967295)) ||
      manifest?.source?.sha256 !== demoId || manifest.source.incomplete !== (finality.completeness === 'truncated') ||
      !Array.isArray(manifest.transmissions) || !Buffer.isBuffer(asrBytes))
    throw Error('missing order finality');
  const speech = await client.query(
    `SELECT revision_id,digest,manifest=$2::jsonb AS manifest_matches
       FROM catalog.revisions WHERE demo_id=$1 AND valid_to IS NULL FOR SHARE`,
    [demoId, JSON.stringify(manifest)],
  );
  if (speech.rowCount !== 1 || !speech.rows[0].manifest_matches || !inputs.voice || inputs.voice.missing)
    throw Error('voice source does not match selected speech revision');
  const speechRevision = speech.rows[0];
  const clips = await client.query(
    `SELECT source->'transmission'->>'id' AS source_id,source->'transmission' AS transmission,
       source->'asr' AS asr,audio_sha256,clip_id AS persisted_id
       FROM catalog.clips WHERE revision_id=$1`, [speechRevision.revision_id],
  );
  const clipById = new Map(clips.rows.map(row => [row.source_id, row]));
  if (clipById.size !== clips.rowCount || clipById.size !== manifest.transmissions.length) throw Error('speech source coverage mismatch');
  const predictions = new Map();
  for (const line of asrBytes.toString('utf8').split('\n').filter(Boolean)) {
    const x = JSON.parse(line);
    if (x.schema_version === 1 && x.status === 'ok') predictions.set(JSON.stringify([x.transmission_id, x.input_sha256]), x);
  }
  const seenTransmissions = new Set();
  const composite = manifest.transmissions.map(transmission => {
    if (!transmission || seenTransmissions.has(transmission.id)) throw Error('duplicate speech transmission');
    seenTransmissions.add(transmission.id);
    const row = clipById.get(transmission.id);
    if (!row || !isDeepStrictEqual(row.transmission, transmission)) throw Error('speech transmission mismatch');
    const asr = predictions.get(JSON.stringify([transmission.id, row.audio_sha256]));
    if (!asr || !isDeepStrictEqual(asr, row.asr)) throw Error('speech ASR mismatch');
    return [transmission.id, row.audio_sha256, asr];
  });
  const digest = createHash('sha256').update(JSON.stringify({ manifest: inputs.voice.sha256, asr: composite })).digest('hex');
  if (digest !== speechRevision.digest) throw Error('speech composite digest mismatch');
  const selected = { voice: clips.rows.map(row => {
    if (typeof row.source_id !== 'string' || row.persisted_id !== `${demoId}_${speechRevision.digest}_${row.source_id}`)
      throw Error('invalid speech catalog ID');
    return { sourceId: row.source_id, persistedId: row.persisted_id };
  }) };
  const revisionIds = { voice: speechRevision.revision_id };
  const bindings = {};
  const specs = [
    ['gameplay', 'catalog.gameplay_revisions', 'gameplay_revision_id', 'catalog.gameplay_events', 'event_id', 'parser_revision'],
    ['native', 'catalog.player_event_revisions', 'player_event_revision_id', 'catalog.player_events', 'event_id', 'extractor_revision'],
    ['chat', 'catalog.player_chat_revisions', 'chat_revision_id', 'catalog.player_chat_entries', 'chat_id', 'parser_revision'],
  ];
  for (const [family, revisions, revisionKey, events, eventKey, sourceRevision] of specs) {
    const input = inputs[family];
    if (!input || typeof input !== 'object') throw Error(`missing ${family} input state`);
    // Identifiers above are fixed source constants, never packet-supplied SQL.
    const active = await client.query(
      `SELECT ${revisionKey} AS id,digest,generation,speech_revision_id,${sourceRevision} AS source_revision,
         completeness,last_certain_tick FROM ${revisions}
       WHERE demo_id=$1 AND valid_to IS NULL FOR SHARE`, [demoId],
    );
    if (active.rowCount > 1) throw Error(`ambiguous ${family} revision`);
    if (input.missing === true) {
      if (active.rowCount !== 0) throw Error(`missing ${family} conflicts with active revision`);
      selected[family] = []; revisionIds[family] = null; bindings[family] = null; continue;
    }
    if (active.rowCount !== 1 || active.rows[0].digest !== input.sha256 || active.rows[0].source_revision !== input.revision ||
        active.rows[0].completeness !== finality.completeness ||
        String(active.rows[0].last_certain_tick) !== String(finality.last_certain_tick) ||
        String(active.rows[0].speech_revision_id) !== String(speechRevision.revision_id))
      throw Error(`${family} source does not match selected revision`);
    const revision = active.rows[0];
    const rows = await client.query(`SELECT ${eventKey} AS id FROM ${events} WHERE ${revisionKey}=$1`, [revision.id]);
    selected[family] = rows.rows.map(({ id }) => {
      if (family !== 'gameplay') return { sourceId: id, persistedId: id };
      const prefix = `${revision.digest}_`;
      if (!id.startsWith(prefix) || id.length === prefix.length) throw Error('invalid gameplay catalog ID');
      return { sourceId: id.slice(prefix.length), persistedId: id };
    });
    revisionIds[family] = revision.id;
    bindings[family] = { revision_id: revision.id, digest: revision.digest, generation: revision.generation, speech_revision_id: revision.speech_revision_id };
  }
  return { selected, revisionIds, bindings, speechDigest: speechRevision.digest };
}
