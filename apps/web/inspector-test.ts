import { createApp, h, ref } from 'vue';
import ScreenplayDocument from './src/ScreenplayDocument.vue';
import './src/style.css';
import './src/transcript-reader.css';
const words = ['Alpha', 'untimed'].map((text, word_index) => ({text, word_index, start_sample: word_index * 2205, end_sample: (word_index + 1) * 2205, sample_rate: 22050, playable: !word_index, boundary_status: word_index ? 'unaligned' : 'exact', start_seconds: null}));
const line = {clip_id:'synthetic-0', speaker_name:'Synthetic', steam_id:'76561198000000001', demo_id:'synthetic-demo', transcript:'Alpha untimed', recorded_at:'2026-01-02T12:00:00Z', recorded_at_basis:'demo_listing', map:'cp_synthetic', demo_time_ms:65000, round_number:2, round_time_ms:5000, round_time_basis:'round_intervals.round_start', source_ordinal:0, audio_url:'/synthetic.wav', words};
const log: string[] = [];
Object.assign(window, { inspectorLog: log });
createApp({ setup() { const selection = ref(false); return () => h('div', [h('button', {onClick: () => selection.value = !selection.value}, 'Toggle selection'), h(ScreenplayDocument, { entries: [{type:'voice', line}, {type:'voice', line:{...line, clip_id:'plain', words:[], transcript:'Plain dialogue'}}] as never, selected: new Set<string>(), selectionMode:selection.value, onAddLine:(l: typeof line) => log.push('add:'+l.clip_id), onPlayWord:(l: typeof line, w: typeof words[number]) => log.push('word:'+l.clip_id+':'+w.word_index), onChoose:() => log.push('choose'), onPlay:() => log.push('play') })]); }}).mount('#app');
