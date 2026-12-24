// Festive lights strung around the site title. Pure geometry: the component measures the title
// and passes boxes in; this module returns the wire and the bulbs. Same input, same lights.
//
// Look and rhythm follow TF2's Festive weapon lights (palette sampled from the game's
// festive_lights_* textures; the material steps three frames at 1 fps and pulses its
// self-illumination on a 1 s sine). No game asset is used or shipped.

export type Box = { left: number; right: number; top: number; bottom: number };
/** One rendered line of the title: its glyph boxes from cap height to baseline. */
export type TitleLine = { glyphs: Box[]; capTop: number; baseline: number };
export type Layer = 'back' | 'front';
export type BulbColor = 'red' | 'lime' | 'gold' | 'cyan' | 'orange';
export type Bulb = {
  x: number; y: number; // where the socket clips onto the wire
  angle: number; // degrees; 0 points the bulb down
  size: number; // socket to tip, px
  color: BulbColor;
  phase: 0 | 1 | 2; // the frame in which this bulb is dark
  layer: Layer;
};
export type Lights = { wire: Record<Layer, string>; width: number; bulbs: Bulb[]; halo: number };

export const BULB_COLORS: readonly BulbColor[] = ['red', 'lime', 'gold', 'cyan', 'orange'];
/** Valve's material: three frames, one per second. */
export const FRAME_COUNT = 3;
export const FRAME_MS = 1000;

/** Lights show from 1 December to 6 January, by the visitor's own calendar. */
export function festiveSeason(date: Date): boolean {
  const month = date.getMonth(), day = date.getDate();
  return month === 11 || (month === 0 && day <= 6);
}

// A C9 bulb in its own units: socket at the origin, tip at (0, 1), glass widest at 0.62 down.
const OUTLINE = [[-0.2, 0], [0.2, 0], [-0.36, 0.62], [0.36, 0.62], [0, 1]];
const rotate = (b: Pick<Bulb, 'x' | 'y' | 'angle' | 'size'>, u: number, v: number) => {
  const r = (b.angle * Math.PI) / 180, c = Math.cos(r), s = Math.sin(r);
  return { x: b.x + (u * c - v * s) * b.size, y: b.y + (u * s + v * c) * b.size };
};
/** Where a bulb's light comes from: the middle of its glass. */
export const glowCenter = (b: Pick<Bulb, 'x' | 'y' | 'angle' | 'size'>) => rotate(b, 0, 0.62);
/** The box around a whole bulb, socket to tip, as drawn. */
export function bulbBox(b: Pick<Bulb, 'x' | 'y' | 'angle' | 'size'>): Box {
  const p = OUTLINE.map(([u, v]) => rotate(b, u, v));
  return { left: Math.min(...p.map(q => q.x)), right: Math.max(...p.map(q => q.x)), top: Math.min(...p.map(q => q.y)), bottom: Math.max(...p.map(q => q.y)) };
}
const overlaps = (a: Box, b: Box) => a.left < b.right && a.right > b.left && a.top < b.bottom && a.bottom > b.top;

/** Small deterministic PRNG (mulberry32): the string hangs the same way on every render. */
function random(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

type Point = { x: number; y: number };
type Segment = { from: Point; control: Point; to: Point; layer: Layer };

const lerp = (a: number, b: number, t: number) => a + (b - a) * t;
function at(s: Segment, t: number): Point {
  const u = 1 - t;
  return {
    x: u * u * s.from.x + 2 * u * t * s.control.x + t * t * s.to.x,
    y: u * u * s.from.y + 2 * u * t * s.control.y + t * t * s.to.y,
  };
}
function tangent(s: Segment, t: number): Point {
  return {
    x: 2 * (1 - t) * (s.control.x - s.from.x) + 2 * t * (s.to.x - s.control.x),
    y: 2 * (1 - t) * (s.control.y - s.from.y) + 2 * t * (s.to.y - s.control.y),
  };
}
const inside = (p: Point, b: Box, pad = 0) =>
  p.x > b.left - pad && p.x < b.right + pad && p.y > b.top - pad && p.y < b.bottom + pad;

/** A segment that crosses any glyph goes behind the letters, so the text stays readable. */
function crossesGlyph(s: Segment, glyphs: Box[], pad: number) {
  for (let i = 0; i <= 16; i++) {
    const p = at(s, i / 16);
    if (glyphs.some(g => inside(p, g, pad))) return true;
  }
  return false;
}

/**
 * Hang a string of lights around the title's lines.
 * @param lines the title's lines, top to bottom, glyphs left to right
 * @param bounds where bulbs may hang (the title's column inside the header); the wire stays in it
 * @param fontSize the title's font size in px; everything scales with it
 * @param seed varies the mess, never the rules
 */
export function hangLights(lines: TitleLine[], bounds: Box, fontSize: number, seed = 25): Lights {
  const rand = random(seed);
  const fs = fontSize;
  const bulbSize = Math.max(7, fs * 0.56);
  const halo = bulbSize * 2.1;
  const margin = bulbSize * 0.45; // keep a little air between a lit glass and the bounds
  const glyphs = lines.flatMap(l => l.glyphs);
  const clampX = (x: number) => Math.min(bounds.right - margin, Math.max(bounds.left + margin, x));
  const clampY = (y: number) => Math.min(bounds.bottom - margin, Math.max(bounds.top + margin, y));
  const segments: Segment[] = [];
  let cursor: Point | undefined;

  const push = (to: Point, sag: number) => {
    to = { x: clampX(to.x), y: clampY(to.y) };
    if (!cursor) { cursor = to; return; }
    const from = cursor;
    const control = { x: lerp(from.x, to.x, 0.5 + (rand() - 0.5) * 0.3), y: clampY(Math.max(from.y, to.y) + sag) };
    const s: Segment = { from, control, to, layer: 'front' };
    s.layer = crossesGlyph(s, glyphs, fs * 0.04) ? 'back' : 'front';
    segments.push(s);
    cursor = to;
  };

  const filled = lines.filter(l => l.glyphs.length);
  const outerRight = Math.max(...glyphs.map(g => g.right)), outerLeft = Math.min(...glyphs.map(g => g.left));

  // Hook the wire at gaps between letters, mostly over the tops and now and then under the line,
  // so it winds around the letters instead of running straight across them.
  function across(line: TitleLine, dir: 1 | -1, canHigh: boolean, canLow: boolean) {
    const order = dir > 0 ? line.glyphs : [...line.glyphs].reverse();
    const capHeight = line.baseline - line.capTop;
    const high = () => line.capTop - capHeight * (0.08 + rand() * 0.34);
    const low = () => line.baseline + capHeight * (0.08 + rand() * 0.34);
    let since = 0, wasLow = false;
    for (let i = 1; i < order.length; i++) {
      since++;
      const a = order[i - 1], b = order[i];
      const wordGap = (dir > 0 ? b.left - a.right : a.left - b.right) > fs * 0.18;
      if (since < 2 + Math.floor(rand() * 2) && !wordGap) continue;
      const x = dir > 0 ? (a.right + b.left) / 2 : (a.left + b.right) / 2;
      const goLow: boolean = !canHigh || (canLow && (wordGap ? rand() < 0.7 : !wasLow && rand() < 0.28));
      const span = Math.abs(x - (cursor?.x ?? x));
      // Uneven sag: some swags clear the letters, some droop behind their tops.
      push({ x, y: goLow ? low() : high() }, (goLow ? 0.08 + rand() * 0.4 : 0.15 + rand() * 0.5) * Math.min(capHeight, span * 0.4));
      wasLow = goLow; since = 0;
    }
  }

  if (filled.length === 1) {
    // One line: in from the left at mid height, over and under the letters, off the right end.
    const [line] = filled, capHeight = line.baseline - line.capTop;
    const first = line.glyphs[0], last = line.glyphs[line.glyphs.length - 1];
    push({ x: first.left - fs * 0.55, y: lerp(line.capTop, line.baseline, 0.35) }, 0);
    across(line, 1, true, true);
    push({ x: last.right + (last.right - last.left) + fs * 0.35, y: lerp(line.capTop, line.baseline, 0.2) }, capHeight * 0.3);
    push({ x: last.right + (last.right - last.left) + fs * 0.6, y: lerp(line.capTop, line.baseline, 0.2) + fs * 0.55 }, fs * 0.05);
  } else if (filled.length > 1) {
    // Wrapped lines sit too close for wire between them, so the string frames the block:
    // across the first line's tops, down the outside, back along the last line's feet.
    const top = filled[0], bottom = filled[filled.length - 1];
    const topCap = top.baseline - top.capTop, bottomCap = bottom.baseline - bottom.capTop;
    push({ x: top.glyphs[0].left - fs * 0.4, y: top.capTop - topCap * 0.05 }, 0);
    across(top, 1, true, false);
    const side = outerRight + fs * 0.35;
    push({ x: side, y: top.capTop + topCap * 0.15 }, topCap * 0.12);
    for (const middle of filled.slice(1, -1)) push({ x: side + fs * 0.1, y: (middle.capTop + middle.baseline) / 2 }, 0);
    push({ x: side, y: bottom.baseline + bottomCap * 0.2 }, 0);
    across(bottom, -1, false, true);
    push({ x: outerLeft - fs * 0.3, y: bottom.baseline + bottomCap * 0.25 }, bottomCap * 0.15);
    push({ x: outerLeft - fs * 0.55, y: bottom.baseline + bottomCap * 0.25 - fs * 0.5 }, fs * 0.05);
  }

  // Bulbs clip on at even spacing along the wire and point away from the letters.
  const bulbs: Bulb[] = [];
  const spacing = fs * 0.74;
  let carry = spacing * 0.5, n = 0;
  for (const s of segments) {
    const samples: { p: Point; d: number; t: number }[] = [];
    let length = 0, prev = s.from;
    for (let i = 0; i <= 48; i++) {
      const t = i / 48, p = at(s, t);
      length += Math.hypot(p.x - prev.x, p.y - prev.y);
      samples.push({ p, d: length, t });
      prev = p;
    }
    for (let d = carry; d < length; d += spacing) {
      const sample = samples.find(x => x.d >= d)!;
      const tan = tangent(s, sample.t);
      // Perpendicular to the wire, on the side away from the nearest line's middle.
      const line = lines.reduce((best, l) => Math.abs((l.capTop + l.baseline) / 2 - sample.p.y) < Math.abs((best.capTop + best.baseline) / 2 - sample.p.y) ? l : best);
      const middle = (line.capTop + line.baseline) / 2;
      let nx = -tan.y, ny = tan.x;
      const norm = Math.hypot(nx, ny) || 1;
      nx /= norm; ny /= norm;
      if ((sample.p.y - middle) * ny < 0 || (Math.abs(sample.p.y - middle) < 1 && ny < 0)) { nx = -nx; ny = -ny; }
      const tilt = (rand() - 0.5) * 50;
      const angle = (Math.atan2(-nx, ny) * 180) / Math.PI + tilt;
      const placed = { x: sample.p.x, y: sample.p.y, angle, size: bulbSize };
      const box = bulbBox(placed);
      // A bulb must fit inside the bounds, or it is skipped (never clipped).
      const ok = box.left >= bounds.left && box.right <= bounds.right && box.top >= bounds.top && box.bottom <= bounds.bottom;
      if (ok) {
        const hidden = s.layer === 'back' || glyphs.some(g => overlaps(box, g));
        // Neighbours alternate: one of every three is dark in each frame, never two in a row.
        const before = bulbs[bulbs.length - 1];
        let phase = ((n + (rand() < 0.2 ? 1 : 0)) % 3) as 0 | 1 | 2;
        if (before && before.phase === phase) phase = ((phase + 1) % 3) as 0 | 1 | 2;
        let color = BULB_COLORS[n % BULB_COLORS.length];
        if (rand() < 0.25) color = BULB_COLORS[(n + 2) % BULB_COLORS.length];
        if (before && before.color === color) color = BULB_COLORS[(BULB_COLORS.indexOf(color) + 1) % BULB_COLORS.length];
        bulbs.push({ ...placed, color, phase, layer: hidden ? 'back' : 'front' });
        n++;
      }
    }
    carry = ((carry - length) % spacing + spacing) % spacing;
    if (carry === 0) carry = spacing;
  }

  const r = (v: number) => Math.round(v * 10) / 10;
  const path = (layer: Layer) => segments.filter(s => s.layer === layer)
    .map(s => `M${r(s.from.x)} ${r(s.from.y)}Q${r(s.control.x)} ${r(s.control.y)} ${r(s.to.x)} ${r(s.to.y)}`).join('');
  return { wire: { back: path('back'), front: path('front') }, width: Math.max(1.2, fs * 0.075), bulbs, halo };
}
