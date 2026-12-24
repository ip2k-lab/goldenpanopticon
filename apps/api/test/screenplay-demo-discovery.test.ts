import {test} from 'node:test';
import assert from 'node:assert/strict';
import type {Pool} from 'pg';
import {authorizedDemoSet} from '../src/screenplay-read-model-build.js';

function fixture(candidates:string[], visible:Set<string>, metadata:string[]){
 const source={query:async (_sql:string, values:string[])=>({rows:[{visible:visible.has(values[1])}]})} as unknown as Pool;
 const order={query:async (sql:string)=>({rows:sql.includes('candidates_builder')
  ? candidates.map(demo_id=>({demo_id}))
  : metadata.map(demo_id=>({demo_id,session_at:'2026-01-01T00:00:00Z'}))})} as unknown as Pool;
 return {source,order};
}

test('discovery applies protected visibility to every candidate and sorts metadata',async()=>{
 const {source,order}=fixture(['b','hidden','a'],new Set(['a','b']),['b','a']);
 assert.deepEqual(await authorizedDemoSet(source,'1',order),['a','b']);
});

test('visible orphan, duplicate candidates and excess candidates fail closed',async()=>{
 const orphan=fixture(['orphan'],new Set(['orphan']),[]);
 await assert.rejects(authorizedDemoSet(orphan.source,'1',orphan.order),/Missing\/ambiguous/);
 const duplicate=fixture(['a','a'],new Set(['a']),['a']);
 await assert.rejects(authorizedDemoSet(duplicate.source,'1',duplicate.order),/Ambiguous candidate/);
 const excess=fixture(Array.from({length:10001},(_,i)=>String(i)),new Set(),[]);
 await assert.rejects(authorizedDemoSet(excess.source,'1',excess.order),/bound exceeded/);
});
