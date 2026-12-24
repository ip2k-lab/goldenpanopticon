import assert from 'node:assert/strict';
import {randomBytes} from 'node:crypto';
import test from 'node:test';
import pg from 'pg';

const url=process.env.PROFILE_TEST_DATABASE_URL;

// pg-pool resolves end() after removing idle clients from its bookkeeping,
// before their sockets necessarily close. Widen that real shutdown interval.
class DelayedEndClient extends pg.Client {
 override end():Promise<void>;
 override end(callback:(err:Error)=>void):void;
 override end(callback?: (err:Error)=>void):Promise<void>|void {
  if(callback){setTimeout(()=>super.end(callback),200);return}
  return new Promise<void>((resolve,reject)=>{
   setTimeout(()=>super.end().then(resolve,reject),200);
  });
 }
}

test('test database cleanup lets closing pool clients disconnect without termination',{skip:!url},async()=>{
 const root=new pg.Pool({connectionString:url});
 const name='cleanup_'+randomBytes(5).toString('hex');
 let pool:pg.Pool|undefined,created=false;
 try{
  await root.query('CREATE DATABASE '+name);created=true;
  const target=new URL(url!);target.pathname='/'+name;
  pool=new pg.Pool({connectionString:target.toString(),Client:DelayedEndClient});
  const errors:string[]=[];pool.on('error',(error:Error & {code?:string})=>errors.push(error.code??error.name));
  let closed=false;
  const removed=new Promise<void>(resolve=>pool!.once('remove',()=>{closed=true;resolve()}));
  await pool.query('SELECT 1');
  await pool.end();
  assert.equal(closed,false,'exercise the interval after Pool.end but before socket close');
  // FORCE here deterministically produces the same 57P01 as the CI failure.
  await root.query('DROP DATABASE '+name);created=false;
  await removed;
  assert.deepEqual(errors,[],'cleanup must not terminate its own closing idle client');
  assert.equal((await root.query('SELECT FROM pg_database WHERE datname=$1',[name])).rowCount,0);
 }finally{
  if(pool&&!pool.ending)await pool.end();
  try{if(created)await root.query('DROP DATABASE '+name)}finally{await root.end()}
 }
});
