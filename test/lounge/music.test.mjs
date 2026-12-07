import { test } from 'node:test';
import assert from 'node:assert/strict';
import { STYLE_IDS, SONGS, VOICES, chordOf, styleBar, advance, MusicController } from '../../lounge/js/music.js';
import { mulberry32 } from '../../lounge/js/rng.js';

const near = (a, b, eps = 0.01) => Math.abs(a - b) <= eps;
const BARS = [0, 1, 2, 3, 4, 7, 13, 42];
const NOTE_NAMES = { C: 0, D: 2, E: 4, F: 5, G: 7, A: 9, B: 11 };
const pc = m => ((m % 12) + 12) % 12;
const each = fn => { for (const style of STYLE_IDS) SONGS[style].forEach((song, i) => fn(style, song, i)); };

test('six styles, one per floor theme', () => {
  assert.deepEqual([...STYLE_IDS], ['lounge', 'house', 'jazz', 'exotica', 'citypop', 'bossa']);
  assert.deepEqual(Object.keys(SONGS).sort(), [...STYLE_IDS].sort());
});

test('chordOf parses the root and quality of a chord symbol', () => {
  assert.deepEqual(chordOf('Dm7'), { root: 2, tones: [0, 3, 7, 10], scale: [0, 2, 3, 5, 7, 9, 10] });
  assert.deepEqual(chordOf('Cmaj7').tones, [0, 4, 7, 11]);
  assert.deepEqual(chordOf('G7').scale, [0, 2, 4, 5, 7, 9, 10]);
  assert.equal(chordOf('F#m7b5').root, 6);
  assert.deepEqual(chordOf('F#m7b5').tones, [0, 3, 6, 10]);
  assert.equal(chordOf('Bb').root, 10);
  assert.deepEqual(chordOf('Bb').tones, [0, 4, 7, 12]);
  assert.ok(chordOf('E7b9').scale.includes(1), 'a flat nine in the scale');
  for (const bad of ['H7', 'Cmaj13#11', '', undefined, 'constructor']) assert.equal(chordOf(bad), null, String(bad));
});

test('every style has at least 3 songs, each with a sane tempo, a valid progression and 8 to 16 bars', () => {
  for (const style of STYLE_IDS) {
    const songs = SONGS[style];
    assert.ok(songs.length >= 3, `${style}: ${songs.length} songs`);
    const shapes = new Set();
    for (const song of songs) {
      const at = `${style}/${song.name}`;
      assert.ok(typeof song.name === 'string' && song.name.length > 0, at);
      assert.ok(Number.isInteger(song.bpm) && song.bpm >= 60 && song.bpm <= 150, `${at}: bpm ${song.bpm}`);
      assert.ok(Number.isInteger(song.bars) && song.bars >= 8 && song.bars <= 16, `${at}: bars ${song.bars}`);
      assert.ok(song.progression.length > 0 && song.bars % song.progression.length === 0, `${at}: progression fits the bars`);
      for (const sym of song.progression) assert.ok(chordOf(sym), `${at}: chord ${sym}`);
      assert.ok(Number.isInteger(song.seed), `${at}: seed`);
      shapes.add(`${song.bpm}|${song.progression.join(' ')}`);
    }
    assert.equal(shapes.size, songs.length, `${style}: no two songs alike`);
  }
});

test('styleBar: every song yields well-formed events inside the bar, with a bass', () => {
  each((style, song, i) => {
    for (const seed of [1, 7]) {
      const rng = mulberry32(seed);
      for (const bar of [...BARS, song.bars - 1]) {
        const evs = styleBar(style, i, bar, rng);
        const at = `${style}/${song.name} bar ${bar}`;
        assert.ok(evs.length > 0, at);
        for (const e of evs) {
          assert.ok(VOICES.includes(e.voice), `${at}: voice ${e.voice}`);
          assert.ok(e.at >= 0 && e.at < 4, `${at}: at ${e.at}`);
          assert.ok(e.dur > 0 && e.vel > 0 && e.vel <= 1, `${at}: dur/vel ${e.voice}`);
          if ('midi' in e) assert.ok(Number.isInteger(e.midi) && e.midi >= 28 && e.midi <= 96, `${at}: midi ${e.midi} ${e.voice}`);
        }
        assert.ok(evs.some(e => e.voice === 'bass' || e.voice === 'slap' || e.voice === 'thumb'), `${at}: a bass line`);
        for (let k = 1; k < evs.length; k++) assert.ok(evs[k - 1].at <= evs[k].at, `${at}: sorted`);
      }
    }
  });
});

test('styleBar is deterministic for the same style, song, bar and seed, and songs differ', () => {
  each((style, song, i) => {
    for (const bar of [0, 3, song.bars - 1]) assert.deepEqual(styleBar(style, i, bar, mulberry32(11)), styleBar(style, i, bar, mulberry32(11)), `${style}/${song.name} ${bar}`);
  });
  for (const style of STYLE_IDS) {
    const bars = SONGS[style].map((_, i) => JSON.stringify([0, 1, 2, 3].map(b => styleBar(style, i, b, mulberry32(3)))));
    assert.equal(new Set(bars).size, bars.length, `${style}: each song sounds different`);
  }
});

test('the melody of a song comes back the same each time the song plays', () => {
  each((style, song, i) => {
    const tune = (bar, seed) => styleBar(style, i, bar, mulberry32(seed)).filter(e => e.voice === 'flute' || e.voice === 'vibe').map(e => [e.at, e.midi]);
    if (style === 'lounge' || style === 'exotica') assert.deepEqual(tune(0, 1), tune(0, 2), `${style}/${song.name}: the head is composed, not rolled`);
  });
});

test('styleBar: the playback rng still varies the groove', () => {
  for (const style of STYLE_IDS) {
    const runs = new Set([1, 2, 3, 4, 5].map(seed => JSON.stringify(styleBar(style, 0, 1, mulberry32(seed)))));
    assert.ok(runs.size > 1, style);
  }
});

test('house: four-on-the-floor kick and off-beat hats in every song', () => {
  SONGS.house.forEach((song, i) => {
    const rng = mulberry32(5);
    for (const bar of BARS) {
      const evs = styleBar('house', i, bar, rng);
      assert.deepEqual(evs.filter(e => e.voice === 'kick').map(e => e.at), [0, 1, 2, 3], song.name);
      assert.deepEqual(evs.filter(e => e.voice === 'hat').map(e => e.at), [0.5, 1.5, 2.5, 3.5], song.name);
    }
  });
});

test('jazz: walking bass on every beat and a swung ride in every song', () => {
  SONGS.jazz.forEach((song, i) => {
    for (const seed of [1, 2, 3, 99]) {
      const rng = mulberry32(seed);
      for (const bar of BARS) {
        const evs = styleBar('jazz', i, bar, rng);
        const bass = evs.filter(e => e.voice === 'bass');
        assert.deepEqual(bass.map(e => e.at), [0, 1, 2, 3], `${song.name} bar ${bar}: walking bass`);
        for (const b of bass) assert.ok(b.midi >= 33 && b.midi <= 55, `${song.name} bar ${bar}: bass midi ${b.midi}`);
        assert.ok(evs.filter(e => e.voice === 'ride').some(e => near(e.at % 1, 2 / 3)), `${song.name} bar ${bar}: swung ride`);
      }
    }
  });
});

test('lounge: a pentatonic melody in the key of the song over soft chords, gently swung', () => {
  SONGS.lounge.forEach((song, i) => {
    const key = NOTE_NAMES[song.key[0]] + (song.key[1] === 'b' ? -1 : song.key[1] === '#' ? 1 : 0);
    let melody = 0;
    for (let bar = 0; bar < song.bars; bar++) {
      const evs = styleBar('lounge', i, bar, mulberry32(bar + 1));
      for (const e of evs.filter(e => e.voice === 'flute' || e.voice === 'pluck')) {
        melody++;
        assert.ok([0, 2, 4, 7, 9].includes(pc(e.midi - key)), `${song.name} bar ${bar}: ${e.midi} outside ${song.key} pentatonic`);
      }
      assert.ok(evs.some(e => e.voice === 'pad'), `${song.name} bar ${bar}: soft chords`);
      assert.ok(evs.every(e => !(e.voice === 'kick')), 'no kick drum in the lounge');
    }
    assert.ok(melody >= song.bars * 2, `${song.name}: a melody`);
  });
});

test('exotica: mallets, bongos and lush chords, slow', () => {
  SONGS.exotica.forEach((song, i) => {
    assert.ok(song.bpm <= 96, `${song.name}: slow`);
    const voices = new Set();
    for (let bar = 0; bar < song.bars; bar++) for (const e of styleBar('exotica', i, bar, mulberry32(bar))) voices.add(e.voice);
    for (const v of ['vibe', 'marimba', 'bongo', 'pad']) assert.ok(voices.has(v), `${song.name}: ${v}`);
  });
});

test('city pop: electric piano, slap bass, kick on every beat, backbeat, mid tempo', () => {
  SONGS.citypop.forEach((song, i) => {
    assert.ok(song.bpm >= 96 && song.bpm <= 120, `${song.name}: mid tempo ${song.bpm}`);
    for (const bar of BARS) {
      const evs = styleBar('citypop', i, bar, mulberry32(bar));
      assert.deepEqual(evs.filter(e => e.voice === 'kick').map(e => e.at).filter(Number.isInteger), [0, 1, 2, 3], `${song.name} bar ${bar}: kick`);
      assert.deepEqual(evs.filter(e => e.voice === 'snare').map(e => e.at), [1, 3], `${song.name} bar ${bar}: backbeat`);
      assert.ok(evs.some(e => e.voice === 'epiano'), `${song.name} bar ${bar}: electric piano`);
      assert.ok(evs.some(e => e.voice === 'slap'), `${song.name} bar ${bar}: slap bass`);
    }
  });
});

test('bossa nova: nylon chords on the bossa rhythm over a thumb bass on 1 and 3, brushes and rim', () => {
  SONGS.bossa.forEach((song, i) => {
    const hits = [];
    for (const bar of [0, 1]) {
      const evs = styleBar('bossa', i, bar, mulberry32(bar));
      assert.deepEqual(evs.filter(e => e.voice === 'thumb').map(e => e.at), [0, 2], `${song.name} bar ${bar}: thumb`);
      hits.push([...new Set(evs.filter(e => e.voice === 'nylon').map(e => e.at))]);
      assert.ok(evs.some(e => e.voice === 'brush') && evs.some(e => e.voice === 'rim'), `${song.name}: brush and rim`);
    }
    assert.deepEqual(hits, [[0, 1.5, 3], [1, 2.5]], `${song.name}: the two-bar bossa pattern`);
  });
});

test('advance walks a song bar by bar, then the next song of the style, wrapping around', () => {
  const n = SONGS.lounge.length, first = SONGS.lounge[0].bars, last = SONGS.lounge[n - 1].bars;
  assert.deepEqual(advance('lounge', { song: 0, bar: 0 }), { song: 0, bar: 1 });
  assert.deepEqual(advance('lounge', { song: 0, bar: first - 1 }), { song: 1, bar: 0 });
  assert.deepEqual(advance('lounge', { song: n - 1, bar: last - 1 }), { song: 0, bar: 0 }, 'wraps to the first song');
});

// Minimal WebAudio stand-in: counts oscillators and records what is started.
function fakeCtx({ resumes = true } = {}) {
  const param = v => ({
    value: v,
    setValueAtTime() {}, linearRampToValueAtTime() {}, exponentialRampToValueAtTime() {},
    setTargetAtTime() {}, cancelScheduledValues() {},
  });
  const node = extra => {
    const n = { connectedTo: null, disconnects: 0, ...extra };
    n.connect = t => { n.connectedTo = t; return t; };
    n.disconnect = () => { n.disconnects++; };
    return n;
  };
  const ctx = {
    state: 'suspended', currentTime: 0, sampleRate: 8000, destination: node(),
    oscillators: 0, started: 0, resumeCalls: 0, startTimes: [],
    resume() { ctx.resumeCalls++; if (resumes) ctx.state = 'running'; return Promise.resolve(); },
    gains: [], listeners: [],
    addEventListener(type, fn) { if (type === 'statechange') ctx.listeners.push(fn); },
    becomes(state) { ctx.state = state; ctx.listeners.forEach(fn => fn()); },
    createGain: () => { const g = node({ gain: param(1) }); ctx.gains.push(g); return g; },
    createBiquadFilter: () => node({ type: 'lowpass', frequency: param(350), Q: param(1) }),
    createOscillator: () => { ctx.oscillators++; return node({ type: 'sine', frequency: param(440), detune: param(0), start(t) { ctx.started++; ctx.startTimes.push(t); }, stop() {} }); },
    createBuffer: (ch, len) => ({ getChannelData: () => new Float32Array(len) }),
    createBufferSource: () => node({ buffer: null, playbackRate: param(1), start(t) { ctx.started++; ctx.startTimes.push(t); }, stop() {} }),
  };
  return ctx;
}

// With `defer`, timeouts wait in `pending` until the test runs them.
function fakeTimers({ defer = false } = {}) {
  const live = new Set(), pending = [];
  return {
    live, pending,
    setInterval(fn, ms) { const h = { fn, ms }; live.add(h); return h; },
    clearInterval(h) { live.delete(h); },
    setTimeout(fn, ms) { if (defer) pending.push({ fn, ms }); else fn(); return 0; },
  };
}

test('MusicController: no AudioContext is created before the first gesture, and only one after', () => {
  const ctx = fakeCtx();
  let made = 0;
  const m = new MusicController(() => { made++; return ctx; }, { timers: fakeTimers() });
  m.setStyle('jazz');
  m.tick();
  m.setVolume(0.3);
  assert.equal(made, 0, 'setStyle, tick and setVolume never create the context');
  m.onGesture();
  assert.equal(made, 1);
  m.onGesture(); m.onGesture(); m.tick();
  assert.equal(made, 1, 'repeated gestures reuse the same context');
  m.setStyle('off');
});

test('MusicController: fast style switching keeps one timer, fades and disconnects the old bus', () => {
  const ctx = fakeCtx();
  const timers = fakeTimers({ defer: true });
  const { pending } = timers;
  const m = new MusicController(() => ctx, { rng: mulberry32(9), timers });
  m.onGesture();
  const master = ctx.gains[0];
  const busesNow = () => ctx.gains.filter(g => g.connectedTo === master);

  m.setStyle('jazz'); m.tick();
  const [jazzBus] = busesNow();
  assert.ok(jazzBus, 'jazz plays on its own bus');
  m.setStyle('house'); m.tick();
  const houseBus = busesNow().find(b => b !== jazzBus);
  assert.ok(houseBus, 'house gets a new bus');
  assert.equal(jazzBus.disconnects, 0, 'old bus still connected while it fades');
  assert.ok(pending.length === 1 && pending[0].ms >= 300, 'disconnect waits for the fade');
  pending.shift().fn();
  assert.equal(jazzBus.disconnects, 1, 'old bus disconnected after the fade');

  const notesBefore = ctx.gains.length;
  for (; ctx.currentTime < 3; ctx.currentTime += 0.025) m.tick();
  const newNotes = ctx.gains.slice(notesBefore);
  assert.ok(newNotes.length > 0);
  assert.ok(newNotes.every(g => g.connectedTo === houseBus), 'no notes routed to the old bus after the switch');

  m.setStyle('jazz'); m.tick();
  assert.equal(timers.live.size, 1, 'one live interval after jazz -> house -> jazz');
  const jazzBus2 = busesNow().find(b => b !== jazzBus && b !== houseBus);
  assert.ok(jazzBus2, 'returning to jazz starts a fresh session bus');
  pending.forEach(p => p.fn());
  assert.equal(houseBus.disconnects, 1);
  assert.equal(jazzBus2.disconnects, 0);
  m.setStyle('off');
  assert.equal(timers.live.size, 0);
});

test('MusicController: a style picked before the gesture stays silent, then starts on the gesture', () => {
  const ctx = fakeCtx();
  const timers = fakeTimers();
  const m = new MusicController(() => ctx, { rng: mulberry32(3), timers });
  assert.doesNotThrow(() => m.setStyle('jazz'));
  m.tick();
  assert.equal(ctx.oscillators, 0);
  assert.equal(ctx.started, 0);
  assert.equal(m.playing, false);

  m.onGesture();
  m.tick();
  assert.ok(ctx.oscillators >= 1, 'schedules oscillators after the gesture');
  assert.equal(m.playing, true);
  assert.equal(m.style, 'jazz');

  m.setStyle('off');
  assert.equal(m.playing, false);
  const before = ctx.started;
  ctx.currentTime = 4;
  m.tick();
  assert.equal(ctx.started, before, 'nothing new after off');
  assert.equal(timers.live.size, 0, 'scheduler timer cleared');
});

test('MusicController: the scheduler ticks every 25 ms and looks 100 ms ahead', () => {
  const ctx = fakeCtx();
  const timers = fakeTimers();
  const m = new MusicController(() => ctx, { rng: mulberry32(4), timers });
  m.onGesture();
  m.setStyle('house');
  assert.equal(timers.live.size, 1);
  assert.equal([...timers.live][0].ms, 25);
  m.tick();
  const first = ctx.started;
  assert.ok(first >= 1, 'downbeat kick inside the horizon');
  assert.ok(ctx.startTimes.every(t => t < 0.1), 'nothing beyond the 100 ms horizon');
  m.tick();
  assert.equal(ctx.started, first, 'no double scheduling at the same time');
  ctx.currentTime = 2;
  m.tick();
  assert.ok(ctx.started > first, 'keeps scheduling as time advances');
  assert.ok(ctx.startTimes.every(t => t < 2.1), 'still inside the horizon');
  m.setStyle('off');
});

test('MusicController: a suspended context schedules nothing until it actually runs', () => {
  const ctx = fakeCtx({ resumes: false });
  const timers = fakeTimers();
  const m = new MusicController(() => ctx, { timers });
  m.setStyle('house');
  m.onGesture();
  m.tick();
  assert.equal(ctx.oscillators, 0);
  assert.equal(m.playing, false);
  assert.ok(ctx.resumeCalls >= 1);
  ctx.state = 'running'; // resume() resolving later
  m.tick();
  assert.ok(ctx.oscillators >= 1, 'starts once the context runs');
  m.setStyle('off');
});

test('MusicController: no AudioContext available is harmless', () => {
  for (const make of [() => null, () => { throw new Error('no audio'); }]) {
    const timers = fakeTimers();
    const m = new MusicController(make, { timers });
    assert.doesNotThrow(() => { m.setStyle('jazz'); m.onGesture(); m.tick(); m.setVolume(0.3); });
    assert.equal(m.playing, false);
    assert.equal(m.beatPos(), null);
    m.setStyle('off');
  }
});

test('MusicController: volume is clamped to 0..1 and beatPos follows the audio clock', () => {
  const ctx = fakeCtx();
  const m = new MusicController(() => ctx, { timers: fakeTimers() });
  m.setVolume(2); assert.equal(m.volume, 1);
  m.setVolume(-1); assert.equal(m.volume, 0);
  m.setVolume(0.4); assert.equal(m.volume, 0.4);
  assert.equal(m.beatPos(), null, 'no beat before playing');
  m.onGesture(); m.setStyle('jazz'); m.tick();
  assert.equal(m.beatPos(), 0, 'clamped during the lead-in');
  ctx.currentTime = 1;
  const b0 = m.beatPos();
  ctx.currentTime += 60 / SONGS.jazz[0].bpm;
  assert.ok(near(m.beatPos() - b0, 1, 1e-6), 'one beat per 60/bpm seconds');
  m.setStyle('off');
});

test('MusicController: the theme default changes the style only while music is on', () => {
  const timers = fakeTimers();
  const m = new MusicController(() => fakeCtx(), { timers });
  m.setDefault('house');
  assert.equal(m.style, 'off', 'a default never turns music on');
  assert.equal(timers.live.size, 0, 'and starts no scheduler');
  m.pick('house');
  assert.equal(m.style, 'house');
  assert.equal(m.picked, false, "turning music on with the view's own style follows the theme");
  m.setDefault('jazz');
  assert.equal(m.style, 'jazz', "the next view's theme sets the style");
  m.setDefault('house');
  assert.equal(m.style, 'house');
  m.setDefault('nope');
  assert.equal(m.style, 'house', 'an unknown style is ignored');
  m.pick('off');
  m.setDefault('jazz');
  assert.equal(m.style, 'off', 'off stays off');
  assert.equal(timers.live.size, 0);
});

test('MusicController: a style picked by hand holds across views until the user picks again', () => {
  const m = new MusicController(() => fakeCtx(), { timers: fakeTimers() });
  m.setDefault('jazz');
  m.pick('house');
  assert.equal(m.picked, true, "a style other than the view's own is a hand pick");
  for (const d of ['jazz', 'house', 'jazz']) { m.setDefault(d); assert.equal(m.style, 'house'); }
  m.setDefault('house');
  m.pick('jazz');
  assert.equal(m.picked, true, 'picking again while on is still by hand');
  for (const d of ['house', 'jazz', 'house']) { m.setDefault(d); assert.equal(m.style, 'jazz'); }
  m.pick('off');
  assert.equal(m.picked, false, 'off lets the theme lead again');
  m.pick('house');
  assert.equal(m.picked, false, "back on with the view's own style");
  m.setDefault('jazz');
  assert.equal(m.style, 'jazz');
  m.pick('off');
});

test("MusicController: picking the view's own style follows the theme, turning on or already on", () => {
  const m = new MusicController(() => fakeCtx(), { timers: fakeTimers() });
  m.setDefault('house');
  m.pick('jazz');
  assert.equal(m.picked, true);
  m.pick('house');
  assert.equal(m.picked, false, "back to the view's own style while on: the theme leads again");
  m.setDefault('jazz');
  assert.equal(m.style, 'jazz');
  m.pick('jazz');
  assert.equal(m.picked, false, 'clicking the playing style when it is the default still follows');
  m.setDefault('house');
  assert.equal(m.style, 'house');
  m.pick('jazz');
  assert.equal(m.picked, true, 'any other style holds');
  m.setDefault('jazz');
  m.setDefault('house');
  assert.equal(m.style, 'jazz');
  m.pick('off');
  assert.equal(m.picked, false);
  assert.equal(m.style, 'off');
});

const runClock = (ctx, m, until, step = 0.025) => { for (; ctx.currentTime < until; ctx.currentTime += step) m.tick(); };
const songSecs = (style, i) => SONGS[style][i].bars * 4 * 60 / SONGS[style][i].bpm;

test('MusicController: every style plays its songs in order, each to its end, and wraps around', () => {
  for (const style of STYLE_IDS) {
    const ctx = fakeCtx();
    const m = new MusicController(() => ctx, { rng: mulberry32(2), timers: fakeTimers() });
    m.onGesture();
    m.setStyle(style);
    assert.equal(m.songIndex, null, 'no song before the first tick');
    m.tick();
    const heard = [m.songIndex];
    const n = SONGS[style].length;
    let total = 0;
    for (let i = 0; i < n; i++) total += songSecs(style, i);
    let last = -1;
    for (; ctx.currentTime < total + 1; ctx.currentTime += 0.05) {
      m.tick();
      if (m.songIndex !== heard[heard.length - 1]) heard.push(m.songIndex);
      const b = m.beatPos();
      assert.ok(b >= last, `${style}: beatPos never goes back (${b} after ${last})`);
      last = b;
    }
    assert.deepEqual(heard, [...Array(n).keys(), 0], style);
    m.setStyle('off');
  }
});

test('MusicController: every note starts silent, its gain at 0 until the envelope begins', () => {
  for (const style of STYLE_IDS) {
    const ctx = fakeCtx();
    const m = new MusicController(() => ctx, { rng: mulberry32(3), timers: fakeTimers() });
    m.onGesture(); m.setStyle(style);
    runClock(ctx, m, 4);
    const bus = m.session.bus;
    const notes = ctx.gains.filter(g => g.connectedTo === bus);
    assert.ok(notes.length > 0, `${style} played notes`);
    assert.deepEqual(notes.filter(g => g.gain.value !== 0).length, 0, `${style}: a note gain that does not start at 0 clicks`);
    m.setStyle('off');
  }
});

// The cutoff each stab is filtered at, as _play sets it, for a stab of the given beat length.
function stabCutoff(style, beatDur) {
  const ctx = fakeCtx();
  const cut = [];
  const make = ctx.createBiquadFilter;
  ctx.createBiquadFilter = () => { const f = make(); f.frequency.setValueAtTime = v => cut.push(v); return f; };
  const m = new MusicController(() => ctx, { rng: mulberry32(1), timers: fakeTimers() });
  m.onGesture(); m.setStyle(style); m.tick();
  cut.length = 0;
  m._play({ voice: 'stab', midi: 60, dur: 0.2, vel: 0.3, time: ctx.currentTime, beatDur }, m.session);
  m.setStyle('off');
  return cut;
}

test('a chord stab is filtered at its style\'s own cutoff, whatever the tempo', () => {
  for (const beatDur of [0.45, 0.6]) {
    assert.deepEqual(stabCutoff('house', beatDur), [1500], `house at ${beatDur} s a beat`);
    assert.deepEqual(stabCutoff('jazz', beatDur), [900], `jazz at ${beatDur} s a beat`);
  }
});

test('MusicController: a hidden page pauses the music and the visible page resumes the same song where it was', () => {
  const ctx = fakeCtx();
  const timers = fakeTimers({ defer: true });
  const m = new MusicController(() => ctx, { rng: mulberry32(5), timers });
  m.onGesture(); m.setStyle('jazz');
  runClock(ctx, m, 6);
  const song = m.songIndex, bus = m.session.bus, bar = m.session.bar, before = m.beatPos();
  assert.ok(bar > 0, 'some bars in');
  m.setHidden(true);
  assert.equal(timers.live.size, 0, 'no scheduler while hidden');
  assert.equal(m.beatPos(), null, 'silent');
  timers.pending.splice(0).forEach(p => p.fn());
  assert.equal(bus.disconnects, 1, 'what played fades out');
  const started = ctx.started;
  runClock(ctx, m, 40);
  assert.equal(ctx.started, started, 'nothing scheduled while hidden, even if a tick comes');
  m.setHidden(false);
  assert.equal(timers.live.size, 1, 'the scheduler is back');
  m.tick();
  assert.equal(m.songIndex, song, 'the same song');
  assert.equal(m.session.bar, bar + 1, 'from the bar after the last one scheduled');
  assert.ok(m.beatPos() >= before, 'beatPos does not go back');
  assert.ok(ctx.startTimes.slice(started).every(t => t >= ctx.currentTime), 'no late burst');
  m.setStyle('off');
});

test('MusicController: a style set while the page is hidden waits for the page to show, and starts its next song', () => {
  const ctx = fakeCtx();
  const timers = fakeTimers();
  const m = new MusicController(() => ctx, { rng: mulberry32(5), timers });
  m.onGesture();
  m.setHidden(true);
  m.setStyle('house');
  assert.equal(timers.live.size, 0);
  m.setHidden(false);
  assert.equal(timers.live.size, 1);
  m.tick();
  assert.equal(m.songIndex, 0);
  m.setHidden(true); m.setStyle('lounge'); m.setStyle('house'); m.setHidden(false); m.tick();
  assert.equal(m.songIndex, 1, 'a style change while hidden drops the paused place');
  m.setStyle('off');
});

test("MusicController: a song's tempo drives beatPos once it starts", () => {
  const ctx = fakeCtx();
  const m = new MusicController(() => ctx, { rng: mulberry32(2), timers: fakeTimers() });
  m.onGesture();
  m.setStyle('jazz');
  const s0 = songSecs('jazz', 0);
  runClock(ctx, m, s0 + 0.5);
  assert.equal(m.songIndex, 1);
  const b0 = m.beatPos();
  ctx.currentTime += 60 / SONGS.jazz[1].bpm;
  assert.ok(near(m.beatPos() - b0, 1, 1e-6), 'one beat per 60/bpm of the new song');
  m.setStyle('off');
});

test("MusicController: a style change starts the new style's next song", () => {
  const ctx = fakeCtx();
  const m = new MusicController(() => ctx, { rng: mulberry32(2), timers: fakeTimers() });
  m.onGesture();
  const now = (style) => { m.setStyle(style); ctx.currentTime += 0.5; m.tick(); return [style, m.songIndex]; };
  assert.deepEqual(
    [now('lounge'), now('house'), now('lounge'), now('house'), now('lounge'), now('lounge')],
    [['lounge', 0], ['house', 0], ['lounge', 1], ['house', 1], ['lounge', 2], ['lounge', 2]],
    'setting the style that already plays changes nothing',
  );
  m.setStyle('off'); now('lounge');
  assert.equal(m.songIndex, 3 % SONGS.lounge.length, 'off and on again: the next song, wrapping');
  m.setStyle('off');
});

test('MusicController: after a long stall it skips ahead across songs without a burst of late notes', () => {
  const ctx = fakeCtx();
  const m = new MusicController(() => ctx, { rng: mulberry32(8), timers: fakeTimers() });
  m.onGesture();
  m.setStyle('bossa');
  m.tick();
  const before = ctx.startTimes.length;
  ctx.currentTime = 1000;
  m.tick();
  const late = ctx.startTimes.slice(before).filter(t => t < 1000 - 0.02);
  assert.deepEqual(late, []);
  assert.ok(m.songIndex >= 0 && m.songIndex < SONGS.bossa.length);
  runClock(ctx, m, 1003);
  assert.ok(ctx.startTimes.length > before, 'keeps playing');
  m.setStyle('off');
});

test('MusicController: every style plays, and R37/R38 hold with the theme styles', () => {
  for (const style of STYLE_IDS) {
    const ctx = fakeCtx();
    const m = new MusicController(() => ctx, { rng: mulberry32(1), timers: fakeTimers() });
    m.onGesture(); m.pick(style);
    assert.equal(m.style, style);
    runClock(ctx, m, 2);
    assert.ok(ctx.started > 0, `${style} schedules notes`);
    m.setStyle('off');
  }
  const timers = fakeTimers();
  const m = new MusicController(() => fakeCtx(), { timers });
  m.setDefault('lounge');
  assert.equal(m.style, 'off', 'a theme never turns music on');
  m.pick('lounge');
  assert.equal(m.picked, false, "the lobby's own style follows the theme");
  m.setDefault('citypop');
  assert.equal(m.style, 'citypop', 'the karaoke sets city pop');
  m.setDefault(null);
  assert.equal(m.style, 'citypop', 'the facade and the lift keep what plays');
  m.pick('bossa');
  assert.equal(m.picked, true, 'another style is a hand pick');
  for (const d of ['exotica', 'lounge', 'house', null]) { m.setDefault(d); assert.equal(m.style, 'bossa', `holds over ${d}`); }
  m.pick('house');
  assert.equal(m.picked, false, "picking the view's own style follows the theme again");
  m.setDefault('exotica');
  assert.equal(m.style, 'exotica');
  m.pick('off');
  assert.equal(m.picked, false);
  m.setDefault('bossa');
  assert.equal(m.style, 'off', 'off stays off');
  assert.equal(timers.live.size, 0);
});

test('MusicController: no interval while the context is suspended', () => {
  const ctx = fakeCtx({ resumes: false });
  const timers = fakeTimers();
  const m = new MusicController(() => ctx, { timers });
  m.setStyle('house');
  assert.equal(timers.live.size, 0, 'no context yet');
  m.onGesture();
  m.setHidden(true); m.setHidden(false);
  assert.equal(timers.live.size, 0, 'resume still pending');
  ctx.becomes('running');
  assert.equal(timers.live.size, 1);
  ctx.becomes('suspended');
  assert.equal(timers.live.size, 0);
  ctx.becomes('running');
  assert.equal(timers.live.size, 1);
  m.setStyle('off');
  ctx.becomes('suspended'); ctx.becomes('running');
  assert.equal(timers.live.size, 0, 'off stays off');
});

function fakeStorage(init) {
  const data = new Map(init === undefined ? [] : [['maitre.music', init]]);
  return { getItem: k => data.get(k) ?? null, setItem: (k, v) => { data.set(k, String(v)); } };
}

test('MusicController: the saved style and volume are restored, silent until a gesture', () => {
  const storage = fakeStorage(), timers = fakeTimers();
  const first = new MusicController(() => null, { storage, timers });
  first.setDefault('house');
  first.pick('jazz');
  first.setVolume(0.25);
  first.setDefault('bossa');
  const m = new MusicController(() => fakeCtx(), { storage, timers });
  assert.deepEqual([m.style, m.volume, m.picked], ['jazz', 0.25, true]);
  assert.equal(timers.live.size, 0);
  m.setDefault('house');
  assert.equal(m.style, 'jazz', 'a hand pick holds');
  m.onGesture();
  assert.equal(timers.live.size, 1);
  m.pick('off');
  assert.equal(new MusicController(() => null, { storage }).style, 'off');
});

test('MusicController: a saved theme-following choice still follows the theme', () => {
  const storage = fakeStorage();
  const first = new MusicController(() => null, { storage });
  first.setDefault('house');
  first.pick('house');
  const m = new MusicController(() => null, { storage });
  assert.deepEqual([m.style, m.picked], ['house', false]);
  m.setDefault('jazz');
  assert.equal(m.style, 'jazz');
});

test('MusicController: bad or unreadable storage falls back to the defaults', () => {
  const fail = () => { throw new Error('blocked'); };
  const bad = ['not json', 'null', '7', '[]', '{"style":"polka","volume":"abc","picked":"yes"}', '{"style":"toString","volume":null}',
    '{"volume":7}', '{"volume":-1}', '{"volume":1e999}', '{"style":"off","picked":true}'];
  for (const storage of [...bad.map(fakeStorage), { getItem: fail, setItem: fail }]) {
    const m = new MusicController(() => null, { storage });
    assert.deepEqual([m.style, m.volume, m.picked], ['off', 0.6, false], storage.getItem === fail ? 'throwing' : storage.getItem('maitre.music'));
    assert.doesNotThrow(() => { m.pick('jazz'); m.setVolume(0.1); });
  }
});
