// Every public name/type/role originates here and in the checked-in manifest.
// Do not learn or extend this registry from a packet or private audit.
import {readFileSync} from 'node:fs';
import {createHash} from 'node:crypto';
import {pathToFileURL} from 'node:url';
import path from 'node:path';
const bytes=readFileSync(new URL('./player-event-registry.json',import.meta.url));
export const registrySha256=createHash('sha256').update(bytes).digest('hex');
export const registry=JSON.parse(bytes);
export function descriptorFingerprint(name, fields) {
  const ordered=fields.map(f=>({name:f.name,kind:f.kind})).sort((a,b)=>a.name<b.name?-1:a.name>b.name?1:0);
  return createHash('sha256').update(JSON.stringify({name,fields:ordered})).digest('hex');
}
export const descriptors=registry.descriptors.map(d=>({...d,descriptor_sha256:descriptorFingerprint(d.native_name,d.fields)}));
export const descriptorByHash=new Map(descriptors.map(d=>[d.descriptor_sha256,d]));
// Historical trust is a closed per-descriptor relation, never whatever hashes
// happen to occur in stored revisions. Keep the deployed012 set immutable.
export const legacyRegistrySha256='2bd213508e6b31072de213c73fa87cbd31036ee0a68e9965397af54abb0158b3';
export const legacyDescriptorSha256s=Object.freeze([
 '8a9860824e172a5072113e776d90446713ed8a885b887a797a344e54648511c2',
 '63e9a7cd4adbbbbaa060a714b747138188c6376fa81bf116e5a3990c10bf6059',
 'df96a52bd74d9c016b626ba917430a4ca0022ad1379b9183a1b442be6501c12e',
 '499fe44be159f82b4fb81d05fe3934ca08453d85262f4a3dd7db0e3db3ad0212',
 'd5434a6931260cd4ac7940ce8585d4af7e68bb8d9c80e17424b0764b497c76ae',
 'c9db4e3fbeab097973649712d163cad83ffdc08dca542017d6dd126e0f377b4d',
 '00679c23a3d9d1f0cf308110e14a1377bc0ee5ad90a31dc8ab5611d0cf192d2e',
]);
// The SQL view uses these literals, never mutable/private native-name strings.
export function registrySql() {
  const literal=s=>"'"+s.replaceAll("'","''")+"'";
  const rows=descriptors.map(d=>`  (${literal(d.descriptor_sha256)},${literal(d.native_name)},ARRAY[${d.roles.map(r=>literal(r.role)).join(',')}]::text[],${literal(registrySha256)})`);
  return `-- BEGIN SOURCE-CONTROLLED PLAYER EVENT REGISTRY\nCREATE OR REPLACE VIEW catalog.player_event_registry AS\nSELECT * FROM (VALUES\n${rows.join(',\n')}\n) AS policy(descriptor_sha256,native_name,roles,registry_sha256);\n-- END SOURCE-CONTROLLED PLAYER EVENT REGISTRY`;
}
export function registryProvenanceSql() {
  const pairs=[...legacyDescriptorSha256s.map(d=>[legacyRegistrySha256,d]),...descriptors.map(d=>[registrySha256,d.descriptor_sha256])];
  return `-- BEGIN SOURCE-CONTROLLED REGISTRY PROVENANCE\nCREATE OR REPLACE VIEW catalog.player_event_registry_provenance AS\nSELECT * FROM (VALUES\n${pairs.map(([r,d])=>`  ('${r}','${d}')`).join(',\n')}\n) AS provenance(registry_sha256,descriptor_sha256);\n-- END SOURCE-CONTROLLED REGISTRY PROVENANCE`;
}
if (process.argv[1] && import.meta.url===pathToFileURL(path.resolve(process.argv[1])).href) console.log(process.argv.includes('--provenance')?registryProvenanceSql():registrySql());
