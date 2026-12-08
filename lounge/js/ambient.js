// The lounge's decorative life: the cat, the neon, the staff's habits and the light of the hour. None of it
// reads a room's state, except to keep the waiter out of the way and to dim a lounge where nobody works.
// Everything advances by the simulation's dt and draws on its own seeded stream, so captures repeat.

const span = (rng, min, max) => min + rng() * (max - min);
const pick = (rng, list) => list[Math.floor(rng() * list.length)];
const CALM = 0.5; // how fast things move with reduced motion

// ---------- the cat ----------

// The right-hand cushion: a sleeping room has the left one.
export const CAT_SOFA = { foot: [158, 210], seat: [158, 184] };
export const CAT_ROAM = [[118, 254], [200, 262], [330, 262], [424, 258], [508, 254], [360, 296]];
const CAT_GAP = [150, 262]; // the way between the sofa and the card table
const CAT_SPEED = 20;

function catWalk(cat, rng, toSofa) {
  const to = toSofa ? CAT_SOFA.foot : pick(rng, CAT_ROAM.filter(([x, y]) => x !== cat.x || y !== cat.y));
  const fromSofa = cat.x === CAT_SOFA.foot[0] && cat.y === CAT_SOFA.foot[1];
  Object.assign(cat, { state: 'walk', napNext: toSofa, path: toSofa || fromSofa ? [CAT_GAP, to] : [to] });
}

// sit → walk → sit, stretch or (at the sofa) nap; nap → stretch → down from the sofa and off again.
export function stepCat(cat, dt, rng, calm = false) {
  if (cat.state === 'walk') {
    const [tx, ty] = cat.path[0];
    const dx = tx - cat.x, dy = ty - cat.y, d = Math.hypot(dx, dy), step = CAT_SPEED * dt * (calm ? CALM : 1);
    if (Math.abs(dx) > 0.5) cat.dir = dx > 0 ? 1 : -1;
    if (d > step) { cat.x += dx / d * step; cat.y += dy / d * step; return; }
    cat.x = tx; cat.y = ty; cat.path.shift();
    if (cat.path.length) return;
    if (cat.napNext) {
      [cat.x, cat.y] = CAT_SOFA.seat;
      Object.assign(cat, { state: 'nap', onSofa: true, left: span(rng, 20, 40) });
    } else if (rng() < 0.25) Object.assign(cat, { state: 'stretch', left: 2.2 });
    else Object.assign(cat, { state: 'sit', left: span(rng, 4, 10) });
    return;
  }
  cat.left -= dt;
  if (cat.left > 0) return;
  if (cat.state === 'nap') Object.assign(cat, { state: 'stretch', left: 2.2 });
  else if (cat.state === 'stretch' && cat.onSofa) {
    [cat.x, cat.y] = CAT_SOFA.foot;
    cat.onSofa = false;
    catWalk(cat, rng, false);
  } else if (cat.state === 'stretch') Object.assign(cat, { state: 'sit', left: span(rng, 4, 10) });
  else catWalk(cat, rng, rng() < 0.3);
}

// ---------- the neon ----------

const FLICKER_SEC = 0.5;

export function stepNeon(neon, dt, rng, calm = false) {
  neon.left -= dt;
  if (neon.left <= 0) { neon.burst = FLICKER_SEC; neon.left = span(rng, 8, 28); }
  neon.burst = Math.max(0, neon.burst - dt);
  neon.on = calm || neon.burst === 0 || Math.floor(neon.burst * 10) % 2 === 0;
}

// ---------- the staff ----------

export function stepBar(bar, barman, dt, rng) {
  bar.left -= dt;
  if (bar.left <= 0) {
    const act = bar.act !== 'idle' ? 'idle' : rng() < 0.3 ? 'pour' : 'polish';
    bar.act = act;
    bar.left = act === 'idle' ? span(rng, 5, 11) : act === 'polish' ? span(rng, 3, 6) : 2.6;
  }
  barman.act = bar.act;
}

// Along the aisle, in front of the sofa, the card table, the bar and the VIP corner.
export const WAITER_STOPS = [130, 200, 272, 395, 450, 500];
const WAITER_SPEED = 22, WAITER_REACH = 30;

// `agents` are the rooms on screen: he never stops in front of one, where he would cover it.
export function stepWaiter(w, n, agents, dt, rng, calm = false) {
  if (w.pause > 0) { w.pause -= dt; n.still = w.pause > 0; return; }
  n.still = false;
  w.to ??= pick(rng, WAITER_STOPS.filter(x => x !== n.x));
  const dx = w.to - n.x, step = WAITER_SPEED * dt * (calm ? CALM : 1);
  if (dx) n.dir = dx > 0 ? 1 : -1;
  if (Math.abs(dx) > step) { n.x += n.dir * step; return; }
  n.x = w.to;
  w.to = null;
  if (agents.some(a => !a.walking && a.y < n.y && Math.abs(a.x - n.x) <= WAITER_REACH)) return;
  w.pause = span(rng, 1.5, 4);
  n.still = true;
}

export function createAmbient(rng) {
  const [x, y] = CAT_ROAM[0];
  return {
    cat: { state: 'sit', x, y, dir: 1, left: span(rng, 2, 6), path: [], napNext: false, onSofa: false },
    neon: { on: true, burst: 0, left: span(rng, 8, 28) },
    bar: { act: 'idle', left: span(rng, 2, 8) },
    waiter: { to: null, pause: 0 },
  };
}

// ---------- the light ----------

// Multiplied over the scene, so each theme keeps its own palette. `neon` scales the sign's glow.
const DAY = { tint: [255, 255, 255], neon: 1 };
const EVENING = { tint: [255, 222, 188], neon: 1.12 };
const NIGHT = { tint: [172, 170, 212], neon: 1.35 };
const HOURS = [[0, NIGHT], [5, NIGHT], [7, DAY], [17, DAY], [18.5, EVENING], [20, EVENING], [22, NIGHT], [24, NIGHT]];
const QUIET_DIM = 0.88;

export function lightAt(minute, quiet) {
  const h = minute / 60;
  const i = HOURS.findIndex(([at]) => at > h);
  const [h0, a] = HOURS[i - 1], [h1, b] = HOURS[i];
  const k = (h - h0) / (h1 - h0), mix = (p, q) => p + (q - p) * k;
  return {
    tint: a.tint.map((v, c) => Math.round(mix(v, b.tint[c]) * (quiet ? QUIET_DIM : 1))),
    neon: Math.round(mix(a.neon, b.neon) * 100) / 100,
  };
}

export function shade(g, light, w, h) {
  if (!light || light.tint.every(v => v === 255)) return;
  g.globalCompositeOperation = 'multiply';
  g.fillStyle = `rgb(${light.tint})`;
  g.fillRect(0, 0, w, h);
  g.globalCompositeOperation = 'source-over';
}

// The maître sign's canvas glow, stronger as the night draws in.
export const neonGlow = (light, alpha) => `rgba(255,60,150,${(alpha + ((light?.neon ?? 1) - 1) * 0.6).toFixed(2)})`;

const WORKING = new Set(['work', 'slot', 'coffee', 'visitor', 'bossSide']);
export const working = a => WORKING.has(a.state);
