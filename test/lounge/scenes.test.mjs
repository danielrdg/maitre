import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildFacade, drawFacade, windowBack, windowPhase, windowTile } from '../../lounge/js/scene-facade.js';
import { createWorld, makeRngs, stepWorld, STEP } from '../../lounge/js/sim.js';
import { THEMES, THEME_IDS } from '../../lounge/js/themes.js';
import { demoFloors } from '../../lounge/js/demo.js';
import { addAgent, seat } from '../../lounge/js/agents.js';
import { createLift, callLift, stepLift, facadeLayout } from '../../lounge/js/building.js';
import { t } from '../../lounge/js/i18n.js';
import { lookFor } from '../../lounge/js/live.js';

function fakeCanvas() {
  const ctx = new Proxy({
    getImageData: (x, y, w, h) => ({ data: new Uint8ClampedArray(w * h * 4) }),
    createImageData: (w, h) => ({ data: new Uint8ClampedArray(w * h * 4) }),
    createRadialGradient: () => ({ addColorStop() {} }),
  }, { get: (o, k) => (k in o ? o[k] : () => {}), set: (o, k, v) => { o[k] = v; return true; } });
  return { width: 0, height: 0, getContext: () => ctx };
}
globalThis.document ??= { createElement: () => fakeCanvas() };

test('the facade shows at most two rooms at the lobby bell behind the glass, then a "+N", and only those are clickable', () => {
  const floors = [{ project: 'api', floor: 1, theme: 'deco', locked: false }];
  const { rng, fxRng } = makeRngs(1);
  const world = createWorld({ rng, fxRng, floors });
  for (let i = 0; i < 5; i++) seat(world.agents, addAgent(world.agents, { id: `b${i}`, state: 'blocked', look: lookFor(`b${i}`, 'opus'), info: { project: 'api' }, stacks: true }, rng), floors);
  const r = drawFacade(fakeCanvas().getContext('2d'), buildFacade(fakeCanvas, 1), {
    t: 0.1, frame: 1, floors, scroll: 0, lift: createLift(facadeLayout(floors).levels[0]), agents: world.agents, tr: (k, v) => t(k, 'en', v),
    makeCanvas: fakeCanvas, npcs: {}, ringUntil: 0, focus: null, particles: world.particles,
  });
  const lobbyY = facadeLayout(floors).levels[0].y;
  const atBell = r.hitboxes.filter(h => h.kind === 'agent' && h.y > lobbyY);
  assert.equal(atBell.length, 2);
  assert.ok(atBell.every(h => h.x + h.w <= 430), 'inside the glass');
  const more = r.tags.find(tg => tg.text === '+3');
  assert.ok(more, 'the rest are counted');
  // A left-anchored tag starts at its x; a centred one spreads about 6 px either way.
  const left = more.cls.split(' ').includes('l') ? more.x : more.x - 6;
  assert.ok(atBell.every(h => left >= h.x + h.w + 2), `"+3" at ${more.x} (${more.cls}) clear of the sprites ending at ${atBell.map(h => h.x + h.w)}`);
});

// Records every rectangle filled, where it lands (translate applied) and in what colour, and counts the work.
function recorder() {
  const rects = [];
  let tx = 0, ty = 0;
  const n = { fill: 0, grad: 0, img: 0 };
  const draws = [];
  const ctx = new Proxy({
    rects, n, draws,
    translate: (x, y) => { tx += x; ty += y; },
    fillRect: (x, y, w, h) => { n.fill++; rects.push([x + tx, y + ty, w, h, ctx.fillStyle].join()); },
    createRadialGradient: () => { n.grad++; return { addColorStop() {} }; },
    drawImage: (img, x, y) => { n.img++; draws.push([img, x, y]); },
  }, { get: (o, k) => (k in o ? o[k] : () => {}), set: (o, k, v) => { o[k] = v; return true; } });
  return { width: 0, height: 0, getContext: () => ctx, ctx };
}

test('a facade window moves only through windowPhase: one phase, the same pixels at any time (the karaoke screen bar aside)', () => {
  for (const id of THEME_IDS) for (const sig of [false, true]) for (let k = 0; k < 6; k++) {
    const seen = new Map();
    for (let i = 0; i < 400; i++) {
      const t = i * 0.037, r = recorder();
      windowBack(r.ctx, THEMES[id], 222, 30, 44, 28, t, k, sig, { bar: false });
      const key = windowPhase(THEMES[id], t, k), got = r.ctx.rects.join('|');
      if (!seen.has(key)) seen.set(key, got);
      else assert.equal(got, seen.get(key), `${id} k${k} sig ${sig} at t ${t}`);
    }
  }
});

test('a cached window tile paints what the window paints in place', () => {
  for (const id of THEME_IDS) for (const sig of [false, true]) for (const x of [173, 461]) { // x the facade never uses: a tile it made is not ours to read
    const t = 1.3, k = 3, inPlace = recorder();
    windowBack(inPlace.ctx, THEMES[id], x, 0, 44, 28, t, k, sig, { bar: false });
    const tile = windowTile(recorder, THEMES[id], x, 44, 28, t, k, sig);
    const shifted = tile.ctx.rects.map(r => { const [rx, ...rest] = r.split(','); return [Number(rx) + x, ...rest].join(); });
    assert.deepEqual(shifted, inPlace.ctx.rects, `${id} sig ${sig} at x ${x}`);
    assert.equal(windowTile(recorder, THEMES[id], x, 44, 28, t, k, sig), tile, 'painted once');
  }
});

function facadeOps(floors, frames = 120) {
  const { rng, fxRng } = makeRngs(1);
  const world = createWorld({ demo: true, rng, fxRng, floors });
  const main = recorder(), bg = buildFacade(fakeCanvas, floors.length);
  const lift = createLift(facadeLayout(floors).levels[0]);
  let t = 0, per = null;
  for (let i = 0; i < frames + 60; i++) {
    t += STEP; stepWorld(world, STEP, t, {});
    if (i === 60) per = { ...main.ctx.n };
    drawFacade(main.ctx, bg, { t, frame: world.frame, floors, scroll: 0, lift, agents: world.agents, tr: (k, v) => k, makeCanvas: fakeCanvas,
      npcs: { maitre: world.npcs.find(x => x.kind === 'maitre'), bouncer: world.npcs.find(x => x.kind === 'bouncer') }, ringUntil: 0, focus: null, particles: world.particles });
  }
  return Object.fromEntries(Object.entries(main.ctx.n).map(([k, v]) => [k, (v - per[k]) / frames]));
}

// For scale: the single room (the README capture) fills about 1570 rectangles and 18 gradients a frame.
test('the facade draws its still parts from caches: a fraction of the single room\'s fill work a frame, and no gradient', () => {
  const six = THEME_IDS.map((theme, i) => ({ project: `p${i}`, floor: i + 1, theme, locked: false }));
  for (const floors of [demoFloors(), six]) {
    const ops = facadeOps(floors);
    assert.ok(ops.fill < 600, `${floors.length} floors: ${ops.fill} fillRect a frame`);
    assert.equal(ops.grad, 0, 'glows come from cached sprites');
  }
});

test('windows k and k+2 share a tile and paint the same pixels; the garden repeats only every 60', () => {
  const same = (th, k1, k2, t) => {
    const a = recorder(), b = recorder();
    windowBack(a.ctx, th, 222, 30, 44, 28, t, k1, true, { bar: false });
    windowBack(b.ctx, th, 222, 30, 44, 28, t, k2, true, { bar: false });
    return a.ctx.rects.join('|') === b.ctx.rects.join('|');
  };
  for (const id of THEME_IDS.filter(x => x !== 'garden')) {
    const th = THEMES[id];
    let compared = 0;
    for (let i = 0; i < 120; i++) {
      const t = i * 0.041;
      if (windowPhase(th, t, 1) !== windowPhase(th, t, 3)) continue;
      compared++;
      assert.ok(same(th, 1, 3, t), `${id} at t ${t}`);
      assert.equal(windowTile(fakeCanvas, th, 222, 44, 28, t, 1, true), windowTile(fakeCanvas, th, 222, 44, 28, t, 3, true), `${id}: one tile`);
    }
    assert.ok(compared > 0, `${id}: some time with the same phase`);
  }
  const garden = THEMES.garden;
  assert.ok(same(garden, 7, 67, 0.5), 'garden k and k+60');
  assert.equal(windowTile(fakeCanvas, garden, 222, 44, 28, 0.5, 7, true), windowTile(fakeCanvas, garden, 222, 44, 28, 0.5, 67, true));
  assert.equal(same(garden, 7, 9, 0.5), false, 'garden k and k+2 differ (its stars)');
  assert.notEqual(windowTile(fakeCanvas, garden, 222, 44, 28, 0.5, 7, true), windowTile(fakeCanvas, garden, 222, 44, 28, 0.5, 9, true));
});

// One drawn facade frame for one floor; returns the recorder's draws.
function oneFloor(theme, { t = 1.3, scroll = 0, lift } = {}) {
  const floors = [{ project: 'api', floor: 1, theme, locked: false }];
  const { rng, fxRng } = makeRngs(1);
  const world = createWorld({ rng, fxRng, floors });
  const main = recorder();
  drawFacade(main.ctx, buildFacade(fakeCanvas, 1), { t, frame: 1, floors, scroll, lift: lift ?? createLift(facadeLayout(floors).levels[0]), agents: world.agents,
    tr: k => k, makeCanvas: fakeCanvas, npcs: {}, ringUntil: 0, focus: null, particles: world.particles });
  return main.ctx.draws;
}

test('drawFacade draws each window from its tile, at the window\'s place; another theme draws another tile', () => {
  const t = 1.3, y = facadeLayout([{ project: 'api', floor: 1 }], 0).levels[1].y + 6;
  const deco = oneFloor('deco', { t });
  for (let k = 0; k < 5; k++) {
    const x = 168 + k * 54, tile = windowTile(fakeCanvas, THEMES.deco, x, 44, 28, t, k + 1, k === 4);
    assert.ok(deco.some(([img, dx, dy]) => img === tile && dx === x && dy === y), `window ${k} from its tile at ${x},${y}`);
  }
  const tiki = oneFloor('tiki', { t });
  const at = draws => draws.find(([, dx, dy]) => dx === 168 && dy === y)?.[0];
  assert.notEqual(at(tiki), at(deco), 'a theme change is a new tile');
  assert.equal(at(tiki), windowTile(fakeCanvas, THEMES.tiki, 168, 44, 28, t, 1, false));
});

test('the tile cache is cleared once it holds 600 tiles', () => {
  const first = windowTile(fakeCanvas, THEMES.hall, 9001, 44, 28, 0, 0, false);
  assert.equal(windowTile(fakeCanvas, THEMES.hall, 9001, 44, 28, 0, 0, false), first, 'cached');
  for (let i = 0; i < 600; i++) windowTile(fakeCanvas, THEMES.hall, 10000 + i, 44, 28, 0, 0, false);
  assert.notEqual(windowTile(fakeCanvas, THEMES.hall, 9001, 44, 28, 0, 0, false), first, 'painted again after the clear');
});

test('mid-ride, at a fractional scroll, the facade draws every tile and glow at whole pixels', () => {
  const floors = [{ project: 'api', floor: 1, theme: 'deco', locked: false }];
  const L = facadeLayout(floors).levels, lift = createLift(L[0]);
  callLift(lift, L.at(-1)); stepLift(lift, 0.137);
  assert.equal(Number.isInteger(lift.y), false, 'the car is between pixels');
  const odd = oneFloor('deco', { scroll: 0.4, lift }).filter(([, x, y]) => !Number.isInteger(x) || !Number.isInteger(y));
  assert.deepEqual(odd.map(([, x, y]) => [x, y]), []);
});
