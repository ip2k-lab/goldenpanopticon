import {performance} from 'node:perf_hooks';
const sourcePhases=['source_collection_ms','order_metadata_ms','roster_cast_finality_ms','hydration_ms','projection_and_guard_ms','total_ms','hydration_batches'] as const;
const writePhases=['entries_members_ms','actor_summaries_ms','marker_ms'] as const;
export type SourceTiming=Record<typeof sourcePhases[number],number>;
export type WriteTiming=Record<typeof writePhases[number],number>&{variant:number};
export type DemoTiming={demo_index:number;source:SourceTiming;writes:WriteTiming[];target_commit_ms:number};
const rounded=(n:number)=>Math.round(n*1000)/1000;
/** Keep normal helper output below its 8KiB aggregate limit, even at 10k demos.
 * Totals cover every newly built demo; six slowest samples contain no IDs. */
export class ProjectionTimings {
 readonly started=performance.now();
 discovery_ms=0;manifest_ms=0;
 private count=0;
 private source=Object.fromEntries(sourcePhases.map(k=>[k,0])) as SourceTiming;
 private writes:WriteTiming[]=[0,1].map(variant=>({variant,entries_members_ms:0,actor_summaries_ms:0,marker_ms:0}));
 private commit=0;
 private samples:DemoTiming[]=[];
 record(value:Omit<DemoTiming,'demo_index'>){
  const sample:DemoTiming={demo_index:++this.count,source:{...this.source},writes:[],target_commit_ms:rounded(value.target_commit_ms)};
  for(const key of sourcePhases){this.source[key]+=value.source[key];sample.source[key]=rounded(value.source[key])}
  for(const row of value.writes){
   const total=this.writes[row.variant];if(!total)throw Error('Invalid timing variant');
   const copy:WriteTiming={variant:row.variant,entries_members_ms:0,actor_summaries_ms:0,marker_ms:0};
   for(const key of writePhases){total[key]+=row[key];copy[key]=rounded(row[key])}sample.writes.push(copy);
  }
  this.commit+=value.target_commit_ms;
  const elapsed=(s:DemoTiming)=>s.source.total_ms+s.target_commit_ms+s.writes.reduce((n,w)=>n+w.entries_members_ms+w.actor_summaries_ms+w.marker_ms,0);
  this.samples.push(sample);this.samples.sort((a,b)=>elapsed(b)-elapsed(a)||a.demo_index-b.demo_index);this.samples.length=Math.min(6,this.samples.length);
 }
 summary(){return {version:1,total_ms:rounded(performance.now()-this.started),discovery_ms:rounded(this.discovery_ms),manifest_ms:rounded(this.manifest_ms),built_demo_count:this.count,source_totals:Object.fromEntries(sourcePhases.map(k=>[k,rounded(this.source[k])])),write_totals:this.writes.map(w=>({...w,...Object.fromEntries(writePhases.map(k=>[k,rounded(w[k])]))})),target_commit_ms:rounded(this.commit),slowest_demos:this.samples}}
}
