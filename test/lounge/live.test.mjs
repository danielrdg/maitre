import { test } from 'node:test';
import assert from 'node:assert/strict';
import { roomToAgents, diffRooms, lookFor, createLiveCast, LiveSource, createBell, titleFor, singleRoom } from '../../lounge/js/live.js';
import { STATE_KEYS, t } from '../../lounge/js/i18n.js';
import { MODEL } from '../../lounge/js/sprites.js';
import { panelModel, renderPanel, stateText, CANNOT_TYPE } from '../../lounge/js/panel.js';
import { readFileSync } from 'node:fs';
import { createWorld, stepWorld, makeRngs, STEP, demoActions } from '../../lounge/js/sim.js';
import { createCast, SPOTS, stepAgents, rehome } from '../../lounge/js/agents.js';
import { mulberry32 } from '../../lounge/js/rng.js';
import { badgeFor, isDim } from '../../lounge/js/scene.js';
import { chipModel, chipText, tagRise } from '../../lounge/js/hud.js';

const room = (over = {}) => ({
  room: 'r1', session: 's-1', model: 'opus', state: 'work', since: 1_000_000, updatedAt: 1_000_000,
  task: 'Fix the flaky test', steps: ['Read a.ts', 'Ran the suite'], subagents: [], ...over,
});

const QUESTION = {
  kind: 'question', tool: 'AskUserQuestion', detail: 'Which database?',
  questions: [
    { question: 'Which database?', options: [{ label: 'Postgres', description: 'The usual one' }, { label: '<img src=x onerror=alert(1)>' }] },
    { question: 'Run the migration now?', options: [{ label: 'Yes' }, { label: 'No' }, { label: 'Later' }, { label: 'Never', description: 'Skip it' }] },
  ],
};

// Just enough DOM for renderPanel.
function fakeDoc() {
  const made = [];
  const node = tag => {
    const n = {
      tag, children: [], attrs: {}, style: {}, className: '', textContent: '', title: '', placeholder: '',
      append(...c) { n.children.push(...c); },
      replaceChildren(...c) { n.children = c; },
      setAttribute(k, v) { n.attrs[k] = v; },
      addEventListener() {},
      remove() {},
    };
    made.push(n);
    return n;
  };
  const doc = { createElement: node, createTextNode: text => ({ tag: '#text', textContent: text, children: [] }), made };
  const root = node('div');
  root.ownerDocument = doc;
  return { doc, root };
}
const allText = n => (n.textContent || '') + (n.children || []).map(allText).join('');

const LIVE_STATES = ['coffee', 'work', 'smoke', 'blocked', 'ready', 'whisky', 'exit'];

test('roomToAgents keeps every live state as a lounge state', () => {
  for (const state of LIVE_STATES) {
    const { main } = roomToAgents(room({ state }));
    assert.equal(main.state, state);
    assert.ok(STATE_KEYS.includes(main.state), state);
  }
  assert.equal(roomToAgents(room({ state: 'dancing' })).main.state, 'work', 'an unknown state falls back to work');
});

test('roomToAgents maps models to sprite colors, unknown to the queued gray', () => {
  for (const m of ['haiku', 'sonnet', 'opus', 'fable']) assert.equal(roomToAgents(room({ model: m })).main.model, m);
  for (const m of ['unknown', 'gpt', undefined]) assert.equal(roomToAgents(room({ model: m })).main.model, 'queued');
  assert.equal(MODEL.queued[0], '#8f8b9c');
});

test('roomToAgents fills the panel info from the room', () => {
  const { main } = roomToAgents(room());
  assert.equal(main.id, 'r1');
  assert.equal(main.label, 'r1');
  assert.deepEqual(main.info, { task: 'Fix the flaky test', steps: ['Read a.ts', 'Ran the suite'], where: 'r1', since: 1_000_000, live: true });
});

test('roomToAgents carries the registered flag only when the server sends it as true', () => {
  assert.equal(roomToAgents(room({ registered: true })).main.info.registered, true);
  for (const registered of [undefined, false, 'yes', 1]) assert.equal('registered' in roomToAgents(room({ registered })).main.info, false, String(registered));
});

test('roomToAgents carries the project (scratch when the kind has none) and the kind, subagents included', () => {
  const sub = [{ id: 'a', type: 'Explore', model: 'haiku' }];
  const code = roomToAgents(room({ project: 'webshop', kind: 'code', subagents: sub }));
  assert.equal(code.main.info.project, 'webshop');
  assert.equal(code.main.info.kind, 'code');
  assert.equal(code.subagents[0].info.project, 'webshop');
  assert.equal(code.subagents[0].info.kind, 'code');
  const scratch = roomToAgents(room({ kind: 'scratch', subagents: sub }));
  assert.equal(scratch.main.info.project, 'scratch');
  assert.equal(scratch.main.info.kind, 'scratch');
  assert.equal(scratch.subagents[0].info.project, 'scratch');
  assert.equal(roomToAgents(room({ project: 'webshop', kind: 'scratch' })).main.info.project, 'scratch', 'scratch wins, as on the server');
  for (const project of [undefined, '', 42]) assert.equal(roomToAgents(room({ project, kind: 'code' })).main.info.project, 'scratch');
  // No kind: the server has not placed the room yet (still starting). The lounge does not guess scratch.
  for (const project of [undefined, 'webshop']) assert.equal('project' in roomToAgents(room({ project })).main.info, false);
  assert.equal('project' in roomToAgents(room({ kind: 'weird' })).main.info, false);
  assert.equal('kind' in roomToAgents(room()).main.info, false, 'no kind key without a kind');
  assert.equal('kind' in roomToAgents(room({ kind: 'weird' })).main.info, false);
});

test('subagents become slot agents labeled "<room> ↳ <type>" with their model color', () => {
  const { subagents } = roomToAgents(room({ subagents: [{ id: 'ag1', type: 'Explore', model: 'haiku' }, { id: 'ag2', type: 'general-purpose', model: 'unknown' }] }));
  assert.deepEqual(subagents.map(s => [s.id, s.label, s.model, s.state]), [
    ['r1/ag1', 'r1 ↳ Explore', 'haiku', 'slot'],
    ['r1/ag2', 'r1 ↳ general-purpose', 'queued', 'slot'],
  ]);
  assert.equal(subagents[0].info.where, 'r1');
  const untyped = roomToAgents(room({ subagents: [{ id: 'ag3', type: '', model: 'unknown' }] })).subagents[0];
  assert.equal(untyped.label, 'r1 ↳ subagent', 'no dangling arrow before SubagentStart names the type');
});

test('a blocked question room yields read-only options and no answer controls', () => {
  const { main } = roomToAgents(room({ state: 'blocked', block: QUESTION, registered: true }));
  const m = panelModel({ ...main, look: { model: main.model } }, 'en', 1_000_000);
  assert.equal(m.block.readOnly, true);
  assert.equal(m.block.reason, null, 'the questions carry the text; detail is only a clipped copy of the first');
  assert.equal(m.block.note, "Answer in the room's terminal");
  assert.deepEqual(m.block.questions.map(q => q.text), ['Which database?', 'Run the migration now?']);
  assert.deepEqual(m.block.questions[0].options, [
    { key: 'A', text: 'Postgres', detail: 'The usual one' },
    { key: 'B', text: '<img src=x onerror=alert(1)>', detail: '' },
  ]);
  assert.deepEqual(m.block.questions[1].options.map(o => o.key), ['A', 'B', 'C', 'D']);

  const { doc, root } = fakeDoc();
  renderPanel(root, m, () => assert.fail('a live panel never answers'));
  assert.deepEqual(doc.made.filter(n => n.tag === 'button').map(n => n.className), ['x'], 'only the close button');
  assert.equal(doc.made.filter(n => n.tag === 'input').length, 0);
  const text = allText(root);
  for (const s of ['Which database?', 'Postgres', 'The usual one', '<img src=x onerror=alert(1)>', 'Run the migration now?', 'Never', "Answer in the room's terminal"]) {
    assert.ok(text.includes(s), s);
  }
  assert.equal(text.split('Which database?').length - 1, 1, 'the first question shows once');
});

test('a permission block shows the tool and the raw detail', () => {
  const { main } = roomToAgents(room({ state: 'blocked', block: { kind: 'permission', tool: 'Bash', detail: 'rm -rf `pwd`/build' }, registered: true }));
  const m = panelModel({ ...main, look: { model: main.model } }, 'pt-BR', 1_000_000);
  assert.equal(m.block.intro, 'Pedindo permissão pra usar Bash');
  assert.equal(m.block.note, 'Responda no terminal da sala');
  const { root } = fakeDoc();
  renderPanel(root, m, () => {}, { lang: 'pt-BR' });
  assert.ok(allText(root).includes('rm -rf `pwd`/build'), 'backticks in a command stay as typed');
});

test('a live panel shows time in the current state instead of room age and tokens', () => {
  const { main } = roomToAgents(room({ since: 1_000_000 }));
  const m = panelModel({ ...main, look: { model: main.model } }, 'en', 1_000_000 + 3.5 * 60_000);
  assert.equal(m.usageLabel, 'IN THIS STATE FOR');
  assert.equal(m.usage, '3 min');
  const sub = roomToAgents(room({ subagents: [{ id: 'a', type: 'Explore', model: 'haiku' }] })).subagents[0];
  assert.equal(panelModel({ ...sub, look: { model: sub.model } }).usage, undefined);
});

test('the demo panel still renders answer buttons, free text and usage', () => {
  const a = createCast({ rng: mulberry32(1) }).find(x => x.id === 'db-migration');
  const { doc, root } = fakeDoc();
  renderPanel(root, panelModel(a), () => {});
  assert.deepEqual(doc.made.filter(n => n.tag === 'button').map(n => n.className), ['x', 'opt', 'opt', 'opt', 'send']);
  assert.equal(doc.made.filter(n => n.tag === 'input').length, 1);
  const text = allText(root);
  assert.ok(text.includes('IN THE ROOM FOR'));
  assert.ok(text.includes('22 min · 97k tokens'));
});

test('diffRooms splits ids into add, remove and keep', () => {
  assert.deepEqual(diffRooms(['a', 'c'], ['a', 'b']), { add: ['b'], remove: ['c'], keep: ['a'] });
  assert.deepEqual(diffRooms([], ['x']), { add: ['x'], remove: [], keep: [] });
  assert.deepEqual(diffRooms(['x'], []), { add: [], remove: ['x'], keep: [] });
});

test('a room keeps its look across reloads', () => {
  assert.deepEqual(lookFor('r1', 'opus'), lookFor('r1', 'opus'));
  assert.equal(lookFor('r1', 'sonnet').model, 'sonnet');
});

function liveWorld() {
  const { rng, fxRng } = makeRngs(7);
  const world = createWorld({ rng, fxRng });
  const dings = [];
  const hooks = { sfx: { ding: () => dings.push(1), noise() {}, thunk() {}, tick() {}, jackpot() {}, lose() {}, fanfare() {} } };
  return { world, hooks, dings, cast: createLiveCast(world, hooks) };
}
const run = (world, hooks, sec, t0 = 0) => { let t = t0; for (let i = 0; i < sec / STEP; i++) { t += STEP; stepWorld(world, STEP, t, hooks); } return t; };
const byId = (world, id) => world.agents.filter(a => a.liveId === id);

test('the first snapshot seats rooms in place; later ones walk in from the door', () => {
  const { world, cast } = liveWorld();
  cast.snapshot([room({ room: 'a' }), room({ room: 'c', state: 'ready' })]);
  const [a] = byId(world, 'a'), [c] = byId(world, 'c');
  assert.equal(a.walking, false);
  assert.equal(c.state, 'ready');
  assert.equal(a.label, 'a');

  cast.snapshot([room({ room: 'a' }), room({ room: 'b', state: 'smoke' })]);
  assert.equal(c.state, 'exit', 'c is missing from the snapshot, so it leaves');
  assert.equal(a.walking, false, 'a stays put');
  const [b] = byId(world, 'b');
  assert.equal(b.state, 'smoke');
  assert.ok(b.walking && b.x < 86, 'b walks in from the street');
  assert.deepEqual(cast.ids(), ['a', 'b']);
});

test('an update in the same state does not re-walk; a new state walks there', () => {
  const { world, cast } = liveWorld();
  cast.snapshot([room({ room: 'a' })]);
  const [a] = byId(world, 'a');
  cast.room(room({ room: 'a', steps: ['one more step'], model: 'sonnet' }));
  assert.equal(a.walking, false);
  assert.deepEqual(a.info.steps, ['one more step']);
  assert.equal(a.look.model, 'sonnet');
  cast.room(room({ room: 'a', state: 'whisky' }));
  assert.equal(a.state, 'whisky');
  assert.ok(a.walking);
});

test('the cast walks a blocked room to reception without touching the sound', () => {
  const { world, hooks, dings, cast } = liveWorld();
  cast.snapshot([room({ room: 'a' })]);
  cast.room(room({ room: 'a', state: 'blocked', block: QUESTION }));
  const [a] = byId(world, 'a');
  assert.equal(a.after, null, 'no ring on arrival: the bell follows room events, not walking');
  run(world, hooks, 10);
  assert.equal(a.walking, false);
  assert.equal(dings.length, 1, 'only the render loop scheduler, which the live bell shares');
});

function bellOn() {
  const rings = [];
  const bell = createBell({ ring: t => rings.push(t) });
  const ticks = (from, to) => { for (let t = from; t <= to; t++) bell.tick(t); };
  return { bell, rings, ticks };
}

test('the bell rings once on entering blocked and repeats every 22 s on its own clock', () => {
  const { bell, rings, ticks } = bellOn();
  bell.snapshot([room({ room: 'a' })], 0);
  ticks(1, 30);
  assert.deepEqual(rings, [], 'nothing blocked, nothing rings');
  bell.room(room({ room: 'a', state: 'blocked', block: QUESTION }), 30.5);
  assert.deepEqual(rings, [30.5], 'rings on the event itself, before any agent walks');
  bell.room(room({ room: 'a', state: 'blocked', block: QUESTION, steps: ['x'] }), 31);
  ticks(31, 75);
  assert.deepEqual(rings, [30.5, 53, 75], 'staying blocked is not a new transition; the repeat is every 22 s');
  bell.room(room({ room: 'a', state: 'work' }), 76);
  ticks(76, 200);
  assert.deepEqual(rings, [30.5, 53, 75], 'unblocked: silent');
  assert.equal(bell.count, 0);
});

test('a second room turning blocked rings at once; snapshots ring only for rooms newly blocked', () => {
  const { bell, rings, ticks } = bellOn();
  bell.snapshot([room({ room: 'a', state: 'blocked', block: QUESTION }), room({ room: 'b' })], 0);
  assert.deepEqual(rings, [0], 'opening the lounge on a blocked room rings');
  ticks(1, 10);
  bell.room(room({ room: 'b', state: 'blocked', block: QUESTION }), 10.5);
  assert.deepEqual(rings, [0, 10.5]);
  assert.equal(bell.count, 2);
  bell.snapshot([room({ room: 'a', state: 'blocked', block: QUESTION }), room({ room: 'b', state: 'blocked', block: QUESTION })], 12);
  assert.deepEqual(rings, [0, 10.5], 'a reconnect snapshot with the same blocked rooms stays quiet');
  bell.snapshot([room({ room: 'b', state: 'blocked', block: QUESTION })], 13);
  assert.equal(bell.count, 1, 'a room missing from the snapshot is no longer blocked');
  bell.room(room({ room: 'b', state: 'exit' }), 14);
  assert.equal(bell.count, 0);
});

test('the live bell shares the render scheduler, so a visible tab never rings twice', () => {
  const { world, hooks, dings, cast } = liveWorld();
  const bell = createBell({ ring: () => dings.push('bell'), ding: world.ding });
  const rooms = [room({ room: 'a' })];
  cast.snapshot(rooms); bell.snapshot(rooms, 0);
  const blocked = room({ room: 'a', state: 'blocked', block: QUESTION });
  cast.room(blocked); bell.room(blocked, 0.1);
  let t = 0.1;
  for (let i = 0; i < 25 / STEP; i++) { t += STEP; stepWorld(world, STEP, t, hooks); if (i % 30 === 0) bell.tick(t); }
  assert.equal(dings.length, 2, `one ring at the event and one repeat after 22 s: ${dings}`);
});

test('a dead stream stops the repeat until a snapshot arrives again', () => {
  const { bell, rings, ticks } = bellOn();
  bell.snapshot([room({ room: 'a', state: 'blocked', block: QUESTION })], 0);
  bell.disconnect();
  assert.equal(bell.disconnected, true);
  ticks(1, 100);
  assert.deepEqual(rings, [0], 'no repeat while disconnected');
  assert.equal(bell.count, 1, 'the cast and the count are kept');
  bell.snapshot([room({ room: 'a', state: 'blocked', block: QUESTION })], 101);
  assert.equal(bell.disconnected, false);
  ticks(102, 130);
  assert.deepEqual(rings, [0, 102, 124], 'the overdue repeat resumes on the next tick, then every 22 s');
});

test('a dead stream also silences the render loop that shares the scheduler', () => {
  const { world, hooks, dings, cast } = liveWorld();
  const bell = createBell({ ring: () => dings.push('bell'), ding: world.ding });
  const rooms = [room({ room: 'a', state: 'blocked', block: QUESTION })];
  cast.snapshot(rooms); bell.snapshot(rooms, 0);
  bell.disconnect();
  let t = 0;
  for (let i = 0; i < 60 / STEP; i++) { t += STEP; stepWorld(world, STEP, t, hooks); if (i % 30 === 0) bell.tick(t); }
  assert.deepEqual(dings, ['bell'], 'only the ring before the stream died');
});

test('the window title counts blocked rooms in both languages', () => {
  assert.equal(titleFor(0, 'en'), 'maître · lounge');
  assert.equal(titleFor(1, 'en'), '(1) needs you · maître');
  assert.equal(titleFor(2, 'en'), '(2) needs you · maître');
  assert.equal(titleFor(0, 'pt-BR'), 'maître · lounge');
  assert.equal(titleFor(1, 'pt-BR'), '(1) precisa de você · maître');
  assert.equal(titleFor(2, 'pt-BR'), '(2) precisam de você · maître');
  assert.equal(titleFor(2, 'en', { disconnected: true }), 'disconnected · maître');
  assert.equal(titleFor(0, 'pt-BR', { disconnected: true }), 'desconectado · maître');
  assert.equal(t('live.disconnected', 'en'), 'Disconnected — open the lounge again with the maître icon or `maitre open`');
  assert.equal(t('live.disconnected', 'pt-BR'), 'Desconectado — abra o lounge de novo pelo ícone do maître ou com `maitre open`');
});

test('exit walks the room and its subagents out; a reopened room walks in fresh', () => {
  const { world, hooks, cast } = liveWorld();
  cast.room(room({ room: 'ghost', state: 'exit' }));
  assert.equal(world.agents.length, 0, 'an exit for an unknown room is ignored');

  cast.snapshot([room({ room: 'a', subagents: [{ id: 's1', type: 'Explore', model: 'haiku' }] })]);
  assert.equal(world.agents.length, 2);
  cast.room(room({ room: 'a', state: 'exit', subagents: [{ id: 's1', type: 'Explore', model: 'haiku' }] }));
  assert.deepEqual(world.agents.map(x => x.state), ['exit', 'exit']);
  assert.deepEqual(cast.ids(), []);

  cast.room(room({ room: 'a', state: 'coffee' }));
  const live = byId(world, 'a').filter(x => x.state !== 'exit');
  assert.equal(live.length, 1, 'a fresh walker, not the one leaving');
  run(world, hooks, 30);
  assert.deepEqual(world.agents.map(x => [x.liveId, x.state]), [['a', 'coffee']]);
});

test('a freed spot re-seats an agent that was sharing one, so no blocked room stays hidden', () => {
  const { world, hooks, cast } = liveWorld();
  const b = name => room({ room: name, state: 'blocked', block: QUESTION });
  cast.snapshot([b('a'), b('b'), b('c')]);
  const spots = () => ['b', 'c'].map(id => byId(world, id)[0]).map(x => [x.x, x.y]);
  run(world, hooks, 1);
  assert.equal(byId(world, 'a')[0].spot, 0);
  assert.equal(byId(world, 'b')[0].spot, byId(world, 'c')[0].spot, 'three blocked rooms, two spots: b and c share one');
  assert.notEqual(spots()[0][0], spots()[1][0], 'the one sharing stands beside, not on top');
  cast.room(room({ room: 'a', state: 'work' }));
  run(world, hooks, 10, 1);
  const [pb, pc] = spots();
  assert.notDeepEqual(pb, pc, 'after a leaves reception, b and c stand apart');
  assert.ok(['b', 'c'].every(id => byId(world, id)[0].overflow === false));
  cast.room(room({ room: 'b', state: 'exit' }));
  cast.snapshot([b('c'), b('d'), b('e')]);
  run(world, hooks, 30, 11);
  const at = ['c', 'd', 'e'].map(id => byId(world, id)[0].spot);
  assert.equal(new Set(at).size, 2, 'still only two blocked spots for three rooms');
});

// Mirrors scene.js (an 18x34 box from round(x - 9), round(y - 31), drawn in feet-y order) and
// main.js hitAt (2 px inset, the last drawn box wins).
function hitAgent(agents, x, y) {
  const order = [...agents].sort((p, q) => p.y - q.y);
  for (let i = order.length - 1; i >= 0; i--) {
    const a = order[i], x0 = Math.round(a.x - 9), y0 = Math.round(a.y - 31);
    if (x >= x0 + 2 && x <= x0 + 16 && y >= y0 + 1 && y <= y0 + 32) return a;
  }
  return null;
}
const clickable = (agents, a) => {
  const x0 = Math.round(a.x - 9);
  for (let x = x0 + 2; x <= x0 + 16; x++) if (hitAgent(agents, x, a.y - 15) === a) return true;
  return false;
};
const settled = (world, hooks) => { let t = 0; while (world.agents.some(a => a.walking) && t < 60) t = run(world, hooks, 1, t); return t; };

test('more rooms than spots in one state stand side by side, each one clickable', () => {
  const { world, hooks, cast } = liveWorld();
  const names = ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h'];
  const rooms = names.map((n, i) => room({ room: n, state: i < 4 ? 'blocked' : 'ready', ...(i < 4 ? { block: QUESTION } : {}) }));
  for (const walkIn of [false, true]) {
    if (walkIn) cast.snapshot([]);
    cast.snapshot(rooms);
    settled(world, hooks);
    const live = world.agents.filter(a => a.state !== 'exit');
    assert.equal(live.length, 8);
    for (const state of ['blocked', 'ready']) {
      const xs = live.filter(a => a.state === state).map(a => a.x);
      assert.equal(new Set(xs).size, 4, `${state}${walkIn ? ' (walked in)' : ''}: ${xs}`);
    }
    for (const a of live) assert.ok(clickable(live, a), `${a.liveId} can be clicked`);
  }
  // Past two per spot a tier would reach the next spot over (22 px away, or to the left for whisky).
  for (const [state, n] of [['blocked', 6], ['whisky', 5], ['coffee', 6]]) {
    const w = liveWorld();
    w.cast.snapshot(Array.from({ length: n }, (_, i) => room({ room: `${state}${i}`, state, ...(state === 'blocked' ? { block: QUESTION } : {}) })));
    settled(w.world, w.hooks);
    for (const a of w.world.agents) assert.ok(clickable(w.world.agents, a), `${n} ${state}: ${a.liveId}@${a.x} can be clicked`);
  }
});

test('a room arriving after a sharer left does not land on the one still sharing', () => {
  const { world, hooks, cast } = liveWorld();
  const b = name => room({ room: name, state: 'blocked', block: QUESTION });
  cast.snapshot(['a', 'b', 'c', 'd', 'e'].map(b));
  settled(world, hooks);
  const sharers = ['c', 'd', 'e'].map(id => byId(world, id)[0]);
  const leaver = sharers.find(x => x.tier === 1);
  cast.room(room({ room: leaver.liveId, state: 'exit' }));
  cast.room(b('f'));
  settled(world, hooks);
  const live = world.agents.filter(a => a.state === 'blocked');
  assert.equal(live.length, 5);
  assert.equal(new Set(live.map(a => a.x)).size, 5, live.map(a => `${a.liveId}@${a.x}`).join(' '));
  for (const a of live) assert.ok(clickable(live, a), `${a.liveId} can be clicked`);
});

test('an agent re-seated on the spot it already holds sidesteps instead of walking out and back', () => {
  const { world, hooks, cast } = liveWorld();
  const b = name => room({ room: name, state: 'blocked', block: QUESTION });
  cast.snapshot([b('a'), b('b'), b('c')]);
  settled(world, hooks);
  const [c] = byId(world, 'c'), [bb] = byId(world, 'b');
  const spot = bb.spot, seat = [bb.x, bb.y];
  assert.equal(c.spot, spot);
  assert.equal(c.x, seat[0] + 9);
  cast.room(room({ room: 'b', state: 'work' }));
  assert.equal(c.spot, spot, 'c keeps the spot b left');
  assert.deepEqual(c.path, [seat], 'one step sideways, no aisle waypoint');
  settled(world, hooks);
  assert.deepEqual([c.x, c.y, c.overflow, c.tier], [...seat, false, 0]);
});

test('a subagent missing from the next room event leaves', () => {
  const { world, cast } = liveWorld();
  cast.snapshot([room({ room: 'a', subagents: [{ id: 's1', type: 'Explore', model: 'haiku' }, { id: 's2', type: 'Plan', model: 'opus' }] })]);
  cast.room(room({ room: 'a', subagents: [{ id: 's2', type: 'Plan', model: 'opus' }] }));
  assert.equal(byId(world, 'a/s1')[0].state, 'exit');
  assert.equal(byId(world, 'a/s2')[0].state, 'slot');
  assert.equal(byId(world, 'a/s2')[0].label, 'a ↳ Plan');
});

test('the room update returns the agents it touched so an open panel can refresh', () => {
  const { cast } = liveWorld();
  cast.snapshot([room({ room: 'a' })]);
  const touched = cast.room(room({ room: 'a', state: 'blocked', block: QUESTION }));
  assert.deepEqual(touched.map(x => x.liveId), ['a']);
  assert.equal(touched[0].info.block.kind, 'question');
});

class FakeEventSource {
  static last = null;
  constructor(url) { this.url = url; this.listeners = {}; this.closed = false; FakeEventSource.last = this; }
  addEventListener(type, fn) { (this.listeners[type] ??= []).push(fn); }
  emit(type, data) { for (const fn of this.listeners[type] || []) fn({ data }); }
  close() { this.closed = true; }
}

test('LiveSource hands snapshots and room events to its callbacks and ignores junk', () => {
  const snaps = [], rooms = [];
  let closed = 0;
  const src = new LiveSource('api/events', r => snaps.push(r), r => rooms.push(r), { EventSource: FakeEventSource, onClosed: () => closed++ });
  src.start();
  const es = FakeEventSource.last;
  assert.equal(es.url, 'api/events');
  es.emit('snapshot', JSON.stringify({ rooms: [room({ room: 'a' })] }));
  es.emit('room', JSON.stringify(room({ room: 'b' })));
  es.emit('room', '{not json');
  es.emit('room', JSON.stringify({ nope: 1 }));
  es.emit('snapshot', JSON.stringify({ rooms: 'x' }));
  es.readyState = 0;
  es.emit('error', undefined);
  assert.equal(closed, 0, 'a retrying stream is not dead');
  es.readyState = 2;
  es.emit('error', undefined);
  assert.equal(closed, 1, 'CLOSED means the browser gave up');
  assert.deepEqual(snaps.map(s => s.map(r => r.room)), [['a']]);
  assert.deepEqual(rooms.map(r => r.room), ['b']);
  src.stop();
  assert.ok(es.closed);
});

test('LiveSource delivers the floors from the snapshot, before its rooms, and from the floors event', () => {
  const calls = [];
  const src = new LiveSource('api/events', r => calls.push(['rooms', r.map(x => x.room)]), () => {},
    { EventSource: FakeEventSource, onFloors: f => calls.push(['floors', f]) });
  assert.deepEqual(src.floors, [], 'no floors before the first snapshot');
  src.start();
  const es = FakeEventSource.last;
  const F1 = [{ project: 'webshop', floor: 1, theme: 'casino', locked: false }, { project: 'scratch', floor: 2, theme: 'hall', locked: true }];
  es.emit('snapshot', JSON.stringify({ rooms: [room({ room: 'a' })], floors: F1 }));
  assert.deepEqual(calls, [['floors', F1], ['rooms', ['a']]]);
  assert.deepEqual(src.floors, F1);
  const F2 = [...F1, { project: 'api', floor: 3, theme: 'deco', locked: false }];
  es.emit('floors', JSON.stringify(F2));
  assert.deepEqual(calls.at(-1), ['floors', F2]);
  assert.deepEqual(src.floors, F2, 'the latest floors are kept');
  es.emit('floors', JSON.stringify([]));
  assert.deepEqual(src.floors, [], 'every floor closed');
  src.stop();
});

test('LiveSource hands onFloors a copy, so a listener cannot change its floors', () => {
  const heard = [];
  const src = new LiveSource('api/events', () => {}, () => {}, { EventSource: FakeEventSource, onFloors: f => { heard.push(f); f.pop(); } });
  src.start();
  const F = [{ project: 'api', floor: 1, theme: 'deco', locked: false }, { project: 'web', floor: 2, theme: 'tiki', locked: false }];
  FakeEventSource.last.emit('floors', JSON.stringify(F));
  assert.deepEqual(src.floors, F, 'the listener popped its copy, not the source\'s list');
  assert.notEqual(heard[0], src.floors);
  src.stop();
});

test('LiveSource drops junk floors and survives a snapshot without them', () => {
  const floors = [];
  const snaps = [];
  const src = new LiveSource('api/events', r => snaps.push(r), () => {}, { EventSource: FakeEventSource, onFloors: f => floors.push(f) });
  src.start();
  const es = FakeEventSource.last;
  es.emit('snapshot', JSON.stringify({ rooms: [room({ room: 'a' })] }));
  assert.equal(snaps.length, 1, 'an old server without floors still delivers its rooms');
  assert.deepEqual(floors, []);
  es.emit('floors', '{not json');
  es.emit('floors', JSON.stringify({ project: 'x' }));
  assert.deepEqual(floors, [], 'not an array: ignored');
  const good = { project: 'api', floor: 2, theme: 'deco', locked: false };
  es.emit('floors', JSON.stringify([good, null, 'x', { project: '', floor: 1, theme: 'hall', locked: false }, { project: 'b', floor: 1.5, theme: 'hall', locked: false },
    { project: 'c', floor: 3, theme: 7, locked: false }, { project: 'd', floor: 4, theme: 'tiki', locked: 'yes' }, { project: 'e', floor: 0, theme: 'hall', locked: false }]));
  assert.deepEqual(floors, [[good, { project: 'd', floor: 4, theme: 'tiki', locked: false }]]);
  assert.deepEqual(src.floors, floors[0]);
  src.stop();
});

test('LiveSource tells an old server (a snapshot with no floors field at all) from a building with no floor open', () => {
  const calls = [];
  const src = new LiveSource('api/events', r => calls.push(['rooms', r.length]), () => {},
    { EventSource: FakeEventSource, onFloors: f => calls.push(['floors', f.length]), onOldServer: old => calls.push(['old', old]) });
  src.start();
  const es = FakeEventSource.last;
  es.emit('snapshot', JSON.stringify({ rooms: [room({ room: 'a' })] }));
  assert.deepEqual(calls, [['old', true], ['rooms', 1]], 'told before the rooms land');
  calls.length = 0;
  es.emit('snapshot', JSON.stringify({ rooms: [room({ room: 'a' })], floors: [] }));
  assert.deepEqual(calls, [['old', false], ['floors', 0], ['rooms', 1]], 'floors present but empty: the building');
  calls.length = 0;
  es.emit('snapshot', JSON.stringify({ rooms: [] }));
  es.emit('floors', JSON.stringify([{ project: 'api', floor: 1, theme: 'deco', locked: false }]));
  assert.deepEqual(calls, [['old', true], ['rooms', 0], ['old', false], ['floors', 1]], 'a floors event comes only from a server that has them');
  src.stop();
});

test('singleRoom: an old server puts everyone in the one room; a new one brings the building back, each room seated in its place', () => {
  const F = [{ project: 'api', floor: 1, theme: 'deco', locked: false }];
  const { rng, fxRng } = makeRngs(7);
  const world = createWorld({ rng, fxRng, floors: F });
  world.here = 'floor:api'; world.view = 'floor:api';
  const rooms = [room({ room: 'a', project: 'api', kind: 'code' }), room({ room: 'b', project: 'api', kind: 'code', state: 'blocked' })];
  createLiveCast(world, {}).snapshot(rooms);
  const before = [...world.agents];
  assert.deepEqual(before.map(a => a.place), ['floor:api', 'lobby']);
  const gone = singleRoom(world, true);
  assert.deepEqual(gone, before, 'the building\'s agents are handed back to be cleared');
  assert.deepEqual(world.agents, []);
  assert.equal('floors' in world || 'here' in world || 'view' in world, false, 'the single-room world');
  createLiveCast(world, {}).snapshot(rooms);
  assert.deepEqual(world.agents.map(a => [a.liveId, a.place, a.walking]), [['a', undefined, false], ['b', undefined, false]], 'seated in the one room');
  assert.deepEqual(singleRoom(world, false, F).length, 2);
  assert.deepEqual(world.floors, F);
  createLiveCast(world, {}).snapshot(rooms);
  assert.deepEqual(world.agents.map(a => [a.liveId, a.place, a.walking]), [['a', 'floor:api', false], ['b', 'lobby', false]], 'back in the building');
});

test('LiveSource still works without an onFloors callback', () => {
  const src = new LiveSource('api/events', () => {}, () => {}, { EventSource: FakeEventSource });
  src.start();
  const F = [{ project: 'api', floor: 1, theme: 'deco', locked: false }];
  assert.doesNotThrow(() => FakeEventSource.last.emit('floors', JSON.stringify(F)));
  assert.deepEqual(src.floors, F);
  src.stop();
});

test('the empty-lounge hint points to the maître and the reception in both languages', () => {
  assert.equal(t('live.empty', 'en'), 'No rooms yet — click the maître at the desk, or run `maitre` in a terminal');
  assert.match(t('live.empty', 'pt-BR'), /maître.*`maitre`/);
  for (const lang of ['en', 'pt-BR']) assert.doesNotMatch(t('live.empty', lang), /room run/);
  assert.notEqual(t('live.empty', 'pt-BR'), t('live.empty', 'en'));
});

test('a registered room shows "<project> · <branch>" in the panel Where line, scratch as scratch', () => {
  const where = over => {
    const { main } = roomToAgents(room(over));
    return panelModel({ ...main, look: { model: main.model } }, 'en', 1_000_000).where;
  };
  assert.equal(where({ project: 'backend', branch: 'maitre/nf-bug' }), 'backend · maitre/nf-bug');
  assert.equal(where({ project: 'backend' }), 'backend');
  assert.equal(where({ kind: 'scratch' }), 'scratch');
  assert.equal(where({}), 'r1', 'no registry: the room id, as before');
  const { subagents } = roomToAgents(room({ project: 'backend', branch: 'b', subagents: [{ id: 'a', type: 'Explore', model: 'haiku' }] }));
  assert.equal(subagents[0].info.where, 'backend · b');
});

test('registry text reaches the panel as text nodes, never markup', () => {
  const { main } = roomToAgents(room({ project: '<img src=x onerror=alert(1)>', branch: '<b>' }));
  const m = panelModel({ ...main, look: { model: main.model } }, 'en', 1_000_000);
  const { root } = fakeDoc();
  renderPanel(root, m, () => {});
  assert.ok(allText(root).includes('<img src=x onerror=alert(1)> · <b>'));
});

test('roomToAgents carries the last reply to the main agent only', () => {
  const { main, subagents } = roomToAgents(room({ reply: 'Done: 3 files', subagents: [{ id: 'a1', type: 'Explore', model: 'haiku' }] }));
  assert.equal(main.info.reply, 'Done: 3 files');
  assert.equal(subagents[0].info.reply, undefined);
  assert.equal(roomToAgents(room({ reply: 42 })).main.info.reply, undefined);
});

test('the panel shows the last reply as text, in both languages', () => {
  const agent = { id: 'r1', label: 'r1', state: 'ready', look: { model: 'haiku' }, info: { live: true, task: 't', steps: [], reply: '<b>oi</b>' } };
  const model = panelModel(agent, 'pt-BR');
  assert.equal(model.reply, '<b>oi</b>');
  const { doc, root } = fakeDoc();
  renderPanel(root, model, () => {}, { lang: 'pt-BR' });
  assert.ok(allText(root).includes(t('panel.lastReply', 'pt-BR')));
  assert.ok(allText(root).includes('<b>oi</b>'));
  assert.ok(!doc.made.some(n => n.tag === 'b' && n.textContent === 'oi'));
  assert.equal(panelModel({ ...agent, info: { ...agent.info, reply: '' } }, 'en').reply, undefined);
});

test('a queued room stands on the sidewalk and a couched room sits on the couch', () => {
  const q = roomToAgents(room({ state: 'queue', model: 'unknown', queuePosition: 2, project: 'web', kind: 'code' })).main;
  assert.equal(q.state, 'queue');
  assert.equal(q.model, 'queued');
  assert.equal(q.info.queuePosition, 2);
  assert.equal(q.info.where, 'web');
  const c = roomToAgents(room({ state: 'couch', couchReasons: ['2 commits not pushed'] })).main;
  assert.equal(c.state, 'sleep');
  assert.deepEqual(c.info.couchReasons, ['2 commits not pushed']);
  assert.equal('queuePosition' in roomToAgents(room()).main.info, false, 'no extra keys on other rooms');
  assert.equal('couchReasons' in roomToAgents(room()).main.info, false);
});

test('several couched or queued rooms each get their own clickable place', () => {
  for (const [state, n] of [['couch', 3], ['queue', 4]]) {
    const w = liveWorld();
    w.cast.snapshot(Array.from({ length: n }, (_, i) => room({ room: `${state}${i}`, state, ...(state === 'queue' ? { queuePosition: i + 1 } : { couchReasons: ['x'] }) })));
    settled(w.world, w.hooks);
    const live = w.world.agents.filter(a => a.liveId);
    assert.equal(live.length, n);
    assert.equal(new Set(live.map(a => `${a.x},${a.y}`)).size, n, `${state}: ${live.map(a => `${a.x},${a.y}`)}`);
    for (const a of live) assert.ok(clickable(live, a), `${n} ${state}: ${a.liveId}@${a.x} can be clicked`);
  }
});

test('a queued room that opens walks from the sidewalk to its table', () => {
  const { world, cast } = liveWorld();
  cast.snapshot([room({ room: 'q', state: 'queue', queuePosition: 1 })]);
  const [a] = byId(world, 'q');
  assert.equal(a.state, 'queue');
  cast.room(room({ room: 'q', state: 'coffee' }));
  assert.equal(a.state, 'coffee');
  assert.ok(a.walking, 'the same agent walks in');
});

test('the panel says where a queued room stands and why a room is on the couch, as text, in both languages', () => {
  const { doc, root } = fakeDoc();
  const queued = { id: 'q', label: 'q', state: 'queue', look: { model: 'queued' }, info: { live: true, task: '', steps: [], where: 'scratch', since: 1, queuePosition: 3 } };
  const couched = { id: 'c', label: 'c', state: 'sleep', look: { model: 'opus' }, info: { live: true, task: 'x', steps: [], where: 'web', since: 1, couchReasons: ['<b>2 commits</b> not pushed', 'an open PR'] } };
  assert.equal(panelModel(queued).wait, 'Waiting for a seat (position 3)');
  assert.equal(panelModel(queued, 'pt-BR').wait, 'Esperando vaga (posição 3)');
  assert.equal(panelModel(couched).wait, 'On the couch: <b>2 commits</b> not pushed; an open PR');
  assert.equal(panelModel(couched, 'pt-BR').wait, 'No sofá: <b>2 commits</b> not pushed; an open PR');
  assert.equal('wait' in panelModel({ ...couched, state: 'ready' }), false);
  renderPanel(root, panelModel(couched), () => {}, {});
  assert.ok(doc.made.some(n => n.className === 'wait' && n.textContent === 'On the couch: <b>2 commits</b> not pushed; an open PR'));
  assert.ok(!doc.made.some(n => n.tag === 'b' && n.textContent === '2 commits'), 'never parsed as markup');
});

test('the sidewalk line follows the queue: position 1 at the front by the rope, the rest move up when it opens', () => {
  const frontFirst = [...SPOTS.queue].sort((p, q) => q[0] - p[0]);
  const q = (name, queuePosition) => room({ room: name, state: 'queue', model: 'unknown', queuePosition });
  for (const walkIn of [false, true]) {
    const { world, hooks, cast } = liveWorld();
    if (walkIn) cast.snapshot([]);
    // Names out of order on purpose: the snapshot comes sorted by name.
    cast.snapshot([q('a', 3), q('b', 1), q('c', 4), q('d', 2)]);
    if (!walkIn) assert.ok(world.agents.every(a => !a.walking), 'the first snapshot seats the line in place');
    settled(world, hooks);
    const at = id => { const [a] = byId(world, id); return [a.x, a.y]; };
    assert.deepEqual(['b', 'd', 'a', 'c'].map(at), frontFirst.slice(0, 4), walkIn ? 'walked in' : 'seated');
    cast.room(room({ room: 'b', state: 'coffee' }));
    for (const [id, p] of [['d', 1], ['a', 2], ['c', 3]]) cast.room(q(id, p));
    settled(world, hooks);
    assert.deepEqual(['d', 'a', 'c'].map(at), frontFirst.slice(0, 3));
  }
});

// --- parked, dancing and noticed rooms

const PR = 'https://github.com/example/repo/pull/7';

test('a parked room sits on the couch, dimmed; a merged room dances; neither is a new lounge state', () => {
  const p = roomToAgents(room({ state: 'parked' })).main;
  assert.equal(p.state, 'sleep');
  assert.equal(p.info.parked, true);
  const d = roomToAgents(room({ state: 'dance' })).main;
  assert.equal(d.state, 'dance');
  assert.equal('parked' in d.info, false);
  assert.equal('parked' in roomToAgents(room({ state: 'couch' })).main.info, false);
  assert.equal(STATE_KEYS.length, 14);
  const { world, cast, hooks } = liveWorld();
  cast.snapshot([room({ room: 'p', state: 'parked' }), room({ room: 'c', state: 'couch' }), room({ room: 'd', state: 'dance' })]);
  settled(world, hooks);
  const [pa] = byId(world, 'p'), [ca] = byId(world, 'c'), [da] = byId(world, 'd');
  assert.equal(isDim(pa), true);
  assert.equal(isDim(ca), false);
  assert.ok(SPOTS.dance.some(([x, y]) => Math.abs(da.x - x) < 30 && da.y === y), `${da.x},${da.y}`);
});

test('a notice rides on the agent as an orange badge, never as the bell; a link only when it is a GitHub PR', () => {
  const n = roomToAgents(room({ state: 'ready', notice: { kind: 'ci', text: 'CI failed: build', url: PR } })).main;
  assert.deepEqual(n.info.notice, { kind: 'ci', text: 'CI failed: build', url: PR });
  const odd = roomToAgents(room({ notice: { kind: 'ci', text: 'x', url: 'javascript:alert(1)' } })).main;
  assert.deepEqual(odd.info.notice, { kind: 'ci', text: 'x' });
  assert.equal('notice' in roomToAgents(room({ notice: 'junk' })).main.info, false);
  assert.equal(badgeFor({ state: 'work', walking: false, info: n.info }, 0), 'notice');
  assert.equal(badgeFor({ state: 'ready', walking: false, info: n.info }, 0), 'notice', 'a notice wins over the ready check');
  assert.equal(badgeFor({ state: 'ready', walking: false, info: {} }, 0), 'check');
  assert.equal(badgeFor({ state: 'blocked', walking: false, info: n.info }, 0), 'alert');
  assert.equal(badgeFor({ state: 'work', walking: true, info: n.info }, 0), null);
  assert.equal(badgeFor({ state: 'work', walking: false, info: {} }, 0), null);
  let rang = 0;
  const bell = createBell({ ring: () => rang++ });
  bell.snapshot([room({ state: 'ready', notice: { kind: 'review', text: 'x', url: PR } })], 0);
  bell.room(room({ state: 'work', notice: { kind: 'ci', text: 'y', url: PR } }), 1);
  assert.equal(rang, 0);
  assert.equal(bell.count, 0);
});

test('the panel of a parked room offers Wake instead of the terminal, in both languages', () => {
  const parked = { id: 'p', label: 'p', state: 'sleep', look: { model: 'opus' }, info: { live: true, task: 'x', steps: [], where: 'web', since: 1, parked: true } };
  const m = panelModel(parked);
  assert.equal(m.wake, true);
  assert.equal(m.room, 'p');
  assert.equal('terminal' in m, false);
  assert.equal(m.state, t('state.parked'));
  assert.equal(m.wait, t('panel.parked'));
  assert.notEqual(t('state.parked', 'pt-BR'), t('state.parked'));
  for (const key of ['state.parked', 'panel.parked', 'panel.wake', 'panel.waking', 'panel.wakeFailed', 'panel.notice', 'panel.prLink', 'notice.ci', 'notice.review', 'notice.merged', 'notice.closed']) {
    for (const lang of ['en', 'pt-BR']) assert.ok(typeof t(key, lang) === 'string' && t(key, lang) !== key, `${lang} ${key}`);
  }
  assert.equal('wake' in panelModel({ ...parked, info: { ...parked.info, parked: undefined } }), false);
});

test('a parked room that dances still offers Wake, never the terminal', () => {
  const a = roomToAgents(room({ state: 'dance', parked: true })).main;
  assert.equal(a.state, 'dance');
  assert.equal(a.info.parked, true);
  const m = panelModel({ ...a, look: { model: 'opus' } });
  assert.equal(m.wake, true);
  assert.equal('terminal' in m, false);
  assert.equal('parked' in roomToAgents(room({ state: 'dance', parked: 'yes' })).main.info, false);
});

// Enough DOM to render a panel, click its buttons and read its links.
function clickDoc() {
  const node = tag => {
    const n = {
      tag, children: [], attrs: {}, style: {}, listeners: {}, className: '', textContent: '', title: '', placeholder: '', disabled: false, href: '',
      append(...c) { n.children.push(...c); },
      replaceChildren(...c) { n.children = c; },
      setAttribute(k, v) { n.attrs[k] = v; },
      addEventListener(type, fn) { n.listeners[type] = fn; },
      remove() {},
    };
    return n;
  };
  const doc = { createElement: node, createTextNode: text => ({ tag: '#text', textContent: text, children: [] }) };
  const root = node('div');
  root.ownerDocument = doc;
  return root;
}
const walk = n => [n, ...(n.children || []).flatMap(walk)];

test('the panel shows the notice as text with its PR link, in both languages', () => {
  for (const lang of ['en', 'pt-BR']) {
    const root = clickDoc();
    const a = { id: 'r', label: 'r', state: 'work', look: { model: 'opus' }, info: { live: true, task: 'x', steps: [], where: 'web', since: 1, notice: { kind: 'review', text: '<b>New comment</b> from rev', url: PR } } };
    renderPanel(root, panelModel(a, lang), () => {}, { lang });
    const nodes = walk(root);
    assert.ok(nodes.some(n => n.textContent === t('notice.review', lang)), lang);
    assert.ok(nodes.some(n => n.textContent === '<b>New comment</b> from rev'), 'the notice is text');
    assert.ok(!nodes.some(n => n.tag === 'b' && n.textContent === 'New comment'));
    const link = nodes.find(n => n.tag === 'a');
    assert.equal(link.href, PR);
    assert.equal(link.textContent, t('panel.prLink', lang));
    assert.equal(link.target, '_blank');
    assert.equal(link.rel, 'noopener noreferrer');
  }
  const root = clickDoc();
  renderPanel(root, panelModel({ id: 'r', label: 'r', state: 'work', look: { model: 'opus' }, info: { live: true, task: 'x', steps: [], where: 'w', since: 1, notice: { kind: 'ci', text: 'x', url: 'javascript:alert(1)' } } }), () => {}, {});
  assert.equal(walk(root).some(n => n.tag === 'a'), false, 'no link that is not a GitHub PR');
});

test('the Wake button calls onWake once at a time and shows its lines or its error', async () => {
  const parked = { id: 'p', label: 'p', state: 'sleep', look: { model: 'opus' }, info: { live: true, task: 'x', steps: [], where: 'web', since: 1, parked: true } };
  const root = clickDoc();
  let calls = 0, finish;
  const onWake = () => { calls++; return new Promise(r => { finish = r; }); };
  renderPanel(root, panelModel(parked), () => {}, { onWake, onTerminal: async () => null });
  assert.equal(walk(root).some(n => n.tag === 'button' && n.textContent === t('panel.openTerminal')), false);
  const btn = walk(root).find(n => n.tag === 'button' && n.textContent === t('panel.wake'));
  assert.ok(btn);
  btn.listeners.click();
  btn.listeners.click();
  assert.equal(calls, 1);
  assert.equal(btn.disabled, true);
  assert.equal(btn.textContent, t('panel.waking'));
  finish({ ok: false, message: '<i>p is closing</i>' });
  await new Promise(r => setTimeout(r, 0));
  assert.equal(btn.disabled, false);
  const text = walk(root).map(n => n.textContent).join('|');
  assert.ok(text.includes(t('panel.wakeFailed', 'en', { message: '<i>p is closing</i>' })), text);

  const again = clickDoc();
  renderPanel(again, panelModel(parked), () => {}, { onWake: async () => ({ ok: true, lines: ['woke p: resumed its session'] }), wakeResult: { ok: true, lines: ['earlier'] } });
  assert.ok(walk(again).some(n => n.textContent === 'earlier'), 'a remembered result survives a re-render');
  walk(again).find(n => n.tag === 'button' && n.textContent === t('panel.wake')).listeners.click();
  await new Promise(r => setTimeout(r, 0));
  assert.ok(walk(again).some(n => n.textContent === 'woke p: resumed its session'));
});

test('a wake result is shown even when the room already left the couch before it arrived', () => {
  const ready = { id: 'p', label: 'p', state: 'ready', look: { model: 'opus' }, info: { live: true, task: 'x', steps: [], where: 'web', since: 1 } };
  for (const [result, text] of [
    [{ ok: true, lines: ['woke p — it is asking something in its tab: answer it there'] }, 'woke p — it is asking something in its tab: answer it there'],
    [{ ok: false, message: 'p is closing' }, t('panel.wakeFailed', 'en', { message: 'p is closing' })],
  ]) {
    const root = clickDoc();
    renderPanel(root, panelModel(ready), () => {}, { onWake: async () => null, onTerminal: async () => null, wakeResult: result });
    assert.ok(walk(root).some(n => n.textContent === text), text);
    assert.equal(walk(root).some(n => n.tag === 'button' && n.textContent === t('panel.wake')), false, 'no Wake button: it is awake');
  }
});

// ---------- the building ----------

function buildingWorld(floors) {
  const { rng, fxRng } = makeRngs(7);
  const world = createWorld({ rng, fxRng, floors });
  return { world, cast: createLiveCast(world, {}) };
}
const walkOut = world => { for (let i = 0; i < 60 * 30; i++) stepAgents(world.agents, 1 / 30, i / 30); };

test('in the building a room whose project arrives after its floor rides up to it, without a state change', () => {
  const { world, cast } = buildingWorld([{ project: 'webshop', floor: 1, theme: 'casino', locked: false }]);
  cast.snapshot([room({ room: 'a' })]);
  const [a] = byId(world, 'a');
  assert.equal(a.place, 'lobby', 'no project yet, no scratch floor: it waits in the lobby');
  world.floors = [...world.floors, { project: 'mobile', floor: 2, theme: 'tiki', locked: false }];
  rehome(world);
  assert.equal(a.dest, 'lobby', 'the floors list alone does not know the room is mobile\'s');
  cast.room(room({ room: 'a', project: 'mobile', kind: 'code' }));
  assert.equal(a.dest, 'floor:mobile', 'its project arrived in the same state: it heads for its floor');
  walkOut(world);
  assert.equal(a.place, 'floor:mobile');
});

test('in the building a room run by hand waits in the lobby, then takes the armchair on the scratch floor once the server places it', () => {
  const scratch = { project: 'scratch', floor: 2, theme: 'hall', locked: true };
  const { world, cast } = buildingWorld([{ project: 'webshop', floor: 1, theme: 'casino', locked: false }, scratch]);
  const subagents = [{ id: 's1', type: 'Explore', model: 'haiku' }];
  cast.snapshot([room({ room: 'hand', subagents })]);
  const [a] = byId(world, 'hand'), [sub] = byId(world, 'hand/s1');
  assert.equal(a.place, 'lobby', 'no kind yet: not on the scratch floor, open as it is');
  assert.equal(sub.place, 'lobby', 'nor its subagent');
  cast.room(room({ room: 'hand', kind: 'scratch', subagents }));
  assert.equal(a.dest, 'floor:scratch');
  assert.equal(sub.dest, 'floor:scratch', 'the subagent goes up with it');
  walkOut(world);
  assert.equal(a.place, 'floor:scratch');
  assert.equal(a.state, 'boss');
  assert.deepEqual([a.x, a.y], SPOTS.boss[0]);
  assert.equal(sub.place, 'floor:scratch');
  assert.ok(SPOTS.slot.some(([x, y]) => sub.x === x && sub.y === y), 'its subagent pulls a slot lever');
});

test('in the building a starting room that is blocked names no floor: its chip says nothing of scratch', () => {
  const scratch = { project: 'scratch', floor: 1, theme: 'hall', locked: true };
  const { world, cast } = buildingWorld([scratch]);
  cast.snapshot([room({ room: 'fix-login', state: 'blocked' })]);
  const m = chipModel(world.agents);
  assert.equal(m.project, null);
  assert.equal(chipText(m, 'en'), t('chip.needsYouAlone', 'en', { name: 'fix-login' }));
  assert.doesNotMatch(chipText(m, 'pt-BR'), /scratch/);
  assert.equal(chipText(chipModel([{ label: 'a', state: 'blocked', info: { project: 'api', since: 1 } }]), 'en'), t('chip.needsYou', 'en', { name: 'a', project: 'api' }));
});

test('in the building a room whose project arrives before its floor rides up when the floor opens', () => {
  const { world, cast } = buildingWorld([{ project: 'webshop', floor: 1, theme: 'casino', locked: false }]);
  cast.snapshot([room({ room: 'a' })]);
  const [a] = byId(world, 'a');
  cast.room(room({ room: 'a', project: 'mobile', kind: 'code' }));
  assert.equal(a.dest, 'lobby', 'its floor is not open yet');
  world.floors = [...world.floors, { project: 'mobile', floor: 2, theme: 'tiki', locked: false }];
  rehome(world);
  walkOut(world);
  assert.equal(a.place, 'floor:mobile');
});

// Another Claude session that inherited a room's marker (Claude Code's background sessions): its own figure,
// on the room's floor, with its own subagents, and nothing in its panel reaches the room's tab.
test('a guest session is its own read-only figure: no terminal, wake, answers or conversation', () => {
  const guest = {
    room: 'api~doctor-2', guestOf: 'api', session: 'doctor-2', model: 'opus', state: 'blocked', since: 1, task: 'claude doctor', steps: [],
    project: 'backend', kind: 'code', branch: 'maitre/api',
    block: { kind: 'question', tool: 'AskUserQuestion', detail: 'Clean up?', toolUseId: 'q1', questions: [{ question: 'Clean up?', options: [{ label: 'A' }, { label: 'B' }] }] },
    subagents: [{ id: 'sub-d', type: 'reader', model: 'haiku' }],
  };
  const { main, subagents } = roomToAgents(guest);
  assert.equal(main.id, 'api~doctor-2');
  assert.equal(main.info.guest, true);
  assert.equal(main.info.project, 'backend');
  assert.deepEqual(subagents.map(s => s.id), ['api~doctor-2/sub-d']);
  const agent = { id: main.id, label: main.label, state: main.state, look: lookFor(main.id, main.model), info: main.info };
  for (const lang of ['en', 'pt-BR']) {
    const m = panelModel(agent, lang);
    assert.equal(m.block.readOnly, true, lang);
    assert.equal(m.block.note, t('panel.guest', lang), lang);
    for (const k of ['terminal', 'wake', 'room', 'conversation', 'handRun']) assert.equal(k in m, false, `${lang}: ${k}`);
  }
  assert.notEqual(t('panel.guest', 'pt-BR'), t('panel.guest'));
  const idle = panelModel({ ...agent, state: 'work', info: { ...agent.info, block: undefined } });
  assert.equal(idle.guest, t('panel.guestIdle'));
  for (const k of ['terminal', 'wake', 'room', 'conversation', 'handRun']) assert.equal(k in idle, false, k);
});

const session = (over = {}) => room({
  room: '@s1', session: 's1', kind: 'code', project: 'api', branch: 'main',
  outside: { host: 'tmux', plugin: true, label: 'api', folder: '/w/api' }, ...over,
});

test('a session becomes its own figure keyed @id with its label', () => {
  const { main } = roomToAgents(session());
  assert.equal(main.id, '@s1');
  assert.equal(main.label, 'api');
  assert.equal(main.info.session, 's1');
  assert.equal(main.info.where, 'api · main');
  assert.deepEqual(main.info.outside, { host: 'tmux', plugin: true, label: 'api', folder: '/w/api' });
  assert.equal(roomToAgents(session({ project: undefined, branch: undefined, kind: 'scratch' })).main.info.where, '/w/api', 'no project: its folder');
  const { cast } = liveWorld();
  cast.snapshot([session(), room({ room: 'r1' })]);
  assert.deepEqual(cast.ids().sort(), ['@s1', 'r1']);
  assert.equal('outside' in roomToAgents(room()).main.info, false, 'a room has none');
  assert.equal('session' in roomToAgents(room()).main.info, false);
});

test("a session's subagents are its own sub-figures", () => {
  const { subagents } = roomToAgents(session({ subagents: [{ id: 'a1', type: 'reader', model: 'haiku' }] }));
  assert.deepEqual(subagents.map(s => [s.id, s.label, s.state]), [['@s1/a1', 'api ↳ reader', 'slot']]);
  assert.equal(subagents[0].info.where, 'api · main');
});

test('junk in outside is dropped', () => {
  const { main } = roomToAgents(session({ outside: { host: '<b>', plugin: 'yes', label: '<i>x</i>', folder: 7, open: 'xdg', message: 'yes', mayHold: 1, outdated: 'true', extra: 1 } }));
  assert.deepEqual(main.info.outside, { host: 'unknown', label: '<i>x</i>', folder: '' });
  const ok = roomToAgents(session({ outside: { host: 'herdr', plugin: true, label: 'a', folder: '/f', open: 'herdr', message: true, mayHold: true, outdated: true, titled: true, startedAt: 5 } })).main.info.outside;
  assert.deepEqual(ok, { host: 'herdr', plugin: true, label: 'a', folder: '/f', open: 'herdr', message: true, outdated: true, titled: true, startedAt: 5 }, 'mayHold is no field any more');
  assert.equal(roomToAgents(session({ outside: { host: 'tmux', label: 'a', folder: '', open: 'tmux' } })).main.info.outside.open, 'tmux');
  assert.equal('session' in roomToAgents(session({ session: 7 })).main.info, false, 'only a string session id');
  assert.equal('outside' in roomToAgents(session({ outside: 'nope' })).main.info, false, 'not an object: a plain room');
});

test("a blocked session's wire state yields a live card, and a room's stays as it was", () => {
  const block = { kind: 'permission', tool: 'Bash', detail: 'ls', input: 'ls', promptId: 'p1' };
  const { main } = roomToAgents(session({ state: 'blocked', block }));
  const m = panelModel({ ...main, look: { model: main.model } }, 'en', 1_000_000);
  assert.equal(m.block.live, true);
  assert.equal(m.block.key, 'prompt:p1');
  assert.equal(m.session, 's1');
  assert.equal(m.title, 'api');
  const r = roomToAgents(room({ state: 'blocked', block: { kind: 'permission', tool: 'Bash', detail: 'ls', toolUseId: 't1' }, registered: true }));
  assert.equal(panelModel({ ...r.main, look: { model: r.main.model } }).block.key, 't1');
});

test("in the building a session and its sub-figure stand on its project's floor, as the server places it", () => {
  const { world, cast } = buildingWorld([{ project: 'api', floor: 1, theme: 'deco', locked: false }]);
  cast.snapshot([session({ subagents: [{ id: 'a1', type: 'reader', model: 'haiku' }] })]);
  assert.deepEqual(world.agents.map(a => [a.liveId, a.place]), [['@s1', 'floor:api'], ['@s1/a1', 'floor:api']]);
  const unplaced = buildingWorld([{ project: 'api', floor: 1, theme: 'deco', locked: false }]);
  unplaced.cast.snapshot([session({ kind: undefined, project: undefined, branch: undefined })]);
  assert.equal(unplaced.world.agents[0].place, 'lobby', 'no place yet: the lobby, like a room still starting');
});

const PASS = { state: 'verifying', round: 0, sha: 'abcdef0' };
const HELD = { state: 'held', round: 1, sha: 'abcdef0', reason: 'held by hand' };

test('a room keeps a well-formed pass job and drops anything else', () => {
  assert.deepEqual(roomToAgents(room({ pass: { ...HELD, extra: 1 } })).main.info.pass, HELD);
  assert.deepEqual(roomToAgents(room({ pass: { state: 'issues', round: 1, sha: 'abcdef0', maxRounds: 2 } })).main.info.pass.maxRounds, 2);
  for (const pass of ['junk', { state: 'closed', round: 0, sha: 'a' }, { state: 'held' }]) {
    assert.equal('pass' in roomToAgents(room({ pass })).main.info, false);
  }
});

test('the stage: a magnifier while verifying, the alert on a hold, the check once merged', () => {
  const badge = (pass, state = 'work', over = {}) => badgeFor({ state, walking: false, info: { pass, ...over } }, 0);
  const notice = { notice: { kind: 'merged', text: 'x' } };
  assert.equal(badge(PASS), 'magnify');
  assert.equal(badge(HELD, 'whisky', notice), 'alert');
  assert.equal(badge({ ...PASS, state: 'merged' }, 'dance', notice), 'check', 'the merged notice does not hide the check');
  assert.equal(badge(PASS, 'blocked'), 'alert', 'a blocked room still comes first');
  assert.equal(badge(HELD, 'exit'), null);
  assert.equal(badge({ ...PASS, state: 'queued' }), null);
});

test('a held job rings the bell and shows on the chip; a room walking out with one does not', () => {
  const { bell, rings, ticks } = bellOn();
  bell.snapshot([room({ room: 'a' })], 0);
  bell.room(room({ room: 'a', state: 'whisky', pass: HELD }), 1);
  assert.deepEqual(rings, [1]);
  assert.equal(bell.count, 1);
  bell.room(room({ room: 'a', state: 'exit', pass: HELD }), 2);
  ticks(3, 40);
  assert.deepEqual(rings, [1]);

  const { world, hooks, dings, cast } = liveWorld();
  cast.snapshot([room({ room: 'a', state: 'whisky', pass: HELD })]);
  let t = 0;
  for (let i = 0; i < 25 / STEP; i++) { t += STEP; stepWorld(world, STEP, t, hooks); }
  assert.ok(dings.length > 0, 'the render loop rings too');
  assert.equal(chipModel(world.agents).agent.label, 'a');
});

test('the demo shows a verifying, an ISSUES, a held and a merged job', () => {
  const states = createCast({ rng: mulberry32(1) }).map(a => a.info?.pass?.state).filter(Boolean).sort();
  assert.deepEqual(states, ['held', 'issues', 'merged', 'verifying']);
});

test('the chip for a held job does not say the room is at the lobby bell', () => {
  const m = { agent: { label: 'a', state: 'whisky' }, project: 'api', more: 0 };
  assert.equal(chipText(m, 'en'), 'a · api needs you · the pass holds its PR');
  assert.equal(chipText(m, 'pt-BR'), 'a · api precisa de você · o pass reteve o PR');
  assert.equal(chipText({ ...m, project: null }, 'en'), 'a needs you · the pass holds its PR');
});

test("a name tag rises over the pass's balloon, as it does over the ready check", () => {
  for (const state of ['verifying', 'held', 'merged']) assert.equal(tagRise({ state: 'whisky', spot: 0, walking: false, info: { pass: { state } } }), 9, state);
  assert.equal(tagRise({ state: 'whisky', spot: 0, walking: false, info: { pass: { state: 'queued' } } }), 0);
});

test("the demo's merge turns the whisky room's verifying job into a merged one", () => {
  const { world } = liveWorld();
  world.agents.push({ id: 'w', state: 'whisky', walking: false, x: 0, y: 0, spot: 0, path: [], info: { steps: [], pass: { state: 'verifying', round: 0, sha: 'abc' } } });
  demoActions(world, { later: () => {} }).merge(0);
  assert.equal(world.agents.at(-1).info.pass.state, 'merged');
});

// The orchestrator's armchair.
const SUBS = [{ id: 's1', type: 'Explore', model: 'haiku' }, { id: 's2', type: 'Plan', model: 'opus' }];
const boss = (id, over = {}) => room({ room: id, project: 'webshop', kind: 'code', subagents: SUBS, ...over });
const building = () => {
  const world = { agents: [], rng: mulberry32(1), floors: [{ project: 'webshop' }, { project: 'api' }] };
  const cast = createLiveCast(world);
  const states = () => Object.fromEntries(world.agents.filter(a => !a.id.includes('/')).map(a => [a.id, a.state]));
  return { world, cast, states };
};

test('a working room with a subagent is the boss; without one it just works', () => {
  assert.equal(roomToAgents(room({ subagents: SUBS })).main.state, 'boss');
  assert.equal(roomToAgents(room()).main.state, 'work');
  assert.equal('orchestrating' in roomToAgents(room()).main.info, false);
});

test('any other state wins over boss', () => {
  for (const state of ['blocked', 'ready', 'queue', 'smoke', 'coffee', 'whisky', 'dance', 'exit']) {
    assert.equal(roomToAgents(room({ state, subagents: SUBS })).main.state, state);
  }
  assert.equal(roomToAgents(room({ state: 'couch', subagents: SUBS })).main.state, 'sleep');
});

test('the boss takes the armchair and goes back to work when its last subagent ends', () => {
  const { world, cast } = building();
  cast.snapshot([boss('a')]);
  const a = world.agents.find(x => x.id === 'a');
  assert.deepEqual([a.state, a.x, a.y], ['boss', ...SPOTS.boss[0]]);
  cast.room(boss('a', { subagents: [] }));
  assert.equal(a.state, 'work');
  assert.equal(a.walking, true);
});

test('one armchair per floor: the first orchestrator keeps it, the next gets it when it is free', () => {
  const { cast, states } = building();
  cast.snapshot([boss('a', { subagents: [] }), boss('b')]);
  cast.room(boss('a'));
  assert.deepEqual(states(), { a: 'work', b: 'boss' }, 'b started first, though a is listed first');
  cast.snapshot([boss('a'), boss('b'), boss('c', { project: 'api' })]);
  assert.deepEqual(states(), { a: 'work', b: 'boss', c: 'boss' }, 'each floor has its own');
  const touched = cast.room(boss('b', { subagents: [] }));
  assert.deepEqual(states(), { a: 'boss', b: 'work', c: 'boss' });
  assert.ok(touched.some(x => x.id === 'a'), 'the promoted room is touched, so its panel redraws');
});

test('a blocked orchestrator lends the armchair and takes it back; a gone one frees it', () => {
  const { world, cast, states } = building();
  cast.snapshot([boss('a'), boss('b')]);
  assert.deepEqual(states(), { a: 'boss', b: 'work' });
  cast.room(boss('a', { state: 'blocked' }));
  assert.deepEqual(states(), { a: 'blocked', b: 'boss' });
  cast.room(boss('a'));
  assert.deepEqual(states(), { a: 'boss', b: 'work' });
  walkOut(world);
  const a = world.agents.find(x => x.id === 'a');
  assert.deepEqual([a.x, a.y], SPOTS.boss[0], 'back in the chair itself, not beside it');
  cast.snapshot([boss('b')]);
  assert.equal(states().b, 'boss');
});

test('a live boss says how many subagents it is orchestrating; the demo advisor keeps its text', () => {
  const { world, cast } = building();
  cast.snapshot([boss('a'), boss('c', { project: 'api', subagents: [SUBS[0], SUBS[0]] })]);
  const [a, c] = ['a', 'c'].map(id => world.agents.find(x => x.id === id));
  assert.equal(stateText(a, 'en'), 'Orchestrating 2 subagents');
  assert.equal(stateText(a, 'pt-BR'), 'Orquestrando 2 subagentes');
  assert.equal(stateText(c, 'en'), 'Orchestrating 1 subagent');
  assert.equal(stateText(c, 'pt-BR'), 'Orquestrando 1 subagente');
  assert.equal(panelModel(a, 'en').state, 'Orchestrating 2 subagents');
  assert.equal(stateText({ state: 'boss', info: {} }, 'en'), 'House advisor');
});

const FLOORS = [{ project: 'api', floor: 1, theme: 'hall', locked: false }];
const MERGE_URL = 'https://github.com/o/r/pull/7';
const pr = (extra = {}) => room({ room: 'a', state: 'smoke', kind: 'code', project: 'api', prUrl: MERGE_URL, ...extra });
const MERGED = { notice: { kind: 'merged', text: 'PR #7 merged', url: MERGE_URL } };
function mergeCast() {
  const world = createWorld({ floors: FLOORS });
  const places = [];
  return { world, places, cast: createLiveCast(world, { onMerged: p => places.push(p) }) };
}

test('a PR turning MERGED celebrates once, on its room\'s floor', () => {
  const { places, cast } = mergeCast();
  cast.snapshot([pr()]);
  assert.deepEqual(places, []);
  cast.room(pr(MERGED));
  assert.deepEqual(places, ['floor:api']);
  // The same merge told again by the other signals, with a spell of work in between.
  cast.room(pr({ state: 'work' }));
  cast.room(pr({ state: 'dance' }));
  cast.room(pr({ pass: { state: 'merged', round: 0, sha: 'abc1234' } }));
  cast.snapshot([pr(MERGED)]);
  assert.deepEqual(places, ['floor:api']);
});

test('a PR already merged on first load does not celebrate', () => {
  for (const signal of [MERGED, { state: 'dance' }, { pass: { state: 'merged', round: 0, sha: 'abc1234' } }]) {
    const { places, cast } = mergeCast();
    cast.snapshot([pr(signal)]);
    cast.room(pr(MERGED));
    cast.snapshot([pr(signal)]);
    assert.deepEqual(places, []);
  }
});

test('a room reopened after leaving celebrates its next merge', () => {
  const { places, cast } = mergeCast();
  cast.snapshot([pr()]);
  cast.room(pr(MERGED));
  cast.room(pr({ state: 'exit' }));
  cast.room(pr());
  cast.room(pr(MERGED));
  assert.deepEqual(places, ['floor:api', 'floor:api']);
});

// Steps a world for `seconds` and counts the cards dealt, by the figure's x they left from.
function cardsDealt(world, seconds = 2) {
  const from = [];
  const { parts } = world.particles;
  parts.push = p => { if (p.k === 'card') from.push(p.x0); return Array.prototype.push.call(parts, p); };
  let at = world.clock ?? 0;
  for (let i = 0; i < seconds / STEP; i++) { at += STEP; stepWorld(world, STEP, at); }
  world.clock = at;
  return from;
}

test('a live room deals exactly one card per new tool call, five at most, and none on its own', () => {
  const world = createWorld();
  const cast = createLiveCast(world);
  const subagents = [{ id: 'a', type: 'Explore', model: 'haiku' }];
  const send = (tools, over = {}) => { cast.room(room({ tools, subagents, ...over })); };
  cast.snapshot([room({ tools: 7, subagents })]);
  const main = world.agents.find(a => a.id === 'r1');
  assert.equal(cardsDealt(world, 5).length, 0, 'the first count is only the baseline, and a working room deals nothing by itself');
  for (let i = 0; i < 300 && main.walking; i++) stepWorld(world, STEP, world.clock += STEP);
  send(9);
  assert.deepEqual(cardsDealt(world), [main.x, main.x], 'two new calls, both from the room, none from its subagent');
  send(9);
  assert.equal(cardsDealt(world).length, 0, 'the same count again');
  cast.snapshot([room({ tools: 60, subagents })]);
  assert.equal(cardsDealt(world).length, 5, 'a reconnect after a long gap');
  send(100); send(200);
  assert.equal(cardsDealt(world).length, 5, 'events piled up between two frames, as in a hidden tab');
  send(2);
  assert.equal(cardsDealt(world).length, 0, 'a new session starts the count over');
  send(3);
  assert.equal(cardsDealt(world).length, 1);
  for (const unread of [undefined, '8', 2.5, null]) {
    send(unread);
    assert.equal(cardsDealt(world).length, 0, `unreadable: ${unread}`);
    send(50);
    assert.equal(cardsDealt(world).length, 0, `the count after ${unread} is a new baseline`);
  }
});

test('a room off screen drops its cards instead of dealing them later', () => {
  const world = createWorld({ floors: [{ project: 'scratch', floor: 1, theme: 'hall', locked: false }] });
  const cast = createLiveCast(world);
  cast.snapshot([room({ kind: 'scratch', tools: 1 })]);
  cast.room(room({ kind: 'scratch', tools: 3 }));
  assert.equal(cardsDealt(world).length, 0);
  world.here = 'floor:scratch';
  assert.equal(cardsDealt(world).length, 0);
  cast.room(room({ kind: 'scratch', tools: 4 }));
  assert.equal(cardsDealt(world).length, 1);
});

test('a live room at work deals nothing on the timer', () => {
  const world = createWorld();
  createLiveCast(world).snapshot([room({ tools: 1 })]);
  assert.equal(world.agents[0].state, 'work');
  assert.equal(cardsDealt(world, 5).length, 0);
});

// The session that opened a floor's rooms.
const opener = (session, rooms, since = 1) => ({ session, rooms, since });
const floorsWith = (webshop = [], api = []) => [
  { project: 'webshop', floor: 1, theme: 'hall', openers: webshop }, { project: 'api', floor: 2, theme: 'hall', openers: api },
];
// A Claude Code session that is no room's, working in another folder.
const orch = (session, over = {}) => room({ room: `@${session}`, session, kind: 'scratch', outside: { label: session, folder: '~/other', host: 'terminal' }, ...over });
const openedBuilding = floors => {
  const b = building();
  b.world.floors = floors;
  const at = id => b.world.agents.find(a => a.id === id);
  return { ...b, at };
};

test('the session that opened a floor\'s rooms takes its armchair, from another folder', () => {
  const { cast, at } = openedBuilding(floorsWith([opener('o', 2)]));
  cast.snapshot([orch('o')]);
  const a = at('@o');
  assert.deepEqual([a.state, a.x, a.y, a.info.project], ['boss', ...SPOTS.boss[0], 'webshop']);
  assert.equal(stateText(a, 'en'), 'Orchestrating 2 rooms');
  assert.equal(stateText(a, 'pt-BR'), 'Orquestrando 2 salas');
  assert.equal(stateText({ state: 'boss', info: { openedRooms: 1 } }, 'en'), 'Orchestrating 1 room');
  assert.equal(stateText({ state: 'boss', info: { openedRooms: 1 } }, 'pt-BR'), 'Orquestrando 1 sala');
});

test('a room running subagents stands next to an opener\'s armchair, whatever the order they come in', () => {
  const { cast, at } = openedBuilding(floorsWith([opener('o', 2)]));
  cast.snapshot([boss('a'), orch('o')]);
  const a = at('a');
  assert.deepEqual([a.state, a.x, a.y], ['bossSide', ...SPOTS.bossSide[0]], 'seated there at once, no walk');
  assert.equal(stateText(a, 'en'), 'Orchestrating 2 subagents');
  assert.equal(at('@o').state, 'boss');
  cast.room(orch('o', { state: 'exit' }));
  assert.equal(a.state, 'boss', 'with no opener left it takes the chair');
  cast.room(orch('o'));
  assert.equal(a.state, 'bossSide');
});

test('an opener on several floors sits where it opened the most', () => {
  const { cast, at, states } = openedBuilding(floorsWith([opener('o', 1)], [opener('o', 3)]));
  cast.snapshot([orch('o'), boss('a')]);
  assert.deepEqual([at('@o').info.project, at('@o').info.openedRooms], ['api', 3]);
  assert.equal(states().a, 'boss', 'the other floor keeps today\'s rule');
});

test('two openers on a floor: more rooms holds the armchair, then who opened first', () => {
  const { cast, states } = openedBuilding(floorsWith([opener('few', 1, 1), opener('many', 2, 9)]));
  cast.snapshot([orch('few'), orch('many')]);
  assert.deepEqual(states(), { '@few': 'work', '@many': 'boss' });
  const tie = openedBuilding(floorsWith([opener('late', 1, 9), opener('early', 1, 2)]));
  tie.cast.snapshot([orch('late'), orch('early')]);
  assert.deepEqual(tie.states(), { '@late': 'work', '@early': 'boss' });
});

test('a blocked or idle opener keeps that state and lends the armchair', () => {
  const { cast, states } = openedBuilding(floorsWith([opener('o', 2)]));
  cast.snapshot([orch('o'), boss('a')]);
  for (const state of ['blocked', 'ready', 'queue']) {
    cast.room(orch('o', { state }));
    assert.deepEqual(states(), { '@o': state, a: 'boss' });
  }
  cast.room(orch('o'));
  assert.deepEqual(states(), { '@o': 'boss', a: 'bossSide' });
  cast.room(boss('a', { state: 'blocked' }));
  assert.equal(states().a, 'blocked');
});

test('new floor openers move the cast with no room event, and only what changed is touched', () => {
  const { world, cast, at, states } = openedBuilding(floorsWith());
  cast.snapshot([orch('o'), boss('a')]);
  assert.deepEqual(states(), { '@o': 'work', a: 'boss' }, 'no opener: today\'s rule');
  assert.deepEqual(cast.floors(), []);
  world.floors = floorsWith([opener('o', 1)]);
  const touched = cast.floors();
  assert.deepEqual(states(), { '@o': 'boss', a: 'bossSide' });
  assert.ok(touched.includes(at('@o')) && touched.includes(at('a')));
  world.floors = floorsWith();
  cast.floors();
  assert.deepEqual(states(), { '@o': 'work', a: 'boss' });
  assert.equal(at('@o').info.project, 'scratch', 'back on its own floor');
});

test('LiveSource keeps a floor\'s valid openers and drops junk ones', () => {
  const src = new LiveSource('api/events', () => {}, () => {}, { EventSource: FakeEventSource });
  src.start();
  const f = { project: 'api', floor: 1, theme: 'hall', locked: false };
  FakeEventSource.last.emit('floors', JSON.stringify([{ ...f, openers: [opener('o', 2), { session: 3, rooms: 1 }, opener('p', 0), null] }]));
  assert.deepEqual(src.floors, [{ ...f, openers: [opener('o', 2)] }]);
});

const roomPanel = (over, lang = 'en') => {
  const { main } = roomToAgents(room({ registered: true, kind: 'scratch', ...over }));
  return panelModel({ ...main, look: { model: main.model } }, lang, 1_000_000);
};

test('a declared block marked inWindow is read-only', () => {
  const block = { kind: 'question', tool: 'maitre status', detail: 'Ship?', since: 5, inWindow: true, questions: [{ question: 'Ship?', options: [{ label: 'Yes' }] }] };
  const m = roomPanel({ state: 'blocked', block });
  assert.equal(m.block.readOnly, true);
  assert.equal(m.block.note, 'Answer it in its window');
});

test('a message a room cannot be typed into comes back with the text and a copy button', () => {
  const m = roomPanel({});
  const { doc, root } = fakeDoc();
  const copied = [];
  const clicks = new Map();
  const create = doc.createElement;
  doc.createElement = tag => { const n = create(tag); n.addEventListener = (type, fn) => type === 'click' && clicks.set(n, fn); return n; };
  const draw = lines => renderPanel(root, m, () => {}, {
    onCopyTitle: text => copied.push(text),
    conversation: { tab: 'conversation', turns: [], error: null, text: 'ship it', state: { phase: 'notSent', lines } },
  });
  draw(['r1: another message to it is on its way']);
  assert.equal(doc.made.filter(n => n.textContent === 'Copy text').length, 0);
  draw(['r1: needs you: type it in its window']);
  const button = doc.made.find(n => n.textContent === 'Copy text');
  clicks.get(button)();
  assert.deepEqual(copied, ['ship it']);
});

test('Open in terminal shows the focus note, not as a failure', () => {
  const { root } = fakeDoc();
  renderPanel(root, roomPanel({}), () => {}, { onTerminal: () => null, terminalError: { note: 'look for the window titled scratch / r1' } });
  assert.ok(allText(root).includes('look for the window titled scratch / r1'));
  assert.ok(!allText(root).includes('Could not open'));
});

test('the panel matches the server\'s own CannotType line', () => {
  assert.ok(readFileSync(new URL('../../src/room-open.ts', import.meta.url), 'utf8').includes(`export const CANNOT_TYPE = '${CANNOT_TYPE}';`));
});

test('a room at rest on its hold sits on the couch, not at the bar and without a bell; the panel gives the item and its end', () => {
  const until = new Date(2026, 11, 9, 18, 0).getTime();
  const now = new Date(2026, 11, 9, 15, 0).getTime();
  for (const state of ['ready', 'whisky']) {
    const a = roomToAgents(room({ state, hold: { reason: 'merge after 18:00', until } })).main;
    assert.equal(a.state, 'sleep', state);
    assert.deepEqual(a.info.hold, { reason: 'merge after 18:00', until });
  }
  for (const state of ['work', 'blocked', 'smoke']) assert.equal(roomToAgents(room({ state, hold: { reason: 'x', until } })).main.state, state, 'a hold never hides work or a bell');
  assert.equal('hold' in roomToAgents(room({ hold: { reason: 'x' } })).main.info, false, 'a hold without its end is dropped');
  const held = roomToAgents(room({ state: 'ready', hold: { reason: 'merge after 18:00', until } })).main;
  const agent = { ...held, look: { model: 'opus' } };
  assert.equal(stateText(agent, 'en'), 'On hold: a named item is still due');
  assert.equal(stateText(agent, 'pt-BR'), 'Em espera: um item nomeado ainda está pendente');
  assert.equal(panelModel(agent, 'en', now).wait, 'On hold until 18:00: merge after 18:00');
  assert.equal(panelModel(agent, 'pt-BR', now).wait, 'Em espera até 18:00: merge after 18:00');
  const due = { ...agent, info: { ...agent.info, hold: { ...agent.info.hold, due: true } } };
  assert.equal(panelModel(due, 'en', until + 60_000).wait, 'Due since 18:00: merge after 18:00');
  assert.equal(panelModel(agent, 'en', new Date(2026, 11, 8, 15, 0).getTime()).wait, `On hold until ${new Date(until).toLocaleDateString('en', { day: '2-digit', month: '2-digit' })} 18:00: merge after 18:00`);
});
