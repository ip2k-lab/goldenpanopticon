<script setup lang="ts">
import { nextTick, onBeforeUnmount, ref, watch } from 'vue';
const soundtrackUrl = '/cart/pyro-comic-flight.webm?v=comic-three-bursts';
const stillUrl = '/cart/pyro-comic.webp';
const recoilUrl = '/cart/pyro-comic-recoil.webp';
const smokeUrl = '/cart/pyro-comic-smoke.webp', flameUrl = '/cart/pyro-comic-flame.webp';
const props = defineProps<{ active: boolean; muted: boolean }>();
const emit = defineEmits<{ finished: []; audioBlocked: [] }>();
const visible = ref(false), elapsed = ref(0);
const audio = ref<HTMLAudioElement>(), thruster = ref<HTMLElement>();
const burst = ref(false), recoil = ref(false);
const smoke = ref<{ id: number; x: number; y: number; size: number }[]>([]);
let timer: ReturnType<typeof setTimeout> | undefined;
let startup: ReturnType<typeof setTimeout> | undefined;
let generation = 0, frame = 0, serial = 0, lastSmoke = -1, startedAt = 0;
function stop() {
  if (timer) clearTimeout(timer);
  if (startup) clearTimeout(startup);
  cancelAnimationFrame(frame); frame = 0; timer = undefined;
  audio.value?.pause(); visible.value = false;
  smoke.value = []; burst.value = false; recoil.value = false; lastSmoke = -1;
}
function finish() { if (!visible.value) return; stop(); emit('finished'); }
function animate(now: number) {
  if (!visible.value) return;
  // Audio can advance the shared clock; wall time guarantees continuous motion
  // when playback is muted, denied, delayed or stalled. Never rewind a burst.
  const time = elapsed.value = Math.max(elapsed.value, (now - startedAt) / 1000, audio.value?.currentTime ?? 0);
  burst.value = [2, 3.1, 4.2].some(start => time >= start && time < start + .35);
  recoil.value = burst.value && Math.floor(time * 30) % 6 < 3;
  if (time >= 5.97) { finish(); return; }
  if (time >= 1.429 && (lastSmoke < 0 || now - lastSmoke >= 100)) {
    const point = thruster.value?.getBoundingClientRect();
    if (point) {
      // Viewport coordinates are captured once. Puffs do not follow the actor.
      const id = ++serial;
      smoke.value = [...smoke.value.slice(-24), { id, x: point.x, y: point.y, size: Math.max(28, Math.min(46, innerWidth * .055)) }];
      lastSmoke = now;
    }
  }
  frame = requestAnimationFrame(animate);
}
async function start(id: number) {
  await nextTick();
  const player = audio.value;
  if (!player || id !== generation) return;
  let launched = false;
  const launch = () => {
    if (launched || id !== generation || !visible.value) return;
    launched = true;
    startedAt = performance.now() - player.currentTime * 1000;
    frame = requestAnimationFrame(animate);
  };
  // Give normal cold playback a bounded head start so the original mix and
  // picture begin together. A pending play promise must never hold the effect.
  const deadline = startup = setTimeout(launch, 500);
  player.muted = props.muted;
  try { await player.play(); }
  catch {
    if (id !== generation) return;
    if (!props.muted) emit('audioBlocked');
    player.pause();
  } finally {
    clearTimeout(deadline);
    launch();
  }
}
watch(() => props.active, active => {
  ++generation; stop();
  if (!active) return;
  if (window.matchMedia('(prefers-reduced-motion: reduce)').matches) { emit('finished'); return; }
  elapsed.value = 0; visible.value = true;
  timer = setTimeout(finish, 7000);
  void start(generation);
}, { immediate: true });
watch(() => props.muted, muted => { if (audio.value) audio.value.muted = muted; });
onBeforeUnmount(() => { ++generation; stop(); });
</script>
<template>
  <div v-if="visible" class="cart-flight" aria-hidden="true">
    <div v-for="puff in smoke" :key="puff.id" class="cart-smoke" :style="{ left: puff.x + 'px', top: puff.y + 'px', width: puff.size + 'px' }" @animationend="smoke = smoke.filter(item => item.id !== puff.id)">
      <img :src="smokeUrl" alt="" />
    </div>
    <div class="actor" :class="{ firing: burst }" :data-time="elapsed" :style="{ animationDelay: -elapsed + 's' }">
      <audio ref="audio" :src="soundtrackUrl" preload="auto" ></audio>
      <!-- The approved composite supplies sound only. Visible pixels and motion
           come from transparent sprites and the shared monotonic clock. -->
      <img class="still" :src="recoil ? recoilUrl : stillUrl" alt="" />
      <img v-if="burst" class="fallback-flame" :src="flameUrl" alt="" />
      <span ref="thruster" class="thruster-marker"></span>
    </div>
  </div>
</template>
<style scoped>
.cart-flight{position:fixed;inset:0;overflow:hidden;z-index:1000;pointer-events:none}
.actor {
  position:absolute;left:0;top:0;
  /* The transparent artwork remains 70–115px wide. */
  width:clamp(70px,12vw,115px);height:clamp(70px,12vw,115px);
  animation:flight 5.97s both paused;
}
.still{position:absolute;width:100%;top:8.333%;left:0}
.thruster-marker{position:absolute;left:89.3%;top:32%;width:0;height:0}
.fallback-flame{position:absolute;width:67%;left:-60%;top:-12%;height:auto}
.cart-smoke{position:fixed;aspect-ratio:1;transform-origin:6.25% 62.5%;animation:smoke-drift 1.6s ease-out forwards;will-change:transform,opacity}
.cart-smoke img{display:block;width:100%;height:100%;transform:translate(-6.25%,-62.5%)}
@keyframes smoke-drift{
  0%{opacity:.68;transform:scale(.4)}
  60%{opacity:.32}
  100%{opacity:0;transform:translate(22px,-12px) scale(1.7)}
}
@keyframes flight {
  0%{transform:translate(calc(99vw - 100%),3vh) rotate(3deg)}
  24%{transform:translate(calc(97vw - 100%),5vh) rotate(7deg);animation-timing-function:cubic-bezier(.45,0,.76,.47)}
  43%{transform:translate(calc(67vw - 70%),36vh) rotate(-10deg);animation-timing-function:ease-out}
  55%{transform:translate(calc(47vw - 60%),42vh) rotate(-16deg);animation-timing-function:ease-in-out}
  71%{transform:translate(calc(33vw - 50%),17vh) rotate(6deg);animation-timing-function:ease-in}
  85%{transform:translate(calc(20vw - 40%),28vh) rotate(-8deg)}
  100%{transform:translate(-160%,66vh) rotate(-14deg)}
}
@media(prefers-reduced-motion:reduce){.cart-flight{display:none}}
</style>
