import assert from 'node:assert/strict';
import { createSSRApp } from 'vue';
import { renderToString } from '@vue/server-renderer';
import { createServer } from 'vite';

const vite = await createServer({root:new URL('.',import.meta.url).pathname,optimizeDeps:{noDiscovery:true,include:[]},server:{middlewareMode:true,watch:null,hmr:false,ws:false},appType:'custom'});
try {
  const {default:Screenplay} = await vite.ssrLoadModule('/src/ScreenplayDocument.vue');
  const {default:Transport} = await vite.ssrLoadModule('/src/PlaybackTransport.vue');
  const entries = Array.from({length:200},(_,index)=>({type:'voice',line:{
    clip_id:'synthetic-'+index,demo_id:'synthetic-demo',speaker_name:'Synthetic actor',steam_id:'synthetic-actor',
    transcript:'Synthetic dialogue',recorded_at:null,round_time_ms:null,source_ordinal:index,audio_url:'/synthetic.wav',
    words:[{text:'Synthetic',word_index:0,start_sample:0,end_sample:8000,sample_rate:8000,playable:true,boundary_status:'exact'}],
  }}));
  const props = {entries,selected:new Set(),selectionMode:false};
  const html = await renderToString(createSSRApp(Screenplay,{...props,playbackMode:true}));
  assert.equal((html.match(/data-entry-start="true" tabindex="0"/g)||[]).length,1,'the server document retains one roving entry; physical SVG sheets have their own page control');
  assert.equal(new Set([...html.matchAll(/data-clip-id="([^"]+)"/g)].map(match => match[1])).size,200,'physical fragments retain all original clip identities');
  assert.equal((html.match(/data-word-key=/g)||[]).length,0,'Playback renders dialogue text, without word controls');
  assert.match(html,/Enter or Space plays full clip/);
  assert.equal((html.match(/href="#speaker[^" ]*" tabindex="-1"/g)||[]).length,200,'profile links remain pointer accessible and inspector reachable');
  const lineHtml = await renderToString(createSSRApp(Screenplay,props));
  assert.equal((lineHtml.match(/data-word-key=/g)||[]).length,200,'legacy word controls remain in Line mode');
  for (const muted of [true,false]) for (const status of ['idle','loading','playing','paused','waiting','blocked','error']) {
    const html = await renderToString(createSSRApp(Transport,{state:{status,muted,message:'',shortClip:false}}));
    assert.equal((html.match(/<button /g)||[]).length,5,'five icon controls');
    assert.equal((html.match(/aria-hidden="true"/g)||[]).length,5,'every SVG is decorative');
    assert.match(html,muted ? /aria-label="Unmute audio"/ : /aria-label="Mute audio"/);
    assert.equal(html.includes('m16 8 6 8m0-8-6 8'),!muted,'crossed speaker represents the Mute action');
    assert.match(html,['playing','loading','waiting'].includes(status) ? /aria-label="Pause playback"/ : /aria-label="Play"/);
    assert.match(html,/title="Play from first voice in this scope"/);
    assert.match(html,/title="Rewind half a page"/);
  }
  const short = await renderToString(createSSRApp(Transport,{state:{status:'paused',muted:false,message:'Press Play',shortClip:true}}));
  assert.match(short,/aria-label="Rewind half a page"/); assert.match(short,/role="status"[^>]*>Press Play/);
  console.log('Playback renders one timeline tab stop, preserves Line controls and labels current transport actions');
} finally { await vite.close(); }
