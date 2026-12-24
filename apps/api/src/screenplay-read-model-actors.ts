import type {ModelMember} from './screenplay-read-model.js';
type Counts={sides_count:number;own_count:number};
/** Offline ranker, fed exactly once in complete visible entry order. It keeps
 * actor/demo counters, never payload arrays or a second chronology. */
export class ActorRanker {
 private global=new Map<string,Counts>();
 private demos=new Map<string,Map<string,Counts>>();
 constructor(seed:{steam_id:string;sides_count:number|string;own_count:number|string}[]=[]){for(const row of seed)this.global.set(row.steam_id,{sides_count:Number(row.sides_count),own_count:Number(row.own_count)})}
 add(member:ModelMember,demo:string){
  const next=(counts:Map<string,Counts>)=>{const value=counts.get(member.steam_id)??{sides_count:0,own_count:0};value.sides_count++;if(!member.requires_sides)value.own_count++;counts.set(member.steam_id,value);return value};
  const global=next(this.global),demoCounts=this.demos.get(demo)??new Map<string,Counts>();this.demos.set(demo,demoCounts);const scoped=next(demoCounts);
  return {actor_no:global.sides_count,own_no:member.requires_sides?null:global.own_count,demo_actor_no:scoped.sides_count,demo_own_no:member.requires_sides?null:scoped.own_count};
 }
 /** Flush only this completed demo's touched actors. Global counters remain
  * compact; previous demo maps and unrelated actors never generate rewrites. */
 takeDemo(demo:string){
  const actors=this.demos.get(demo);if(!actors)return [];
  const rows=[...actors].flatMap(([steam_id,c])=>[{steam_id,demo_id:'',...this.global.get(steam_id)!},{steam_id,demo_id:demo,...c}]);
  this.demos.delete(demo);return rows;
 }
 scopes(){return [...this.global].map(([steam_id,c])=>({steam_id,demo_id:'',...c})).concat([...this.demos].flatMap(([demo_id,actors])=>[...actors].map(([steam_id,c])=>({steam_id,demo_id,...c}))));}
}
