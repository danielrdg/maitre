import { test } from 'node:test';
import assert from 'node:assert/strict';
import { FPS, SIZE, DEFAULT_SMOKE_LINE, parseFlags, numbersCard, timeline, layoutCaption, fadeAt } from '../scripts/promo-video.mjs';

// A stand-in for canvas measureText: every character 0.75 of the font size, wider than the pixel fonts average.
const measure = (text, size) => text.length * size * 0.75;

test('the timeline runs the storyboard in order, back to back, about 45 s', () => {
  const scenes = timeline(parseFlags([]));
  assert.deepEqual(scenes.map(s => s.id), ['building', 'reception', 'work', 'smoke', 'pass', 'hold', 'closing']);
  let at = 0;
  for (const s of scenes) {
    assert.ok(Math.abs(s.start - at) < 1e-9, `${s.id} starts where the one before ends`);
    assert.equal(Math.round(s.dur * FPS) % 2, 0, `${s.id} is a whole number of sim steps`);
    at += s.dur;
  }
  assert.ok(at >= 43 && at <= 47, `total ${at} s`);
  assert.equal(SIZE, 1080);
  assert.equal(FPS, 60);
});

test('the captions are the storyboard lines', () => {
  const byId = Object.fromEntries(timeline(parseFlags([])).map(s => [s.id, s]));
  assert.equal(byId.building.title, 'maître · o lounge dos seus agentes');
  assert.equal(byId.work.caption, 'cada sala, um Claude, no seu worktree');
  assert.equal(byId.smoke.caption, DEFAULT_SMOKE_LINE);
  assert.equal(byId.pass.caption, 'verificado por um agente que não escreveu o código');
  assert.equal(byId.hold.caption, 'o que muda as regras espera você');
  assert.equal(byId.closing.url, 'github.com/danielrdg/maitre');
});

test('--smoke-line replaces the terrace caption', () => {
  assert.equal(DEFAULT_SMOKE_LINE, 'Sim, eles fumam. São só pixels: nenhum pulmão foi ferido.');
  const line = 'Fumante passivo aqui só o rate limit.';
  assert.equal(timeline(parseFlags(['--smoke-line', line])).find(s => s.id === 'smoke').caption, line);
});

test('without number flags there is no numbers card, and no digit anywhere in the text', () => {
  const flags = parseFlags([]);
  assert.equal(numbersCard(flags), null);
  const scenes = timeline(flags);
  assert.equal(scenes.at(-1).card, null);
  assert.doesNotMatch(scenes.map(s => [s.title, s.caption, s.url].join()).join(), /\d/);
});

test('the numbers card shows only the numbers given', () => {
  assert.deepEqual(numbersCard(parseFlags(['--merged', '39', '--days', '1'])), ['39 PRs mergeados', 'em 1 dia']);
  assert.deepEqual(numbersCard(parseFlags(['--merged=1'])), ['1 PR mergeado']);
  assert.deepEqual(numbersCard(parseFlags(['--merged', '2', '--days', '3'])), ['2 PRs mergeados', 'em 3 dias']);
});

test('bad flags are refused', () => {
  for (const argv of [['--merged', '0'], ['--merged', '1.5'], ['--merged', 'muitos'], ['--merged'], ['--days', '2'],
    ['--smoke-line', '  '], ['--merge', '3'], ['39']]) {
    assert.throws(() => parseFlags(argv), undefined, argv.join(' '));
  }
  assert.equal(parseFlags(['--out', 'x.mp4']).out, 'x.mp4');
});

test('every caption fits the frame at a size readable on a phone', () => {
  const lines = [...timeline(parseFlags([])).flatMap(s => (s.caption ? [s.caption] : [])),
    'Pausa pro cigarro: o único hábito que a esteira não reprova.', 'Fumante passivo aqui só o rate limit.'];
  for (const text of lines) {
    const { size, lines: out } = layoutCaption(text, measure);
    assert.ok(size >= 40, `${size} px`);
    assert.ok(out.length <= 4);
    assert.equal(out.join(' '), text);
    for (const l of out) assert.ok(measure(l, size) <= SIZE - 120, l);
  }
});

test('a short caption keeps the largest size on one line; one that cannot fit is refused', () => {
  assert.deepEqual(layoutCaption('oi', measure), { size: 56, lines: ['oi'] });
  assert.throws(() => layoutCaption('x'.repeat(80), measure), /does not fit/);
  assert.throws(() => layoutCaption('palavra '.repeat(60), measure), /does not fit/);
});

test('text fades in and out', () => {
  assert.equal(fadeAt(0, 5), 0);
  assert.equal(fadeAt(2.5, 5), 1);
  assert.equal(fadeAt(5, 5), 0);
  assert.ok(fadeAt(0.2, 5) > 0 && fadeAt(0.2, 5) < 1);
});
