import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  createAmbient, stepCat, stepNeon, stepBar, stepWaiter, lightAt, shade, working,
  CAT_SOFA, CAT_ROAM, WAITER_STOPS,
} from '../../lounge/js/ambient.js';
import { mulberry32 } from '../../lounge/js/rng.js';
import { createWorld, stepWorld, makeRngs, STEP } from '../../lounge/js/sim.js';
import { renderFrame } from '../../lounge/js/scene.js';
import { npcPose } from '../../lounge/js/agents.js';

function fakeCanvas() {
  const ctx = new Proxy({
    getImageData: (x, y, w, h) => ({ data: new Uint8ClampedArray(w * h * 4) }),
    createImageData: (w, h) => ({ data: new Uint8ClampedArray(w * h * 4) }),
    createRadialGradient: () => ({ addColorStop() {} }),
  }, { get: (o, k) => (k in o ? o[k] : () => {}), set: (o, k, v) => { o[k] = v; return true; } });
  return { width: 0, height: 0, getContext: () => ctx };
}
globalThis.document ??= { createElement: () => fakeCanvas() };

// Every change of the cat's state over `sec` seconds, as { from, to, after, x, y, onSofa }.
function catRun(seed, sec, calm = false) {
  const rng = mulberry32(seed), cat = createAmbient(rng).cat;
  const changes = [];
  let state = cat.state, held = 0, walked = 0;
  for (let i = 0; i < sec / STEP; i++) {
    const [x, y] = [cat.x, cat.y], was = cat.state;
    stepCat(cat, STEP, rng, calm);
    if (was === 'walk' && cat.state === 'walk') walked = Math.max(walked, Math.hypot(cat.x - x, cat.y - y) / STEP);
    held += STEP;
    if (cat.state !== state) {
      changes.push({ from: state, to: cat.state, after: held, x: cat.x, y: cat.y, onSofa: cat.onSofa });
      state = cat.state; held = 0;
    }
  }
  return { changes, walked };
}

test('the cat naps only on the sofa, stretches after a nap and moves through its four states', () => {
  const { changes } = catRun(5, 1800);
  const seen = new Set(changes.map(c => c.to));
  assert.deepEqual([...seen].sort(), ['nap', 'sit', 'stretch', 'walk']);
  const allowed = { sit: ['walk'], walk: ['sit', 'nap', 'stretch'], nap: ['stretch'], stretch: ['sit', 'walk'] };
  for (const c of changes) assert.ok(allowed[c.from].includes(c.to), `${c.from} -> ${c.to}`);
  const naps = changes.filter(c => c.to === 'nap');
  assert.ok(naps.length > 2);
  for (const n of naps) assert.deepEqual([n.x, n.y, n.onSofa], [...CAT_SOFA.seat, true]);
  for (const c of changes.filter(c => c.from === 'nap')) assert.ok(c.after >= 20 && c.after <= 41, `napped ${c.after}`);
  for (const c of changes.filter(c => c.to !== 'nap' && !(c.from === 'nap' && c.to === 'stretch'))) assert.equal(c.onSofa, false, `${c.from} -> ${c.to}`);
  for (const c of changes.filter(c => c.to === 'sit' && c.from === 'walk')) assert.ok(CAT_ROAM.some(([x, y]) => x === c.x && y === c.y));
});

test('the cat is reproducible from its seed, and slower with reduced motion', () => {
  assert.deepEqual(catRun(9, 300).changes, catRun(9, 300).changes);
  assert.notDeepEqual(catRun(9, 300).changes, catRun(10, 300).changes);
  assert.ok(catRun(9, 300, true).walked < catRun(9, 300).walked * 0.7);
});

test('the neon flickers once in a while, and never with reduced motion', () => {
  const run = calm => {
    const rng = mulberry32(3), neon = createAmbient(rng).neon;
    let off = 0, bursts = 0, quietFor = Infinity;
    for (let i = 0; i < 600 / STEP; i++) {
      stepNeon(neon, STEP, rng, calm);
      if (!neon.on) { off++; if (quietFor > 2) bursts++; quietFor = 0; } else quietFor += STEP;
    }
    return { share: off * STEP / 600, bursts };
  };
  const r = run(false);
  assert.ok(r.bursts >= 15 && r.bursts <= 70, `${r.bursts} flickers in 10 minutes`);
  assert.ok(r.share < 0.03, `dark ${r.share} of the time`);
  assert.deepEqual(run(false), r);
  assert.deepEqual(run(true), { share: 0, bursts: 0 });
});

test('the bartender mostly stands, and polishes or pours now and then', () => {
  const run = () => {
    const rng = mulberry32(4), bar = createAmbient(rng).bar, barman = {};
    const time = { idle: 0, polish: 0, pour: 0 };
    for (let i = 0; i < 900 / STEP; i++) { stepBar(bar, barman, STEP, rng); time[barman.act] += STEP; }
    return time;
  };
  const time = run();
  assert.ok(time.idle > time.polish && time.polish > time.pour && time.pour > 5, JSON.stringify(time));
  assert.deepEqual(run(), time);
  const pose = act => npcPose({ kind: 'barman', x: 416, act }, 1).pose;
  assert.deepEqual([pose('idle').ra, pose('pour').ra, pose(undefined).ra], ['down', 'half', 'forward']);
});

// The waiter over `sec` seconds: the stops he paused at, and the order he reached them in.
function waiterRun(seed, { agents = [], sec = 600, calm = false } = {}) {
  const rng = mulberry32(seed), am = createAmbient(rng), n = { x: 130, y: 266, dir: 1 };
  const paused = [];
  let fastest = 0;
  for (let i = 0; i < sec / STEP; i++) {
    const x = n.x, was = n.still;
    stepWaiter(am.waiter, n, agents, STEP, rng, calm);
    fastest = Math.max(fastest, Math.abs(n.x - x) / STEP);
    assert.ok(n.x >= 120 && n.x <= 520);
    if (n.still && !was) paused.push(n.x);
  }
  return { paused, fastest };
}

test('the waiter varies his route and pauses at empty tables only', () => {
  const free = waiterRun(8);
  assert.deepEqual([...new Set(free.paused)].sort((a, b) => a - b), WAITER_STOPS);
  const turns = free.paused.slice(2).filter((x, i) => x === free.paused[i]);
  assert.ok(turns.length < free.paused.length / 2, 'not a fixed back and forth');
  assert.deepEqual(waiterRun(8).paused, free.paused);
  const seated = { x: 200, y: 238, walking: false };
  const busy = waiterRun(8, { agents: [seated] });
  assert.ok(busy.paused.length > 10);
  assert.ok(busy.paused.every(x => Math.abs(x - seated.x) > 30), `${busy.paused}`);
  assert.ok(waiterRun(8, { calm: true }).fastest < free.fastest * 0.7);
  assert.equal(npcPose({ kind: 'waiter', x: 200, dir: 1, still: true }, 0.2).pose.legs, 'stand');
});

const at = (h, m = 0, quiet = false) => lightAt(h * 60 + m, quiet);
const brightness = l => l.tint[0] + l.tint[1] + l.tint[2];

test('the light follows the clock: neutral by day, warmer in the evening, darker at night with a brighter neon', () => {
  assert.deepEqual(at(12), { tint: [255, 255, 255], neon: 1 });
  const evening = at(19), night = at(23);
  assert.ok(evening.tint[0] > evening.tint[1] && evening.tint[1] > evening.tint[2], 'warm');
  assert.ok(brightness(night) < brightness(evening) && brightness(evening) < brightness(at(12)));
  assert.ok(night.neon > evening.neon && evening.neon > 1);
  assert.deepEqual(at(0), at(23, 59), 'no jump at midnight');
  for (let m = 1; m < 1440; m++) {
    const a = lightAt(m - 1, false), b = lightAt(m, false);
    a.tint.forEach((v, i) => assert.ok(Math.abs(v - b.tint[i]) <= 2, `a step at minute ${m}`));
  }
});

test('a quiet lounge is a little dimmer, never by much', () => {
  for (const h of [3, 12, 19]) {
    const ratio = brightness(at(h, 0, true)) / brightness(at(h));
    assert.ok(ratio > 0.82 && ratio < 0.95, `${h}h: ${ratio}`);
    assert.equal(at(h, 0, true).neon, at(h).neon);
  }
  assert.ok(Math.min(...at(2, 0, true).tint) >= 130, 'figures stay readable');
});

test('shade paints one multiply rectangle, and none in full light', () => {
  const calls = [];
  const g = { globalCompositeOperation: 'source-over', fillStyle: '', fillRect: () => calls.push([g.globalCompositeOperation, g.fillStyle]) };
  shade(g, null, 10, 10);
  shade(g, at(12), 10, 10);
  assert.deepEqual(calls, []);
  shade(g, at(23), 10, 10);
  assert.deepEqual(calls, [['multiply', `rgb(${at(23).tint})`]]);
  assert.equal(g.globalCompositeOperation, 'source-over');
});

test('working: a room at the cards, on a subagent, starting or consulting; not one waiting on anything', () => {
  for (const state of ['work', 'slot', 'coffee', 'visitor']) assert.equal(working({ state }), true, state);
  for (const state of ['queue', 'smoke', 'blocked', 'ready', 'whisky', 'dance', 'sleep', 'boss', 'exit']) assert.equal(working({ state }), false, state);
});

test('the decorations are no room: no figure, no staff entry, no hitbox', () => {
  const { rng, fxRng } = makeRngs(11);
  const world = createWorld({ rng, fxRng });
  const ctx = fakeCanvas().getContext('2d'), bg = fakeCanvas();
  world.light = at(23, 0, true);
  for (let i = 1; i <= 1800; i++) {
    stepWorld(world, STEP, i * STEP);
    renderFrame(ctx, bg, world, i * STEP);
    assert.equal(world.agents.length, 0);
    assert.equal(world.hitboxes.length, world.npcs.length, 'only the staff can be clicked');
  }
  assert.equal(world.npcs.length, 6);
  assert.ok(world.particles.parts.some(p => p.k === 'curl'), 'the ashtray smokes');
});

test('with a seed the ambient life runs the same however many frames are drawn', () => {
  const run = frames => {
    const { rng, fxRng } = makeRngs(21);
    const world = createWorld({ demo: true, rng, fxRng });
    const ctx = fakeCanvas().getContext('2d'), bg = fakeCanvas();
    for (let i = 1; i <= 2400; i++) {
      stepWorld(world, STEP, i * STEP);
      for (let k = 0; k < frames; k++) renderFrame(ctx, bg, world, i * STEP);
    }
    return JSON.stringify([world.ambient, world.npcs.map(n => [n.x, n.dir, n.act, n.still])]);
  };
  assert.equal(run(0), run(2));
});
