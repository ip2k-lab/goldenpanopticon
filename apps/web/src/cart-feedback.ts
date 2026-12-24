import { watch } from 'vue';
import { siteMuted } from './site-audio';

const arrivalUrl = '/cart/cart-arrival.webm';
let context: AudioContext | undefined;
let output: GainNode | undefined;
watch(siteMuted, muted => { if (output) output.gain.value = muted ? 0 : 1; }, { flush: 'sync' });
let sample: Promise<AudioBuffer | null> | undefined;

export function preloadCartSound() {
  if (siteMuted.value || sample || !window.OfflineAudioContext) return;
  sample = fetch(arrivalUrl)
    .then(response => {
      if (!response.ok) throw new Error('Sound unavailable');
      return response.arrayBuffer();
    })
    .then(data => new OfflineAudioContext(2, 1, 48000).decodeAudioData(data))
    .catch(() => { sample = undefined; return null; });
}

// Unlock output in the gesture, before Web Locks resolves the cart mutation.
export function prepareCartFeedback() {
  if (siteMuted.value || !window.AudioContext) return;
  preloadCartSound();
  try {
    context ??= new AudioContext();
    if (!output) {
      output = context.createGain();
      output.gain.value = siteMuted.value ? 0 : 1;
      output.connect(context.destination);
    }
    if (context.state !== 'running') void context.resume().catch(() => {});
  } catch { /* The cart still works without audio output. */ }
}

async function playLaunchSound() {
  const buffer = await sample;
  if (!buffer || !context || siteMuted.value) return;
  const source = context.createBufferSource();
  source.buffer = buffer;
  if (!output) return;
  source.connect(output);
  source.start();
}

export function showCartAddition(origin: DOMRect) {
  void playLaunchSound();
  const hud = document.querySelector<HTMLElement>('.cart-hud');
  const speaker = hud?.querySelector('.cart-speaker');
  if (!hud || !speaker || matchMedia('(prefers-reduced-motion: reduce)').matches || !hud.animate) return;

  const glyph = document.createElement('span');
  glyph.className = 'cart-transfer';
  glyph.setAttribute('aria-hidden', 'true');
  const movie = document.createElement('video');
  movie.className = 'cart-arrival';
  movie.muted = true;
  movie.playsInline = true;
  movie.src = arrivalUrl;
  glyph.append(movie);
  document.body.append(glyph);
  void movie.play().then(() => glyph.classList.add('playing')).catch(() => {});

  const target = speaker.getBoundingClientRect();
  const x = origin.left + origin.width / 2 - 14;
  const y = origin.top + origin.height / 2 - 14;
  const dx = target.left + target.width / 2 - 14 - x;
  const dy = target.top + target.height / 2 - 14 - y;
  const lift = Math.min(70, Math.hypot(dx, dy) * .18);
  // Each pair gives elapsed time and distance along the arc. The release covers
  // 20% of the path, the middle coasts, and the last few pixels ease into the HUD.
  const phases = [
    [0, 0], [.07, .012], [.14, .065], [.22, .20], [.38, .47],
    [.55, .70], [.72, .875], [.86, .968], [.94, .993], [1, 1],
  ];
  const arc = phases.map(([offset, distance]) => {
    const height = 4 * lift * distance * (1 - distance);
    const scale = .9 + .2 * Math.sin(distance * Math.PI) - .35 * distance;
    return { offset, transform: `translate(${x + distance * dx}px, ${y + distance * dy - height}px) scale(${scale})` };
  });
  const flight = glyph.animate(arc, { duration: 830, easing: 'linear' });
  const remove = () => { movie.pause(); glyph.remove(); };
  flight.oncancel = remove;
  flight.onfinish = () => {
    remove();
    hud.getAnimations().forEach(previous => previous.cancel());
    hud.animate([
      { offset: 0, transform: 'rotate(0deg) scale(1)' },
      { offset: .16, transform: 'rotate(-28deg) scale(1.25)' },
      { offset: .34, transform: 'rotate(24deg) scale(1.20)' },
      { offset: .53, transform: 'rotate(-16deg) scale(1.13)' },
      { offset: .70, transform: 'rotate(10deg) scale(1.07)' },
      { offset: .85, transform: 'rotate(-4deg) scale(1.02)' },
      { offset: 1, transform: 'rotate(0deg) scale(1)' },
    ], { duration: 360, easing: 'ease-in-out' });
  };
}
