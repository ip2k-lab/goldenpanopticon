import { watch } from 'vue';
import { siteMuted } from './site-audio';

// This public TF2 Wiki file is loaded only after an actual 429 and only when
// sound is enabled. The remote server receives the visitor's media request.
export const CART_RATE_SOUND = 'https://wiki.teamfortress.com/w/images/5/5a/Pyro_cloakedspyidentify01.wav';
let current: HTMLAudioElement | undefined;
export function stopCartRateLimit() {
  current?.pause();
  current = undefined;
}
watch(siteMuted, muted => { if (current) current.muted = muted; }, { flush: 'sync' });
export function playCartRateLimit() {
  stopCartRateLimit();
  if (siteMuted.value) return;
  try {
    const audio = new Audio(CART_RATE_SOUND);
    current = audio;
    audio.onended = audio.onerror = () => { if (current === audio) current = undefined; };
    // Browser autoplay policy or network failure must never affect the Cart.
    void audio.play().catch(() => { if (current === audio) current = undefined; });
  } catch { current = undefined; }
}
