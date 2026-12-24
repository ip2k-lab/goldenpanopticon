<script setup lang="ts">
import { computed } from 'vue';
import { cart, cartKey, toggleCart, type CartClip } from './cart-state';
import { prepareCartFeedback, showCartAddition } from './cart-feedback';
const props = defineProps<{ clip: CartClip; disabled?: boolean }>();
const selected = computed(() => cart.value.some((x) => cartKey(x) === cartKey(props.clip)));
async function toggle(event: MouseEvent) {
  const origin = (event.currentTarget as HTMLElement).getBoundingClientRect();
  if (!selected.value) prepareCartFeedback();
  if (await toggleCart(props.clip)) showCartAddition(origin);
}
</script>
<template>
  <button
    class="cart-toggle"
    type="button"
    :disabled="disabled"
    :aria-pressed="selected"
    :aria-label="(selected ? 'Remove from Cart: ' : 'Add to Cart: ') + clip.transcript"
    @click="toggle"
  >
    <span aria-hidden="true">{{ selected ? '✓' : '+' }}</span>
  </button>
</template>
<style scoped>
.cart-toggle {
  display: inline-grid;
  place-items: center;
  width: 26px;
  height: 26px;
  padding: 0;
  flex: none;
  font: 400 42px/0 var(--font-body);
  box-shadow: none;
}
.cart-toggle > span {
  transform: translateY(.065em);
  -webkit-text-stroke: 1.25px currentColor;
}
.cart-toggle[aria-pressed='true'] > span { font-size: 18px; transform: none; -webkit-text-stroke: .5px currentColor; }
.cart-toggle[aria-pressed='true'] {
  color: var(--accent-ink, #f1e5c8);
  background: var(--accent, #923a2d);
}
</style>
