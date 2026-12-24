import { test } from 'node:test';
import { strict as assert } from 'node:assert';
import { createHash } from 'node:crypto';
import { verifyScreenplayOrderPacket } from './screenplay-order-packet.mjs';

const hash = bytes => createHash('sha256').update(bytes).digest('hex');
function fixture() {
  const voice = Buffer.from('manifest bytes'), native = Buffer.from('empty native sidecar');
  const packet = {
    schema_version: 1, demo_sha256: 'a'.repeat(64), order_extractor_sha256: 'b'.repeat(64),
    completeness: 'complete', last_certain_tick: null,
    order_basis: 'parsed_command_message_frame_then_deterministic_family_id_v1',
    coordinate_basis: 'one_based_outer_command_and_non_nop_message_vector',
    same_message_tie_basis: 'deterministic_frame_then_family_and_id_not_physical_chronology',
    inputs: { voice: { sha256: hash(voice), revision: '0.3.0', count: 1 }, gameplay: { missing: true },
      native: { sha256: hash(native), revision: 'sha256:binary', count: 0 }, chat: { missing: true } },
    entries: [{ family: 'voice', id: 't1', source_event_order: 1, coordinate: { packet_index: 1, message_index: 1, demo_tick: 0, packet_start_bit: 0, packet_end_bit: 8 }, frame_index: 0, basis: 'packet_arrival_not_speech_onset', tie_ordinal: 1 }],
  };
  const args = { sourceBytes: { voice, native }, expectedDemoSha256: packet.demo_sha256,
    expectedExtractorSha256: packet.order_extractor_sha256,
    expectedInputs: { voice: { sha256: hash(voice) }, gameplay: { missing: true }, native: { sha256: hash(native) }, chat: { missing: true } } };
  const run = () => { const packetBytes = Buffer.from(JSON.stringify(packet)); return verifyScreenplayOrderPacket({ ...args, packetBytes, expectedPacketSha256: hash(packetBytes) }); };
  return { packet, args, run };
}
test('requires independently pinned bytes and preserves verified-empty family', () => {
  const f = fixture(); assert.equal(f.run().inputs.native.count, 0);
  f.args.sourceBytes.native = Buffer.from('different'); assert.throws(f.run, /invalid available native/);
});
test('rejects missing as empty, wrong counts, duplicates and changed expected identity', () => {
  let f = fixture(); f.args.expectedInputs.gameplay = { sha256: 'd'.repeat(64) }; assert.throws(f.run, /invalid available gameplay/);
  f = fixture(); f.packet.inputs.voice.count = 2; assert.throws(f.run, /invalid available voice/);
  f = fixture(); f.packet.entries.push({ ...f.packet.entries[0], source_event_order: 2 }); assert.throws(f.run, /duplicate source witness/);
  f = fixture(); f.args.expectedExtractorSha256 = 'c'.repeat(64); assert.throws(f.run, /header/);
  f = fixture(); f.packet.inputs.unrecognized = { missing: true }; assert.throws(f.run, /header/);
});

test('gameplay prefix requires the same original, parser and terminal command as order', () => {
  const f = fixture();
  f.packet.completeness = 'truncated'; f.packet.last_certain_tick = 42;
  const sidecar = { schema_version: 2, source: { sha256: f.packet.demo_sha256,
    parser_revision: 'c'.repeat(64), completeness: 'truncated', last_certain_tick: 42 } };
  const install = () => {
    const bytes = Buffer.from(JSON.stringify(sidecar));
    f.args.sourceBytes.gameplay = bytes;
    f.args.expectedInputs.gameplay = { sha256: hash(bytes) };
    f.packet.inputs.gameplay = { sha256: hash(bytes), revision: 'c'.repeat(64), count: 0 };
  };
  install(); assert.equal(f.run().inputs.voice.count, 1);
  for (const [key, bad] of [['sha256', 'd'.repeat(64)], ['parser_revision', 'd'.repeat(64)],
    ['completeness', 'complete'], ['last_certain_tick', 41], ['last_certain_tick', null]]) {
    const original = sidecar.source[key]; sidecar.source[key] = bad; install();
    assert.throws(f.run, /gameplay.*finality|gameplay finality/);
    sidecar.source[key] = original;
  }
  delete sidecar.source.completeness; install(); assert.throws(f.run, /gameplay finality/);
});

test('server-log chat basis is accepted only for the chat family', () => {
  const chat = Buffer.from('chat sidecar');
  let f = fixture();
  f.packet.inputs.chat = { sha256: hash(chat), revision: 'e'.repeat(64), count: 1 };
  f.args.sourceBytes.chat = chat; f.args.expectedInputs.chat = { sha256: hash(chat) };
  f.packet.entries.push({ family: 'chat', id: 'c1', source_event_order: 2, coordinate: { packet_index: 1, message_index: 1, demo_tick: 0, packet_start_bit: 0, packet_end_bit: 8 }, frame_index: null, basis: 'server_log_wall_clock_estimate', tie_ordinal: 2 });
  assert.equal(f.run().inputs.chat.count, 1);
  f = fixture(); f.packet.entries[0].basis = 'server_log_wall_clock_estimate'; assert.throws(f.run, /invalid source witness/);
});
