import { test } from 'node:test';
import assert from 'node:assert/strict';
import { layoutTags, cutName, BAND, NAME_W } from '../../lounge/js/labels.js';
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
  const figures = crowd('blocked', 'lobby').map(f => ({ ...f, rise: 9, alert: true, wrap: n => `${n} · needs you` }));
  const out = layoutTags(figures, opts);
  check(figures, out);
  out.forEach((tg, i) => assert.ok(figures[i].y - tg.y >= 9, 'clear of the balloon'));
});

test('a long name is cut with an ellipsis; a short one is not, and a lone alert keeps its suffix', () => {
  const cut = cutName(names[0], NAME_W, measure);
  assert.ok(cut.endsWith('…') && measure(cut) <= NAME_W && names[0].startsWith(cut.slice(0, -1)));
  assert.equal(cutName('api-fix', NAME_W, measure), 'api-fix');
  const [tg] = layoutTags([{ x: 300, y: 200, rise: 0, name: names[0], alert: true, wrap: n => `${n} · needs you` }], opts);
  assert.equal(tg.text, `${cut} · needs you`);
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
