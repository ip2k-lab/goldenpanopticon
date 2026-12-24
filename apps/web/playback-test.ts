/** Local synthetic browser surface. Uses real HTMLAudioElements and generated
 * silence; intercepts every API call, with no archive or external requests. */
import { createApp, h, ref } from 'vue';
import TranscriptReader from './src/TranscriptReader.vue';
import type { ScreenplayEntry, ScreenplayPage } from './src/screenplay-state';
import type { TranscriptFilters } from './src/transcript-state';
import './src/style.css';

type Fixture = {
  audio: HTMLAudioElement[];
  started: string[];
  attempts: string[];
  requests: Record<string, string>[];
  blockNext: boolean;
  holdNext: boolean;
  failNext: boolean;
  expireNext: boolean;
  release: () => void;
};
const state: Fixture = {audio:[],started:[],attempts:[],requests:[],blockNext:false,holdNext:false,failNext:false,expireNext:false,release() {}};
Object.assign(window, { playbackTest: state });
const NativeAudio = window.Audio;
Object.assign(window, { Audio: function () {
  const audio = new NativeAudio();
  state.audio.push(audio);
  const play = audio.play.bind(audio);
  audio.play = () => {
    state.attempts.push(audio.src);
    if (state.blockNext) { state.blockNext = false; return Promise.reject(new DOMException('Synthetic gesture restriction', 'NotAllowedError')); }
    return play();
  };
  audio.addEventListener('playing', () => state.started.push(audio.src));
  return audio;
} });
function silence(seconds: number) {
  const buffer = new ArrayBuffer(44 + 8000 * seconds * 2), view = new DataView(buffer);
  const text = (at: number, value: string) => [...value].forEach((char, i) => view.setUint8(at + i, char.charCodeAt(0)));
  text(0,'RIFF'); view.setUint32(4, buffer.byteLength - 8, true); text(8,'WAVEfmt ');
  view.setUint32(16,16,true); view.setUint16(20,1,true); view.setUint16(22,1,true);
  view.setUint32(24,8000,true); view.setUint32(28,16000,true); view.setUint16(32,2,true); view.setUint16(34,16,true);
  text(36,'data'); view.setUint32(40,buffer.byteLength-44,true);
  return URL.createObjectURL(new Blob([buffer], {type:'audio/wav'}));
}
const voices = ['Alpha', 'Bravo', 'Charlie'].map((text, index): ScreenplayEntry => ({type:'voice',line:{
  clip_id: text, demo_id:'synthetic-demo', speaker_name:'Synthetic actor', steam_id:null,
  recorded_at:null, round_time_ms:null, source_ordinal:index, transcript:text + ' synthetic dialogue', audio_url:silence(index ? 2 : 12),
  words:[{word_index:0,text,start_sample:0,end_sample:8000,sample_rate:8000,playable:true,boundary_status:'exact',start_seconds:0}],
}}));
const chat: ScreenplayEntry = {type:'chat',chat:{chat_id:'typed',demo_id:'synthetic-demo',source_ordinal:0,demo_tick:0,demo_time_ms:0,round_number:null,round_time_ms:null,steam_id:null,handle:'Synthetic actor',channel:'all',is_dead:false,text:'Synthetic typed chat'}};
const event: ScreenplayEntry = {type:'event',event:{event_id:'round',demo_id:'synthetic-demo',kind:'teamplay_round_start',demo_time_ms:0}};
window.addEventListener('pagehide', () => voices.forEach(entry => { if (entry.type === 'voice') URL.revokeObjectURL(entry.line.audio_url); }));
const nativeFetch = window.fetch;
window.fetch = async (input, init) => {
  const url = new URL(String(input), location.origin);
  if (url.pathname !== '/api/screenplay') {
    if (url.pathname.startsWith('/api/')) return new Response(null, {status:404});
    return nativeFetch(input, init);
  }
  const query = Object.fromEntries(url.searchParams);
  state.requests.push(query);
  if (state.holdNext && query.cursor) {
    state.holdNext = false;
    await new Promise<void>(resolve => { state.release = resolve; });
  }
  if (state.failNext && query.cursor) { state.failNext = false; return Response.json({}, {status:410}); }
  const index = Number(query.cursor ?? 0);
  const batches = [[voices[0]], [chat], [event], [voices[1], voices[2]]];
  const entries = (batches[index] ?? []).filter(entry => query.showEvents !== '0' || entry.type !== 'event');
  const expires = state.expireNext && query.cursor ? '2000-01-01' : '2099-01-01';
  state.expireNext = false;
  const page: ScreenplayPage = {token:query.showEvents === '0' ? 'synthetic-hidden-signed-token' : 'synthetic-signed-token', snapshot:'1',expires,
    scope:{demoId:'synthetic-demo'}, entries, lines:entries.flatMap(entry=>entry.type==='voice'?[entry.line]:[]),
    previous:index ? String(index-1) : null, next:index < 3 ? String(index+1) : null};
  return Response.json(page);
};
const filters = ref<TranscriptFilters>({demoId:'synthetic-demo'});
createApp({render: () => h('main', [
  h('button', {onClick: () => { filters.value = {demoId:'synthetic-demo',token:'synthetic-signed-token',cursor:'3'}; }}, 'Open later page'),
  h('audio', {controls:true,src: voices[0].type === 'voice' ? voices[0].line.audio_url : '', 'aria-label':'Other native player'}),
  h(TranscriptReader, {filters:filters.value,onNavigate:(next:TranscriptFilters)=>{filters.value=next;}}),
])}).mount('#app');
