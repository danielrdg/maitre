// Renders the promotional video from the lounge's own code: a 1080x1080, 60 fps MP4 with the lounge's
// music and sound effects, rendered offline. Made-up rooms only; every random source is seeded.
// Needs Chrome or Chromium (CHROME_PATH overrides the lookup) and ffmpeg. Run `npm run promo`.
//   --lang en|pt-BR         the language of every text, default pt-BR
//   --merged N [--issues-fixed N] [--days N]   add a numbers card to the closing; without --merged there is none
//   --smoke-line "text"     the terrace caption
//   --out file.mp4          default dist/promo/maitre-promo.mp4
//   --qa                    check the result, and write qa-sheet.png and qa-report.md next to the video
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { once } from 'node:events';
import { spawn, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { ROOT, LOUNGE, CaptureError, findChrome, checkFfmpeg, loadServer, loadPuppeteer, fontsReady } from './capture-common.mjs';
import { SONGS, advance } from '../lounge/js/music.js';

export const SIZE = 1080;
export const FPS = 60;
export const DEFAULT_SMOKE_LINE = 'Sim, eles fumam. São só pixels: nenhum pulmão foi ferido.';
// Every text the video writes, by language. Room names are also the sim's agent ids.
export const COPY = {
  'pt-BR': {
    smoke: DEFAULT_SMOKE_LINE,
    title: 'maître · o lounge dos seus agentes',
    reception: 'peça em português: a recepção abre a sala',
    boss: 'com subagentes, a sala senta na poltrona e orquestra',
    pass: ['verificado por um agente que não escreveu o código', 'achou um problema: o PR volta para a sala', 'a sala corrige',
      'nova rodada de verificação', 'passou: agora é merge'],
    hold: 'o que muda as regras espera você',
    merged: n => (n === 1 ? '1 PR verificado e mesclado pelo pass' : `${n} PRs verificados e mesclados pelo pass`),
    issuesFixed: n => `${n} ${n === 1 ? 'corrigido' : 'corrigidos'} após o verificador apontar problemas`,
    days: n => (n === 1 ? 'em 1 dia' : `em ${n} dias`),
    stage: {
      shop: 'loja', invoice: 'nota-fiscal', billing: 'pix', signup: 'cadastro', helpers: ['leitor', 'revisor', 'busca'],
      request: 'arruma o arredondamento da nota fiscal', you: 'você, na recepção', opened: 'sala aberta · api',
      reply: ['vai para o andar api,', 'numa sala nova: nota-fiscal'], held: ['PR retido: ele muda o código', 'que julga os PRs'],
    },
    panel: {
      task: 'Calcular o frete no checkout',
      issues: ['Abriu o PR do frete', 'Verificador testou com cupom', 'Frete zerado quando há cupom'],
      fixing: ['Verificador testou com cupom', 'Frete zerado quando há cupom', 'Corrigiu o frete com cupom'],
      passed: ['Corrigiu o frete com cupom', 'Teste novo passou', 'Segunda rodada aprovada'],
      fixed: 'Corrigido, vem a rodada 2 de 3',
      waiting: 'aguardando merge',
    },
  },
  en: {
    smoke: 'Yes, they smoke. Just pixels: no lungs were harmed.',
    title: "maître · your agents' lounge",
    reception: 'ask: the reception opens a room',
    boss: 'with subagents, the room leads from the armchair',
    pass: ['verified by an agent that did not write the code', 'it found a problem: the PR goes back to the room', 'the room fixes it',
      'a new round of verification', 'it passed: now it merges'],
    hold: 'anything that changes the rules waits for you',
    merged: n => (n === 1 ? '1 PR verified and merged by the pass' : `${n} PRs verified and merged by the pass`),
    issuesFixed: n => `${n} fixed after the verifier flagged issues`,
    days: n => (n === 1 ? 'in 1 day' : `in ${n} days`),
    stage: {
      shop: 'shop', invoice: 'invoice', billing: 'billing', signup: 'signup', helpers: ['reader', 'reviewer', 'search'],
      // Typed at 19 characters a second, and sent 2.3 s after the first one.
      request: 'fix the rounding on the invoice', you: 'you, at the reception', opened: 'room opened · api',
      reply: ['off to the api floor,', 'in a new room: invoice'], held: ['PR held: it changes the code', 'that judges PRs'],
    },
    panel: {
      task: 'Add shipping cost to checkout',
      issues: ['Opened the shipping PR', 'Verifier tried a coupon', 'Shipping is zero with a coupon'],
      fixing: ['Verifier tried a coupon', 'Shipping is zero with a coupon', 'Fixed shipping with a coupon'],
      passed: ['Fixed shipping with a coupon', 'The new test passed', 'Second round approved'],
      fixed: 'Fixed, round 2 of 3 is next',
      waiting: 'waiting to merge',
    },
  },
};

// Portuguese left in an English render: its accents ('maître' has none of these), or a word of the pt-BR copy
// or of the lounge's pt-BR dictionary that has none.
const PORTUGUESE = /[áàâãéêíóôõúç]|(?<!\p{L})(sala|salas|andar|recepção|loja|nota|cadastro|leitor|revisor|busca|pausa|pedido|resposta|agentes|rodada|aberta|retido|frete|cupom|teste|passou|corrigiu|corrigidos?|abriu|verificador|verificando|aguardando|precisa|campainha|sobrado|cobertura|terraço|fila|em|dias?|pelo|para|que|uma?|dos|seus)(?!\p{L})/iu;
export const portugueseLeft = texts => [...new Set(texts)].filter(t => PORTUGUESE.test(t));

// 6% of the frame: no caption, panel or banner comes closer to an edge.
export const SAFE = Math.ceil(SIZE * 0.06);
const DURATION = [50, 60];
// The least height of a capital letter, in frame pixels, that still reads on a phone. `overlay` is every text
// drawn on the canvas: captions, popups, the closing.
export const MIN_CAP = { body: 28, label: 22, overlay: 20 };

export function parseFlags(argv) {
  const { values } = parseArgs({ args: argv, options: {
    merged: { type: 'string' }, 'issues-fixed': { type: 'string' }, days: { type: 'string' }, 'smoke-line': { type: 'string' },
    out: { type: 'string' }, qa: { type: 'boolean' }, lang: { type: 'string', default: 'pt-BR' },
  } });
  const count = name => {
    const v = values[name];
    if (v === undefined) return null;
    if (!/^[1-9]\d{0,5}$/.test(v)) throw new Error(`--${name} takes a whole number above zero, got "${v}"`);
    return Number(v);
  };
  const merged = count('merged'), issuesFixed = count('issues-fixed'), days = count('days');
  if (days !== null && merged === null) throw new Error('--days needs --merged');
  if (issuesFixed !== null && merged === null) throw new Error('--issues-fixed needs --merged');
  const { lang } = values;
  if (!Object.hasOwn(COPY, lang)) throw new Error(`--lang takes ${Object.keys(COPY).sort().join(' or ')}, got "${lang}"`);
  const smokeLine = values['smoke-line'] ?? COPY[lang].smoke;
  if (!smokeLine.trim()) throw new Error('--smoke-line is empty');
  return { lang, merged, issuesFixed, days, smokeLine, qa: values.qa === true, out: values.out ?? join(ROOT, 'dist', 'promo', 'maitre-promo.mp4') };
}

// The closing's card, from the flags alone: null without them.
export function numbersCard({ lang, merged, issuesFixed, days }) {
  if (merged === null) return null;
  const copy = COPY[lang];
  const lines = [copy.merged(merged)];
  if (issuesFixed !== null) lines.push(copy.issuesFixed(issuesFixed));
  if (days !== null) lines.push(copy.days(days));
  return lines;
}

// The card's own digits, 0 to 9: in the lounge's pixel fonts a 0 is an O and a 5 is close to an S.
export const DIGITS = [
  '.###. #...# #..## #.#.# ##..# #...# .###.',
  '..#.. .##.. ..#.. ..#.. ..#.. ..#.. .###.',
  '.###. #...# ....# ...#. ..#.. .#... #####',
  '####. ....# ....# .###. ....# ....# ####.',
  '...#. ..##. .#.#. #..#. ##### ...#. ...#.',
  '##### #.... ####. ....# ....# #...# .###.',
  '..##. .#... #.... ####. #...# #...# .###.',
  '##### ....# ...#. ..#.. .#... .#... .#...',
  '.###. #...# #...# .###. #...# #...# .###.',
  '.###. #...# #...# .#### ....# ...#. .##..',
].map(rows => rows.split(' '));

// When each of the first `n` beats of the lounge music sounds. 0.06 is the music's own lead-in (LEAD_IN).
export function beatTimes(n) {
  const beats = [];
  for (let at = 0.06, pos = { song: 0, bar: 0 }; beats.length < n; pos = advance('lounge', pos)) {
    const beat = 60 / SONGS.lounge[pos.song].bpm;
    for (let b = 0; b < 4; b++) beats.push(at + b * beat);
    at += 4 * beat;
  }
  return beats.slice(0, n);
}

// The storyboard, counted in beats so that every cut lands on one. Each scene is [id, beats, cuts, captions];
// cuts and captions ([text, from, to]) count from the scene's first beat. The result is in seconds.
export function timeline(flags) {
  const copy = COPY[flags.lang];
  const [verified, found, fixes, again, passed] = copy.pass;
  const board = [
    ['building', 6, [], [], { title: copy.title }],
    ['reception', 12, [7], [[copy.reception, 0, 12]]],
    ['boss', 9, [4], [[copy.boss, 0, 9]]],
    ['smoke', 7, [], [[flags.smokeLine, 0, 7]]],
    ['pass', 24, [5, 10, 13, 16, 19], [[verified, 0, 5], [found, 5, 10], [fixes, 10, 13], [again, 13, 16], [passed, 16, 19]]],
    ['hold', 7, [4], [[copy.hold, 0, 7]]],
    ['closing', 8, [], [], { url: 'github.com/danielrdg/maitre', card: numbersCard(flags) }],
  ];
  const beats = beatTimes(board.reduce((n, [, len]) => n + len, 1));
  // Whole 30 Hz sim steps.
  const at = k => (k ? Math.round(beats[k] * 30) / 30 : 0);
  let first = 0;
  return board.map(([id, len, cuts, captions, text]) => {
    const base = first, start = at(base), rel = k => at(base + k) - start;
    first += len;
    return { id, start, dur: rel(len), cuts: cuts.map(rel), captions: captions.map(([t, a, b]) => ({ text: t, from: rel(a), to: rel(b) })), ...text };
  });
}

// The largest size at which `text`, wrapped by words, fits the caption box. Also runs in the page, so it takes
// everything it needs as arguments.
export function layoutCaption(text, measure, { maxWidth = 898, maxSize = 52, minSize = 36, maxLines = 4 } = {}) {
  for (let size = maxSize; size >= minSize; size -= 2) {
    const lines = [];
    for (const word of text.trim().split(/\s+/)) {
      const joined = lines.length ? `${lines.at(-1)} ${word}` : word;
      if (lines.length && measure(joined, size) <= maxWidth) lines[lines.length - 1] = joined;
      else lines.push(word);
    }
    if (lines.length <= maxLines && lines.every(l => measure(l, size) <= maxWidth)) return { size, lines };
  }
  throw new Error(`"${text}" does not fit the frame: shorten it`);
}

// The opacity of a text `t` seconds into its `dur` seconds on screen.
export const fadeAt = (t, dur, fade = 0.4) => Math.max(0, Math.min(1, t / fade, (dur - t) / fade));

// ---------- checks ----------

export const insideSafe = r => r.x >= SAFE && r.y >= SAFE && r.x + r.w <= SIZE - SAFE && r.y + r.h <= SIZE - SAFE;
const hits = (a, b) => a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h;

// A box for every person the scene drew, from its hitboxes: the sprite, joined with its tag when it has one.
// Also runs in the page.
export function figureBoxes(hitboxes, cam, tags) {
  return hitboxes.filter(h => h.kind === 'agent' || h.kind === 'npc').map(h => {
    const x = cam.ox + h.x * cam.s, y = cam.oy + h.y * cam.s;
    const all = [{ x, y, w: h.w * cam.s, h: h.h * cam.s }, ...(tags.has(h.ref) ? [tags.get(h.ref)] : [])];
    const left = Math.min(...all.map(r => r.x)), top = Math.min(...all.map(r => r.y));
    return { kind: 'figure', text: h.ref.label ?? h.ref.id ?? h.ref.kind, x: left, y: top,
      w: Math.max(...all.map(r => r.x + r.w)) - left, h: Math.max(...all.map(r => r.y + r.h)) - top };
  });
}

const sized = b => b.texts ?? (b.cap === undefined ? [] : [b]);

// What is wrong with one frame, from the boxes it drew: 'figure' (a person, with its tag if any), 'tag' (a name;
// `full` is how it reads whole), 'text',
// 'popup', 'overlay' (a caption box, a panel, a banner) and 'missing' (a tag the shot is about and did not draw).
export function frameProblems(boxes) {
  const problems = [];
  const tags = boxes.filter(b => b.kind === 'tag'), overlays = boxes.filter(b => b.kind === 'overlay');
  const popups = boxes.filter(b => b.kind === 'popup');
  for (const b of boxes) {
    if (b.kind === 'missing') { problems.push(`"${b.text}" has no tag on screen`); continue; }
    if (/undefined|NaN|\{\w*\}/.test(b.text)) problems.push(`"${b.text}" has an unfilled value`);
    if (b.kind === 'figure') {
      // Wholly in or wholly out.
      const inside = b.x >= 0 && b.y >= 0 && b.x + b.w <= SIZE && b.y + b.h <= SIZE;
      if (!inside && hits(b, { x: 0, y: 0, w: SIZE, h: SIZE })) problems.push(`figure "${b.text}" is cut by the frame edge`);
      continue;
    }
    if (!insideSafe(b)) problems.push(`${b.kind === 'tag' ? 'tag ' : ''}"${b.text}" leaves the safe margin`);
    // `texts` are the lines inside a photographed card or banner; a canvas text carries its own `cap`.
    for (const t of sized(b)) {
      const min = MIN_CAP[t.role ?? 'overlay'];
      // Half a pixel: a font's capital height is rarely whole.
      if (!(t.cap >= min - 0.5)) problems.push(`"${t.text}" is too small: capitals of ${t.cap.toFixed(1)} px, wanted ${min}`);
    }
  }
  tags.forEach((a, i) => {
    if (a.text !== a.full) problems.push(`tag "${a.full}" is cut to "${a.text}"`);
    if (a.x < 0 || a.y < 0 || a.x + a.w > SIZE || a.y + a.h > SIZE) problems.push(`tag "${a.text}" runs off the frame`);
    for (const b of tags.slice(i + 1)) if (hits(a, b)) problems.push(`tags "${a.text}" and "${b.text}" overlap`);
    for (const o of [...overlays, ...popups]) if (hits(a, o)) problems.push(`tag "${a.text}" is covered by "${o.text}"`);
  });
  for (const t of boxes.filter(b => b.kind === 'text')) for (const o of overlays) {
    const on = t.x >= o.x && t.y >= o.y && t.x + t.w <= o.x + o.w && t.y + t.h <= o.y + o.h;
    if (!on && hits(t, o)) problems.push(`"${t.text}" crosses the edge of "${o.text}"`);
  }
  for (const p of popups) for (const o of overlays) if (hits(p, o)) problems.push(`"${p.text}" is covered by "${o.text}"`);
  overlays.forEach((a, i) => {
    for (const b of overlays.slice(i + 1)) if (hits(a, b)) problems.push(`"${a.text}" and "${b.text}" overlap`);
  });
  return problems;
}

export const parseVolume = out => Number(/max_volume: (-?[\d.]+) dB/.exec(out)?.[1] ?? NaN);

// The stretches silencedetect, blackdetect or freezedetect reported; `end` is null for one that never ended.
export function parseDetect(out, kind) {
  const all = word => [...out.matchAll(new RegExp(`${kind}_${word}:\\s*(-?[\\d.]+)`, 'g'))].map(m => Number(m[1]));
  const ends = all('end');
  return all('start').map((start, i) => ({ start, end: ends[i] ?? null }));
}

// Frames where the mean brightness jumps and comes straight back, within four frames.
export function findFlashes(luma, jump = 25) {
  const found = [];
  for (let i = 1; i < luma.length; i++) {
    const base = luma[i - 1], dir = Math.sign(luma[i] - base);
    for (let n = 0; n <= 4 && i + n < luma.length; n++) {
      const off = luma[i + n] - base;
      if (n && Math.abs(off) <= jump / 2) { found.push(i); i += n; break; }
      if (Math.abs(off) <= jump || Math.sign(off) !== dir) break;
    }
  }
  return found;
}

// The seconds whose RMS level is more than `max` dB away from the second before. The fade in and the fade out
// at the ends are meant, so the first second and the last two are left out.
export function rmsJumps(levels, max = 6) {
  const found = [];
  for (let i = 2; i < levels.length - 2; i++) {
    const jump = Math.abs(levels[i] - levels[i - 1]);
    if (!(jump <= max)) found.push({ at: i, jump });
  }
  return found;
}

export function mediaProblems({ duration, peak, silences, blacks, freezes, luma, rms }) {
  const span = s => `${s.start.toFixed(2)} s to ${s.end === null ? 'the end' : `${s.end.toFixed(2)} s`}`;
  return [
    ...(duration >= DURATION[0] && duration <= DURATION[1] ? [] : [`duration is ${duration} s, wanted ${DURATION.join(' to ')} s`]),
    ...(peak < -1 ? [] : [`audio peak is ${peak} dBFS, wanted under -1`]),
    ...rmsJumps(rms).map(j => `audio level jumps ${j.jump.toFixed(1)} dB at ${j.at} s`),
    ...silences.map(s => `silence from ${span(s)}`),
    ...blacks.map(s => `black frames from ${span(s)}`),
    ...freezes.map(s => `frozen picture from ${span(s)}`),
    ...findFlashes(luma).map(i => `flash at frame ${i}`),
  ];
}

// ---------- in the page ----------

// The lounge's own HTML, drawn once and photographed: a room's panel or the "needs you" banner. `px` is the
// stylesheet's --px. Returns whether the panel showed everything without scrolling.
async function buildOverlay({ spec, px, lang }) {
  const imp = p => import(new URL(p, location.href).href);
  const [panelJs, hud, scene] = await Promise.all(['js/panel.js', 'js/hud.js', 'js/scene.js'].map(imp));
  const stage = document.createElement('div');
  stage.className = 'stage';
  stage.style.cssText = `position:fixed;left:0;top:0;width:${1150 * px}px;background:transparent`;
  document.body.replaceChildren(stage);
  const style = document.createElement('style');
  style.textContent = spec.css;
  stage.append(style);
  let el;
  if (spec.chip) {
    el = document.createElement('button');
    el.id = 'chip';
    const bang = document.createElement('b'); bang.textContent = '!';
    el.append(bang, hud.chipText(hud.chipModel([spec.agent]), lang));
    el.style.cssText = 'display:block;left:0;top:0;transform:none;max-width:none';
  } else {
    el = document.createElement('div');
    el.className = 'panel';
    el.style.cssText = 'display:block;left:0;top:0;right:auto';
  }
  el.dataset.shot = '';
  stage.append(el);
  if (!spec.chip) {
    const portrait = scene.portrait(spec.agent, () => document.createElement('canvas'));
    panelJs.renderPanel(el, { ...panelJs.panelModel(spec.agent, lang, spec.now), ...spec.model }, () => {}, { lang, portrait });
  }
  await document.fonts.ready;
  // The height of a capital in every line shown, for the QA. The photograph is 1:1, so it is that in the frame too.
  const g = document.createElement('canvas').getContext('2d');
  const texts = [];
  const walk = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
  for (let node = walk.nextNode(); node; node = walk.nextNode()) {
    const at = node.parentElement;
    if (!node.textContent.trim() || !at.getClientRects().length) continue;
    const f = getComputedStyle(at);
    g.font = `${f.fontWeight} ${f.fontSize} ${f.fontFamily}`;
    texts.push({ text: node.textContent.trim(), role: at.closest('.lbl, .chip') ? 'label' : 'body', cap: g.measureText('H').actualBoundingBoxAscent, font: `${f.fontSize} ${f.fontFamily}` });
  }
  return { whole: el.scrollHeight <= el.clientHeight + 1, text: el.innerText, texts };
}

// Builds window.__promo: frame(i) draws video frame i and returns it as a PNG with the boxes it drew, audio()
// renders the sound the frames scheduled and returns a WAV. Frames must be asked for in order. Every module
// comes from the lounge.
async function installStage({ lang, copy, scenes, size, fps, safe, images, lines, glyphs, layoutSource, fadeSource, figureSource }) {
  const imp = p => import(new URL(p, location.href).href);
  // Every string any canvas draws, the lounge's own included, for the QA of the language.
  const said = new Set(), fillText = CanvasRenderingContext2D.prototype.fillText;
  CanvasRenderingContext2D.prototype.fillText = function (text, ...rest) { said.add(String(text)); return fillText.call(this, text, ...rest); };
  const { mulberry32 } = await imp('js/rng.js');
  // music.js fills its noise buffer from Math.random.
  Math.random = mulberry32(1234);
  const [sim, agentsJs, demo, places, facade, lobby, scene, statics, themes, building, labels, i18n, sfxJs, musicJs, slots, ambient, hud, panelJs, particles] = await Promise.all(
    ['sim', 'agents', 'demo', 'places', 'scene-facade', 'scene-lobby', 'scene', 'scene-static', 'themes', 'building', 'labels', 'i18n', 'sfx', 'music', 'slots', 'ambient', 'hud', 'panel', 'particles']
      .map(n => imp(`js/${n}.js`)));
  const layoutCaption = (0, eval)(`(${layoutSource})`), fadeAt = (0, eval)(`(${fadeSource})`);
  const figureBoxes = (0, eval)(`(${figureSource})`);
  const art = {};
  for (const [name, url] of Object.entries(images)) { art[name] = new Image(); art[name].src = url; await art[name].decode(); }
  // The page asks for the regular weights only: a caption measured before the bold one arrives wraps too late.
  await Promise.all(['700 16px Silkscreen', '700 16px "Pixelify Sans"', '400 16px Silkscreen'].map(f => document.fonts.load(f)));
  const { STEP } = sim;
  const { W, H } = statics;
  const total = scenes.reduce((s, x) => s + x.dur, 0);
  const frames = Math.round(total * fps), perStep = Math.round(fps * STEP);
  const tr = (key, vars) => i18n.t(key, lang, vars);

  // ---------- sound: one offline context behind a stand-in whose clock is the video's ----------
  // Chrome adds a node's inputs in an order that changes from run to run, and float sums depend on the order. So
  // connections are only noted here, and made before rendering as a tree where no node adds more than two.
  const inputs = new Map(), connect = AudioNode.prototype.connect;
  AudioNode.prototype.connect = function (to, ...rest) {
    if (!(to instanceof AudioNode)) return connect.call(this, to, ...rest);
    if (!inputs.has(to)) inputs.set(to, []);
    inputs.get(to).push(this);
    return to;
  };
  const rate = 48000;
  const off = new OfflineAudioContext(2, Math.ceil(total * rate), rate);
  const bus = off.createGain();
  bus.connect(off.destination);
  bus.gain.setValueAtTime(0, 0); bus.gain.linearRampToValueAtTime(1, 0.3);
  bus.gain.setValueAtTime(1, total - 1.5); bus.gain.linearRampToValueAtTime(0, total - 0.05);
  let now = 0;
  const audio = { state: 'running', sampleRate: rate, destination: bus, get currentTime() { return now; } };
  for (const m of ['createGain', 'createOscillator', 'createBiquadFilter', 'createBuffer', 'createBufferSource']) audio[m] = off[m].bind(off);
  // The effects go through a gain of their own, to sit under the music.
  const under = off.createGain();
  under.gain.value = 0.5;
  under.connect(bus);
  const fx = Object.create(audio, { destination: { value: under } });
  const sfx = sfxJs.createSfx({ makeCtx: () => fx, rng: mulberry32(7) });
  sfx.arm();
  const music = new musicJs.MusicController(() => audio, { rng: mulberry32(8), timers: { setInterval: () => 1, clearInterval() {}, setTimeout() {} } });
  music.pick('lounge');
  music.onGesture();

  // ---------- canvases ----------
  const makeCanvas = () => document.createElement('canvas');
  const sized = (w, h) => { const c = makeCanvas(); c.width = w; c.height = h; return c; };
  const stage = sized(W, H), sg = stage.getContext('2d');
  const out = sized(size, size), g = out.getContext('2d');
  // No ligatures: Pixelify's "fi" reads as an "A" ("nota fiscal" came out as "nota Ascal").
  g.textRendering = 'optimizeSpeed';
  const paint = fn => { const c = sized(W, H); fn(c.getContext('2d')); return c; };
  const floors = [[copy.shop, 'hall'], ['api', 'casino'], ['app', 'deco'], ['site', 'tiki']] // four floors fit the facade whole
    .map(([project, theme], i) => ({ project, theme, floor: i + 1, locked: false }));
  const themeFor = project => themes.themeOf(floors.find(f => f.project === project).theme);
  const bgs = new Map();
  const cached = (key, make) => { if (!bgs.has(key)) bgs.set(key, make()); return bgs.get(key); };
  const floorBg = th => cached(th.id, () => paint(c => statics.drawStatic(c, th, { landing: true })));
  const lobbyBg = () => cached('lobby', () => lobby.buildLobby(makeCanvas));
  const facadeBg = () => cached('facade', () => facade.buildFacade(makeCanvas, floors.length));
  const lift = building.createLift(building.facadeLayout(floors, 0).levels[0]);

  // ---------- text; every box drawn is noted, for the checks ----------
  const pixelify = s => `700 ${s}px "Pixelify Sans"`, silk = s => `700 ${s}px Silkscreen`;
  const plain = s => `400 ${s}px Silkscreen`; // the card's words; its numbers are drawn from `glyphs`
  const measureIn = font => (text, s) => { g.font = font(s); return g.measureText(text).width; };
  let boxes = [];
  const note = (kind, text, r, extra) => { if (g.globalAlpha > 0.05) boxes.push({ kind, text, ...r, ...extra }); };

  const capOf = font => { g.save(); g.font = font; g.textBaseline = 'alphabetic'; const h = g.measureText('H').actualBoundingBoxAscent; g.restore(); return h; };
  function textRect(text, x, y, font, align = 'center', stroke = 6) {
    g.font = font; g.textAlign = align; g.textBaseline = 'middle';
    const m = g.measureText(text), half = stroke / 2;
    return { x: x - m.actualBoundingBoxLeft - half, y: y - m.actualBoundingBoxAscent - half,
      w: m.actualBoundingBoxLeft + m.actualBoundingBoxRight + stroke, h: m.actualBoundingBoxAscent + m.actualBoundingBoxDescent + stroke };
  }
  function outlined(text, x, y, font, color, align = 'center', stroke = 6, kind = 'text', extra) {
    const r = textRect(text, x, y, font, align, stroke);
    g.lineJoin = 'round'; g.lineWidth = stroke; g.strokeStyle = '#140b08'; g.strokeText(text, x, y);
    g.fillStyle = color; g.fillText(text, x, y);
    if (kind) note(kind, text, r, { ...(kind === 'tag' ? {} : { cap: capOf(font) }), ...extra });
  }
  // A text of one line, shrunk to fit the safe width.
  function line(text, y, color, maxSize, stroke = 10) {
    const fit = layoutCaption(text, measureIn(pixelify), { maxWidth: size - 2 * safe - stroke, maxSize, maxLines: 1 });
    outlined(text, size / 2, y, pixelify(fit.size), color, 'center', stroke);
  }

  // A whole number in the card's digits, `u` frame pixels to a cell, centred on `cx` with its top at `y`.
  function number(text, cx, y, u, color) {
    const w = (text.length * 6 - 1) * u, x = Math.round(cx - w / 2);
    // The outline first, under every cell.
    for (const [fill, pad] of [['#140b08', 3], [color, 0]]) {
      g.fillStyle = fill;
      [...text].forEach((d, n) => glyphs[d].forEach((row, ry) => [...row].forEach((c, rx) => {
        if (c === '#') g.fillRect(x + (n * 6 + rx) * u - pad, y + ry * u - pad, u + 2 * pad, u + 2 * pad);
      })));
    }
    note('text', text, { x: x - 3, y: y - 3, w: w + 6, h: 7 * u + 6 }, { cap: 7 * u });
  }

  // 'maître' in Pixelify, with the logotype's pixel circumflex (see .circ in style.css): the font's own is a blob.
  function logo(cx, cy, px, color, glow = 0, alpha = 1, kind = 'text') {
    g.save();
    g.globalAlpha = alpha; g.font = pixelify(px); g.textAlign = 'left'; g.textBaseline = 'alphabetic';
    const width = g.measureText('maıtre').width, x0 = cx - width / 2, base = cy + px * 0.3, u = px * 0.0425;
    const ix = x0 + g.measureText('ma').width + g.measureText('ı').width / 2;
    const draw = () => {
      g.fillText('maıtre', x0, base);
      for (const [x, y, w] of [[2, 0, 3], [1, 1, 2], [4, 1, 2], [0, 2, 2], [5, 2, 2]]) g.fillRect(ix + (x - 3.5) * u, base - px * 0.67 + y * u, w * u, u);
    };
    if (glow) {
      g.shadowColor = '#ff2d8a'; g.fillStyle = '#ff5fa2';
      for (const blur of [0.8, 0.4, 0.15]) { g.shadowBlur = px * blur * glow; draw(); }
    }
    g.shadowBlur = 0; g.fillStyle = color; draw();
    if (kind) note(kind, 'maître', { x: x0, y: base - px * 0.67, w: width, h: px * 0.9 });
    g.restore();
  }

  function box(x, y, w, h, fill, border, name) {
    g.fillStyle = '#140b08'; g.fillRect(x - 6, y - 6, w + 12, h + 12);
    g.fillStyle = border; g.fillRect(x - 3, y - 3, w + 6, h + 6);
    g.fillStyle = fill; g.fillRect(x, y, w, h);
    note('overlay', name, { x: x - 6, y: y - 6, w: w + 12, h: h + 12 });
  }

  // Where a caption goes, known before the scene is drawn, so no tag is put under it.
  const captions = new Map();
  function captionAt(text, top) {
    if (!captions.has(text)) captions.set(text, layoutCaption(text, measureIn(silk), { maxWidth: size - 2 * safe - 52 }));
    const { size: s, lines } = captions.get(text);
    const lh = s * 1.35, h = lines.length * lh + 36;
    return { x: safe + 6, y: top ? safe + 6 : size - safe - 6 - h, w: size - 2 * safe - 12, h, s, lh, lines, text };
  }
  function caption(c, alpha) {
    g.save(); g.globalAlpha = alpha;
    box(c.x, c.y, c.w, c.h, 'rgba(20,11,8,.9)', '#d9a441', c.text);
    c.lines.forEach((l, i) => outlined(l, size / 2, c.y + 18 + c.lh * (i + 0.5), silk(c.s), '#f7e7c6'));
    g.restore();
  }

  // ---------- a world ----------
  let seed = 100;
  const look = (model, skin, hair, hs, outfit, extra = {}) => ({ model, skin, hair, hs, outfit, ...extra });
  // `cast` entries are [name, state, look, project, info, label]. Everyone starts seated at their spot.
  function world(view, cast) {
    const s = seed++;
    const w = sim.createWorld({ rng: mulberry32(s), fxRng: mulberry32(s + 1000), floors });
    w.demo = true;
    w.ding.muted = true;
    w.light = ambient.lightAt(23 * 60, false);
    for (const spec of cast) join(w, spec);
    // The waiter never stops walking and would cross an edge: it waits where no shot reaches.
    w.ambient.waiter.pause = Infinity;
    w.npcs.find(n => n.kind === 'waiter').x = 70;
    setView(w, view);
    w.popups = [];
    w.timers = [];
    return w;
  }
  function join(w, [id, state, lk, project, info = {}, label]) {
    const a = agentsJs.addAgent(w.agents, { id, label, state, look: lk, info: { project, steps: [], ...info } }, w.rng);
    a.habit = 'none';
    agentsJs.seat(w.agents, a, floors);
    return a;
  }
  function setView(w, view) {
    w.view = view;
    w.here = view.startsWith('floor:') ? view : null;
    w.hitboxes = [];
    w.particles.parts.length = 0; w.particles.tableCards.length = 0;
    w.popups = [];
  }
  // The slot machines' own shouts are left out: they would land on the subagents' tags.
  const hooks = (w, t, quiet) => ({
    sfx: quiet ? undefined : sfx,
    lang,
    popup: (x, y, key, small, place) => { if (!quiet && key === 'pop.merge' && sim.onScreen(w, place)) w.popups.push({ x, y, text: tr(key), born: t, color: '#ffd45c', px: 96 }); },
  });

  const lobbyKinds = ['maitre', 'bouncer'];
  // One sim step and its picture, on the 576x324 stage. Returns the scene's neon positions and agents.
  function step(w, t, quiet = false, neonOn = true) {
    sim.stepWorld(w, STEP, t, hooks(w, t, quiet));
    w.ambient.neon.on = neonOn;
    w.beat = quiet ? null : music.beatPos();
    if (w.view === 'facade') {
      const r = facade.drawFacade(sg, facadeBg(), { t, floors, scroll: 0, lift, agents: w.agents, tr, makeCanvas, ringUntil: w.ringUntil,
        npcs: { maitre: w.npcs.find(n => n.kind === 'maitre'), bouncer: w.npcs.find(n => n.kind === 'bouncer') },
        particles: w.particles, focus: null, carOpen: 0, light: w.light, neonOn });
      w.emitters = r.emitters;
      w.hitboxes = r.hitboxes;
      return { neon: r.neon, agents: [] };
    }
    if (w.view === 'lobby') {
      const here = w.agents.filter(a => a.place === 'lobby' || a.place === 'terrace');
      const r = lobby.drawLobby(sg, lobbyBg(), { t, world: w, floors, agents: here, npcs: w.npcs.filter(n => lobbyKinds.includes(n.kind)), tr, doors: { lobby: 0, terrace: 0 } });
      w.hitboxes = r.hitboxes;
      return { neon: r.neon, terraceNeon: r.terraceNeon, agents: here };
    }
    const here = w.agents.filter(a => a.place === w.view), th = themeFor(w.view.slice(6));
    scene.renderFrame(sg, floorBg(th), w, t, th, { agents: here, npcs: w.npcs.filter(n => !lobbyKinds.includes(n.kind)), open: 0 });
    return { agents: here };
  }
  // Runs a world for `sec` before its scene, unheard, so smoke and cards are already there.
  function preroll(w, t, sec) { for (let i = Math.round(sec / STEP); i > 0; i--) step(w, t - i * STEP, true); }

  // ---------- camera: a whole scale and whole output pixels, so the pixel art never shimmers ----------
  const ease = k => (k <= 0 ? 0 : k >= 1 ? 1 : k * k * (3 - 2 * k));
  const pan = (t, from, to, t0, t1) => from + (to - from) * ease((t - t0) / (t1 - t0));
  const camera = (s, x, y) => ({ s, ox: Math.round(-x * s), oy: Math.round(-y * s) });
  const px = (cam, x, y) => [cam.ox + x * cam.s, cam.oy + y * cam.s];
  // Puts the stage point (x, y) at the frame point (sx, sy), as far as the stage still covers the frame.
  const focus = (s, x, y, sx = size / 2, sy = size / 2) => {
    const within = (v, max) => Math.max(0, Math.min(max, v));
    return camera(s, within(x - sx / s, W - size / s), within(y - sy / s, H - size / s));
  };

  // A quiet shot drifts a few stage pixels, so it never reads as a frozen picture.
  const drift = (l, dur, d = 6) => d * (l / dur - 0.5);
  const tagColor = { alert: '#ff8b7b', gold: '#ffd45c' };
  const overlap = (a, b) => a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h;
  // The lounge's own tag layout. A tag that would not be whole in the frame, or would sit under an overlay,
  // is not drawn at all; `must` names the ones the shot is about.
  function drawTags(cam, w, shown, reserved, must) {
    const figures = shown.agents.filter(a => !a.info.hideTag).map(a => {
      const alert = agentsJs.calls(a) && !a.walking, balloon = scene.badgeFor(a, 0) !== null;
      const name = labels.tagName(a.label);
      const wrap = alert ? n => tr('tag.needsYou', { name: n }) : undefined;
      return { a, name, full: wrap ? wrap(name) : name, wrap, x: a.x, y: a.y - 33, balloon, crowd: a.state, alert, walking: a.walking,
        rise: Math.max(hud.tagRise(a), balloon ? 12 : 0), cls: alert ? 'alert' : a.state === 'boss' ? 'gold' : '' };
    });
    const font = Math.min(40, 6 * cam.s), worldPx = font / cam.s;
    const metrics = { measure: s => measureIn(silk)(s, font) / cam.s, h: worldPx + 1, width: W };
    const drawn = new Set(), tagged = new Map();
    // The whole tag, or none of it.
    const free = r => r.x >= 0 && r.y >= 0 && r.x + r.w <= size && r.y + r.h <= size && !reserved.some(o => overlap(r, o));
    labels.layoutTags(figures, metrics).forEach((tag, i) => {
      const f = figures[i];
      const [x, y] = tag ? px(cam, tag.x, tag.y) : [0, 0];
      const r = tag && textRect(tag.text, x, y - font / 2, silk(font), 'center', 7);
      if (r) tagged.set(f.a, r);
      if (!tag) return;
      if (!free(r)) return;
      outlined(tag.text, x, y - font / 2, silk(font), tagColor[f.cls] ?? '#f7e7c6', 'center', 7, 'tag', { full: f.full });
      drawn.add(f.full);
      // What the lounge says of an orchestrator when you point at it.
      if (f.a.state !== 'boss' || !f.a.info.orchestrating) return;
      const text = panelJs.stateText(f.a, lang), s = Math.min(font, 34);
      const half = measureIn(silk)(text, s) / 2 + 4;
      const sx = Math.max(safe + half, Math.min(size - safe - half, x)), sy = r.y - s / 2 - 8;
      if (!free(textRect(text, sx, sy, silk(s), 'center', 7))) return;
      outlined(text, sx, sy, silk(s), tagColor.gold, 'center', 7, 'tag', { full: text });
      drawn.add(text);
    });
    boxes.push(...figureBoxes(w.hitboxes, cam, tagged));
    for (const name of must) if (!drawn.has(name)) boxes.push({ kind: 'missing', text: name });
  }

  // Popups are at stage points, except those marked `screen`. All stay inside the safe margin.
  function drawPopups(cam, w, t) {
    for (const p of w.popups) {
      const age = t - p.born, life = p.life ?? 1.8;
      if (age < 0 || age > life) continue;
      const [x, y] = p.screen ? [p.x, p.y] : px(cam, p.x, p.y);
      g.save(); g.globalAlpha = fadeAt(age, life, 0.2);
      const pop = Math.round(p.px * (1 + 0.15 * Math.max(0, 1 - age / 0.25)));
      const half = measureIn(pixelify)(p.text, pop) / 2 + 8, tall = pop / 2 + 8;
      const clamp = (v, h) => Math.max(safe + h, Math.min(size - safe - h, v));
      outlined(p.text, clamp(x, half), clamp(y - age * 14, tall), pixelify(pop), p.color, 'center', 12, 'popup');
      g.restore();
    }
  }

  // The lounge's own fireworks, redrawn above the night shade at full colour and with a glow.
  function drawSparks(cam, parts) {
    const win = statics.WIN;
    g.save();
    g.setTransform(cam.s, 0, 0, cam.s, cam.ox, cam.oy);
    g.beginPath(); g.rect(win.x, win.y, win.w, 148); g.clip();
    g.shadowBlur = cam.s;
    for (const p of parts) {
      if (p.k !== 'spark' && p.k !== 'flash') continue;
      g.shadowColor = p.c;
      particles.drawBurst(g, p);
    }
    g.restore();
  }

  function compose(cam, w, shown, t, reserved, must) {
    g.imageSmoothingEnabled = false;
    g.fillStyle = '#080b1a'; g.fillRect(0, 0, size, size);
    g.drawImage(stage, cam.ox, cam.oy, W * cam.s, H * cam.s);
    // The neon signs are scenery, not text to be read.
    if (shown.neon && w.view === 'lobby') {
      logo(...px(cam, ...shown.neon), 12 * cam.s, '#ffe0ef', 1, 1, null);
      const [x, y] = px(cam, ...shown.terraceNeon);
      outlined(tr('neon.terrace'), x, y, pixelify(8 * cam.s), '#ffe0ef', 'center', 6, null);
    }
    if (cam.sparks) drawSparks(cam, w.particles.parts);
    drawTags(cam, w, shown, reserved, must);
    drawPopups(cam, w, t);
  }

  // ---------- the scenes: each is { world, at(local, t, shot) } ----------
  const worker = (name, lk, project, info) => [name, 'work', lk, project, info];
  const LOOKS = {
    a: look('opus', 0, 1, 'long', 'qipao'), b: look('opus', 2, 0, 'spiky', 'jacket'), c: look('sonnet', 4, 4, 'bun', 'shirt', { glasses: true }),
    d: look('sonnet', 3, 0, 'short', 'shirt', { accent: '#f0c050' }), e: look('opus', 0, 6, 'long', 'dress'), f: look('sonnet', 1, 1, 'short', 'jacket', { tie: '#1f6b45' }),
    h: look('haiku', 1, 2, 'short', 'shirt'), i: look('haiku', 4, 5, 'bob', 'dress'), j: look('haiku', 2, 3, 'spiky', 'jacket'),
  };
  const smokers = demo.DEMO_CAST.map(e => e[2]);
  const shout = (w, text, color, t, x, y, life, size_ = 84) => w.popups.push({ x, y, text, born: t, life, color, px: size_, screen: true });

  // A building with people in it, seen from the street.
  const street = () => world('facade', [
    worker('a', LOOKS.a, copy.shop), worker('b', LOOKS.b, 'api'), worker('c', LOOKS.c, 'app'), worker('d', LOOKS.d, 'site'),
    worker('e', LOOKS.e, 'api'), worker('f', LOOKS.f, copy.shop), ['g', 'smoke', smokers[13], 'api'], ['h', 'smoke', smokers[14], 'site'],
    ['i', 'queue', smokers[0], copy.shop], ['j', 'queue', smokers[1], 'site'],
  ]);
  // Runs `fn` the first time a scene reaches a shot.
  const onShot = () => { let last = -1; return (shot, fn) => { if (shot !== last) { last = shot; fn(); } }; };

  const SCENES = {
    building(sc) {
      const w = street();
      let lit = false;
      return {
        world: w,
        neonAt: l => l > 1.2,
        at(l) {
          if (l >= 1.2 && !lit) { lit = true; sfx.buzz(); sfx.lift(); }
          return camera(3, pan(l, 76, 101, 0, sc.dur), -36);
        },
        over(cam, shown, l) {
          const on = l > 1.2;
          logo(...px(cam, shown.neon[0], shown.neon[1] - 2), 54, on ? '#ffe0ef' : '#6a4a5a', on ? 1 : 0, 1, null);
          const a = fadeAt(l - 0.8, sc.dur);
          g.save(); g.globalAlpha = a;
          box(150, safe + 6, size - 300, 152, 'rgba(20,11,8,.94)', '#d9a441', 'título');
          g.restore();
          logo(size / 2, 118, 80, '#ffd45c', 0, a);
          g.save(); g.globalAlpha = a;
          line(sc.title.split(' · ')[1], 190, '#f7e7c6', 48); // the first half is the logotype
          g.restore();
        },
      };
    },

    reception(sc) {
      const w = world('lobby', []);
      // No queue and no doorman: the pan to the door would cut them at the left edge.
      w.npcs = w.npcs.filter(n => n.kind !== 'bouncer');
      const { request, invoice } = copy;
      const SEND = 3.0, OPEN = 3.4, CUT = sc.cuts[0];
      let typed = 0, sent = false, room = null;
      const once = onShot();
      return {
        world: w,
        at(l, t, shot) {
          const n = Math.max(0, Math.min(request.length, Math.floor((l - 0.7) * 19)));
          if (n > typed) { if (Math.floor(n / 3) > Math.floor(typed / 3)) sfx.pop(); typed = n; }
          if (l >= SEND && !sent) { sent = true; sfx.send(); w.ringUntil = sc.start + l + 1; }
          if (l >= OPEN && !room) {
            room = join(w, worker(invoice, LOOKS.f, 'api'));
            agentsJs.walkIn(w, room, 'work');
            room.x = 100;
            sfx.pop();
          }
          once(shot, () => {
            if (!shot) return;
            sfx.lift();
            w.agents.length = 0;
            join(w, worker(copy.billing, LOOKS.a, 'api'));
            join(w, worker('login', LOOKS.b, 'api'));
            room = join(w, worker(invoice, LOOKS.f, 'api'));
            const [tx, ty] = [room.x, room.y];
            // It walks the last stretch from inside the frame, which holds still: no one crosses an edge.
            Object.assign(room, { x: tx + 36, y: places.FLOOR.aisleY, walking: true, path: [[tx, places.FLOOR.aisleY], [tx, ty]] });
            setView(w, 'floor:api');
            shout(w, copy.opened, '#5fd39a', t, size / 2, 350, 1.8, 60);
          });
          if (shot) return focus(6, 247 + drift(l - CUT, sc.dur - CUT, 2), 232, size / 2, 640);
          return camera(5, pan(l, 130, 52, SEND - 0.8, OPEN) - drift(l, CUT, 10), 108);
        },
        // The floor's own pace, and a little more: the new room sits down before the scene ends.
        hurry: () => (room?.walking && w.view !== 'lobby' ? 1.4 : 0),
        must: shot => (shot ? [invoice] : []),
        over(cam, shown, l, shot) {
          if (shot) return;
          if (l < OPEN) {
            const text = request.slice(0, typed);
            g.save(); g.globalAlpha = fadeAt(l, OPEN, 0.2);
            box(90, 360, size - 180, 96, '#24100b', sent ? '#5fd39a' : '#d9a441', 'pedido');
            if (typed) outlined(text + (!sent && Math.floor(l * 3) % 2 ? '_' : ''), 120, 408, pixelify(40), '#f7e7c6', 'left');
            else outlined(tr('reception.placeholder'), 120, 408, pixelify(34), '#b9a68a', 'left');
            outlined(copy.you, 96, 318, silk(34), '#ffd45c', 'left', 8);
            g.restore();
          } else {
            g.save(); g.globalAlpha = fadeAt(l - OPEN, sc.dur, 0.2);
            box(180, 330, 720, 150, '#f7e7c6', '#140b08', 'resposta');
            g.fillStyle = '#140b08'; g.font = pixelify(46); g.textAlign = 'center'; g.textBaseline = 'middle';
            copy.reply.forEach((l, i) => {
              g.fillText(l, size / 2, 378 + 56 * i);
              note('text', l, textRect(l, size / 2, 378 + 56 * i, pixelify(46), 'center', 0), { cap: capOf(pixelify(46)) });
            });
            g.restore();
          }
        },
        captionTop: () => true,
      };
    },

    boss(sc) {
      const boss = look('opus', 0, 3, 'short', 'jacket', { beard: true, accent: '#efe6d6', tie: '#7a1c16' });
      const w = world('floor:app', [
        ['login', 'boss', boss, 'app', { orchestrating: 3 }],
        ...[LOOKS.h, LOOKS.i, LOOKS.j].map((lk, i) => [copy.helpers[i], lk]).map(([type, lk]) => [`login/${type}`, 'slot', lk, 'app', {}, `login ↳ ${type}`]),
      ]);
      // Gathered round the armchair as one group, the middle one a step forward so the three tags have room.
      w.agents.slice(1).forEach((a, i) => Object.assign(a, { x: [441, 483, 527][i], y: [238, 276, 238][i] }));
      const done = new Set();
      const once = (key, when, l, fn) => { if (l >= when && !done.has(key)) { done.add(key); fn(); } };
      const state = panelJs.stateText(w.agents[0], lang);
      return {
        world: w,
        at(l, t, shot) {
          once('spin0', 0.6, l, () => { slots.startSpin(w.slots[0], t, true, w.rng); sfx.thunk(); });
          once('spin1', 1.6, l, () => { slots.startSpin(w.slots[1], t, true, w.rng); sfx.thunk(); });
          // Close on the armchair: the three below are wholly out of this frame.
          if (shot) return focus(8, 496 + drift(l - sc.cuts[0], sc.dur - sc.cuts[0], -8), 140, 520, 640);
          return focus(5, 500, 205 + drift(l, sc.cuts[0]), 540, 640);
        },
        must: shot => (shot ? ['login', state] : ['login', state, ...copy.helpers.map(type => `↳ ${type} · login`)]),
        captionTop: () => true,
      };
    },

    smoke(sc) {
      const w = world('lobby', smokers.slice(2, 10).map((lk, i) => [`pausa-${i}`, 'smoke', lk, 'api', { hideTag: true }]));
      // The five at the right end of the terrace, in a frame that holds all of them from its first pixel to its last.
      w.agents.splice(0, 3);
      return { world: w, preroll: 8, at: l => camera(5, pan(l, 332, 352, 0, sc.dur), 0), captionTop: () => false };
    },

    pass(sc) {
      const w = world('floor:api', [
        ['checkout', 'whisky', LOOKS.d, 'api', { pass: { state: 'verifying' } }],
        worker(copy.billing, LOOKS.a, 'api'), worker('login', LOOKS.b, 'api'),
      ]);
      const star = w.agents[0];
      const once = onShot();
      const VERIFY = 0, ISSUES = 1, FIX = 2, AGAIN = 3, PASSED = 4, MERGE = 5;
      const place = (state, pass) => { star.state = state; star.info.pass = pass && { state: pass }; agentsJs.seat(w.agents, star, floors); };
      const close = () => focus(8, star.x, star.y - 30, size / 2, 640);
      const beside = (l, shot) => focus(8, star.x + drift(l - sc.cuts[shot - 1], sc.cuts[shot] - sc.cuts[shot - 1], 4), star.y - 30, 205, 700);
      const CARDS = { [ISSUES]: 'issues', [FIX]: 'fixing', [PASSED]: 'passed' };
      let burst = 0;
      return {
        world: w,
        at(l, t, shot) {
          once(shot, () => {
            w.popups = [];
            if (shot === VERIFY) sfx.pop();
            if (shot === ISSUES) { star.info.pass = { state: 'issues' }; sfx.buzz(); }
            // The seat right of the dealer, so the frame behind the card holds no half figure.
            if (shot === FIX) { place('work'); Object.assign(star, { spot: 3, x: 284 }); sfx.thunk(); }
            if (shot === AGAIN) { place('whisky', 'verifying'); sfx.pop(); }
            if (shot === PASSED) { star.info.pass = { state: 'merging' }; sfx.send(); }
            if (shot === MERGE) {
              star.info.pass = { state: 'merged' };
              sim.celebrate(w, w.view, t, hooks(w, t, false));
              w.cheerUntil = t + 4;
              // Beside the terrace window, so the figure and its fireworks share the frame.
              Object.assign(star, { state: 'dance', spot: 0, x: 524, y: 236, path: [], walking: false });
              w.npcs.find(n => n.kind === 'barman').x = 438; // wholly inside the merge frame
              w.popups = [];
              shout(w, tr('pop.merge'), '#ffd45c', t, 400, 300, 3.8, 120);
            }
          });
          if (shot === MERGE) {
            // A burst every 0.6 s, low enough in the glass to stand over the figure.
            const since = l - sc.cuts[MERGE - 1];
            if (since * 1.7 >= burst) {
              particles.emitFirework(w.particles, ...[[551, 128], [544, 108], [558, 142], [546, 140], [556, 112]][burst % 5]);
              burst++;
              sfx.noise(0.2, 0.05);
            }
            return { ...focus(7, 500 + drift(since, sc.dur - sc.cuts[MERGE - 1], 2), 163), sparks: true };
          }
          return CARDS[shot] ? beside(l, shot) : close();
        },
        panel: shot => CARDS[shot],
        // Under a card the figure's tag is the card's title.
        must: shot => (CARDS[shot] ? [] : ['checkout']),
        captionTop: () => true,
      };
    },

    hold(sc) {
      const w = world('floor:site', [
        [copy.signup, 'whisky', LOOKS.c, 'site', { pass: { state: 'held' } }],
        worker(copy.billing, LOOKS.d, 'site'), worker('login', LOOKS.a, 'site'),
      ]);
      const held = w.agents[0];
      const once = onShot();
      let rings = 0;
      return {
        world: w,
        at(l, t, shot) {
          once(shot, () => {
            if (!shot) { copy.held.forEach((l, i) => shout(w, l, '#ff8b7b', t, size / 2, 280 + 70 * i, sc.cuts[0], 52)); return; }
            setView(w, 'lobby');
            rings = 0;
          });
          // The bell rings on the cut and again on every other second.
          if (l >= (shot ? sc.cuts[0] : 0) + rings * 1.2) { rings++; sim.ringNow(w, t, sfx); }
          return shot ? focus(8, 262 + drift(l - sc.cuts[0], sc.dur - sc.cuts[0], 14), 262, size / 2, 560)
            : focus(7, held.x + drift(l, sc.cuts[0]), held.y - 28, size / 2, 600);
        },
        chip: true,
        must: shot => (shot ? [] : [tr('tag.needsYou', { name: copy.signup })]),
        captionTop: () => false,
      };
    },

    closing(sc) {
      const w = street();
      let rung = false;
      return {
        world: w,
        at(l) {
          if (!rung) { rung = true; sfx.jackpot(); }
          return camera(3, 101 - 25 * l / sc.dur, -36);
        },
        over() {
          g.fillStyle = 'rgba(8,6,16,.72)'; g.fillRect(0, 0, size, size);
          logo(size / 2, sc.card ? 230 : 440, 190, '#ffe0ef', 1);
          if (sc.card) {
            // Each count stands large on a line of its own, apart from the words. The largest sizes that keep
            // the card above the URL, whatever flags filled it.
            const wrap = (text, max) => (text ? layoutCaption(text, measureIn(plain), { maxWidth: size - 260, maxSize: max, maxLines: 3 }) : { size: 0, lines: [] });
            let items, high, step = 0;
            do {
              const max = 48 - 2 * step, u = 14 - step;
              items = sc.card.map(text => {
                const [, before, count, after] = /^(\D*)(\d+) (.*)$/.exec(text);
                // A count inside its words ("em 5 dias") reads as one row.
                return { count, u, max, row: before ? [before.trim(), after] : null, under: wrap(before ? '' : after, max) };
              });
              high = items.reduce((h, it) => h + 7 * it.u + it.under.lines.length * it.under.size * 1.3 + 44, 0);
              step++;
            } while (high > 530 && step <= 6);
            let y = 340;
            box(100, y, size - 200, high, '#24100b', '#d9a441', 'números');
            items.forEach((it, i) => {
              const color = i ? '#f7e7c6' : '#ffd45c';
              y = Math.round(y + 22);
              const wide = (it.count.length * 6 - 1) * it.u;
              let cx = size / 2;
              if (it.row) {
                const [left, right] = it.row.map(word => measureIn(plain)(word, it.max));
                const x = size / 2 - (left + wide + right + 48) / 2, mid = y + 3.5 * it.u;
                outlined(it.row[0], x, mid, plain(it.max), color, 'left');
                outlined(it.row[1], x + left + wide + 48, mid, plain(it.max), color, 'left');
                cx = x + left + 24 + wide / 2;
              }
              number(it.count, cx, y, it.u, color);
              y += 7 * it.u + 8;
              for (const l of it.under.lines) {
                outlined(l, size / 2, y + it.under.size * 0.65, plain(it.under.size), color);
                y += it.under.size * 1.3;
              }
              y += 14;
            });
          }
          line(sc.url, sc.card ? 940 : 700, '#ffd45c', 72);
        },
      };
    },
  };

  let current = null, index = -1, cam = null, shown = null, next = 0;
  window.__promo = {
    said: () => [...said],
    frames,
    frame(i) {
      if (i !== next++) throw new Error(`frame ${i} out of order`);
      const t = i / fps;
      now = t;
      boxes = [];
      const sc = scenes[index + 1];
      if (sc && i >= Math.round(sc.start * fps)) {
        index++;
        current = SCENES[sc.id](sc);
        preroll(current.world, t, current.preroll ?? 3);
      }
      const active = scenes[index], into = i - Math.round(active.start * fps), local = into / fps;
      const shot = active.cuts.filter(c => into >= Math.round(c * fps)).length;
      music.tick();
      const w = current.world;
      cam = current.at(local, t, shot);
      if (into % perStep === 0) {
        const extra = current.hurry?.() ?? 0;
        if (extra) agentsJs.stepAgents(w.agents, STEP * extra, t);
        shown = step(w, t, false, current.neonAt?.(local) ?? true);
      }
      // What lies over the scene is placed first, so the tags keep clear of it.
      const cap = active.captions.find(c => into >= Math.round(c.from * fps) && into < Math.round(c.to * fps));
      const capBox = cap && captionAt(cap.text, current.captionTop(shot));
      const reserved = capBox ? [{ x: capBox.x - 6, y: capBox.y - 6, w: capBox.w + 12, h: capBox.h + 12 }] : [];
      const name = current.panel?.(shot);
      // At the foot of the frame, under the caption.
      const panel = name && { img: art[name], name: `painel ${name}`, texts: lines[name],
        x: Math.round((size - art[name].width) / 2), y: size - safe - art[name].height };
      const chip = current.chip && { img: art.chip, name: 'faixa', texts: lines.chip, x: Math.round((size - art.chip.width) / 2), y: safe };
      const laid = [panel, chip].filter(Boolean);
      for (const o of laid) reserved.push({ x: o.x, y: o.y, w: o.img.width, h: o.img.height });
      compose(cam, w, shown, t, reserved, current.must?.(shot) ?? []);
      current.over?.(cam, shown, local, shot);
      for (const o of laid) {
        g.drawImage(o.img, o.x, o.y);
        note('overlay', o.name, { x: o.x, y: o.y, w: o.img.width, h: o.img.height }, { texts: o.texts });
      }
      if (capBox) caption(capBox, fadeAt(local - cap.from + 0.1, cap.to - cap.from + 0.2, 0.2));
      return { png: out.toDataURL('image/png'), boxes };
    },
    async audio() {
      for (const [to, from] of inputs) {
        let level = from;
        while (level.length > 2) {
          const sums = [];
          for (let i = 0; i < level.length; i += 2) {
            const sum = off.createGain();
            for (const node of level.slice(i, i + 2)) connect.call(node, sum);
            sums.push(sum);
          }
          level = sums;
        }
        for (const node of level) connect.call(node, to);
      }
      const buf = await off.startRendering();
      const ch = [buf.getChannelData(0), buf.getChannelData(1)];
      let peak = 0;
      for (const c of ch) for (const v of c) peak = Math.max(peak, Math.abs(v));
      if (!peak) throw new Error('the soundtrack is silent');
      // -2.9 dBFS: AAC overshoots, and the encoded file must stay under -1.
      const gain = 0.72 / peak, data = new DataView(new ArrayBuffer(44 + buf.length * 4));
      const word = (o, s) => [...s].forEach((c, i) => data.setUint8(o + i, c.charCodeAt(0)));
      word(0, 'RIFF'); data.setUint32(4, 36 + buf.length * 4, true); word(8, 'WAVEfmt ');
      data.setUint32(16, 16, true); data.setUint16(20, 1, true); data.setUint16(22, 2, true);
      data.setUint32(24, rate, true); data.setUint32(28, rate * 4, true); data.setUint16(32, 4, true); data.setUint16(34, 16, true);
      word(36, 'data'); data.setUint32(40, buf.length * 4, true);
      for (let i = 0; i < buf.length; i++) for (let c = 0; c < 2; c++) data.setInt16(44 + i * 4 + c * 2, Math.round(ch[c][i] * gain * 32767), true);
      return new Promise(done => { const r = new FileReader(); r.onload = () => done(r.result); r.readAsDataURL(new Blob([data.buffer])); });
    },
  };
  // A caption that cannot fit fails here, before any frame is drawn.
  for (const s of scenes) for (const c of s.captions) captionAt(c.text, true);
  return frames;
}

// The lounge's card and banner are sized for a desktop window: the video's are as wide as the safe frame, with
// capitals of at least MIN_CAP. `!important` outweighs the stylesheet's long selector for the text read at length.
const CARD_CSS = `
  .stage .panel { box-sizing: border-box; width: ${SIZE - 2 * SAFE}px; padding: 8px 28px 12px; }
  .stage .panel .x { display: none; }
  .stage .panel .head { gap: 20px; margin: 0; }
  .stage .panel .head canvas { width: 36px; height: 68px; }
  .stage .panel .head > div:last-child { display: flex; flex-wrap: wrap; align-items: center; column-gap: 12px; }
  .stage .panel h4 { font-size: 44px; }
  .stage .panel .chip { font-size: 36px; line-height: 1.1; padding: 0 10px; margin: 0; }
  .stage .panel .lbl { font-size: 36px; margin: 8px 0 0; }
  .stage .panel :is(.val, li) { font-size: 40px !important; line-height: 1.15 !important; }
`;
const BANNER_CSS = `
  .stage #chip { box-sizing: border-box; max-width: ${SIZE - 2 * SAFE}px !important; white-space: normal; font-size: 43px; line-height: 1.2; }
  .stage #chip b { font-size: 45px; }
`;

// The panels and the banner of the story, as the lounge draws them.
export function overlaySpecs(lang) {
  const { panel, stage: { signup } } = COPY[lang];
  const now = 1_800_000_000_000;
  const checkout = (state, minutes, steps, pass) => ({
    id: 'checkout', label: 'checkout', state, look: { model: 'sonnet', skin: 3, hair: 0, hs: 'short', outfit: 'shirt', accent: '#f0c050' },
    info: { live: true, since: now - minutes * 60000, task: panel.task, where: 'api · maitre/checkout', steps, pass },
  });
  return {
    issues: { px: 2, css: CARD_CSS, now, agent: checkout('work', 4, panel.issues, { state: 'issues', round: 1, maxRounds: 3, sha: '4f2a9c1' }) },
    fixing: { px: 2, css: CARD_CSS, now, agent: checkout('work', 7, panel.fixing, { state: 'issues', round: 1, maxRounds: 3, sha: '4f2a9c1' }),
      // No state of the lounge's own says "fixed, not yet verified again".
      model: { pass: `${panel.fixed} · 9c1d7e4` } },
    passed: { px: 2, css: CARD_CSS, now, agent: checkout('whisky', 1, panel.passed, { state: 'merging', round: 2, maxRounds: 3, sha: '9c1d7e4' }),
      // The panel's own words for 'merging' would say the merge is under way while the chip says it waits.
      model: { pass: `PASS · ${panel.waiting} · 9c1d7e4` } },
    chip: { px: 2.6, css: BANNER_CSS, chip: true, agent: { id: signup, label: signup, state: 'whisky', info: { project: 'site', pass: { state: 'held' } } } },
  };
}

// ---------- the run ----------

const bytes = dataUrl => Buffer.from(dataUrl.slice(dataUrl.indexOf(',') + 1), 'base64');
// The music has sparse bars and the effects stack on it: a compressor keeps each second close to the one before,
// and the limiter holds the peak under -1 dBFS through the AAC overshoot.
const LEVEL = 'acompressor=threshold=0.04:ratio=6:attack=20:release=300:makeup=4,alimiter=limit=0.72:level=false';
const BITEXACT = ['-map_metadata', '-1', '-fflags', '+bitexact', '-flags:v', '+bitexact', '-flags:a', '+bitexact'];

function ff(args, cmd = 'ffmpeg') {
  const r = spawnSync(cmd, args, { encoding: 'utf8', maxBuffer: 1 << 26 });
  if (r.status !== 0) throw new CaptureError(`${cmd} failed: ${r.stderr || r.error}`);
  return r;
}

// Reads the finished file back, writes the contact sheet and the report, and fails on anything wrong.
// `said` is every text on screen of an English render, null for the others.
function qa(file, drawn, tmpDir, said) {
  const duration = Number(ff(['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', file], 'ffprobe').stdout);
  const heard = ff(['-nostats', '-i', file, '-vn', '-af', 'volumedetect,silencedetect=noise=-50dB:d=0.4', '-f', 'null', '-']).stderr;
  const lumaFile = join(tmpDir, 'luma.txt');
  const seen = ff(['-nostats', '-i', file, '-an', '-vf',
    `blackdetect=d=0.01,freezedetect=n=-60dB:d=0.5,signalstats,metadata=print:key=lavfi.signalstats.YAVG:file=${lumaFile}`, '-f', 'null', '-']).stderr;
  const rmsFile = join(tmpDir, 'rms.txt');
  ff(['-nostats', '-i', file, '-vn', '-af',
    `aresample=48000,asetnsamples=n=48000:p=0,astats=metadata=1:reset=1,ametadata=print:key=lavfi.astats.Overall.RMS_level:file=${rmsFile}`, '-f', 'null', '-']);
  const media = {
    rms: [...readFileSync(rmsFile, 'utf8').matchAll(/RMS_level=(\S+)/g)].map(m => Number(m[1])),
    duration, peak: parseVolume(heard),
    // The sound fades in and out on purpose.
    silences: parseDetect(heard, 'silence').filter(s => s.start > 0.5 && s.start < duration - 1.5),
    blacks: parseDetect(seen, 'black'), freezes: parseDetect(seen, 'freeze'),
    luma: [...readFileSync(lumaFile, 'utf8').matchAll(/YAVG=([\d.]+)/g)].map(m => Number(m[1])),
  };
  const found = new Map(); // problem -> [first second, frames]
  drawn.forEach((boxes, i) => {
    for (const p of frameProblems(boxes)) {
      if (!found.has(p)) found.set(p, [i / FPS, 0]);
      found.get(p)[1]++;
    }
  });
  const onScreen = [...found].map(([p, [at, n]]) => `${p} (first at ${at.toFixed(2)} s, ${n} frames)`);
  const left = said ? portugueseLeft(said) : [];
  const problems = [...mediaProblems(media), ...onScreen, ...left.map(t => `Portuguese text on screen: "${t}"`)];

  const sheet = join(dirname(file), 'qa-sheet.png');
  // Frame 0 and every full second after it.
  const seconds = Math.ceil(drawn.length / FPS);
  ff(['-v', 'error', '-y', '-i', file, '-vf', `select=not(mod(n\\,${FPS})),scale=360:360,tile=6x${Math.ceil(seconds / 6)}:padding=4`, '-frames:v', '1', sheet]);

  const all = drawn.flat(), count = kind => all.filter(b => b.kind === kind).length;
  const names = [...new Set(all.filter(b => b.kind === 'tag').map(b => b.text))];
  const row = (check, value, ok) => `| ${check} | ${value} | ${ok ? 'ok' : 'FAIL'} |`;
  const none = re => !onScreen.some(p => re.test(p));
  const report = join(dirname(file), 'qa-report.md');
  const caps = all.flatMap(sized);
  writeFileSync(report, [
    '# Promo video QA', '', `${problems.length ? `${problems.length} problem(s)` : 'No problems'} in ${drawn.length} frames.`, '',
    '| Check | Measured | Result |', '| --- | --- | --- |',
    row(`duration ${DURATION.join('-')} s`, `${duration.toFixed(2)} s`, duration >= DURATION[0] && duration <= DURATION[1]),
    row('audio peak under -1 dBFS', `${media.peak} dBFS`, media.peak < -1),
    row('per-second RMS jumps up to 6 dB', `largest ${Math.max(...media.rms.slice(2, -2).map((v, i) => Math.abs(v - media.rms[i + 1]))).toFixed(1)} dB`, !rmsJumps(media.rms).length),
    row('silence gaps (-50 dB, 0.4 s)', media.silences.length, !media.silences.length),
    row('black frames', media.blacks.length, !media.blacks.length),
    row('frozen stretches (0.5 s)', media.freezes.length, !media.freezes.length),
    row('flashes', findFlashes(media.luma).length, !findFlashes(media.luma).length),
    row('text, overlays and name tags inside the 6% safe margin, none across a panel edge', `${count('text') + count('popup') + count('overlay') + count('tag')} boxes`, none(/safe margin|crosses/)),
    row(`capital height: card and banner body ${MIN_CAP.body} px, their labels ${MIN_CAP.label} px, other overlay text ${MIN_CAP.overlay} px`,
      ['body', 'label', 'overlay'].map(r => `${r} ${Math.min(...caps.filter(t => (t.role ?? 'overlay') === r).map(t => t.cap)).toFixed(1)}`).join(', '),
      caps.length > 0 && none(/too small/)),
    row('figures wholly in or out of the frame', `${count('figure')} boxes`, none(/frame edge/)),
    row('name tags whole', `${count('tag')} tags, ${names.length} names`, none(/is cut|runs off|has no tag/)),
    row('name tags not overlapping or covered', `${count('tag')} tags`, none(/overlap|covered/)),
    row('no unfilled values', '', none(/unfilled/)),
    ...(said ? [row('no Portuguese text on screen', `${new Set(said).size} texts read, ${left.length} Portuguese`, !left.length)] : []),
    '', `Tags read on screen: ${names.map(n => `\`${n}\``).join(', ')}.`,
    ...(problems.length ? ['', '## Problems', '', ...problems.map(p => `- ${p}`)] : []), '',
  ].join('\n'));
  console.log(`  ${sheet}\n  ${report}`);
  if (problems.length) throw new CaptureError(`QA failed:\n  ${problems.join('\n  ')}`);
  console.log('  QA passed');
}

let tmp = null, server = null, browser = null, interrupted = false;

async function cleanup() {
  await browser?.close().catch(() => {});
  await server?.close().catch(() => {});
  if (tmp) rmSync(tmp, { recursive: true, force: true, maxRetries: 5 });
}

async function main() {
  const flags = parseFlags(process.argv.slice(2));
  const file = resolve(flags.out);
  const scenes = timeline(flags);
  for (const [signal, code] of [['SIGINT', 130], ['SIGTERM', 143]]) {
    process.once(signal, async () => { interrupted = true; await cleanup(); process.exit(code); });
  }
  const chrome = findChrome();
  checkFfmpeg();
  const startLoungeServer = await loadServer();
  const puppeteer = await loadPuppeteer();
  mkdirSync(dirname(file), { recursive: true });
  tmp = mkdtempSync(join(tmpdir(), 'maitre-promo-'));
  try {
    server = await startLoungeServer({ root: LOUNGE, port: 0, token: randomBytes(16).toString('hex') });
    const origin = new URL(server.url).origin;
    browser = await puppeteer.launch({ executablePath: chrome, headless: true, args: ['--mute-audio'],
      userDataDir: join(tmp, 'profile'), handleSIGINT: false, handleSIGTERM: false });
    const page = await browser.newPage();
    const strays = [], errors = [];
    page.on('request', req => { const u = req.url(); if (!u.startsWith(origin) && !u.startsWith('data:') && !u.startsWith('blob:')) strays.push(u); });
    page.on('pageerror', err => errors.push(err.message));
    await page.setViewport({ width: 3200, height: 1900 });
    await page.goto(server.url, { waitUntil: 'load' }); // sets the access cookie
    // banner.html is a page of the lounge with its stylesheet and no running lounge of its own.
    await page.goto(`${origin}/banner.html`, { waitUntil: 'load' });
    await fontsReady(page);
    const images = {}, lines = {};
    const said = [];
    for (const [name, { px, ...spec }] of Object.entries(overlaySpecs(flags.lang))) {
      const { whole, text, texts } = await page.evaluate(buildOverlay, { spec, px, lang: flags.lang });
      lines[name] = texts;
      said.push(...text.split('\n'));
      if (!whole) throw new CaptureError(`the ${name} panel does not show whole: shorten its text`);
      const shot = await (await page.$('[data-shot]')).screenshot({ encoding: 'base64', omitBackground: true });
      images[name] = `data:image/png;base64,${shot}`;
    }
    const frames = await page.evaluate(installStage, { lang: flags.lang, copy: COPY[flags.lang].stage, scenes, size: SIZE, fps: FPS, safe: SAFE, images, lines, glyphs: DIGITS,
      layoutSource: layoutCaption.toString(), fadeSource: fadeAt.toString(), figureSource: figureBoxes.toString() });

    const silent = join(tmp, 'video.mp4');
    // Frames go straight to ffmpeg: a few thousand PNGs would not need to touch the disk.
    const encoder = spawn('ffmpeg', ['-v', 'error', '-y', '-f', 'image2pipe', '-framerate', String(FPS), '-c:v', 'png', '-i', '-',
      '-vf', 'scale=out_color_matrix=bt709,format=yuv420p', '-c:v', 'libx264', '-crf', '17', '-preset', 'slow',
      '-colorspace', 'bt709', '-color_primaries', 'bt709', '-color_trc', 'bt709', ...BITEXACT, silent], { stdio: ['pipe', 'inherit', 'inherit'] });
    const closed = once(encoder, 'close');
    encoder.stdin.on('error', () => {}); // ffmpeg's own exit code says what happened
    const drawn = [];
    for (let i = 0; i < frames; i++) {
      const { png, boxes } = await page.evaluate(n => window.__promo.frame(n), i);
      drawn.push(boxes);
      if (encoder.exitCode !== null) break;
      if (!encoder.stdin.write(bytes(png))) await Promise.race([once(encoder.stdin, 'drain'), closed]);
      if (i % (FPS * 5) === 0) console.log(`  frame ${i} of ${frames}`);
    }
    encoder.stdin.end();
    const [status] = await closed;
    if (status !== 0) throw new CaptureError(`ffmpeg failed while encoding the frames (exit ${status})`);

    const wav = join(tmp, 'audio.wav');
    writeFileSync(wav, bytes(await page.evaluate(() => window.__promo.audio())));
    ff(['-v', 'error', '-y', '-i', silent, '-i', wav, '-c:v', 'copy', '-af', LEVEL, '-c:a', 'aac', '-b:a', '192k', ...BITEXACT, '-movflags', '+faststart', '-shortest', file]);
    if (errors.length) throw new CaptureError(`page error: ${errors.join('; ')}`);
    if (strays.length) throw new CaptureError(`the page requested non-local URLs: ${strays.join(', ')}`);
    console.log(`  ${file}  ${statSync(file).size} bytes, ${frames} frames @ ${FPS} fps`);
    if (flags.qa) {
      said.push(...await page.evaluate(() => window.__promo.said()));
      qa(file, drawn, tmp, flags.lang === 'en' ? said : null);
    }
  } finally {
    await cleanup();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch(err => {
    if (interrupted) return; // the signal handler closes up and sets the exit code
    console.error(`promo-video: ${err instanceof CaptureError || err.code?.startsWith('ERR_PARSE_ARGS') || err.message.startsWith('--') ? err.message : err.stack || err}`);
    process.exit(1);
  });
}
