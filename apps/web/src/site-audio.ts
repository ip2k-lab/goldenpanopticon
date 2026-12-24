import { ref, watch } from 'vue';

const key = 'panopticon.site-muted';

function initialMute(): boolean {
  try {
    const stored = localStorage.getItem(key);
    if (stored !== null) return stored === '1';
  } catch { /* Keep an in-memory preference if storage is unavailable. */ }
  return false;
}

/** Shared sound preference for media, the screenplay transport, and effects. */
export const siteMuted = ref(initialMute());
watch(siteMuted, muted => {
  try { localStorage.setItem(key, muted ? '1' : '0'); } catch { /* In-memory preference. */ }
}, { flush: 'sync' });

const mixKey = 'panopticon.site-mix';
const parseMix = (raw: string | null) => raw !== null && /^-?[0-3]$/.test(raw) ? Number(raw) || 0 : 0;
function initialMix(): number {
  try { return parseMix(localStorage.getItem(mixKey)); } catch { return 0; }
}
/** The demo viewer's balance: -3 game only, 0 equally loud, 3 voice only. */
export const siteMix = ref(initialMix());
watch(siteMix, mix => {
  try { localStorage.setItem(mixKey, String(mix)); } catch { /* In-memory preference. */ }
}, { flush: 'sync' });

if (typeof window !== 'undefined') {
  window.addEventListener('storage', event => {
    if (event.key === key) siteMuted.value = event.newValue === '1';
    if (event.key === mixKey) siteMix.value = parseMix(event.newValue);
  });
}

/** Native media controls change the same preference as the footer. */
export function syncNativeMute(event: Event) {
  const media = event.currentTarget;
  if (media instanceof HTMLMediaElement) siteMuted.value = media.muted;
}
