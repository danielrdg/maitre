import { test } from 'node:test';
import assert from 'node:assert/strict';
import { t } from '../../lounge/js/i18n.js';
import { createWorld, stepWorld, demoActions, makeRngs, STEP, onScreen, celebrate } from '../../lounge/js/sim.js';
import { renderFrame } from '../../lounge/js/scene.js';

// Just enough of a 2D canvas for renderFrame and the sprite builder to run in Node.
function fakeCanvas() {
  const ctx = new Proxy({
    getImageData: (x, y, w, h) => ({ data: new Uint8ClampedArray(w * h * 4) }),
    createImageData: (w, h) => ({ data: new Uint8ClampedArray(w * h * 4) }),
    gradients: 0,
    createRadialGradient: () => { ctx.gradients++; return { addColorStop() {} }; },
  }, {
    get: (t, k) => (k in t ? t[k] : () => {}),
    set: (t, k, v) => { t[k] = v; return true; },
  });
  return { width: 0, height: 0, getContext: () => ctx };
}
globalThis.document ??= { createElement: () => fakeCanvas() };

function simulate(rendersAfterStep) {
  const { rng, fxRng } = makeRngs(42);
  const world = createWorld({ demo: true, rng, fxRng });
  let timers = [];
  const hooks = { later: (fn, sec) => timers.push({ at: t + sec, fn }) };
  const act = demoActions(world, hooks);
  const ctx = fakeCanvas().getContext('2d'), bg = fakeCanvas();
  let t = 0;
  for (let i = 1; i <= 900; i++) {
    t = i * STEP;
    const due = timers.filter(x => x.at <= t); timers = timers.filter(x => x.at > t);
    due.forEach(x => x.fn());
    if (i === 60) act.block(t);
    if (i === 120) act.merge(t);
    if (i === 200) act.newRoom(t);
    if (i === 400) act.block(t);
    stepWorld(world, STEP, t, hooks);
    for (let k = 0; k < rendersAfterStep(i); k++) renderFrame(ctx, bg, world, t);
  }
  return JSON.stringify({ agents: world.agents, slots: world.slots });
}

test('with a seed, the simulation does not depend on how many frames are drawn', () => {
  const none = simulate(() => 0);
  assert.equal(simulate(() => 1), none);
  assert.equal(simulate(i => (i * 7) % 4), none);
});

test('makeRngs gives separate, reproducible streams for a seed', () => {
  const a = makeRngs(42), b = makeRngs('42');
  const draw = r => [r(), r(), r()];
  assert.deepEqual(draw(a.rng), draw(b.rng));
  assert.deepEqual(draw(a.fxRng), draw(b.fxRng));
  assert.notDeepEqual(draw(makeRngs(42).rng), draw(makeRngs(42).fxRng));
  assert.equal(makeRngs(null).rng, Math.random);
  assert.equal(makeRngs('abc').rng, Math.random);
});

test('leaving a floor cancels a spin the user started there: no outcome, no coins, no sound', async () => {
  const { startSpin, isSpinning } = await import('../../lounge/js/slots.js');
  const floors = [{ project: 'scratch', floor: 1, theme: 'hall', locked: false }];
  const { rng, fxRng } = makeRngs(3);
  const world = createWorld({ demo: true, rng, fxRng, floors });
  world.here = 'floor:scratch';
  const heard = [], pops = [];
  const sfx = new Proxy({}, { get: (_, k) => () => heard.push(k) });
  const hooks = { sfx, popup: (...a) => pops.push(a) };
  let t = 0;
  const step = sec => { for (let i = 0; i < sec / STEP; i++) { t += STEP; stepWorld(world, STEP, t, hooks); } };
  step(0.1);
  startSpin(world.slots[0], t, true, () => 0);
  step(0.3);
  heard.length = 0;
  world.here = null;
  step(3);
  assert.equal(isSpinning(world.slots[0]), false, 'cancelled');
  assert.deepEqual(heard.filter(k => ['jackpot', 'lose', 'thunk', 'tick'].includes(k)), []);
  assert.deepEqual(pops, []);
  assert.equal(world.particles.parts.filter(p => p.k === 'coin').length, 0);
});

// ---------- the demo building ----------

const demoWorld = async (seed = 42) => {
  const demo = await import('../../lounge/js/demo.js');
  const { rng, fxRng } = makeRngs(seed);
  return { demo, world: createWorld({ demo: true, rng, fxRng, floors: demo.demoFloors() }) };
};

test('the demo cast spans four made-up projects and one scratch room, each on its own floor', async () => {
  const demo = await import('../../lounge/js/demo.js');
  assert.deepEqual(demo.demoFloors(), [
    { project: 'webshop', floor: 1, theme: 'hall', locked: false },
    { project: 'api', floor: 2, theme: 'casino', locked: false },
    { project: 'mobile', floor: 3, theme: 'deco', locked: false },
    { project: 'docs', floor: 4, theme: 'tiki', locked: false },
    { project: 'scratch', floor: 5, theme: 'hall', locked: true },
  ]);
  assert.notEqual(demo.demoFloors(), demo.demoFloors(), 'a fresh list each time');
  const projects = demo.DEMO_CAST.map(e => e[3].project);
  assert.deepEqual(projects.filter(p => !p), [], 'every entry names its project');
  assert.deepEqual([...new Set(projects)].sort(), ['api', 'docs', 'mobile', 'scratch', 'webshop']);
  assert.equal(projects.filter(p => p === 'scratch').length, 1, 'one scratch room');
  const { world } = await demoWorld();
  for (const f of demo.demoFloors()) assert.ok(world.agents.some(a => a.place === `floor:${f.project}`), `someone on ${f.project}`);
  const fable = world.agents.find(a => a.state === 'boss'), visitor = world.agents.find(a => a.state === 'visitor');
  assert.equal(fable.place, visitor.place, 'Fable and its visitor share a floor');
});

test('demo block sends a working agent through the lift to the lobby bell, from any view', async () => {
  const { LOBBY } = await import('../../lounge/js/places.js');
  const outcomes = [];
  for (const here of [null, 'floor:docs', 'lobby']) {
    const { world } = await demoWorld();
    world.here = here;
    const act = demoActions(world, { later: () => {} });
    let t = 0, rode = false;
    const before = new Set(world.agents.filter(a => a.state === 'blocked'));
    act.block(t);
    const a = world.agents.find(b => b.state === 'blocked' && !before.has(b));
    assert.ok(a, 'an agent got blocked');
    const from = a.place;
    assert.match(from, /^floor:(webshop|api|mobile|docs)$/);
    for (let i = 0; i < 30 / STEP; i++) { t += STEP; stepWorld(world, STEP, t); if (a.place === null) rode = true; }
    assert.ok(rode, 'it rode the lift');
    assert.equal(a.place, 'lobby');
    assert.equal(a.walking, false);
    assert.ok(LOBBY.spots.blocked.some(([x, y]) => x === a.x && y === a.y), `at the bell, not at ${a.x},${a.y}`);
    assert.ok(world.ringUntil > 0, 'the bell rang');
    outcomes.push({ id: a.id, from, x: a.x, y: a.y });
  }
  assert.deepEqual(outcomes[1], outcomes[0]);
  assert.deepEqual(outcomes[2], outcomes[0]);
});

for (const here of [null, 'floor:docs', 'lobby']) test(`demo merge dances on the room's own floor; a new room arrives on the sidewalk and the front goes up (here: ${here})`, async () => {
  const { world } = await demoWorld();
  world.here = here;
  let timers = [], t = 0;
  const act = demoActions(world, { later: (fn, sec) => timers.push({ at: t + sec, fn }) });
  const step = sec => {
    for (let i = 0; i < sec / STEP; i++) {
      t += STEP;
      const due = timers.filter(x => x.at <= t); timers = timers.filter(x => x.at > t);
      due.forEach(x => x.fn());
      stepWorld(world, STEP, t);
    }
  };
  const w = world.agents.find(a => a.state === 'whisky');
  const home = w.place;
  act.merge(t);
  step(5);
  assert.equal(w.state, 'dance');
  assert.equal(w.place, home, 'it dances on its floor');
  assert.equal(w.walking, false);

  const front = world.agents.filter(a => a.state === 'queue').sort((p, q) => q.x - p.x)[0];
  act.newRoom(t);
  const nw = world.agents[world.agents.length - 1];
  assert.equal(nw.place, 'lobby', 'it walks in from the street');
  assert.ok(nw.info.project, 'a new room has a project');
  step(30);
  assert.equal(nw.state, 'queue');
  assert.equal(nw.place, 'lobby');
  assert.equal(front.state, 'coffee');
  assert.equal(front.place, `floor:${front.info.project}`, 'the front room went up to its floor');
});

test('onScreen: the single room shows everything; the building only the place in view, the terrace with the lobby', () => {
  assert.equal(onScreen(createWorld(), 'floor:api'), true);
  assert.equal(onScreen(createWorld(), null), true);
  const world = createWorld({ floors: [] });
  world.view = 'floor:api';
  assert.equal(onScreen(world, 'floor:api'), true);
  assert.equal(onScreen(world, 'floor:docs'), false);
  assert.equal(onScreen(world, null), false, 'nowhere in particular is nowhere in the building');
  world.view = 'lobby';
  assert.equal(onScreen(world, 'lobby'), true);
  assert.equal(onScreen(world, 'terrace'), true);
  world.view = 'facade';
  assert.equal(onScreen(world, 'lobby'), false, 'the facade draws no popup at room coordinates');
});

test('demo merge: "MERGE!" and the fireworks belong to the merged room\'s floor, and show only while it is in view', async () => {
  const { world } = await demoWorld();
  const w = world.agents.find(a => a.state === 'whisky');
  world.view = world.here = 'floor:docs';
  const pops = [];
  const act = demoActions(world, { later: () => {}, popup: (x, y, key, small, place) => pops.push({ key, place }) });
  let t = 1;
  act.merge(t);
  assert.deepEqual(pops, [{ key: 'pop.merge', place: w.place }]);
  const sparks = () => world.particles.parts.filter(p => p.k === 'spark').length;
  for (let i = 0; i < 60; i++) { t += STEP; stepWorld(world, STEP, t); }
  assert.equal(sparks(), 0, 'no fireworks over another floor');
  const ctx = fakeCanvas().getContext('2d');
  renderFrame(ctx, fakeCanvas(), world, t);
  const away = ctx.gradients;
  world.view = world.here = w.place;
  for (let i = 0; i < 60; i++) { t += STEP; stepWorld(world, STEP, t); }
  assert.ok(sparks() > 0, 'fireworks on its own floor');
  ctx.gradients = 0;
  renderFrame(ctx, fakeCanvas(), world, t);
  assert.equal(ctx.gradients, away + 1, 'and the window glows only there');
});

test('demo block with the reception full says so in the view on screen, whichever it is', async () => {
  for (const view of ['lobby', 'floor:docs', 'facade']) {
    const { world } = await demoWorld();
    world.view = view;
    const pops = [];
    const act = demoActions(world, { later: () => {}, popup: (x, y, key, small, place) => pops.push({ key, place }) });
    act.block(0); act.block(0);
    assert.deepEqual(pops, [{ key: 'pop.receptionFull', place: view }], view);
    assert.equal(onScreen(world, pops[0].place), true, `${view}: shown`);
  }
  const { world } = await demoWorld();
  const pops = [];
  demoActions(world, { later: () => {}, popup: (x, y, key, small, place) => pops.push(place) }).block(0);
  demoActions(world, { later: () => {}, popup: (x, y, key, small, place) => pops.push(place) }).block(0);
  assert.deepEqual(pops, ['lobby'], 'before any view is set: the lobby, where the bell is');
});

test('with a seed, the demo building runs the same twice', async () => {
  const run = async () => {
    const { world } = await demoWorld(7);
    let timers = [], t = 0;
    const act = demoActions(world, { later: (fn, sec) => timers.push({ at: t + sec, fn }) });
    for (let i = 1; i <= 900; i++) {
      t = i * STEP;
      const due = timers.filter(x => x.at <= t); timers = timers.filter(x => x.at > t);
      due.forEach(x => x.fn());
      if (i === 60) act.block(t);
      if (i === 120) act.merge(t);
      if (i === 200) act.newRoom(t);
      if (i === 400) act.block(t);
      stepWorld(world, STEP, t);
    }
    return JSON.stringify(world.agents);
  };
  assert.equal(await run(), await run());
});

test('two rapid "new room" clicks never admit the same front room twice', async () => {
  const { demo, world } = await demoWorld();
  assert.ok(world.agents.filter(a => a.state === 'coffee').length < 2);
  assert.ok(world.agents.some(a => a.state === 'queue' && !a.walking));
  const timers = [];
  const act = demoActions(world, { later: (fn, sec) => timers.push({ sec, fn }) });
  act.newRoom(0); act.newRoom(0);
  while (timers.length) timers.shift().fn();
  const admits = world.agents.map(a => (a.info.steps || []).filter(s => s === t('step.admitted')).length).filter(Boolean);
  assert.ok(admits.length >= 1 && admits.every(n => n === 1), `${admits}`);
});

test('emitters fire on the same steps at 1 and 2 simulation ticks per drawn frame', () => {
  const count = ticks => {
    const { rng, fxRng } = makeRngs(42);
    const world = createWorld({ demo: true, rng, fxRng });
    const ctx = fakeCanvas().getContext('2d'), bg = fakeCanvas(), seen = {};
    const push = world.particles.parts.push.bind(world.particles.parts);
    world.particles.parts.push = p => { seen[p.k] = (seen[p.k] || 0) + 1; return push(p); };
    renderFrame(ctx, bg, world, 0);
    for (let i = 1; i <= 600; i++) {
      stepWorld(world, STEP, i * STEP);
      if (i % ticks === 0) renderFrame(ctx, bg, world, i * STEP);
    }
    return seen;
  };
  const one = count(1);
  for (const k of ['smoke', 'steam', 'ring', 'zz', 'note']) assert.ok(one[k] > 0, `some ${k}`);
  assert.deepEqual(count(2), one);
});

test('resuming long after a hidden tab plays one reel stop and one outcome, not every queued sound', async () => {
  const { startSpin } = await import('../../lounge/js/slots.js');
  const { rng, fxRng } = makeRngs(3);
  const world = createWorld({ rng, fxRng });
  const heard = [];
  const sfx = new Proxy({}, { get: (_, k) => () => heard.push(k) });
  stepWorld(world, STEP, 1, { sfx });
  startSpin(world.slots[0], 1, true, () => 0.9);
  stepWorld(world, STEP, 60, { sfx });
  stepWorld(world, STEP, 60 + STEP, { sfx });
  assert.deepEqual(heard, ['thunk', 'lose']);
});

const STEP_TEXT = {
  en: ['Got blocked and took the lift down to ring the bell', 'PR merged!', 'Doorman let it in: went up for coffee', 'PR merged 2 min ago', 'Leaving soon (nothing pending)', 'You answered: $& {n}'],
  'pt-BR': ['Travou e desceu de elevador pra tocar a campainha', 'PR mergeado!', 'O porteiro liberou: subiu pro café', 'PR mergeado há 2 min', 'Já vai embora (sem pendências)', 'Você respondeu: $& {n}'],
};

for (const [lang, [blocked, merged, admitted, mergedAgo, leaving, answered]] of Object.entries(STEP_TEXT)) {
  test(`the demo panel steps are in ${lang}`, () => {
    const { rng, fxRng } = makeRngs(42);
    const world = createWorld({ demo: true, rng, fxRng, lang });
    assert.deepEqual(world.agents.find(a => a.id === 'docs-site').info.steps, [mergedAgo, leaving]);
    const timers = [];
    const act = demoActions(world, { lang, later: fn => timers.push(fn) });
    act.block(0); act.merge(0); act.newRoom(0);
    while (timers.length) timers.shift()();
    const steps = world.agents.flatMap(a => a.info.steps || []);
    for (const s of [blocked, merged, admitted]) assert.ok(steps.includes(s), s);
    assert.equal(t('step.answered', lang, { text: '$& {n}' }), answered);
  });
}

test('a real merge sounds only with its floor in view, and makes no figure cheer', () => {
  const floors = [{ project: 'api', floor: 1, theme: 'hall', locked: false }];
  const world = createWorld({ floors });
  const heard = [];
  const hooks = { sfx: { fanfare: () => heard.push('fanfare') } };
  for (const view of ['floor:other', 'lobby', 'facade']) { world.view = view; celebrate(world, 'floor:api', 1, hooks); }
  assert.deepEqual(heard, []);
  world.view = 'floor:api';
  celebrate(world, 'floor:api', 1, hooks);
  assert.deepEqual(heard, ['fanfare']);
  assert.equal(world.cheerUntil, 0);
});

test('the demo deals cards on its timer', () => {
  const { rng, fxRng } = makeRngs(42);
  const world = createWorld({ demo: true, rng, fxRng });
  let cards = 0;
  const { parts } = world.particles;
  parts.push = p => { if (p.k === 'card') cards++; return Array.prototype.push.call(parts, p); };
  for (let i = 1; i <= 5 / STEP; i++) stepWorld(world, STEP, i * STEP);
  assert.ok(cards >= 4, `${cards}`);
});
