<script setup lang="ts">
import PlayIcon from './PlayIcon.vue';
import { onBeforeUnmount, onMounted, ref, watch } from 'vue';
import { cart, cartKey, cartNotice, removeCart, emptyCart, completeCart } from './cart-state';
import { preloadCartSound } from './cart-feedback';
import { siteMuted as muted, syncNativeMute } from './site-audio';
import CartCelebration from './CartCelebration.vue';
import { prepareCartPack, fetchCartExcerpt, CartRateLimitError } from './cart-download';
import { playCartRateLimit, stopCartRateLimit } from './cart-rate-sound';
import { toast } from 'vue-sonner';
import CartToaster from './CartToaster.vue';
import SpeakerIdentity from './SpeakerIdentity.vue';
import type { CartEntry } from './cart-state';
const busy = ref(false),
  celebrating = ref(false);
const anchor = ref<HTMLElement>();
const panel = ref<HTMLDetailsElement>();
function closeCart(focus = false) {
  clearPreview();
  if (!panel.value?.open) return;
  panel.value.open = false;
  if (focus) panel.value.querySelector('summary')?.focus();
}
const navigated = () => closeCart();
function onCartClick(event: MouseEvent) {
  const link = (event.target as HTMLElement).closest('a');
  if (link?.getAttribute('href')?.startsWith('#speaker/')) closeCart();
}
const docked = ref(false);
let observer: IntersectionObserver | undefined;
onMounted(() => {
  preloadCartSound();
  window.addEventListener('hashchange', navigated);
  window.addEventListener('popstate', navigated);
  if (!anchor.value) return;
  observer = new IntersectionObserver(([entry]) => {
    docked.value = entry.boundingClientRect.top < 0 && !entry.isIntersecting;
  });
  observer.observe(anchor.value);
});
onBeforeUnmount(() => { observer?.disconnect(); window.removeEventListener('hashchange', navigated); window.removeEventListener('popstate', navigated); });
const controller = new AbortController();
async function download() {
  if (busy.value || !cart.value.length) return;
  clearPreview();
  const submitted = cart.value.map((x) => ({ ...x }));
  busy.value = true;
  try {
    const blob = await prepareCartPack(submitted, controller.signal);
    if (controller.signal.aborted) return;
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = 'panopticon-recordings.zip';
    document.body.append(a);
    try {
      a.click();
      await completeCart(submitted);
      celebrating.value = true;
      toast.success('Download started.');
    } finally {
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 60000);
    }
  } catch (e) {
    if (!controller.signal.aborted) {
      if (e instanceof CartRateLimitError) playCartRateLimit();
      toast.error((e as Error).message + '. Your Cart is retained.');
    }
  } finally {
    busy.value = false;
  }
}
const preview = ref<{ key: string; url: string; blob: boolean }>();
const previewBusy = ref('');
let previewController: AbortController | undefined;
function clearPreview() {
  previewController?.abort();
  previewBusy.value = '';
  if (preview.value?.blob) URL.revokeObjectURL(preview.value.url);
  preview.value = undefined;
}
async function playPreview(item: CartEntry) {
  clearPreview();
  const current = new AbortController();
  previewController = current;
  previewBusy.value = cartKey(item);
  try {
    const signal = AbortSignal.any([current.signal, AbortSignal.timeout(120000)]);
    if (item.kind === 'excerpt') {
      const blob = await fetchCartExcerpt(item, signal);
      if (current.signal.aborted) return;
      preview.value = { key: cartKey(item), url: URL.createObjectURL(blob), blob: true };
    } else {
      preview.value = { key: cartKey(item), url: `/api/cart/clips/${encodeURIComponent(item.clip_id)}/audio?${new URLSearchParams({ snapshot: item.snapshot })}`, blob: false };
    }
  } catch (e) {
    if (!current.signal.aborted) toast.error((e as Error).message);
  } finally { if (previewController === current) previewBusy.value = ''; }
}
watch(cartNotice, notice => { if (notice) toast.error(notice); });
watch(() => cart.value.map(cartKey).join(','), () => {
  if ((preview.value && !cart.value.some(item => cartKey(item) === preview.value!.key)) ||
      (previewBusy.value && !cart.value.some(item => cartKey(item) === previewBusy.value))) clearPreview();
});
onBeforeUnmount(() => { controller.abort(); clearPreview(); stopCartRateLimit(); });
</script>
<template>
  <div class="cart-anchor" ref="anchor">
    <details ref="panel" class="cart-panel" @keydown.esc.prevent="closeCart(true)" @toggle="!panel?.open && clearPreview()" @click="onCartClick" :class="{ 'cart-docked': docked }">
      <summary :aria-label="`Cart, ${cart.length} of 100 items`" title="Open recording cart">
        <span class="cart-hud" aria-hidden="true">
          <span class="cart-load">
            <span class="cart-speaker">
              <img src="/cart/voice.svg" alt="" />
            </span>
            <span class="cart-count">x{{ cart.length }}</span>
          </span>
        </span>
      </summary>
      <section class="cart-popover" aria-label="Recording Cart">
        <h2>Your Cart</h2>
        <p v-if="!cart.length">Cart is empty.</p>
        <div v-else class="cart-table-wrap">
          <table>
            <thead><tr><th scope="col">Speaker</th><th scope="col">Line</th><th scope="col"><span class="sr-only">Play</span></th><th scope="col"><span class="sr-only">Remove</span></th></tr></thead>
            <tbody><tr v-for="item in cart" :key="cartKey(item)">
              <td>
                <span v-if="item.kind === 'excerpt' && (item.speakers?.length ?? 0) > 1"
                  class="cart-group" role="group" aria-label="Multiple speakers">
                  <SpeakerIdentity v-for="speaker in item.speakers"
                    :key="speaker.steam_id ?? speaker.speaker_name" :speaker-id="speaker.steam_id"
                    :name="speaker.speaker_name" :avatar-size="24" avatar-only />
                </span>
                <SpeakerIdentity v-else :speaker-id="item.steam_id"
                  :name="item.speaker_name || 'Unknown speaker'" :avatar-size="24" />
              </td>
              <td>{{ item.transcript }}</td>
              <td><button type="button" :disabled="previewBusy === cartKey(item)" :aria-label="`Play ${item.transcript}`" :aria-busy="previewBusy === cartKey(item)" @click="playPreview(item)">
                <span v-if="previewBusy === cartKey(item)" aria-hidden="true">…</span>
                <PlayIcon v-else />
              </button></td>
              <td><button type="button" :aria-label="`Remove ${item.transcript}`" @click="removeCart(cartKey(item))">×</button></td>
            </tr></tbody>
          </table>
        </div>
        <audio v-if="preview" :src="preview.url" :muted="muted" @volumechange="syncNativeMute" controls autoplay aria-label="Cart recording preview" @error="toast.error('Recording unavailable.'); clearPreview()" />
        <div class="cart-actions">
          <button type="button" :disabled="!cart.length" @click="emptyCart">Empty cart</button
          ><button type="button" :disabled="busy || !cart.length" @click="download">
            <span class="cart-pyro" aria-hidden="true"></span>{{
              busy ? 'thonking…' : 'Download Pack'
            }}
          </button>
        </div>
      </section>
    </details>
  </div>
  <Teleport to="body"><CartToaster /></Teleport>
  <CartCelebration
    :active="celebrating"
    :muted="muted"
    @finished="celebrating = false"
    @audio-blocked="toast.info('Download started. Your browser blocked celebration audio.')"
  />
</template>
<style scoped>
.cart-anchor { width: clamp(66px, 8vw, 94px); aspect-ratio: 5 / 4; align-self: start; }
.cart-panel { margin: 0; position: relative; width: 100%; z-index: 4; }
.cart-panel[open] { z-index: 31; } /* Over the demo viewer's strip (ViewerDock.vue). */
.cart-panel.cart-docked {
  position: fixed;
  inset: max(18px, env(safe-area-inset-top)) max(18px, env(safe-area-inset-right)) auto auto;
  width: 66px;
}
/* The phone header owns the sticky space; a second floating cart obscures the reader. */
@media (max-width: 700px) {
  .cart-panel.cart-docked { position: relative; inset: auto; width: 100%; }
}
.cart-panel summary {
  padding: 0;
  cursor: pointer;
  list-style: none;
  display: block;
  border-radius: 4px;
  filter: drop-shadow(0 2px 2px #15232bc0);
}
.cart-panel summary::-webkit-details-marker { display: none; }
.cart-panel summary:focus-visible { outline: 3px solid var(--gold); outline-offset: 2px; }
.cart-hud {
  display: block;
  position: relative;
  aspect-ratio: 5 / 4;
  background: url('/cart/escort.svg') center / contain no-repeat;
}
.cart-load {
  position: absolute;
  inset: 6.25% 13% 41.25%;
  display: flex;
  justify-content: center;
  align-items: center;
  gap: 3%;
  color: #fff3d9;
  font: 400 clamp(14px, 2vw, 20px)/1 var(--font-body);
  font-variant-numeric: tabular-nums;
}
.cart-docked .cart-load { font-size: 14px; }
.cart-speaker { position: relative; width: 26%; }
.cart-speaker img { width: 100%; display: block; }

.cart-pyro {
  width: 42px;
  height: 43px;
  flex: none;
  background: url('/cart/thermal-thruster.webp') center top / 100% auto no-repeat;
}
.cart-actions button:has(.cart-pyro) { padding-block: 0; }
.cart-count {
  white-space: nowrap;
  transform: translateY(.085em);
}
.cart-popover {
  position: absolute;
  right: 0;
  top: calc(100% + 0.5rem);
  width: min(30rem, calc(100vw - 3.5rem));
  max-height: min(70dvh, 36rem);
  overflow-y: auto;
  box-sizing: border-box;
  padding: 1rem;
  background: var(--surface-raised, #f1e5c8);
  color: var(--ink, #302c29);
  border: 1px solid var(--accent, #923a2d);
  border-radius: 3px;
  z-index: 30;
  box-shadow: 0 0.5rem 2rem #0008;
}
.cart-popover h2 {
  margin-top: 0;
}
.cart-table-wrap { max-height: 45vh; overflow: auto; }
.cart-group { display: flex; flex-wrap: wrap; align-items: center; gap: 3px; }
.cart-popover table { width: 100%; table-layout: fixed; border-collapse: collapse; font-size: .9rem; line-height: 1.25; }
.cart-popover th { text-align: left; color: var(--muted, #675b4a); }
.cart-popover th, .cart-popover td { padding: 3px 4px; border-bottom: 1px solid var(--line, #675b4a); vertical-align: middle; }
.cart-popover th:first-child { width: 30%; }
.cart-popover th:nth-last-child(-n+2) { width: 34px; }
.cart-popover td:first-child :deep(.speaker-identity) { gap: 5px; }
.cart-popover th { font-family: var(--font-display); }
.cart-popover td:nth-child(2) { overflow-wrap: anywhere; }
.cart-popover td button { padding: 0; width: 26px; height: 26px; font: bold 16px/1 sans-serif; }
.cart-popover audio { display: block; width: 100%; margin-block: .5rem; }
.sr-only { position: absolute; width: 1px; height: 1px; padding: 0; margin: -1px; overflow: hidden; clip: rect(0,0,0,0); white-space: nowrap; border: 0; }
.cart-actions button {
  display: flex;
  align-items: center;
  gap: 0.5rem;
}
.cart-actions {
  display: flex;
  gap: .4rem;
  margin-top: .5rem;
  flex-wrap: wrap;
}
.cart-popover > p {
  font-size: 0.85rem;
}
@media (max-width: 640px) {
  .cart-popover { padding: .65rem; width: min(30rem, calc(100vw - 2.5rem)); }
  .cart-actions button { font-size: .88rem; padding-inline: .68rem; }
  .cart-pyro { width: 30px; height: 33px; }
}
</style>
