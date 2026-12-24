import {test} from 'node:test';
import assert from 'node:assert/strict';
import {ScreenplayDocumentCache,screenplayTicketExpiry} from '../src/screenplay-document-cache.js';
const bytes=()=>({plain:Buffer.alloc(6),gzip:Buffer.alloc(4)});
const future=()=>Date.now()+60000;

test('cache retains bounded buffer bytes, evicts least recent and does not retain failed/oversize fills',async()=>{
 const c=new ScreenplayDocumentCache(20);let fills=0;const fill=async()=>{fills++;return bytes();};
 await c.get('a',future(),fill);await c.get('b',future(),fill);await c.get('a',future(),fill);
 await c.get('c',future(),fill);assert.equal(c.retainedBytes,20);
 await c.get('b',future(),fill);assert.equal(fills,4);assert.equal(c.retainedBytes,20);
 await assert.rejects(c.get('bad',future(),async()=>{throw new Error('denied');}),/denied/);
 await c.get('bad',future(),fill);assert.equal(fills,5);
 let large=0;const oversized=async()=>{large++;return{plain:Buffer.alloc(21),gzip:Buffer.alloc(2)};};
 await c.get('big',future(),oversized);await c.get('big',future(),oversized);assert.equal(large,2);assert.ok(c.retainedBytes<=20);
 await assert.rejects(c.get('a',Date.now()-1,fill),/expired/);c.clear();assert.equal(c.retainedBytes,0);
});

test('disconnecting one waiter does not cancel the shared fill or leak a rejected promise',async()=>{
 const c=new ScreenplayDocumentCache(20),abort=new AbortController();let fills=0,release!:()=>void,fillSignal!:AbortSignal;
 const fill=async(signal:AbortSignal)=>{fills++;fillSignal=signal;await new Promise<void>(r=>release=r);return bytes();};
 const a=c.get('same',future(),fill,abort.signal),b=c.get('same',future(),fill);
 const rejected=assert.rejects(a,/disconnected/);abort.abort(new Error('disconnected'));await rejected;
 assert.equal(fillSignal.aborted,false);release();await b;assert.equal(fills,1);
 await c.get('same',future(),fill);assert.equal(fills,1);c.clear();
});

test('expiry windows never extend ticket or snapshot lifetime',()=>{
 const start=Date.parse('2026-01-01T12:00:00Z');
 assert.equal(screenplayTicketExpiry(start+1),screenplayTicketExpiry(start+299999));
 assert.equal(Date.parse(screenplayTicketExpiry(start+299999)),start+3600000);
 assert.equal(screenplayTicketExpiry(start+300000),new Date(start+3900000).toISOString());
 const snapshot=new Date(start+10000).toISOString();assert.equal(screenplayTicketExpiry(start,snapshot),snapshot);
});
