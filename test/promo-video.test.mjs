import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  FPS, SIZE, SAFE, DEFAULT_SMOKE_LINE, parseFlags, numbersCard, timeline, beatTimes, layoutCaption, fadeAt,
  insideSafe, frameProblems, parseVolume, parseDetect, findFlashes, mediaProblems,
  rmsJumps, DIGITS, figureBoxes, COPY, overlaySpecs, portugueseLeft, MIN_CAP,
} from '../scripts/promo-video.mjs';
import { MusicController, SONGS } from '../lounge/js/music.js';
import { STRINGS } from '../lounge/js/i18n.js';

// A stand-in for canvas measureText: every character 0.75 of the font size, wider than the pixel fonts average.
const measure = (text, size) => text.length * size * 0.75;
const allTexts = flags => timeline(flags).flatMap(s => [...s.captions.map(c => c.text), ...(s.title ? [s.title] : [])]);

test('the storyboard runs in order, back to back, for 50 to 60 s', () => {
  const scenes = timeline(parseFlags([]));
  assert.deepEqual(scenes.map(s => s.id), ['building', 'reception', 'boss', 'smoke', 'pass', 'hold', 'closing']);
  let at = 0;
  for (const s of scenes) {
    assert.ok(Math.abs(s.start - at) < 1e-9, `${s.id} starts where the one before ends`);
    assert.ok(Math.abs(s.dur * 30 - Math.round(s.dur * 30)) < 1e-6, `${s.id} is a whole number of sim steps`);
    at += s.dur;
  }
  assert.ok(at >= 50 && at <= 60, `total ${at} s`);
  assert.equal(SIZE, 1080);
  assert.equal(FPS, 60);
});

test('every cut, between scenes and inside them, lands on a beat of the music', () => {
  const beats = beatTimes(120);
  const near = t => Math.min(...beats.map(b => Math.abs(b - t)));
  const scenes = timeline(parseFlags([]));
  for (const s of scenes.slice(1)) assert.ok(near(s.start) <= 1 / 60 + 1e-9, `${s.id} at ${s.start}`);
  for (const s of scenes) for (const c of s.cuts) assert.ok(near(s.start + c) <= 1 / 30, `${s.id} +${c}`);
});

test('the beat grid is the one the lounge music plays', () => {
  const ac = { currentTime: 0, state: 'running' };
  const music = new MusicController(() => ac);
  // Only the clock arithmetic: a session as _startSession makes it, walked bar by bar.
  const s = { style: 'lounge', song: 0, bar: 0, beatDur: 60 / SONGS.lounge[0].bpm, nextBar: 0.06, beats: 0, marks: [] };
  const expected = [];
  for (let bar = 0; bar < 20; bar++) {
    for (let b = 0; b < 4; b++) expected.push(s.nextBar + b * s.beatDur);
    music._nextBar(s);
  }
  beatTimes(80).forEach((t, i) => assert.ok(Math.abs(t - expected[i]) < 1e-9, `beat ${i}`));
});

test('the captions are the storyboard lines, in Portuguese, each inside its scene', () => {
  const scenes = timeline(parseFlags([]));
  const byId = Object.fromEntries(scenes.map(s => [s.id, s]));
  assert.equal(byId.building.title, 'maître · o lounge dos seus agentes');
  assert.equal(byId.smoke.captions[0].text, DEFAULT_SMOKE_LINE);
  assert.equal(byId.pass.captions[0].text, 'verificado por um agente que não escreveu o código');
  assert.equal(byId.hold.captions[0].text, 'o que muda as regras espera você');
  assert.equal(byId.closing.url, 'github.com/danielrdg/maitre');
  for (const s of scenes) {
    for (const c of s.captions) {
      assert.ok(c.from >= 0 && c.to <= s.dur + 1e-9 && c.to > c.from, `${s.id}: ${c.text}`);
    }
  }
});

test('--smoke-line replaces the terrace caption', () => {
  assert.equal(DEFAULT_SMOKE_LINE, 'Sim, eles fumam. São só pixels: nenhum pulmão foi ferido.');
  const line = 'Fumante passivo aqui só o rate limit.';
  assert.equal(timeline(parseFlags(['--smoke-line', line])).find(s => s.id === 'smoke').captions[0].text, line);
});

test('without number flags there is no numbers card, and no digit anywhere in the text', () => {
  const flags = parseFlags([]);
  assert.equal(numbersCard(flags), null);
  assert.equal(timeline(flags).at(-1).card, null);
  assert.doesNotMatch(allTexts(flags).join(), /\d/);
});

test('the numbers card shows only the numbers given', () => {
  assert.deepEqual(numbersCard(parseFlags(['--merged', '39', '--days', '1'])), ['39 PRs verificados e mesclados pelo pass', 'em 1 dia']);
  assert.deepEqual(numbersCard(parseFlags(['--merged=1'])), ['1 PR verificado e mesclado pelo pass']);
  assert.deepEqual(numbersCard(parseFlags(['--merged', '2', '--days', '3'])), ['2 PRs verificados e mesclados pelo pass', 'em 3 dias']);
  assert.deepEqual(numbersCard(parseFlags(['--merged', '50', '--issues-fixed', '7'])),
    ['50 PRs verificados e mesclados pelo pass', '7 corrigidos após o verificador apontar problemas']);
  assert.deepEqual(numbersCard(parseFlags(['--merged', '3', '--issues-fixed', '1', '--days', '2'])),
    ['3 PRs verificados e mesclados pelo pass', '1 corrigido após o verificador apontar problemas', 'em 2 dias']);
});

test('--qa is a switch, off by default', () => {
  assert.equal(parseFlags([]).qa, false);
  assert.equal(parseFlags(['--qa']).qa, true);
});

test('bad flags are refused', () => {
  for (const argv of [['--merged', '0'], ['--merged', '1.5'], ['--merged', 'muitos'], ['--merged'], ['--days', '2'],
    ['--issues-fixed', '2'], ['--merged', '2', '--issues-fixed', 'x'], ['--smoke-line', '  '], ['--merge', '3'], ['39']]) {
    assert.throws(() => parseFlags(argv), undefined, argv.join(' '));
  }
  assert.equal(parseFlags(['--out', 'x.mp4']).out, 'x.mp4');
});

test('every caption fits inside the safe margin at a size readable on a phone', () => {
  const lines = [...allTexts(parseFlags([])).filter(t => !t.startsWith('maître')),
    'Pausa pro cigarro: o único hábito que a esteira não reprova.', 'Fumante passivo aqui só o rate limit.'];
  for (const text of lines) {
    const { size, lines: out } = layoutCaption(text, measure);
    assert.ok(size >= 36, `${size} px`);
    assert.ok(out.length <= 4);
    assert.equal(out.join(' '), text);
    for (const l of out) assert.ok(measure(l, size) <= SIZE - 2 * SAFE - 52, l);
  }
});

test('a short caption keeps the largest size on one line; one that cannot fit is refused', () => {
  assert.deepEqual(layoutCaption('oi', measure), { size: 52, lines: ['oi'] });
  assert.throws(() => layoutCaption('x'.repeat(80), measure), /does not fit/);
  assert.throws(() => layoutCaption('palavra '.repeat(60), measure), /does not fit/);
});

test('the safe margin is 6% of the frame on every side', () => {
  assert.equal(SAFE, 65);
  assert.ok(insideSafe({ x: 65, y: 65, w: 950, h: 950 }));
  for (const r of [{ x: 64, y: 100, w: 10, h: 10 }, { x: 100, y: 64, w: 10, h: 10 }, { x: 1000, y: 100, w: 16, h: 10 }, { x: 100, y: 1000, w: 10, h: 16 }]) {
    assert.ok(!insideSafe(r), JSON.stringify(r));
  }
});

const tag = (text, x, y, extra = {}) => ({ kind: 'tag', text, full: text, x, y, w: 100, h: 30, ...extra });

test('a clean frame has no problems', () => {
  assert.deepEqual(frameProblems([tag('pix', 100, 100), tag('login', 300, 100), { kind: 'text', text: 'oi', x: 100, y: 800, w: 300, h: 50 }]), []);
});

test('tags that overlap, are cut, leave the frame or sit under an overlay are problems', () => {
  const bad = (boxes, re) => assert.match(frameProblems(boxes).join('\n'), re);
  bad([tag('pix', 100, 100), tag('login', 150, 110)], /overlap/);
  bad([tag('nota..al', 100, 100, { full: 'nota-fiscal' })], /cut/);
  bad([tag('pix', 1030, 100)], /off the frame/);
  bad([tag('pix', 100, 100), { kind: 'overlay', text: 'painel', x: 150, y: 80, w: 400, h: 400 }], /covered/);
  bad([{ kind: 'text', text: 'oi', x: 10, y: 500, w: 100, h: 40 }], /safe margin/);
  bad([{ kind: 'overlay', text: 'painel', x: 600, y: 300, w: 460, h: 400 }], /safe margin/);
  bad([{ kind: 'text', text: 'rodada undefined de ?', x: 100, y: 500, w: 100, h: 40 }], /unfilled/);
  const panel = { kind: 'overlay', text: 'painel', x: 400, y: 300, w: 500, h: 400 };
  bad([panel, { kind: 'overlay', text: 'legenda', x: 100, y: 100, w: 800, h: 250 }], /"painel" and "legenda" overlap/);
  bad([panel, { kind: 'popup', text: 'ISSUES', x: 200, y: 400, w: 220, h: 60 }], /"ISSUES" is covered/);
  bad([tag('pix', 100, 100), { kind: 'popup', text: 'PASS', x: 150, y: 100, w: 220, h: 60 }], /"pix" is covered by "PASS"/);
});

test('ffmpeg output is read for the peak, the silences and the black and frozen stretches', () => {
  assert.equal(parseVolume('[Parsed_volumedetect_0] mean_volume: -18.0 dB\n[Parsed_volumedetect_0] max_volume: -2.3 dB\n'), -2.3);
  assert.deepEqual(parseDetect('silence_start: 3.5\nsilence_end: 4.25 | silence_duration: 0.75\n', 'silence'), [{ start: 3.5, end: 4.25 }]);
  assert.deepEqual(parseDetect('black_start:0 black_end:0.2 black_duration:0.2\n', 'black'), [{ start: 0, end: 0.2 }]);
  assert.deepEqual(parseDetect('lavfi.freezedetect.freeze_start: 9\n', 'freeze'), [{ start: 9, end: null }]);
});

test('a frame much brighter or darker than both its neighbours is a flash; a cut is not', () => {
  assert.deepEqual(findFlashes([40, 40, 120, 40, 40]), [2]);
  assert.deepEqual(findFlashes([90, 90, 20, 90]), [2]);
  assert.deepEqual(findFlashes([40, 40, 120, 120, 120]), []);
});

test('the media checks name what failed', () => {
  const ok = { duration: 55, peak: -2, silences: [], blacks: [], freezes: [], luma: [50, 50, 50], rms: [-22, -22, -22] };
  assert.deepEqual(mediaProblems(ok), []);
  const text = mediaProblems({ duration: 46, peak: -0.4, silences: [{ start: 3, end: 4 }], blacks: [{ start: 0, end: 1 }],
    freezes: [{ start: 9, end: null }], luma: [40, 120, 40], rms: [-22, -22, -10, -22, -22] }).join('\n');
  for (const re of [/duration/, /peak/, /jumps/, /silence/, /black/, /frozen/, /flash/]) assert.match(text, re);
  assert.match(mediaProblems({ ...ok, peak: NaN }).join(), /peak/);
});

test('text fades in and out', () => {
  assert.equal(fadeAt(0, 5), 0);
  assert.equal(fadeAt(2.5, 5), 1);
  assert.equal(fadeAt(5, 5), 0);
  assert.ok(fadeAt(0.2, 5) > 0 && fadeAt(0.2, 5) < 1);
});

test('a second more than 6 dB away from the one before is a jump, the fades at the ends aside', () => {
  assert.deepEqual(rmsJumps([-60, -22, -21, -24, -20, -50, -70]), []);
  assert.deepEqual(rmsJumps([-22, -22, -22, -9, -22, -22, -22]).map(j => j.at), [3, 4]);
  assert.equal(rmsJumps([-22, -22, -22, -Infinity, -22, -22, -22]).length, 2);
});

test('every figure drawn is checked against the edges, with a tag or without one', () => {
  const smoker = { id: 'pausa' }, waiter = { kind: 'waiter' }, pix = { label: 'pix' };
  const hit = (kind, ref, x) => ({ kind, ref, x, y: 10, w: 18, h: 34 });
  const boxes = figureBoxes([hit('agent', smoker, 100), hit('npc', waiter, 215), hit('agent', pix, 20), { kind: 'level', x: 0, y: 0, w: 9, h: 9 }],
    { s: 5, ox: -10, oy: 0 }, new Map([[pix, { x: 40, y: 0, w: 60, h: 30 }]]));
  assert.deepEqual(boxes.map(b => b.text), ['pausa', 'waiter', 'pix']);
  assert.deepEqual(boxes[1], { kind: 'figure', text: 'waiter', x: 1065, y: 50, w: 90, h: 170 });
  assert.deepEqual(boxes[2], { kind: 'figure', text: 'pix', x: 40, y: 0, w: 140, h: 220 });
  assert.match(frameProblems(boxes).join(), /figure "waiter" is cut by the frame edge/);
});

test('a figure is wholly inside the frame or wholly out of it', () => {
  const figure = x => ({ kind: 'figure', text: 'pix', x, y: 500, w: 100, h: 200 });
  for (const x of [0, 500, 980, -100, 1080]) assert.deepEqual(frameProblems([figure(x)]), [], `${x}`);
  for (const x of [-1, 981, 1079]) assert.match(frameProblems([figure(x)]).join(), /cut by the frame edge/, `${x}`);
});

test('every digit of the card has a shape of its own, apart from the letters it could pass for', () => {
  assert.equal(DIGITS.length, 10);
  for (const g of DIGITS) assert.match(g.join('/'), /^[#.]{5}(\/[#.]{5}){6}$/);
  const differ = (a, b) => [...a.join('')].filter((c, i) => c !== b.join('')[i]).length;
  DIGITS.forEach((a, i) => DIGITS.slice(i + 1).forEach((b, j) => assert.ok(differ(a, b) >= 4, `${i} and ${i + 1 + j}`)));
  const O = ['.###.', '#...#', '#...#', '#...#', '#...#', '#...#', '.###.'];
  const S = ['.####', '#....', '#....', '.###.', '....#', '....#', '####.'];
  assert.ok(differ(DIGITS[0], O) >= 3, 'a zero is not an O');
  assert.ok(differ(DIGITS[5], S) >= 7, 'a five is not an S');
});

test('a text lies wholly on an overlay or clear of it', () => {
  const card = { kind: 'overlay', text: 'números', x: 100, y: 300, w: 800, h: 500 };
  const url = y => ({ kind: 'text', text: 'url', x: 200, y, w: 400, h: 80 });
  for (const y of [400, 820]) assert.deepEqual(frameProblems([card, url(y)]), [], `${y}`);
  assert.match(frameProblems([card, url(760)]).join(), /"url" crosses the edge of "números"/);
});

test('--lang is pt-BR by default, takes en, and refuses anything else', () => {
  assert.equal(parseFlags([]).lang, 'pt-BR');
  assert.equal(parseFlags(['--lang', 'pt-BR']).smokeLine, DEFAULT_SMOKE_LINE);
  const en = parseFlags(['--lang', 'en']);
  assert.equal(en.lang, 'en');
  assert.equal(en.smokeLine, 'Yes, they smoke. Just pixels: no lungs were harmed.');
  assert.equal(parseFlags(['--lang=en', '--smoke-line', 'Smoke break.']).smokeLine, 'Smoke break.');
  for (const argv of [['--lang', 'fr'], ['--lang', 'EN'], ['--lang', 'toString'], ['--lang']]) {
    assert.throws(() => parseFlags(argv), /--lang/, argv.join(' '));
  }
});

test('the English storyboard and numbers card, with only the numbers given', () => {
  const flags = parseFlags(['--lang', 'en', '--merged', '50', '--issues-fixed', '7', '--days', '3']);
  assert.deepEqual(numbersCard(flags), ['50 PRs verified and merged by the pass', '7 fixed after the verifier flagged issues', 'in 3 days']);
  assert.deepEqual(numbersCard(parseFlags(['--lang', 'en', '--merged', '1', '--days', '1'])), ['1 PR verified and merged by the pass', 'in 1 day']);
  const scenes = timeline(flags);
  assert.equal(scenes[0].title, 'maître · your agents\' lounge');
  assert.equal(scenes.find(s => s.id === 'hold').captions[0].text, 'anything that changes the rules waits for you');
  const pt = timeline(parseFlags([]));
  const shape = list => list.map(s => [s.id, s.start, s.dur, s.cuts, s.captions.map(c => [c.from, c.to])]);
  assert.deepEqual(shape(scenes), shape(pt), 'same scenes, cuts and caption times');
  assert.doesNotMatch(allTexts(parseFlags(['--lang', 'en'])).join(), /\d/);
});

test('every English caption fits the frame', () => {
  for (const text of allTexts(parseFlags(['--lang', 'en'])).filter(t => !t.startsWith('maître'))) {
    assert.ok(layoutCaption(text, measure).size >= 36, text);
  }
});

test('no English text is Portuguese, and the detector sees the Portuguese one', () => {
  const strings = v => (typeof v === 'string' ? [v] : v && typeof v === 'object' ? Object.values(v).flatMap(strings) : []);
  const texts = lang => {
    const flags = parseFlags(['--lang', lang, '--merged', '2', '--issues-fixed', '1', '--days', '2']);
    const panels = Object.values(overlaySpecs(lang)).flatMap(s => [s.agent.label, s.agent.info.task, s.agent.info.where, ...(s.agent.info.steps ?? []), s.model?.pass]);
    return [...strings(COPY[lang]), ...allTexts(flags), ...numbersCard(flags), ...panels.filter(Boolean)];
  };
  assert.deepEqual(portugueseLeft(texts('en')), []);
  assert.ok(portugueseLeft(texts('pt-BR')).length > 20);
  assert.deepEqual(portugueseLeft(['maître', 'no lungs were harmed', 'MERGE!']), []);
  assert.deepEqual(portugueseLeft(Object.values(STRINGS.en)), [], 'nor is anything in the lounge\'s English');
  for (const text of ['terraço', 'nota-fiscal', 'cadastro', '↳ leitor · login', '4 · loja', 'sala aberta']) {
    assert.deepEqual(portugueseLeft([text]), [text]);
  }
});

test('a name tag outside the safe margin is a problem, though still on the frame', () => {
  assert.match(frameProblems([tag('↳ search · login', SIZE - 100, 500)]).join(), /tag "↳ search · login" leaves the safe margin/);
});

test('card and overlay text too small for a phone is a problem', () => {
  const card = texts => [{ kind: 'overlay', text: 'painel', x: 100, y: 300, w: 800, h: 500, texts }];
  const line = (text, role, cap) => ({ text, role, cap });
  assert.deepEqual(frameProblems(card([line('api', 'body', MIN_CAP.body), line('WHERE', 'label', MIN_CAP.label)])), []);
  assert.match(frameProblems(card([line('api', 'body', 15)])).join(), /"api" is too small: capitals of 15\.0 px, wanted 28/);
  assert.match(frameProblems(card([line('WHERE', 'label', 16)])).join(), /"WHERE" is too small/);
  const caption = cap => ({ kind: 'text', text: 'oi', x: 100, y: 500, w: 100, h: 40, cap });
  assert.deepEqual(frameProblems([caption(MIN_CAP.overlay)]), []);
  assert.match(frameProblems([caption(12)]).join(), /"oi" is too small/);
});

test('once the room has fixed it, the card says round 2 is next, in both languages', () => {
  for (const [lang, re] of [['en', /round 2 of 3/], ['pt-BR', /rodada 2 de 3/]]) {
    const { fixing, passed } = overlaySpecs(lang);
    assert.match(fixing.model.pass, re);
    assert.ok(fixing.model.pass.endsWith(passed.agent.info.pass.sha), 'the commit round 2 verifies');
  }
});

test('the held banner says the PR changes the code that judges PRs', () => {
  assert.equal(COPY.en.stage.held.join(' '), 'PR held: it changes the code that judges PRs');
  assert.equal(COPY['pt-BR'].stage.held.join(' '), 'PR retido: ele muda o código que julga os PRs');
});
