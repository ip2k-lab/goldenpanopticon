import { readFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { publishScreenplayOrder } from './screenplay-order.mjs';

const hex = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const args = new Map();
const allowed = new Set(['receipt', 'receipt-sha256', 'packet', 'voice', 'asr', 'gameplay', 'native', 'chat', 'gameplay-unavailable', 'native-unavailable', 'chat-unavailable']);
for (let i = 2; i < process.argv.length; i += 2) {
  const name = process.argv[i]?.replace(/^--/, '');
  if (!process.argv[i]?.startsWith('--') || !allowed.has(name) || args.has(name) || !process.argv[i + 1]) throw Error('invalid command arguments');
  args.set(name, process.argv[i + 1]);
}
for (const name of ['receipt', 'receipt-sha256', 'packet', 'voice', 'asr']) if (!args.has(name)) throw Error(`missing --${name}`);
const receiptBytes = await readFile(args.get('receipt'));
if (!hex(args.get('receipt-sha256')) || hash(receiptBytes) !== args.get('receipt-sha256')) throw Error('producer receipt digest mismatch');
const receipt = JSON.parse(receiptBytes.toString('utf8'));
if (receipt.schema_version !== 1 || !hex(receipt.demo_sha256) || receipt.source?.sha256 !== receipt.demo_sha256 ||
    !Number.isSafeInteger(receipt.source.bytes) || receipt.source.bytes <= 0 || receipt.source.verified_before !== true || receipt.source.verified_after !== true ||
    !hex(receipt.producer?.extractor_sha256) || !hex(receipt.producer?.batch_sha256) ||
    typeof receipt.producer.image !== 'string' || !receipt.producer.image || typeof receipt.producer.source_revision !== 'string' || !receipt.producer.source_revision ||
    !hex(receipt.order?.sha256) || !receipt.inputs || !receipt.selection) throw Error('invalid trusted producer receipt');
const sourceBytes = { voice: await readFile(args.get('voice')) };
const expectedInputs = { voice: { sha256: receipt.inputs.voice?.sha256 } };
for (const family of ['gameplay', 'native', 'chat']) {
  const input = receipt.inputs[family];
  if (input?.state === 'available') {
    if (!hex(input.sha256) || !args.has(family) || args.has(`${family}-unavailable`)) throw Error(`invalid available ${family} receipt`);
    sourceBytes[family] = await readFile(args.get(family));
    expectedInputs[family] = { sha256: input.sha256 };
  } else if (input?.state === 'missing') {
    const path = args.get(`${family}-unavailable`);
    if (!path || args.has(family) || !hex(input.attestation_sha256) || !['unsupported_format', 'not_present_in_format'].includes(input.reason))
      throw Error(`invalid missing ${family} receipt`);
    const bytes = await readFile(path);
    if (hash(bytes) !== input.attestation_sha256) throw Error(`invalid ${family} disposition digest`);
    const disposition = JSON.parse(bytes.toString('utf8'));
    if (disposition.schema_version !== 1 || disposition.demo_sha256 !== receipt.demo_sha256 || disposition.family !== family ||
        disposition.state !== 'unavailable' || disposition.reason !== input.reason || typeof disposition.producer_revision !== 'string' || !disposition.producer_revision)
      throw Error(`invalid ${family} disposition`);
    expectedInputs[family] = { missing: true };
  } else throw Error(`${family} is not ready`);
}
const result = await publishScreenplayOrder({ databaseUrl: process.env.DATABASE_URL,
  asrBytes: await readFile(args.get('asr')), expectedAsrSha256: receipt.inputs.voice?.asr_sha256,
  packetBytes: await readFile(args.get('packet')), sourceBytes, expectedPacketSha256: receipt.order.sha256,
  expectedDemoSha256: receipt.demo_sha256, expectedExtractorSha256: receipt.producer.extractor_sha256,
  expectedInputs, expectedSelection: receipt.selection });
process.stdout.write(`${JSON.stringify(result)}\n`);
