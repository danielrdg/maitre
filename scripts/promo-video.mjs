// Renders the promotional video from the lounge's own code: a 1080x1080, 60 fps MP4 with the lounge's
// music and sound effects, rendered offline. Made-up rooms only; every random source is seeded.
// Needs Chrome or Chromium (CHROME_PATH overrides the lookup) and ffmpeg. Run `npm run promo`.
//   --merged N [--days N]   add a numbers card to the closing; without them there is none
//   --smoke-line "text"     the terrace caption
//   --out file.mp4          default dist/promo/maitre-promo.mp4
import { mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { once } from 'node:events';
import { spawn, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { ROOT, LOUNGE, CaptureError, findChrome, checkFfmpeg, loadServer, loadPuppeteer, fontsReady } from './capture-common.mjs';

export const SIZE = 1080;
export const FPS = 60;
export const DEFAULT_SMOKE_LINE = 'Sim, eles fumam. São só pixels: nenhum pulmão foi ferido.';
const MARGIN = 60;

export function parseFlags(argv) {
  const { values } = parseArgs({ args: argv, options: {
    merged: { type: 'string' }, days: { type: 'string' }, 'smoke-line': { type: 'string' }, out: { type: 'string' },
  } });
  const count = name => {
    const v = values[name];
    if (v === undefined) return null;
    if (!/^[1-9]\d{0,5}$/.test(v)) throw new Error(`--${name} takes a whole number above zero, got "${v}"`);
    return Number(v);
  };
  const merged = count('merged'), days = count('days');
  if (days !== null && merged === null) throw new Error('--days needs --merged');
  const smokeLine = values['smoke-line'] ?? DEFAULT_SMOKE_LINE;
  if (!smokeLine.trim()) throw new Error('--smoke-line is empty');
  return { merged, days, smokeLine, out: values.out ?? join(ROOT, 'dist', 'promo', 'maitre-promo.mp4') };
}

// The closing's card, from the flags alone: null without them.
export function numbersCard({ merged, days }) {
  if (merged === null) return null;
  const lines = [merged === 1 ? '1 PR mergeado' : `${merged} PRs mergeados`];
  if (days !== null) lines.push(days === 1 ? 'em 1 dia' : `em ${days} dias`);
  return lines;
}

// Durations in seconds, each a whole number of 30 Hz sim steps.
export function timeline(flags) {
  let at = 0;
  return [
    ['building', 6.5, { title: 'maître · o lounge dos seus agentes' }],
    ['reception', 9, {}],
    ['work', 7.5, { caption: 'cada sala, um Claude, no seu worktree' }],
    ['smoke', 4.5, { caption: flags.smokeLine }],
    ['pass', 10.5, { caption: 'verificado por um agente que não escreveu o código' }],
    ['hold', 4, { caption: 'o que muda as regras espera você' }],
    ['closing', 4, { url: 'github.com/danielrdg/maitre', card: numbersCard(flags) }],
  ].map(([id, dur, text]) => { const scene = { id, start: at, dur, ...text }; at += dur; return scene; });
}

// The largest size at which `text`, wrapped by words, fits the frame. Also runs in the page, so it takes
// everything it needs as arguments.
export function layoutCaption(text, measure, { maxWidth = 960, maxSize = 56, minSize = 40, maxLines = 4 } = {}) {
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

// ---------- in the page ----------

// Builds window.__promo: frame(i) draws video frame i and returns it as a PNG, audio() renders the sound the
// frames scheduled and returns a WAV. Frames must be asked for in order. Every module comes from the lounge.
async function installStage({ scenes, size, fps, margin, layoutSource, fadeSource }) {
  const imp = p => import(new URL(p, location.href).href);
  const { mulberry32 } = await imp('js/rng.js');
  // music.js fills its noise buffer from Math.random.
  Math.random = mulberry32(1234);
  const [sim, agentsJs, demo, places, facade, lobby, scene, statics, themes, building, labels, i18n, sfxJs, musicJs, slots, ambient] = await Promise.all(
    ['sim', 'agents', 'demo', 'places', 'scene-facade', 'scene-lobby', 'scene', 'scene-static', 'themes', 'building', 'labels', 'i18n', 'sfx', 'music', 'slots', 'ambient']
      .map(n => imp(`js/${n}.js`)));
  const layoutCaption = (0, eval)(`(${layoutSource})`), fadeAt = (0, eval)(`(${fadeSource})`);
  const { STEP } = sim;
  const { W, H } = statics;
  const total = scenes.reduce((s, x) => s + x.dur, 0);
  const frames = Math.round(total * fps), perStep = Math.round(fps * STEP);
  const tr = (key, vars) => i18n.t(key, 'pt-BR', vars);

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
  bus.gain.setValueAtTime(0, 0); bus.gain.linearRampToValueAtTime(1, 1);
  bus.gain.setValueAtTime(1, total - 2); bus.gain.linearRampToValueAtTime(0, total - 0.05);
  let now = 0;
  const audio = { state: 'running', sampleRate: rate, destination: bus, get currentTime() { return now; } };
  for (const m of ['createGain', 'createOscillator', 'createBiquadFilter', 'createBuffer', 'createBufferSource']) audio[m] = off[m].bind(off);
  const sfx = sfxJs.createSfx({ makeCtx: () => audio, rng: mulberry32(7) });
  sfx.arm();
  const music = new musicJs.MusicController(() => audio, { rng: mulberry32(8), timers: { setInterval: () => 1, clearInterval() {}, setTimeout() {} } });
  music.pick('lounge');
  music.onGesture();

  // ---------- canvases ----------
  const makeCanvas = () => document.createElement('canvas');
  const sized = (w, h) => { const c = makeCanvas(); c.width = w; c.height = h; return c; };
  const stage = sized(W, H), sg = stage.getContext('2d');
  const out = sized(size, size), g = out.getContext('2d');
  const paint = fn => { const c = sized(W, H); fn(c.getContext('2d')); return c; };
  const floors = demo.demoFloors().slice(0, 4); // four floors fit the facade whole
  const themeFor = project => themes.themeOf(floors.find(f => f.project === project).theme);
  const bgs = new Map();
  const cached = (key, make) => { if (!bgs.has(key)) bgs.set(key, make()); return bgs.get(key); };
  const floorBg = th => cached(th.id, () => paint(c => statics.drawStatic(c, th, { landing: true })));
  const lobbyBg = () => cached('lobby', () => lobby.buildLobby(makeCanvas));
  const facadeBg = () => cached('facade', () => facade.buildFacade(makeCanvas, floors.length));
  const lift = building.createLift(building.facadeLayout(floors, 0).levels[0]);

  // ---------- text ----------
  const pixelify = s => `700 ${s}px "Pixelify Sans"`, silk = s => `700 ${s}px Silkscreen`;
  const measureIn = font => (text, s) => { g.font = font(s); return g.measureText(text).width; };

  function outlined(text, x, y, font, color, align = 'center', stroke = 6) {
    g.font = font; g.textAlign = align; g.textBaseline = 'middle';
    g.lineJoin = 'round'; g.lineWidth = stroke; g.strokeStyle = '#140b08'; g.strokeText(text, x, y);
    g.fillStyle = color; g.fillText(text, x, y);
  }

  // 'maître' in Pixelify, with the logotype's pixel circumflex (see .circ in style.css): the font's own is a blob.
  function logo(cx, cy, px, color, glow = 0, alpha = 1) {
    g.save();
    g.globalAlpha = alpha; g.font = pixelify(px); g.textAlign = 'left'; g.textBaseline = 'alphabetic';
    const x0 = cx - g.measureText('maıtre').width / 2, base = cy + px * 0.3, u = px * 0.0425;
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
    g.restore();
  }

  function box(x, y, w, h, fill, border) {
    g.fillStyle = '#140b08'; g.fillRect(x - 6, y - 6, w + 12, h + 12);
    g.fillStyle = border; g.fillRect(x - 3, y - 3, w + 6, h + 6);
    g.fillStyle = fill; g.fillRect(x, y, w, h);
  }

  const captions = new Map();
  function caption(text, alpha, top) {
    if (!captions.has(text)) captions.set(text, layoutCaption(text, measureIn(silk), { maxWidth: size - 2 * margin, maxSize: 48 }));
    const { size: s, lines } = captions.get(text);
    const lh = s * 1.35, h = lines.length * lh + 40, y = top ? 44 : size - h - 44;
    g.save(); g.globalAlpha = alpha;
    box(30, y, size - 60, h, 'rgba(20,11,8,.9)', '#d9a441');
    lines.forEach((line, i) => outlined(line, size / 2, y + 20 + lh * (i + 0.5), silk(s), '#f7e7c6'));
    g.restore();
  }

  // ---------- a world ----------
  let seed = 100;
  const look = (model, skin, hair, hs, outfit, extra = {}) => ({ model, skin, hair, hs, outfit, ...extra });
  // `cast` entries are [name, state, look, project, info]. Everyone starts seated at their spot.
  function world(view, cast) {
    const s = seed++;
    const w = sim.createWorld({ rng: mulberry32(s), fxRng: mulberry32(s + 1000), floors });
    w.demo = true;
    w.ding.muted = true;
    w.light = ambient.lightAt(23 * 60, false);
    for (const spec of cast) join(w, spec);
    setView(w, view);
    w.popups = [];
    w.timers = [];
    return w;
  }
  function join(w, [id, state, lk, project, info = {}]) {
    const a = agentsJs.addAgent(w.agents, { id, state, look: lk, info: { project, steps: [], ...info } }, w.rng);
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
  const hooks = (w, t, quiet) => ({
    sfx: quiet ? undefined : sfx,
    popup: (x, y, key, small, place) => { if (!quiet && sim.onScreen(w, place)) w.popups.push({ x, y, text: tr(key), born: t, color: '#ffd45c', px: small ? 40 : 72 }); },
  });

  const lobbyKinds = ['maitre', 'bouncer'];
  // One sim step and its picture, on the 576x324 stage. Returns the scene's labels and neon positions.
  function step(w, t, quiet = false, neonOn = true) {
    sim.stepWorld(w, STEP, t, hooks(w, t, quiet));
    w.ambient.neon.on = neonOn;
    w.beat = quiet ? null : music.beatPos();
    if (w.view === 'facade') {
      const r = facade.drawFacade(sg, facadeBg(), { t, floors, scroll: 0, lift, agents: w.agents, tr, makeCanvas, ringUntil: w.ringUntil,
        npcs: { maitre: w.npcs.find(n => n.kind === 'maitre'), bouncer: w.npcs.find(n => n.kind === 'bouncer') },
        particles: w.particles, focus: null, carOpen: 0, light: w.light, neonOn });
      w.emitters = r.emitters;
      return { neon: r.neon, tags: [], agents: [] };
    }
    if (w.view === 'lobby') {
      const here = w.agents.filter(a => a.place === 'lobby' || a.place === 'terrace');
      const r = lobby.drawLobby(sg, lobbyBg(), { t, world: w, floors, agents: here, npcs: w.npcs.filter(n => lobbyKinds.includes(n.kind)), tr, doors: { lobby: 0, terrace: 0 } });
      return { neon: r.neon, terraceNeon: r.terraceNeon, tags: r.tags, agents: here };
    }
    const here = w.agents.filter(a => a.place === w.view), th = themeFor(w.view.slice(6));
    scene.renderFrame(sg, floorBg(th), w, t, th, { agents: here, npcs: w.npcs.filter(n => !lobbyKinds.includes(n.kind)), open: 0 });
    return { tags: [], agents: here };
  }
  // Runs a world for `sec` before its scene, unheard, so smoke and cards are already there.
  function preroll(w, t, sec) { for (let i = Math.round(sec / STEP); i > 0; i--) step(w, t - i * STEP, true); }

  // ---------- camera: a whole scale and whole output pixels, so the pixel art never shimmers ----------
  const ease = k => (k <= 0 ? 0 : k >= 1 ? 1 : k * k * (3 - 2 * k));
  const pan = (t, from, to, t0, t1) => from + (to - from) * ease((t - t0) / (t1 - t0));
  const camera = (s, x, y) => ({ s, ox: Math.round(-x * s), oy: Math.round(-y * s) });
  const px = (cam, x, y) => [cam.ox + x * cam.s, cam.oy + y * cam.s];

  const tagColor = { alert: '#ff8b7b', gold: '#ffd45c', dim: '#b9b4c8' };
  function drawTags(cam, shown) {
    const figures = shown.agents.filter(a => !a.info.hideTag).map(a => {
      const alert = agentsJs.calls(a) && !a.walking, balloon = scene.badgeFor(a, 0) !== null;
      return { name: a.label, x: a.x, y: a.y - 33, balloon, crowd: a.state, alert, walking: a.walking, rise: balloon ? 12 : 0,
        cls: alert ? 'alert' : a.state === 'boss' ? 'gold' : '' };
    });
    const font = Math.min(24, 6 * cam.s), worldPx = font / cam.s;
    const metrics = { measure: s => measureIn(silk)(s, font) / cam.s, h: worldPx + 1, width: W };
    labels.layoutTags(figures, metrics).forEach((tag, i) => {
      if (!tag) return;
      const [x, y] = px(cam, tag.x, tag.y);
      outlined(tag.text, x, y - font / 2, silk(font), tagColor[figures[i].cls] ?? '#f7e7c6', 'center', 7);
    });
    for (const tag of shown.tags) {
      const classes = (tag.cls || '').split(' ');
      const [x, y] = px(cam, tag.x, tag.y);
      const color = tagColor[classes.find(c => tagColor[c])] ?? '#f7e7c6';
      outlined(tag.text, x, y, silk(5 * cam.s), color, classes.includes('l') ? 'left' : classes.includes('r') ? 'right' : 'center', 5);
    }
  }

  function drawPopups(cam, w, t) {
    for (const p of w.popups) {
      const age = t - p.born, life = p.life ?? 1.8;
      if (age < 0 || age > life) continue;
      const [x, y] = px(cam, p.x, p.y);
      g.save(); g.globalAlpha = fadeAt(age, life, 0.2);
      const pop = Math.round(p.px * (1 + 0.25 * Math.max(0, 1 - age / 0.25)));
      // Kept whole inside the frame: half its width from either edge at least.
      const half = measureIn(pixelify)(p.text, pop) / 2 + 24;
      outlined(p.text, Math.max(half, Math.min(size - half, x)), y - age * 18, pixelify(pop), p.color, 'center', 12);
      g.restore();
    }
  }

  function compose(cam, w, shown, t) {
    g.imageSmoothingEnabled = false;
    g.fillStyle = '#080b1a'; g.fillRect(0, 0, size, size);
    g.drawImage(stage, cam.ox, cam.oy, W * cam.s, H * cam.s);
    if (shown.neon && w.view === 'lobby') {
      logo(...px(cam, ...shown.neon), 12 * cam.s, '#ffe0ef', 1);
      const [x, y] = px(cam, ...shown.terraceNeon);
      outlined(tr('neon.terrace'), x, y, pixelify(8 * cam.s), '#ffe0ef');
    }
    drawTags(cam, shown);
    drawPopups(cam, w, t);
  }

  // ---------- the scenes: each is { world, at(local, t) } ----------
  const worker = (name, lk, project, info) => [name, 'work', lk, project, info];
  const LOOKS = {
    a: look('opus', 0, 1, 'long', 'qipao'), b: look('opus', 2, 0, 'spiky', 'jacket'), c: look('sonnet', 4, 4, 'bun', 'shirt', { glasses: true }),
    d: look('sonnet', 3, 0, 'short', 'shirt', { accent: '#f0c050' }), e: look('opus', 0, 6, 'long', 'dress'), f: look('sonnet', 1, 1, 'short', 'jacket', { tie: '#1f6b45' }),
    h: look('haiku', 1, 2, 'short', 'shirt'), i: look('haiku', 4, 5, 'bob', 'dress'),
    boss: look('fable', 0, 3, 'short', 'jacket', { beard: true, accent: '#efe6d6', tie: '#7a1c16' }),
  };
  const smokers = demo.DEMO_CAST.map(e => e[2]);

  // A building with people in it, seen from the street.
  const street = () => world('facade', [
    worker('a', LOOKS.a, 'webshop'), worker('b', LOOKS.b, 'api'), worker('c', LOOKS.c, 'mobile'), worker('d', LOOKS.d, 'docs'),
    worker('e', LOOKS.e, 'api'), worker('f', LOOKS.f, 'webshop'), ['g', 'smoke', smokers[13], 'api'], ['h', 'smoke', smokers[14], 'docs'],
    ['i', 'queue', smokers[0], 'webshop'], ['j', 'queue', smokers[1], 'docs'],
  ]);

  const SCENES = {
    building(sc) {
      const w = street();
      let lit = false, buzzed = false;
      return {
        world: w,
        // The sign stutters on between 1 and 2.4 s.
        neonAt: l => l > 2.4 || (l > 1 && [1, 0, 0, 1, 0, 1, 1, 0, 1, 1][Math.floor((l - 1) * 8) % 10] === 1),
        at(l) {
          if (l >= 1 && !buzzed) { buzzed = true; sfx.buzz(); }
          if (l >= 2.4 && !lit) { lit = true; sfx.lift(); }
          return camera(3, pan(l, 76, 101, 0, sc.dur), -36);
        },
        over(cam, shown, l) {
          const on = this.neonAt(l);
          logo(...px(cam, shown.neon[0], shown.neon[1] - 2), 54, on ? '#ffe0ef' : '#6a4a5a', on ? 1 : 0);
          const a = fadeAt(l - 2.2, sc.dur - 2.2);
          const second = sc.title.split(' · ')[1]; // the first half is the logotype
          logo(size / 2, 72, 120, '#ffd45c', 0, a);
          g.save(); g.globalAlpha = a;
          const fit = layoutCaption(second, measureIn(pixelify), { maxWidth: size - 2 * margin, maxLines: 1 });
          outlined(second, size / 2, 160, pixelify(fit.size), '#f7e7c6', 'center', 10);
          g.restore();
        },
      };
    },

    reception(sc) {
      const w = world('lobby', [['deploy', 'queue', smokers[0], 'webshop'], ['docs', 'queue', smokers[1], 'docs']]);
      for (const a of w.agents) a.info.hideTag = true;
      const request = 'arruma o arredondamento das notas';
      let typed = 0, sent = false, room = null, onFloor = false;
      const SEND = 2.8, OPEN = 3.3, CUT = 5.4;
      return {
        world: w,
        at(l) {
          const n = Math.max(0, Math.min(request.length, Math.floor((l - 0.5) * 17)));
          if (n > typed) { if (Math.floor(n / 3) > Math.floor(typed / 3)) sfx.pop(); typed = n; }
          if (l >= SEND && !sent) { sent = true; sfx.send(); w.ringUntil = sc.start + l + 1; }
          if (l >= OPEN && !room) {
            room = join(w, worker('bug-notas', LOOKS.f, 'api'));
            agentsJs.walkIn(w, room, 'work');
            room.x = 30;
            sfx.pop();
          }
          if (l >= CUT && !onFloor) {
            onFloor = true;
            sfx.lift();
            w.agents.length = 0;
            join(w, worker('nf-bug', LOOKS.a, 'api'));
            join(w, worker('api-pix', LOOKS.b, 'api'));
            room = join(w, worker('bug-notas', LOOKS.f, 'api'));
            const [tx, ty] = [room.x, room.y];
            const [dx, dy] = places.FLOOR.elevator.door;
            Object.assign(room, { x: dx, y: dy, walking: true, path: [[dx, places.FLOOR.aisleY], [tx, places.FLOOR.aisleY], [tx, ty]] });
            setView(w, 'floor:api');
            w.popups.push({ x: 150, y: 140, text: 'sala aberta · api', born: sc.start + l, life: 2.8, color: '#5fd39a', px: 56 });
          }
          if (onFloor) return camera(4, pan(l, 0, 56, CUT, sc.dur), 50);
          return camera(5, pan(l, 136, 52, SEND, SEND + 1.4), 108);
        },
        bare: () => !onFloor,
        // A room that just opened hurries.
        hurry: () => (room?.walking ? 0.5 : 0),
        over(cam, shown, l) {
          if (l >= CUT) return;
          const desk = w.npcs.find(n => n.kind === 'maitre');
          const [dx, dy] = px(cam, desk.x, desk.y - 36);
          const text = request.slice(0, typed);
          if (l < OPEN) {
            g.save(); g.globalAlpha = fadeAt(l - 0.2, OPEN - 0.2, 0.2);
            box(90, 300, size - 180, 96, '#24100b', sent ? '#5fd39a' : '#d9a441');
            outlined(text + (!sent && Math.floor(l * 3) % 2 ? '_' : ''), 120, 348, pixelify(46), '#f7e7c6', 'left');
            outlined('você, na recepção', 96, 262, silk(32), '#ffd45c', 'left', 8);
            g.restore();
          } else {
            g.save(); g.globalAlpha = fadeAt(l - OPEN, CUT - OPEN + 0.5, 0.25);
            const bx = Math.max(60, Math.min(size - 700, dx - 320)), by = dy - 190;
            box(bx, by, 640, 140, '#f7e7c6', '#140b08');
            g.fillStyle = '#140b08'; g.font = pixelify(46); g.textAlign = 'center'; g.textBaseline = 'middle';
            g.fillText('vai para o andar api,', bx + 320, by + 44);
            g.fillText('numa sala nova: bug-notas', bx + 320, by + 98);
            g.restore();
          }
        },
      };
    },

    work(sc) {
      const w = world('floor:webshop', [
        worker('checkout', LOOKS.e, 'webshop'), worker('login', LOOKS.b, 'webshop'), worker('busca', LOOKS.c, 'webshop'),
        worker('e2e', LOOKS.d, 'webshop'), worker('lint', LOOKS.a, 'webshop'),
        ['leitor', 'slot', LOOKS.h, 'webshop'], ['revisor', 'slot', LOOKS.i, 'webshop'],
        ['chefe', 'boss', LOOKS.boss, 'webshop'],
      ]);
      const done = new Set();
      const once = (key, when, l, fn) => { if (l >= when && !done.has(key)) { done.add(key); fn(); } };
      return {
        world: w,
        at(l, t) {
          once('spin0', 2.4, l, () => { slots.startSpin(w.slots[0], t, true, w.rng); sfx.thunk(); });
          once('spin1', 4.6, l, () => { slots.startSpin(w.slots[1], t, true, w.rng); sfx.thunk(); });
          return camera(4, pan(l, 92, 288, 1.6, 5.8), 44);
        },
      };
    },

    smoke(sc) {
      const w = world('lobby', smokers.slice(2, 10).map((lk, i) => [`pausa-${i}`, 'smoke', lk, 'api', { hideTag: true }]));
      return { world: w, preroll: 8, at: l => camera(5, pan(l, 180, 340, 0, sc.dur), 10) };
    },

    pass(sc) {
      const w = world('floor:api', [
        ['checkout', 'whisky', LOOKS.e, 'api', { pass: { state: 'verifying' } }],
        worker('nf-bug', LOOKS.a, 'api'), worker('api-pix', LOOKS.b, 'api'),
      ]);
      const star = w.agents[0];
      const done = new Set();
      const once = (key, when, l, fn) => { if (l >= when && !done.has(key)) { done.add(key); fn(); } };
      const shout = (text, color, t, x, y, life = 1.8) => w.popups.push({ x, y, text, born: t, life, color, px: 96 });
      let speed = 0;
      const ISSUES = 2.2, AGAIN = 5.2, PASS = 6.4, MERGE = 7.2;
      return {
        world: w,
        hurry: () => speed,
        at(l, t) {
          once('check', 0.3, l, () => sfx.pop());
          once('issues', ISSUES, l, () => {
            star.info.pass = { state: 'issues' };
            sfx.buzz();
            shout('ISSUES', '#ff8b7b', t, star.x - 30, 168);
            speed = 1.8;
            agentsJs.go(w, star, 'work');
          });
          once('again', AGAIN, l, () => { star.info.pass = { state: 'verifying' }; sfx.pop(); });
          once('pass', PASS, l, () => { shout('PASS', '#5fd39a', t, star.x, 168, MERGE - PASS); sfx.send(); });
          once('merge', MERGE, l, () => {
            star.info.pass = { state: 'merged' };
            sim.celebrate(w, w.view, t, hooks(w, t, false));
            w.cheerUntil = t + 2.5;
            speed = 1;
            agentsJs.go(w, star, 'dance');
          });
          // The fireworks up close first, then wide: the dance floor and their window in one picture.
          if (l >= MERGE + 1.5) return camera(3, 216, -36);
          if (l >= MERGE) return camera(4, 306, pan(l, -30, -14, MERGE, MERGE + 1.5));
          return camera(4, pan(l, 300, 120, ISSUES, ISSUES + 2.4), 54);
        },
      };
    },

    hold(sc) {
      const w = world('floor:docs', [
        worker('juiz', LOOKS.c, 'docs', { pass: { state: 'held' } }),
        worker('digest', LOOKS.d, 'docs'), worker('site', LOOKS.a, 'docs'),
      ]);
      const held = w.agents[0];
      let rung = false, again = false;
      return {
        world: w,
        at(l, t) {
          if (!rung) {
            rung = true;
            sim.ringNow(w, t, sfx);
            w.popups.push({ x: held.x + 40, y: 150, text: 'PR retido: muda o juiz', born: t, life: sc.dur, color: '#ff8b7b', px: 64 });
          }
          if (l >= 1.9 && !again) { again = true; sim.ringNow(w, t, sfx); }
          return camera(5, pan(l, held.x - 100, held.x - 76, 0, sc.dur), 90);
        },
      };
    },

    closing(sc) {
      const w = street();
      let rung = false;
      return {
        world: w,
        at(l) {
          if (!rung) { rung = true; sfx.jackpot(); }
          return camera(3, pan(l, 101, 88, 0, sc.dur), -36);
        },
        over(cam, shown, l) {
          g.fillStyle = 'rgba(8,6,16,.72)'; g.fillRect(0, 0, size, size);
          const a = Math.min(1, l / 0.4);
          const y = sc.card ? 250 : 420;
          logo(size / 2, y, 190, '#ffe0ef', 1, a);
          g.save(); g.globalAlpha = a;
          if (sc.card) {
            box(110, 440, size - 220, 90 + sc.card.length * 96, '#24100b', '#d9a441');
            sc.card.forEach((line, i) => {
              const fit = layoutCaption(line, measureIn(pixelify), { maxWidth: size - 300, maxSize: 84, maxLines: 1 });
              outlined(line, size / 2, 530 + i * 96, pixelify(fit.size), i ? '#f7e7c6' : '#ffd45c');
            });
          }
          const fit = layoutCaption(sc.url, measureIn(pixelify), { maxWidth: size - 2 * margin, maxSize: 72, maxLines: 1 });
          outlined(sc.url, size / 2, sc.card ? 850 : 680, pixelify(fit.size), '#ffd45c', 'center', 10);
          g.restore();
        },
      };
    },
  };

  let current = null, index = -1, cam = null, shown = null, next = 0;
  window.__promo = {
    frames,
    frame(i) {
      if (i !== next++) throw new Error(`frame ${i} out of order`);
      const t = i / fps;
      now = t;
      const sc = scenes[index + 1];
      if (sc && i >= Math.round(sc.start * fps)) {
        index++;
        current = SCENES[sc.id](sc);
        preroll(current.world, t, current.preroll ?? 3);
      }
      const active = scenes[index], local = (i - Math.round(active.start * fps)) / fps;
      music.tick();
      const w = current.world;
      cam = current.at(local, t);
      if ((i - Math.round(active.start * fps)) % perStep === 0) {
        const extra = current.hurry?.() ?? 0;
        if (extra) agentsJs.stepAgents(w.agents, STEP * extra, t);
        shown = step(w, t, false, current.neonAt?.(local) ?? true);
      }
      compose(cam, w, current.bare?.() ? { ...shown, tags: [] } : shown, t);
      current.over?.(cam, shown, local);
      if (active.caption) caption(active.caption, fadeAt(local - 0.2, active.dur - 0.3), current.world.here !== null);
      // In from black, and out to it.
      const black = 1 - fadeAt(t, total, 0.6);
      if (black > 0) { g.fillStyle = `rgba(0,0,0,${black})`; g.fillRect(0, 0, size, size); }
      return out.toDataURL('image/png');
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
      const gain = 0.8 / peak, data = new DataView(new ArrayBuffer(44 + buf.length * 4));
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
  for (const s of scenes) if (s.caption) layoutCaption(s.caption, measureIn(silk), { maxWidth: size - 2 * margin });
  return frames;
}

// ---------- the run ----------

const bytes = dataUrl => Buffer.from(dataUrl.slice(dataUrl.indexOf(',') + 1), 'base64');
const BITEXACT = ['-map_metadata', '-1', '-fflags', '+bitexact', '-flags:v', '+bitexact', '-flags:a', '+bitexact'];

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
    await page.goto(server.url, { waitUntil: 'load' }); // sets the access cookie
    // banner.html is a page of the lounge with its stylesheet and no running lounge of its own.
    await page.goto(`${origin}/banner.html`, { waitUntil: 'load' });
    await fontsReady(page);
    const frames = await page.evaluate(installStage, { scenes, size: SIZE, fps: FPS, margin: MARGIN,
      layoutSource: layoutCaption.toString(), fadeSource: fadeAt.toString() });

    const silent = join(tmp, 'video.mp4');
    // Frames go straight to ffmpeg: a few thousand PNGs would not need to touch the disk.
    const ff = spawn('ffmpeg', ['-v', 'error', '-y', '-f', 'image2pipe', '-framerate', String(FPS), '-c:v', 'png', '-i', '-',
      '-vf', 'scale=out_color_matrix=bt709,format=yuv420p', '-c:v', 'libx264', '-crf', '17', '-preset', 'slow',
      '-colorspace', 'bt709', '-color_primaries', 'bt709', '-color_trc', 'bt709', ...BITEXACT, silent], { stdio: ['pipe', 'inherit', 'inherit'] });
    const closed = once(ff, 'close');
    ff.stdin.on('error', () => {}); // ffmpeg's own exit code says what happened
    for (let i = 0; i < frames; i++) {
      const png = bytes(await page.evaluate(n => window.__promo.frame(n), i));
      if (ff.exitCode !== null) break;
      if (!ff.stdin.write(png)) await Promise.race([once(ff.stdin, 'drain'), closed]);
      if (i % (FPS * 5) === 0) console.log(`  frame ${i} of ${frames}`);
    }
    ff.stdin.end();
    const [status] = await closed;
    if (status !== 0) throw new CaptureError(`ffmpeg failed while encoding the frames (exit ${status})`);

    const wav = join(tmp, 'audio.wav');
    writeFileSync(wav, bytes(await page.evaluate(() => window.__promo.audio())));
    const mux = spawnSync('ffmpeg', ['-v', 'error', '-y', '-i', silent, '-i', wav, '-c:v', 'copy', '-c:a', 'aac', '-b:a', '192k',
      ...BITEXACT, '-movflags', '+faststart', '-shortest', file], { encoding: 'utf8' });
    if (mux.status !== 0) throw new CaptureError(`ffmpeg failed: ${mux.stderr || mux.error}`);
    if (errors.length) throw new CaptureError(`page error: ${errors.join('; ')}`);
    if (strays.length) throw new CaptureError(`the page requested non-local URLs: ${strays.join(', ')}`);
    console.log(`  ${file}  ${statSync(file).size} bytes, ${frames} frames @ ${FPS} fps`);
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
