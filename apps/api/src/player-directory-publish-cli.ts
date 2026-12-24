import assert from 'node:assert/strict';
import {readFile,writeFile,stat} from 'node:fs/promises';
import pg from 'pg';
import {DIRECTORY_MAX_BYTES,generateDirectory,installDirectory,directoryFailure} from './player-directory-publish.js';

async function boundedRead(path:string){assert.ok((await stat(path)).size<=DIRECTORY_MAX_BYTES);return readFile(path)}
let stage='arguments';
async function main(){
 const [command,...args]=process.argv.slice(2);assert.ok(args.length%2===0);
 const options=new Map<string,string>();for(let n=0;n<args.length;n+=2){assert.ok(!options.has(args[n]));options.set(args[n],args[n+1])}
 const required=(key:string)=>{const value=options.get(key);assert.ok(value,`Missing ${key}`);return value};
 if(command==='generate'){
  assert.ok([...options.keys()].every(k=>['--database-url-file','--inventory','--exported-snapshot','--output','--bound-dump-sha256'].includes(k)));
  stage='source_config';
  const pool=new pg.Pool({connectionString:(await readFile(required('--database-url-file'),'utf8')).trim(),max:1});
  try{
   stage='inventory';const raw=await boundedRead(required('--inventory'));assert.ok(raw.length<=DIRECTORY_MAX_BYTES);
   stage='generate';const value=await generateDirectory(pool,JSON.parse(raw.toString('utf8')),required('--exported-snapshot'),options.get('--bound-dump-sha256'));
   stage='output';const body=JSON.stringify(value)+'\n';const output=required('--output');
   if(output==='-')process.stdout.write(body);else await writeFile(output,body,{flag:'wx',mode:0o600});
  }finally{await pool.end()}
 }else if(command==='install'){
  assert.ok([...options.keys()].every(k=>['--database','--input','--sha256'].includes(k)));
  const database=required('--database');assert.ok(/^[a-zA-Z0-9_]+$/.test(database));
  const pool=new pg.Pool({host:'/var/run/postgresql',user:'postgres',database,max:1});
  try{stage='input';const body=await boundedRead(required('--input'));stage='install';process.stdout.write(JSON.stringify(await installDirectory(pool,body,required('--sha256')))+'\n')}finally{await pool.end()}
 }else throw new Error('Expected generate or install');
}
main().catch(error=>{process.stderr.write(JSON.stringify(directoryFailure(error,stage))+'\n');process.exitCode=1});
