// Synthetic feasibility experiment. No archive rows or saved artifacts.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { gzipSync } from 'node:zlib';
import { performance } from 'node:perf_hooks';
import { createScreenplayLayout } from './src/screenplay-pdf.ts';
import { screenplayTitle, type ScreenplayCredits } from './src/screenplay-credits.ts';
import type { ScreenplayEntry } from './src/screenplay-state.ts';

const entries: ScreenplayEntry[] = Array.from({length: 739}, (_, i) => i % 3 === 0
  ? { type: 'event', event: {event_id:`event-${i}`,demo_id:'synthetic',kind:'teamplay_round_start',demo_time_ms:i*1000} }
  : { type:'voice', line:{clip_id:`clip-${i}`,demo_id:'synthetic',speaker_name:`Actor ${i%12}`,steam_id:null,
      transcript:`Synthetic dialogue line ${i}.`,recorded_at:null,round_time_ms:null,source_ordinal:i,audio_url:'',words:[]} });
const credits: ScreenplayCredits = { snapshot:'42',demo_id:'synthetic',map:'cp_example',recorded_at:'2026-01-02T00:05:00Z',
  cast:[],order_by:'first_seen' };
const font=readFileSync(new URL('./src/assets/fonts/NotoSansMono-Regular.ttf',import.meta.url));
const signal = new AbortController().signal;
const json = Buffer.from(JSON.stringify(entries));
const outputs: {zone:string;events:boolean;ms:number;bytes:number;pages:number;title:string}[] = [];
for (const zone of ['UTC','America/Los_Angeles']) for (const events of [false,true]) {
  process.env.TZ=zone;
  const title=screenplayTitle(credits), started=performance.now();
  const layout=await createScreenplayLayout(entries,font,{ publicOrigin: "https://papers.example.invalid",title:'',showEvents:events,fullDemoTimeline:true,
    credits:{...credits,title}},signal,true);
  assert.ok(layout.pdf);
  const text=layout.pages.flatMap(page=>page.elements).filter(item=>item.kind==='text').map(item=>item.text).join(' ');
  assert.equal(text.includes('The round begins.'),events);
  assert.ok(text.includes(title.split('\n')[1]));
  outputs.push({zone,events,ms:Math.round(performance.now()-started),bytes:layout.pdf.size,pages:layout.pages.length,title});
}
assert.notEqual(outputs[0].title,outputs[2].title,'local title depends on visitor timezone');
assert.notEqual(outputs[0].pages,outputs[1].pages,'event option changes rendered layout');
console.log(JSON.stringify({entries:entries.length,canonicalBytes:json.length,gzipBytes:gzipSync(json).length,outputs}));
