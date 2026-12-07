import { mulberry32 } from './rng.js';
import { SLOT_X } from './scene-static.js';
import { createCast, addAgent, stepAgents, go, walkIn, seat, calls } from './agents.js';
import { createSlot, stepSlot, maybeAutoSpin, isSpinning } from './slots.js';
import { createParticles, stepParticles, emitFirework } from './particles.js';
import { createAmbient, stepNeon, stepCat, stepBar, stepWaiter } from './ambient.js';
import { DingScheduler } from './timing.js';
import { BLOCKS, NEW_ROOMS, NEW_ROOM_INFO, createNpcs } from './demo.js';
import { t } from './i18n.js';

export const STEP = 1 / 30;
export const HAIR_STYLES = ['short', 'bob', 'long', 'spiky', 'bun'];
export const OUTFITS = ['shirt', 'jacket', 'dress'];

const MAX_BURST = 5;

const QUIET = { ding() {}, noise() {}, thunk() {}, tick() {}, jackpot() {}, lose() {}, fanfare() {} };

export function makeRngs(seed) {
  if (seed === null || seed === undefined || seed === '' || !Number.isFinite(Number(seed))) return { rng: Math.random, fxRng: Math.random };
  const s = Number(seed) | 0;
  return { rng: mulberry32(s), fxRng: mulberry32(s ^ 0x5bd1e995) };
}

// `rng` drives the simulation (agents, slots, demo actions); `fxRng` only cosmetics
// (particles, flicker, sound), so drawing more or fewer frames never shifts the simulation.
// `floors` makes it the building (the live lounge and the demo): agents get places and lift rides.
// Without it, the single-room lounge the README capture draws. `here` is the place on screen: only its
// agents play the slots and deal cards. A demo world deals on a timer; a live one only what dealCards asks.
export function createWorld({ demo = false, rng = Math.random, fxRng = Math.random, floors, lang } = {}) {
  const agents = demo ? createCast({ rng, lang }) : [];
  if (floors) for (const a of agents) seat(agents, a, floors);
  const world = {
    demo, agents, ...(floors ? { floors, here: null, slotsAt: null } : {}),
    npcs: createNpcs(),
    slots: SLOT_X.map((x, i) => createSlot(x, i)),
    particles: createParticles(fxRng),
    hitboxes: [], emitters: [], frame: 0, rng, fxRng,
    ding: new DingScheduler(22),
    cheerUntil: 0, ringUntil: 0, fireworksUntil: 0, fireworksAt: null, lastCard: 0,
    drinkAt: -9, handAt: -9,
    // `calm` is the reader's reduced-motion setting, `light` the hour's (null: full light); the page sets both.
    calm: false, light: null,
  };
  // The ambient life gets a stream of its own, seeded from fxRng once: frames drawn never shift it.
  world.ambientRng = mulberry32(fxRng() * 4294967296);
  world.ambient = createAmbient(world.ambientRng);
  return world;
}

// Whether something that happens at a place is in view. The single room shows everything; in the building
// `world.view` is the view on screen ('floor:<project>', 'lobby' with its terrace, or 'facade'), and the
// facade, drawn from the street, shows nothing at room coordinates.
export function onScreen(world, place) {
  if (!world.floors) return true;
  return place != null && (place === world.view || (world.view === 'lobby' && place === 'terrace'));
}

export function ringNow(world, tNow, sfx = QUIET) {
  world.ding.markRung(tNow); world.ringUntil = tNow + 1; sfx.ding();
}

// Asks for `n` cards from a figure; the next step on screen deals them. Capped, so what piles up while nothing
// steps (a reconnect, a hidden tab) never floods the table.
export function dealCards(a, n) {
  a.cards = Math.min(MAX_BURST, (a.cards ?? 0) + n);
}

function throwCard({ particles, fxRng }, a) {
  particles.parts.push({ k: 'card', x0: a.x, y0: a.y - 14, x1: 176 + fxRng() * 118, y1: 226 + fxRng() * 4, x: a.x, y: a.y - 14, life: 0, max: 99 });
}

// One fixed simulation step. hooks: { sfx, popup(x, y, key, small, place), onGone(agent) }: a popup is drawn
// at its place's coordinates, so only while that place is on screen (onScreen).
export function stepWorld(world, dt, tNow, hooks = {}) {
  const { agents, rng, fxRng } = world;
  const sfx = hooks.sfx || QUIET;
  const here = a => !world.floors || a.place === world.here;
  world.frame++;
  for (const a of stepAgents(agents, dt, tNow)) hooks.onGone?.(a);
  const { ambient, ambientRng, calm } = world;
  const npc = kind => world.npcs.find(n => n.kind === kind);
  stepWaiter(ambient.waiter, npc('waiter'), agents.filter(here), dt, ambientRng, calm);
  stepBar(ambient.bar, npc('barman'), dt, ambientRng);
  stepCat(ambient.cat, dt, ambientRng, calm);
  stepNeon(ambient.neon, dt, ambientRng, calm);
  if (world.demo && tNow - world.lastCard > 0.9) {
    world.lastCard = tNow;
    const ws = agents.filter(a => a.state === 'work' && !a.walking && here(a));
    if (ws.length) throwCard(world, ws[fxRng() * ws.length | 0]);
  }
  for (const a of agents) {
    // A walking figure deals once it sits; one out of view has no table to deal to.
    if (!a.cards || (a.walking && here(a))) continue;
    if (here(a)) for (let i = 0; i < a.cards; i++) throwCard(world, a);
    a.cards = 0;
  }
  const blocked = agents.filter(a => calls(a) && !a.walking).length;
  if (world.ding.shouldRing(tNow, blocked)) { world.ringUntil = tNow + 1; sfx.ding(); }
  if (world.fireworksUntil > tNow && onScreen(world, world.fireworksAt) && fxRng() < 0.07) { emitFirework(world.particles); sfx.noise(0.2, 0.04); }
  // Every floor shows the same two machines: a spin started on one floor ends when the user leaves it,
  // so its outcome never pays out (or sounds) over another view.
  if (world.floors && world.slotsAt !== world.here) {
    world.slotsAt = world.here;
    for (const s of world.slots) if (isSpinning(s)) Object.assign(s, { spin: [false, false, false], user: false, events: [], auto: tNow });
  }
  world.slots.forEach((s, i) => {
    const occupied = agents.some(a => a.state === 'slot' && a.spot === i && !a.walking && here(a));
    maybeAutoSpin(s, tNow, occupied, rng);
    const outcome = stepSlot(s, tNow);
    for (const ev of s.events) { if (ev === 'stop') sfx.thunk(); else if (fxRng() < 0.5) sfx.tick(); }
    s.events.length = 0;
    if (outcome === 'jackpot') {
      sfx.jackpot(); hooks.popup?.(s.x + 14, 150, 'pop.jackpot', false, world.here);
      for (let k = 0; k < 40; k++) world.particles.parts.push({ k: 'coin', x: s.x + 14, y: 192, vx: (fxRng() - 0.5) * 3, vy: -1.5 - fxRng() * 2.5, life: 0, max: 160, floor: 236 + fxRng() * 6 });
    } else if (outcome === 'lose') { sfx.lose(); hooks.popup?.(s.x + 14, 150, 'pop.lose', true, world.here); }
  });
  stepParticles(world.particles);
  // Registered by the last drawn frame: only what is on screen emits, from where it was drawn.
  for (const emit of world.emitters) emit(world.frame, tNow);
}

// A merge at `place`: fireworks and the fanfare, only with the place in view. No cheering here: it would make
// rooms that merged nothing look as if they had. hooks: { sfx, popup }.
export function celebrate(world, place, tNow, hooks = {}) {
  world.fireworksUntil = tNow + 6; world.fireworksAt = place;
  if (onScreen(world, place)) (hooks.sfx || QUIET).fanfare(); hooks.popup?.(400, 120, 'pop.merge', false, place);
}

// The demo menu. hooks: { sfx, popup, later(fn, seconds), lang }.
export function demoActions(world, hooks = {}) {
  const { agents, rng } = world;
  const sfx = hooks.sfx || QUIET;
  const later = hooks.later || ((fn, sec) => setTimeout(fn, sec * 1000));
  let blockIndex = 0, newIndex = 0;
  return {
    block() {
      const ws = agents.filter(a => a.state === 'work' && !a.walking);
      // A menu click answers where the user is looking, not only at the bell.
      if (!ws.length || agents.filter(a => a.state === 'blocked').length >= 2) { hooks.popup?.(246, 240, 'pop.receptionFull', true, world.view ?? 'lobby'); return; }
      const a = ws[rng() * ws.length | 0];
      a.info.block = structuredClone(BLOCKS[blockIndex++ % BLOCKS.length]);
      a.info.steps = [...(a.info.steps || []), t('step.blocked', hooks.lang)];
      go(world, a, 'blocked', (ag, tArrive) => ringNow(world, tArrive, sfx));
    },
    // The celebration is the merged room's, on its floor; with no room waiting at the whisky, the floor on screen's.
    merge(tNow) {
      const w = agents.find(a => a.state === 'whisky' && !a.walking);
      const place = w ? w.place : world.here ?? null;
      celebrate(world, place, tNow, hooks);
      world.cheerUntil = tNow + 2.5;
      if (w) {
        w.info.steps = [...(w.info.steps || []), t('step.merged', hooks.lang)];
        if (w.info.pass) w.info.pass = { ...w.info.pass, state: 'merged' };
        go(world, w, 'dance', ag => later(() => go(world, ag, 'exit'), 9));
      }
      const old = agents.find(a => a.state === 'dance' && a !== w && !a.walking);
      if (old) go(world, old, 'exit');
    },
    newRoom() {
      const [name, project] = NEW_ROOMS[newIndex++ % NEW_ROOMS.length];
      const front = agents.filter(a => a.state === 'queue' && !a.walking).sort((p, q) => q.x - p.x)[0];
      const look = { model: 'queued', skin: rng() * 5 | 0, hair: rng() * 7 | 0, hs: HAIR_STYLES[rng() * 5 | 0], outfit: OUTFITS[rng() * 3 | 0] };
      const nw = addAgent(agents, { id: name, state: 'queue', look, info: NEW_ROOM_INFO(project) }, rng);
      walkIn(world, nw, 'queue');
      if (front && agents.filter(a => a.state === 'coffee').length < 2) {
        later(() => {
          // A second click before this one fired picked the same front room.
          if (front.state !== 'queue' || agents.filter(a => a.state === 'coffee').length >= 2) return;
          front.look = { ...front.look, model: rng() < 0.5 ? 'sonnet' : 'opus' };
          front.info.steps = [...(front.info.steps || []), t('step.admitted', hooks.lang)];
          go(world, front, 'coffee');
          later(() => agents.filter(a => a.state === 'queue' && !a.walking).forEach(a => go(world, a, 'queue')), 0.6);
        }, 1.2);
      }
    },
  };
}
