import type {ModelInput,ModelRow} from './screenplay-read-model.js';

/** An account with no visible activity for longer than this has left, or is
 * idle, until its next activity. */
export const PRESENCE_GAP_MS=600_000;

const timeOf=(row:ModelRow)=>{
 if(row.demo_time_ms==null)return null;
 const t=Number(row.demo_time_ms);
 return Number.isSafeInteger(t)&&t>=0?t:null;
};
function accounts(kind:'voice'|'chat'|'event'|'player_event',row:ModelRow):(string|null|undefined)[]{
 if(kind==='voice'||kind==='chat')return [row.steam_id];
 const people=(row.participants??[]).map(p=>p.steam_id);
 return kind==='event'?[row.actor_steam_id,row.target_steam_id,...people]:people;
}

/** Gameplay kinds that do not show an account playing: a team change is
 * emitted for joining spectator too. */
const NOT_PLAYING=new Set(['player_team']);
/** A row shows its actor playing unless it is a team change or it names a
 * team other than red or blue (a spawn on connect is 'unassigned'). */
const showsPlaying=(row:ModelRow)=>!NOT_PLAYING.has(String(row.kind))&&(row.team==null||row.team==='red'||row.team==='blue');

/**
 * Typical number of players on the server at once over the demo, rounded.
 *
 * An account counts only if it is on the published roster and appears in at
 * least one gameplay event other than a team change or a non-playing-team
 * spawn, so spectators and excluded accounts never count.
 * Its presence runs from its first to its last timed activity in any family,
 * split wherever it has no activity for more than PRESENCE_GAP_MS. The result
 * is the summed presence divided by the span from the first to the last timed
 * row of the demo. A replaced player's time does not overlap its successor's,
 * so churn cannot raise the value above the number of occupied slots.
 *
 * Returns null when the demo has no timed gameplay rows: voice and chat alone
 * cannot show who was playing.
 */
export function averagePlayers(input:Pick<ModelInput,'voice'|'chat'|'event'|'player_event'>,roster:ReadonlySet<string>):number|null{
 const players=new Set<string>();
 for(const row of input.event)if(timeOf(row)!==null&&showsPlaying(row))for(const id of accounts('event',row))if(id&&roster.has(id))players.add(id);
 if(!players.size)return null;
 const times=new Map<string,number[]>();
 let first=Infinity,last=-Infinity;
 for(const kind of ['voice','chat','event','player_event'] as const)for(const row of input[kind]){
  const t=timeOf(row);if(t===null)continue;
  if(t<first)first=t;if(t>last)last=t;
  for(const id of new Set(accounts(kind,row))){
   if(!id||!players.has(id))continue;
   const list=times.get(id);if(list)list.push(t);else times.set(id,[t]);
  }
 }
 const span=last-first;
 if(!(span>0))return null;
 let present=0;
 for(const list of times.values()){
  list.sort((a,b)=>a-b);
  let start=list[0];
  for(let i=1;i<list.length;i++)if(list[i]-list[i-1]>PRESENCE_GAP_MS){present+=list[i-1]-start;start=list[i]}
  present+=list[list.length-1]-start;
 }
 return Math.round(present/span);
}
