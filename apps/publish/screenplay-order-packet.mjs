import { createHash } from 'node:crypto';
import { matchScreenplayOrder } from './screenplay-order-match.mjs';
import { gameplayFinality } from './gameplay-finality.mjs';

const families = ['voice', 'gameplay', 'native', 'chat'];
const hex = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
const uint = value => Number.isSafeInteger(value) && value >= 0;

// expectedInputs is a trusted upstream readiness/disposition record, not a
// conclusion drawn from the absence of a current database revision.
export function verifyScreenplayOrderPacket({ packetBytes, sourceBytes, expectedPacketSha256, expectedDemoSha256, expectedExtractorSha256, expectedInputs }) {
  if (!Buffer.isBuffer(packetBytes) || !hex(expectedPacketSha256) || sha256(packetBytes) !== expectedPacketSha256 ||
      !hex(expectedDemoSha256) || !hex(expectedExtractorSha256) || !expectedInputs || !sourceBytes)
    throw Error('invalid order packet pin');
  const packet = JSON.parse(packetBytes.toString('utf8'));
  if (packet.schema_version !== 1 || packet.demo_sha256 !== expectedDemoSha256 ||
      packet.order_extractor_sha256 !== expectedExtractorSha256 ||
      packet.order_basis !== 'parsed_command_message_frame_then_deterministic_family_id_v1' ||
      packet.coordinate_basis !== 'one_based_outer_command_and_non_nop_message_vector' ||
      packet.same_message_tie_basis !== 'deterministic_frame_then_family_and_id_not_physical_chronology' ||
      !['complete', 'truncated'].includes(packet.completeness) ||
      (packet.completeness === 'complete' && packet.last_certain_tick !== null) ||
      (packet.completeness === 'truncated' && (!uint(packet.last_certain_tick) || packet.last_certain_tick > 4294967295)) ||
      !packet.inputs || Object.keys(packet.inputs).length !== families.length ||
      families.some(family => !Object.hasOwn(packet.inputs, family)) || !Array.isArray(packet.entries)) throw Error('invalid order packet header');
  const counts = Object.fromEntries(families.map(family => [family, 0]));
  matchScreenplayOrder(packet.entries, Object.fromEntries(families.map(family => [family, []])));
  for (const entry of packet.entries) {
    const coordinate = entry.coordinate;
    if (!coordinate || !uint(coordinate.packet_index) || coordinate.packet_index === 0 ||
        !uint(coordinate.message_index) || coordinate.message_index === 0 ||
        !uint(coordinate.demo_tick) || coordinate.demo_tick > 4294967295 ||
        !uint(coordinate.packet_start_bit) || !uint(coordinate.packet_end_bit) || coordinate.packet_end_bit <= coordinate.packet_start_bit ||
        !(entry.frame_index === null || uint(entry.frame_index)) || !uint(entry.tie_ordinal) || entry.tie_ordinal === 0 ||
        !(['packet_arrival_not_speech_onset', 'native_message_or_derived_observation', 'native_message'].includes(entry.basis) ||
          // Server-log chat (hlstats_log) has no wire message; tf2-order places it by estimated tick.
          (entry.family === 'chat' && entry.basis === 'server_log_wall_clock_estimate')))
      throw Error('invalid source witness coordinates');
    counts[entry.family]++;
  }
  for (const family of families) {
    const input = packet.inputs[family], expected = expectedInputs[family], bytes = sourceBytes[family];
    if (!input || !expected) throw Error(`missing ${family} readiness`);
    if (expected.missing === true) {
      if (family === 'voice' || input.missing !== true || Object.keys(input).length !== 1 || bytes != null || counts[family])
        throw Error(`invalid missing ${family} input`);
      continue;
    }
    if (input.missing === true || !hex(expected.sha256) || input.sha256 !== expected.sha256 ||
        !Buffer.isBuffer(bytes) || sha256(bytes) !== expected.sha256 ||
        typeof input.revision !== 'string' || !input.revision || !uint(input.count) || input.count !== counts[family])
      throw Error(`invalid available ${family} input`);
    if (family === 'gameplay') {
      const sidecar = JSON.parse(bytes.toString('utf8'));
      const finality = gameplayFinality(sidecar.source);
      if (sidecar.schema_version !== 2 || sidecar.source.sha256 !== packet.demo_sha256 ||
          sidecar.source.parser_revision !== input.revision ||
          finality.completeness !== packet.completeness || finality.last_certain_tick !== packet.last_certain_tick)
        throw Error('gameplay source finality does not match order');
    }
  }
  return packet;
}
