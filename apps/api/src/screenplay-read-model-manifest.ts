import {readFileSync} from 'node:fs';
import {createHash} from 'node:crypto';
import type {PoolClient} from 'pg';
/** Canonical V1 manifest bytes come from the same PostgreSQL database. Consumers
 * hash UTF-8(line) + LF for every row, in these five query orders. They must not
 * parse/re-serialize JSON or substitute JS/Python/RFC JSON encodings. */
const manifestPath=process.env.SCREENPLAY_MANIFEST_SQL_FILE??new URL('../../../db/screenplay_manifest.sql',import.meta.url);
const manifestSource=readFileSync(manifestPath,'utf8');
const manifestNames=[...manifestSource.matchAll(/^-- query: ([a-z]+)$/gm)].map(m=>m[1]);
if(JSON.stringify(manifestNames)!==JSON.stringify(['header','entries','members','actors','demos']))throw Error('Invalid screenplay manifest SQL contract');
export const MODEL_MANIFEST_QUERIES=manifestSource.split(/^-- query: [a-z]+\n/gm).slice(1).map(sql=>{
 const query=sql.trim().replace(/;$/,'');
 if(!query.startsWith('SELECT ')||query.includes(';')||JSON.stringify(query.match(/\$[0-9]+/g))!==JSON.stringify(['$1']))throw Error('Invalid manifest query parameters');
 return query;
});
/** Both callers own an offline transaction and roll it back on any failure. */
export async function scanProjectionRows(db:PoolClient,publication:string,
 visit:(lines:string[],header:boolean)=>void|Promise<void>){
 // The first FETCH can sort the whole corpus before returning its bounded batch.
 await db.query("SET LOCAL statement_timeout = '5min'");
 await db.query("SET LOCAL work_mem = '64MB'");
 for(const [index,sql] of MODEL_MANIFEST_QUERIES.entries()){
  await db.query('DECLARE screenplay_manifest NO SCROLL CURSOR FOR '+sql,[publication]);
  for(;;){
   const result=await db.query('FETCH FORWARD 128 FROM screenplay_manifest');
   if(!result.rows.length)break;
   const lines=result.rows.map(row=>{
    if(typeof row.line!=='string')throw Error('Invalid manifest record');
    return row.line as string;
   });
   await visit(lines,index===0);
  }
  // ROLLBACK releases the cursor on error. CLOSE in an aborted transaction
  // would replace the original PostgreSQL error with 25P02.
  await db.query('CLOSE screenplay_manifest');
 }
}

export async function projectionManifest(db:PoolClient,publication:string,expectedBody?:string){
 const digest=createHash('sha256');
 const body=expectedBody===undefined?undefined:createHash('sha256');
 let headers=0;
 await scanProjectionRows(db,publication,(lines,header)=>{
  if(header)headers+=lines.length;
  for(const line of lines){
   digest.update(line,'utf8').update('\n');
   if(!header)body?.update(line,'utf8').update('\n');
  }
 });
 if(headers!==1)throw Error('Missing screenplay manifest header');
 if(body && body.digest('hex')!==expectedBody)throw Error('Prepared body hash mismatch');
 return digest.digest('hex');
}
