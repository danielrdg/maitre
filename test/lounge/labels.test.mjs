import { test } from 'node:test';
import assert from 'node:assert/strict';
import { layoutTags, cutName, tagName, BAND, NAME_W, CUT } from '../../lounge/js/labels.js';
import { takeSpot } from '../../lounge/js/agents.js';

// Silkscreen's average advance at the 4 stage px a 1280 px window gives a tag.
const measure = s => [...s].length * 2.75;
const H = 5;
const W = 576;
const names = ['lounge-name-tags-stay-on-their-figure', 'cli-argument-validation', 'music-stop-scheduler', 'api-fix', 'room-state-edges', 'docs-site', 'pass-verify-skill', 'herdr-tests'];

// Figures where the real stacking puts them.
function crowd(state, dest) {
  const agents = [];
  for (const name of names) {
    const a = { state, dest, stacks: true };
    [a.x, a.y] = takeSpot(agents, a, state);
    agents.push(a);
  }
  return agents.map((a, i) => ({ x: a.x, y: a.y - 33, rise: 0, name: names[i] }));
}

function check(figures, out) {
  out.forEach((tg, i) => {
    assert.ok(tg, `tag ${i} is shown`);
    const lift = figures[i].y - tg.y;
    assert.ok(lift >= 0 && lift <= BAND, `tag ${i} is ${lift} px above its figure`);
    assert.ok(Math.abs(tg.x - figures[i].x) <= tg.w / 2, `tag ${i} spans its figure`);
    assert.ok(tg.x - tg.w / 2 >= 0 && tg.x + tg.w / 2 <= W, `tag ${i} stays on the stage`);
    out.slice(0, i).forEach((o, j) => {
      const apart = Math.abs(tg.x - o.x) >= (tg.w + o.w) / 2 + 2 || Math.abs(tg.y - o.y) >= H;
      assert.ok(apart, `tags ${i} and ${j} overlap`);
    });
  });
}

const opts = { measure, h: H, width: W };

test('8 figures on one spot get 8 tags, none overlapping, each within its figure\'s band', () => {
  for (const [state, dest] of [['whisky', 'floor:api'], ['slot', 'floor:api'], ['blocked', 'lobby']]) {
    const figures = crowd(state, dest);
    check(figures, layoutTags(figures, opts));
  }
});

test('8 calling figures at the bell fit above their balloons', () => {
  const figures = crowd('blocked', 'lobby').map(f => ({ ...f, rise: 9, balloon: true, alert: true, wrap: n => `${n} · needs you` }));
  const out = layoutTags(figures, opts);
  check(figures, out);
  out.forEach((tg, i) => assert.ok(figures[i].y - tg.y >= 9, 'clear of the balloon'));
});

test('a 20-character name on an uncrowded spot is not cut, and a lone alert keeps its suffix', () => {
  const name = 'orquestrador-de-juiz';
  assert.equal(name.length, 20);
  const lone = { x: 300, y: 200, rise: 0, name };
  assert.equal(layoutTags([lone], opts)[0].text, name);
  assert.equal(layoutTags([{ ...lone, alert: true, wrap: n => `${n} · needs you` }], opts)[0].text, `${name} · needs you`);
});

test('a crowded spot still cuts its names and never overlaps', () => {
  const figures = crowd('whisky', 'floor:api').map((f, i) => ({ ...f, name: `${names[0]}-${i}` }));
  const out = layoutTags(figures, opts);
  check(figures, out);
  assert.ok(out.some(tg => tg.text.includes(CUT)), out.map(tg => tg.text).join(' | '));
});

test('the cut mark is two periods, cut in the middle of a long name; a short one is not cut', () => {
  assert.equal(CUT, '..');
  const cut = cutName(names[0], NAME_W, measure);
  const [head, tail] = cut.split(CUT);
  assert.ok(measure(cut) <= NAME_W && names[0].startsWith(head) && tail && names[0].endsWith(tail), cut);
  assert.equal(cutName('api-fix', NAME_W, measure), 'api-fix');
});

test('a blocked figure\'s tag wins the place nearest its figure, even when others have to hide', () => {
  const figures = Array.from({ length: 40 }, (_, i) => ({ x: 300, y: 200, rise: 0, name: `room-${i}` }));
  figures.push({ x: 300, y: 200, rise: 0, name: 'stuck', alert: true });
  const out = layoutTags(figures, opts);
  assert.ok(out.includes(null), 'not everyone fits');
  assert.deepEqual([out.at(-1).x, out.at(-1).y], [300, 200]);
});

test('an alert beside a crowd that comes first keeps its tag', () => {
  const figures = Array.from({ length: 40 }, (_, i) => ({ x: 300, y: 200, rise: 0, name: `room-${i}` }));
  figures.push({ x: 350, y: 200, rise: 24, name: 'held-pull-request', alert: true });
  assert.ok(layoutTags(figures, opts).at(-1));
});

test('a walker passing a crowd does not shorten the standing names', () => {
  const standing = crowd('whisky', 'floor:api');
  const walkers = Array.from({ length: 12 }, () => ({ x: standing[3].x, y: standing[3].y, rise: 0, name: 'passing-by', walking: true }));
  const alone = layoutTags(standing, opts);
  assert.deepEqual(layoutTags([...standing, ...walkers], opts).slice(0, standing.length), alone);
});

// The positions the live floor gives 8 subagents at the slots and 8 rooms at the whisky bar.
const spot = (crowd, y, xs, name) => xs.map((x, i) => ({ x, y, rise: 0, crowd, name: name(i) }));
const slotLine = name => spot('slot', 172, [314, 345, 354, 323, 363, 332, 372, 386], name);
const whiskyLine = spot('whisky', 176, [454, 432, 441, 463, 477, 490, 504, 517], i => `whisky-${['one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight'][i]}-delivered`);

test('a full slot line does not shorten the names at the whisky bar next to it', () => {
  const slots = slotLine(i => tagName('slots-orchestrator-room ↳ general-purpose'));
  const alone = layoutTags(whiskyLine, opts);
  const both = layoutTags([...slots, ...whiskyLine], opts);
  check([...slots, ...whiskyLine], both);
  assert.deepEqual(both.slice(slots.length).map(tg => tg.text), alone.map(tg => tg.text));
});

test('subagents of one room and one type get 8 different tags', () => {
  const figures = slotLine(() => tagName('slots-orchestrator-room ↳ general-purpose'));
  const out = layoutTags(figures, opts);
  check(figures, out);
  assert.equal(new Set(out.map(tg => tg.text)).size, 8, out.map(tg => tg.text).join(' | '));
  for (const tg of out) assert.match(tg.text, /^\d ↳ g/, 'the type still shows');
});

test('a subagent tag leads with its type; a room name is left as it is', () => {
  assert.equal(tagName('build-room ↳ general-purpose'), '↳ general-purpose · build-room');
  assert.equal(tagName('build-room'), 'build-room');
  const [tg] = layoutTags([{ x: 300, y: 200, rise: 0, name: tagName('build-room ↳ general-purpose') }], opts);
  assert.equal(tg.text, '↳ general-purpose · build-room');
  const cut = cutName(tg.text, NAME_W, measure);
  assert.ok(cut.startsWith('↳ gen') && cut.endsWith(CUT), cut);
});

test('names that already read differently once cut are not numbered', () => {
  const figures = whiskyLine.map((f, i) => ({ ...f, name: names[i] }));
  for (const tg of layoutTags(figures, opts)) assert.doesNotMatch(tg.text, /^\d /);
});

test('a subagent walking past does not renumber the standing ones', () => {
  const name = tagName('slots-orchestrator-room ↳ general-purpose');
  const standing = slotLine(() => name);
  const texts = x => layoutTags([...standing, { x, y: 172, rise: 0, crowd: 'slot', name, walking: true }], opts).slice(0, 8).map(tg => tg.text);
  assert.deepEqual(texts(340), texts(310));
  assert.deepEqual(texts(370), texts(310));
});

test('no tag covers a neighbour\'s balloon', () => {
  const figures = crowd('whisky', 'floor:api');
  figures[3] = { ...figures[3], rise: 9, balloon: true, alert: true };
  const out = layoutTags(figures, opts);
  const { x, y } = figures[3];
  out.forEach((tg, i) => {
    assert.ok(tg, `tag ${i} is shown`);
    // drawBubble: 9 px wide from 4 px left of the figure, over the head.
    const clear = tg.x + tg.w / 2 <= x - 4 || tg.x - tg.w / 2 >= x + 5 || tg.y <= y - 9 || tg.y - H >= y;
    assert.ok(clear, `tag ${i} covers the balloon`);
  });
});
