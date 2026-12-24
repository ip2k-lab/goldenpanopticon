// Offline independent verification against the checksum-pinned upstream crate.
// Prints counts only; never consumes demo data, corpus inventories or raw audit.
import {readFile} from 'node:fs/promises';
import {createHash} from 'node:crypto';
import {pathToFileURL} from 'node:url';
import path from 'node:path';
import {registry,descriptors} from './player-event-registry.mjs';
const sha256=bytes=>createHash('sha256').update(bytes).digest('hex');
function fieldHash(name) {
 let value=14695981039346656037n;
 for (const byte of Buffer.from(name,'utf8')) value=BigInt.asUintN(64,(value^BigInt(byte))*1099511628211n);
 return value.toString();
}
export async function verifyRegistry(cratePath, schemaPath) {
 if (sha256(await readFile(cratePath))!==registry.provenance.crate_sha256) throw Error('upstream crate checksum mismatch');
 const bytes=await readFile(schemaPath);
 if (sha256(bytes)!==registry.provenance.schema_sha256) throw Error('upstream schema checksum mismatch');
 const source=bytes.toString('utf8'), kinds={Short:'u16',Byte:'u8',Boolean:'bool',Float:'f32'};
 for (const d of descriptors) {
  const name=source.match(new RegExp(`GameEventType::(\\w+) => "${d.native_name}"`))?.[1];
  const body=name && source.match(new RegExp(`impl ${name}Event \\{([\\s\\S]*?)fn get_field`))?.[1];
  if (!body) throw Error('upstream event mapping missing');
  const reads=[...body.matchAll(/read_value::<(\w+)>\(\s*stream,\s*definition.get_entry\((\d+)u64\)/g)];
  if (reads.length!==d.fields.length || d.fields.some(f=>!reads.some(r=>r[1]===kinds[f.kind] && r[2]===fieldHash(f.name)))) throw Error('upstream exact field/type mismatch');
 }
 return {verified_descriptors:descriptors.length,package:registry.provenance.package,version:registry.provenance.version};
}
if (process.argv[1] && import.meta.url===pathToFileURL(path.resolve(process.argv[1])).href) {
 verifyRegistry(process.argv[2],process.argv[3]).then(x=>console.log(JSON.stringify(x))).catch(e=>{console.error(e.message);process.exitCode=1;});
}
