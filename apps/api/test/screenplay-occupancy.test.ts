import {test} from 'node:test';
import assert from 'node:assert/strict';
import {averagePlayers,PRESENCE_GAP_MS} from '../src/screenplay-occupancy.js';
import type {ModelRow} from '../src/screenplay-read-model.js';

// Synthetic accounts only: 76561198000000000 + n.
const id=(n:number)=>String(76561198000000000n+BigInt(n));
const MIN=60_000;
let serial=0;
const spawn=(n:number,t:number):ModelRow=>({id:`e${serial++}`,demo_time_ms:t,source_ordinal:serial,stamp:null,actor_steam_id:id(n),target_steam_id:null,participants:[]});
const team=(n:number,t:number):ModelRow=>({...spawn(n,t),kind:'player_team'});
const world=(t:number):ModelRow=>({id:`w${serial++}`,demo_time_ms:t,source_ordinal:serial,stamp:null,actor_steam_id:null,target_steam_id:null,participants:[]});
const voice=(n:number,t:number):ModelRow=>({id:`v${serial++}`,demo_time_ms:t,source_ordinal:serial,stamp:null,steam_id:id(n)});
/** A player active from `from` to `to` minutes, with an event every two minutes. */
function life(n:number,from:number,to:number){const rows=[];for(let m=from;m<to;m+=2)rows.push(spawn(n,m*MIN));rows.push(spawn(n,to*MIN));return rows}
const demo=(event:ModelRow[],extra:Partial<Record<'voice'|'chat'|'player_event',ModelRow[]>>={})=>({voice:[],chat:[],player_event:[],...extra,event});
const rosterOf=(count:number)=>new Set(Array.from({length:count},(_,i)=>id(i)));

test('a full 24-slot server for the whole demo averages 24',()=>{
 const event=Array.from({length:24},(_,n)=>life(n,0,60)).flat();
 assert.equal(averagePlayers(demo(event),rosterOf(24)),24);
});
test('heavy churn on a full server stays at the slot count, unlike distinct accounts',()=>{
 // Each of 24 slots holds three successive players for 20 minutes each: 72 accounts.
 const event=Array.from({length:24},(_,slot)=>[0,1,2].flatMap(k=>life(slot*3+k,k*20,k*20+20))).flat();
 const roster=rosterOf(72);
 assert.equal(roster.size,72);
 assert.equal(averagePlayers(demo(event),roster),24);
});
test('a server half full for half the demo averages about a quarter of full',()=>{
 const event=[...Array.from({length:12},(_,n)=>life(n,0,30)).flat(),world(60*MIN)];
 assert.equal(averagePlayers(demo(event),rosterOf(12)),6);
});
test('voice and chat extend presence but cannot by themselves count a player',()=>{
 const event=[...life(0,0,10),world(60*MIN)];
 // Player 0 keeps talking until the end; player 1 only talks (a spectator).
 const talk=[voice(0,30*MIN),voice(0,40*MIN),voice(0,50*MIN),voice(0,60*MIN),voice(1,0),voice(1,60*MIN)];
 assert.equal(averagePlayers(demo(event,{voice:talk}),rosterOf(2)),1);
});
test('accounts outside the published roster never count',()=>{
 const event=Array.from({length:4},(_,n)=>life(n,0,60)).flat();
 assert.equal(averagePlayers(demo(event),rosterOf(2)),2);
});
test('a silence longer than the gap removes that time from the player',()=>{
 // Ten players each play 0-25 and 35-60 minutes; the demo spans 0-60.
 const resume=25*MIN+PRESENCE_GAP_MS;
 const split=Array.from({length:10},(_,n)=>[...life(n,0,25),spawn(n,resume+1),...life(n,40,60)]).flat();
 assert.equal(averagePlayers(demo(split),rosterOf(10)),8,'10 x (25 + 25) / 60 = 8.3');
 const bridged=Array.from({length:10},(_,n)=>[...life(n,0,25),spawn(n,resume),...life(n,40,60)]).flat();
 assert.equal(averagePlayers(demo(bridged),rosterOf(10)),10,'a silence of exactly the gap keeps presence');
});
test('no timed gameplay means no measure, not zero',()=>{
 assert.equal(averagePlayers(demo([],{voice:[voice(0,0),voice(0,MIN)]}),rosterOf(1)),null);
 assert.equal(averagePlayers(demo([{...spawn(0,0),demo_time_ms:null}]),rosterOf(1)),null);
 assert.equal(averagePlayers(demo([spawn(0,5*MIN)]),rosterOf(1)),null,'a zero-length demo has no average');
 assert.equal(averagePlayers(demo([world(0),world(MIN)]),rosterOf(1)),null,'world events alone show no players');
});
test('bigint-as-string clocks from PostgreSQL are read as numbers',()=>{
 const event=[{...spawn(0,0),demo_time_ms:'0'},{...spawn(0,0),demo_time_ms:String(5*MIN)}];
 assert.equal(averagePlayers(demo(event),rosterOf(1)),1);
});
test('a spectator who joined spec and talks all round is not a player',()=>{
 // Player 0 plays the whole hour; account 1 only changes team (to spectator) and talks.
 const event=[...life(0,0,60),team(1,0)];
 const talk=Array.from({length:13},(_,k)=>voice(1,k*5*MIN));
 assert.equal(averagePlayers(demo(event,{voice:talk}),rosterOf(2)),1);
 // Spawns on connect (unassigned) or as spectator do not make a player either.
 const idle=[{...spawn(1,0),kind:'player_spawn',team:'unassigned'},{...spawn(1,MIN),kind:'player_spawn',team:'spectator'}];
 assert.equal(averagePlayers(demo([...life(0,0,60),...idle],{voice:talk}),rosterOf(2)),1);
 assert.equal(averagePlayers(demo([...life(0,0,60),{...spawn(1,0),kind:'player_spawn',team:'red'}],{voice:talk}),rosterOf(2)),2,'a red spawn does');
 // A team change still extends a real player's presence.
 assert.equal(averagePlayers(demo([...life(0,0,30),team(0,35*MIN),world(60*MIN)]),rosterOf(1)),1,'(35 - 0) / 60 rounds to 1');
});
test('voice outside the gameplay span widens the demo span, so it lowers the average',()=>{
 // Ten players play 0-30 minutes; someone talks at minute 60. Span is 60, not 30.
 const event=Array.from({length:10},(_,n)=>life(n,0,30)).flat();
 assert.equal(averagePlayers(demo(event,{voice:[voice(99,60*MIN)]}),rosterOf(10)),5);
});
