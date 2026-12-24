import {createApp} from 'vue';
import SessionDirectory from './src/SessionDirectory.vue';
import './src/style.css';
// Synthetic meter coverage: unavailable, zero, then a range up to the busiest (24 at once).
const averages=[22,null,0,3,7,12,16,20,24];
const all=Array.from({length:25},(_,i)=>({demo_id:`synthetic-demo-${String(i).padStart(3,'0')}`,recorded_at:'2026-01-02T12:00:00.000Z',map:i === 6 ? 'pl_syntheticmount' : i % 2 ? 'koth_synthetic_final_b2' : 'cp_synthetic',
  active_players:i === 1 ? null : i === 2 ? 0 : 24, average_players:i < averages.length ? averages[i] : 18, lines:i === 1 ? null : i === 2 ? 0 : i * 137}));
all[24].demo_id='a'.repeat(64);
// ?watch=1 serves the Watch column. Ids are synthetic 64-digit hex so the link checks accept them: most rows are
// watchable (a same-origin path, or an https origin every third), row 1 is not watchable, row 3 claims it is with a
// malformed URL, and row 5 is watchable with no URL; none of those shows a link. ?watch=1&none=1 makes no row watchable.
const watch=new URLSearchParams(location.search).has('watch'), none=new URLSearchParams(location.search).has('none');
if (watch) all.forEach((row:any,i)=>{
  const id=(i === 24 ? 'a' : i.toString(16).padStart(2,'0')).repeat(i === 24 ? 64 : 32); row.demo_id=id;
  row.watchable=!none && i !== 1; row.demo_url=none || i === 1 ? undefined : i === 3 ? `http://demos.example.test/${id}.dem` : i === 5 ? undefined : i % 3 === 0 ? `https://demos.example.test/${id}.dem` : `/watch/demo/${id}.dem`;
});
const calls:string[]=[]; Object.assign(window,{sessionRequests:calls});
window.fetch=async (input)=>{
 calls.push(String(input));
 const p=new URL(String(input), location.href).searchParams;
 if (p.get('token')==='stale') { await new Promise(resolve=>setTimeout(resolve,250)); return Response.json({error:'expired'},{status:410}); }
 if (p.get('token')==='expired') return Response.json({error:'expired'},{status:410});
 const filtered=p.has('from') && p.get('from')! > '2026-01-02' ? [] : all;
 const page=Math.min(Number(p.get('page') || 0), Math.max(0, Math.ceil(filtered.length/20)-1));
 return Response.json({sessions:filtered.slice(page*20,(page+1)*20),total:filtered.length,page,next:(page+1)*20<filtered.length,token:'synthetic-token',players_scale:24,...(watch ? {watch_link:true} : {})});
};
createApp(SessionDirectory).mount('#app');
