// Generative lounge music, all WebAudio, no files. A style is a few songs (tempo, chords, length, a seed for the
// tune); a bar is a pure function of (style, song, barIndex, rng). MusicController plays each song to its end, then
// the style's next one, with a lookahead timer on its own gain chain, separate from the sound effects.

import { mulberry32 } from './rng.js';

export const STYLE_IDS = ['lounge', 'house', 'jazz', 'exotica', 'citypop', 'bossa'];

// `seed` composes the song's tune: the same song always sings the same melody; the playback rng only adds groove.
export const SONGS = {
  lounge: [
    { name: 'Lantern Light', key: 'D', bpm: 84, bars: 8, progression: ['Dmaj7', 'Bm7', 'Gmaj7', 'A7'], seed: 11 },
    { name: 'Jade Terrace', key: 'C', bpm: 78, bars: 16, progression: ['Am7', 'Fmaj7', 'Dm7', 'Em7'], seed: 23 },
    { name: 'Silk Road', key: 'F', bpm: 90, bars: 12, progression: ['Fmaj7', 'Am7', 'Dm7', 'Bbmaj7', 'Gm7', 'C7'], seed: 37 },
  ],
  house: [
    { name: 'Neon Floor', bpm: 124, bars: 16, progression: ['Am7', 'Fmaj7', 'C', 'G'], seed: 5 },
    { name: 'Chip Stack', bpm: 122, bars: 8, progression: ['Dm7', 'Bbmaj7', 'Gm7', 'A7'], seed: 17, stabs: [0.5, 1.5, 2.5, 3.5] },
    { name: 'Jackpot', bpm: 126, bars: 16, progression: ['Em7', 'Cmaj7', 'G', 'D'], seed: 29, stabs: [0, 0.75, 2.25], arp: true },
  ],
  jazz: [
    { name: 'Speakeasy', bpm: 104, bars: 8, progression: ['Dm7', 'G7', 'Cmaj7', 'A7b9'], seed: 3 },
    { name: 'Gold Leaf', bpm: 96, bars: 16, progression: ['Bm7b5', 'E7b9', 'Am7', 'Am7', 'Dm7', 'G7', 'Cmaj7', 'Fmaj7'], seed: 13 },
    { name: 'Last Call', bpm: 120, bars: 16, progression: ['Bbmaj7', 'Gm7', 'Cm7', 'F7', 'Dm7', 'G7', 'Cm7', 'F7'], seed: 31 },
  ],
  exotica: [
    { name: 'Lagoon', bpm: 76, bars: 8, progression: ['Ebmaj7', 'Cm7', 'Abmaj7', 'Bb7'], seed: 7 },
    { name: 'Volcano Moon', bpm: 72, bars: 16, progression: ['Am7', 'D7', 'Gmaj7', 'Cmaj7', 'F#m7b5', 'B7b9', 'Em7', 'Em7'], seed: 19 },
    { name: 'Bamboo Isle', bpm: 84, bars: 12, progression: ['Fmaj7', 'Bbmaj7', 'Gm7', 'C7'], seed: 41 },
  ],
  citypop: [
    { name: 'Night Drive', bpm: 108, bars: 16, progression: ['Fmaj7', 'G7', 'Em7', 'Am7', 'Dm7', 'G7', 'Cmaj7', 'Cmaj7'], seed: 9, groove: 0 },
    { name: 'Shibuya Rain', bpm: 104, bars: 8, progression: ['Dbmaj7', 'C7', 'Fm7', 'Bbm7'], seed: 21, groove: 1 },
    { name: 'Neon Sign', bpm: 112, bars: 16, progression: ['Am7', 'Dm7', 'G7', 'Cmaj7', 'Fmaj7', 'Bm7b5', 'E7', 'Am7'], seed: 33, groove: 2 },
  ],
  bossa: [
    { name: 'Rooftop', bpm: 136, bars: 16, progression: ['Fmaj7', 'Fmaj7', 'G7', 'G7', 'Gm7', 'C7', 'Fmaj7', 'Fmaj7'], seed: 15 },
    { name: 'Fern', bpm: 132, bars: 16, progression: ['Am7', 'D7', 'Dm7', 'G7', 'Cmaj7', 'Fmaj7', 'Bm7b5', 'E7b9'], seed: 27 },
    { name: 'Evening Breeze', bpm: 140, bars: 8, progression: ['Gmaj7', 'Gm7', 'F#m7', 'B7b9', 'Em7', 'A7', 'Am7', 'D7'], seed: 43 },
  ],
};

export const VOICES = ['bass', 'thumb', 'slap', 'kick', 'snare', 'hat', 'ride', 'rim', 'brush', 'shaker', 'bongo',
  'stab', 'pad', 'epiano', 'nylon', 'pluck', 'vibe', 'marimba', 'lead', 'flute'];

const NOTES = { C: 0, D: 2, E: 4, F: 5, G: 7, A: 9, B: 11 };
const IONIAN = [0, 2, 4, 5, 7, 9, 11], DORIAN = [0, 2, 3, 5, 7, 9, 10], MIXOLYDIAN = [0, 2, 4, 5, 7, 9, 10];
const QUALITIES = {
  '': { tones: [0, 4, 7, 12], scale: IONIAN },
  m: { tones: [0, 3, 7, 12], scale: DORIAN },
  maj7: { tones: [0, 4, 7, 11], scale: IONIAN },
  m7: { tones: [0, 3, 7, 10], scale: DORIAN },
  7: { tones: [0, 4, 7, 10], scale: MIXOLYDIAN },
  '7b9': { tones: [0, 4, 7, 10], scale: [0, 1, 4, 5, 7, 8, 10] },
  m7b5: { tones: [0, 3, 6, 10], scale: [0, 1, 3, 5, 6, 8, 10] },
};
const pc = m => ((m % 12) + 12) % 12;

export function chordOf(sym) {
  const m = /^([A-G])([#b]?)(.*)$/.exec(typeof sym === 'string' ? sym : '');
  if (!m || !Object.hasOwn(QUALITIES, m[3])) return null;
  const q = QUALITIES[m[3]];
  return { root: pc(NOTES[m[1]] + (m[2] === '#' ? 1 : m[2] === 'b' ? -1 : 0)), tones: [...q.tones], scale: [...q.scale] };
}

const SWING = 2 / 3, LILT = 0.6;
const STRAIGHT = [0, 0.5, 1, 1.5, 2, 2.5, 3, 3.5];
const swung = sw => [0, sw, 1, 1 + sw, 2, 2 + sw, 3, 3 + sw];
const pick = (rng, arr) => arr[Math.floor(rng() * arr.length)];
const mod = (n, m) => ((n % m) + m) % m;
const chordAt = (song, bar) => chordOf(song.progression[mod(bar, song.progression.length)]);
const isLastBar = (song, bar) => mod(bar, song.bars) === song.bars - 1;
// The lowest note at or above `low` with the chord's root.
const bassRoot = (ch, low) => low + pc(ch.root - low);
const range = (lo, hi, ok) => { const out = []; for (let m = lo; m <= hi; m++) if (ok(m)) out.push(m); return out; };
const inChord = ch => m => ch.tones.includes(pc(m - ch.root));
const inScale = ch => m => ch.scale.includes(pc(m - ch.root));
const humanize = rng => 0.85 + rng() * 0.3;

// Chord tones (no root) voiced upward from `low`.
function voicing(ch, low) {
  const tones = ch.tones.length > 3 ? [ch.tones[1], ch.tones[3], 14] : [ch.tones[1], ch.tones[2], 12];
  return tones.map(iv => {
    let m = ch.root + iv;
    while (m < low) m += 12;
    return m;
  });
}

// The song's own rng for a bar: phrases repeat with the progression, and with four passes or more the third is a
// bridge (AABA).
function tune(song, bar) {
  const len = song.progression.length, passes = song.bars / len, b = mod(bar, song.bars), pass = Math.floor(b / len);
  const part = passes >= 4 && pass === passes - 2 ? 1 : 0;
  return mulberry32(song.seed * 7919 + part * 977 + (b % len) * 131);
}

// A phrase on `grid`, walking `pool` in small steps from a chord tone between lo and hi, landing on a chord tone.
function phrase(r, pool, isTone, grid, { voice, lo, hi, len = [3, 7], start = 4, last = 1.2 }) {
  const ev = [];
  let starts = pool.map((m, i) => i).filter(i => isTone(pool[i]) && pool[i] >= lo && pool[i] <= hi);
  if (!starts.length) starts = pool.map((m, i) => i).filter(i => pool[i] >= lo && pool[i] <= hi);
  if (!starts.length) return ev;
  let gi = Math.floor(r() * start);
  const n = len[0] + Math.floor(r() * (len[1] - len[0]));
  let pi = pick(r, starts);
  const notes = [];
  for (let k = 0; k < n && gi < grid.length; k++) {
    if (k > 0 && r() < 0.2) { gi++; continue; }
    notes.push({ gi, pi });
    pi = Math.max(0, Math.min(pool.length - 1, pi + pick(r, [-2, -1, -1, 1, 1, 2])));
    gi += r() < 0.3 ? 2 : 1;
  }
  notes.forEach((n, k) => {
    const end = k === notes.length - 1;
    let midi = pool[n.pi];
    if (end && !isTone(midi)) midi = pool[n.pi > 0 && isTone(pool[n.pi - 1]) ? n.pi - 1 : Math.min(pool.length - 1, n.pi + 1)];
    const at = grid[n.gi];
    const dur = end ? last : (grid[notes[k + 1].gi] - at) * 0.95;
    ev.push({ at, voice, midi, dur, vel: 0.5 + r() * 0.15 });
  });
  return ev;
}

// A long chord tone near the top of the melody, to end the song on.
const cadence = (ch, voice, lo) => ({ at: 0, voice, midi: range(lo, lo + 11, m => pc(m - ch.root) === 0)[0], dur: 3.5, vel: 0.55 });

function loungeBar(song, bar, rng) {
  const ch = chordAt(song, bar), key = chordOf(song.key).root, len = song.progression.length;
  const inKey = m => [0, 2, 4, 7, 9].includes(pc(m - key));
  const ev = [];
  const R = bassRoot(ch, 36);
  ev.push({ at: 0, voice: 'bass', midi: R, dur: 1.8, vel: 0.6 }, { at: 2, voice: 'bass', midi: R + 7, dur: 1.4, vel: 0.5 });
  if (rng() < 0.4) ev.push({ at: 3 + LILT, voice: 'bass', midi: R + 12, dur: 0.35, vel: 0.4 });
  for (const midi of voicing(ch, 55)) ev.push({ at: 0, voice: 'pad', midi, dur: 4, vel: 0.5 });
  ev.push({ at: 1, voice: 'brush', dur: 0.5, vel: 0.45 * humanize(rng) }, { at: 3, voice: 'brush', dur: 0.5, vel: 0.45 * humanize(rng) });
  for (let b = 0; b < 4; b++) if (rng() < 0.5) ev.push({ at: b + LILT, voice: 'hat', dur: 0.1, vel: 0.15 * humanize(rng) });
  if (rng() < 0.3) ev.push({ at: 3 + LILT, voice: 'rim', dur: 0.1, vel: 0.25 });

  const pool = range(67, 86, inKey);
  const run = bar % len === len - 1 && !isLastBar(song, bar);
  if (isLastBar(song, bar)) ev.push(cadence({ root: key }, 'flute', 72));
  else ev.push(...phrase(tune(song, bar), pool, inChord(ch), run ? swung(LILT).slice(0, 5) : swung(LILT), { voice: 'flute', lo: 69, hi: 81, len: [3, 6] }));
  if (run) {
    // A zither run down the scale into the next pass.
    const top = range(76, 88, inKey), i = top.length - 1 - Math.floor(rng() * 2);
    for (let k = 0; k < 5; k++) ev.push({ at: 2.75 + k * 0.25, voice: 'pluck', midi: top[Math.max(0, i - k)], dur: 0.6, vel: 0.42 - k * 0.04 });
  }
  return ev.sort((a, b) => a.at - b.at);
}

function jazzBar(song, bar, rng) {
  const ch = chordAt(song, bar), next = chordAt(song, bar + 1);
  const ev = [];
  const R = bassRoot(ch, 33), N = bassRoot(next, 33);

  // Walking bass: root, two chord/scale tones, chromatic or fifth approach.
  const mid1 = pick(rng, [ch.tones[1], ch.tones[2], ch.scale[1]]);
  const mid2 = pick(rng, [ch.tones[2], ch.tones[3], ch.scale[5]].filter(iv => iv !== mid1));
  const approach = pick(rng, [N === 33 ? 34 : N - 1, N + 1, N + 7]);
  [R, R + mid1, R + mid2, approach].forEach((midi, i) => ev.push({ at: i, voice: 'bass', midi, dur: 0.9, vel: i === 0 ? 0.8 : 0.65 }));

  // Ride "ding, ding-a, ding, ding-a", heavier on 2 and 4, plus the hi-hat foot.
  for (const at of [0, 1, 1 + SWING, 2, 3, 3 + SWING]) {
    const accent = at === 1 || at === 3 ? 0.55 : 0.38;
    ev.push({ at, voice: 'ride', dur: 0.9, vel: accent * humanize(rng) });
  }
  ev.push({ at: 1, voice: 'hat', dur: 0.2, vel: 0.3 }, { at: 3, voice: 'hat', dur: 0.2, vel: 0.3 });
  for (let b = 0; b < 4; b++) if (rng() < 0.25) ev.push({ at: b + SWING, voice: 'snare', dur: 0.2, vel: 0.12 });

  // Soft comping.
  const comp = pick(rng, [[0, 1 + SWING], [1 + SWING], [SWING, 2 + SWING], [1, 2 + SWING]]);
  for (const at of comp) for (const midi of voicing(ch, 52)) ev.push({ at, voice: 'stab', midi, dur: 0.6, vel: 0.28 });

  // Sax: the head in the first half of the song, a solo after.
  const r = mod(bar, song.bars) < song.bars / 2 ? tune(song, bar) : rng;
  if (r() < 0.7) ev.push(...phrase(r, range(62, 79, inScale(ch)), inChord(ch), swung(SWING), { voice: 'lead', lo: 66, hi: 74 }));
  return ev.sort((a, b) => a.at - b.at);
}

function houseBar(song, bar, rng) {
  const ch = chordAt(song, bar);
  const ev = [];
  const R = bassRoot(ch, 36);
  for (let b = 0; b < 4; b++) {
    ev.push({ at: b, voice: 'kick', dur: 0.5, vel: 0.9 });
    ev.push({ at: b + 0.5, voice: 'hat', dur: 0.25, vel: 0.32 });
    if (rng() < 0.7) ev.push({ at: b + 0.25, voice: 'ride', dur: 0.1, vel: 0.1 });
    if (rng() < 0.7) ev.push({ at: b + 0.75, voice: 'ride', dur: 0.1, vel: 0.12 });
    ev.push({ at: b + 0.5, voice: 'bass', midi: b === 3 && rng() < 0.4 ? R + 12 : R, dur: 0.35, vel: 0.7 });
  }
  ev.push({ at: 1, voice: 'snare', dur: 0.3, vel: 0.35 }, { at: 3, voice: 'snare', dur: 0.3, vel: 0.35 });
  const stabs = song.stabs ?? pick(rng, [[0.75, 2.5], [1.5, 3.25], [0.5, 1.75, 3]]);
  for (const at of stabs) for (const midi of voicing(ch, 57)) ev.push({ at, voice: 'stab', midi, dur: song.stabs ? 0.18 : 0.22, vel: 0.32 });
  if (song.arp) {
    const tones = range(64, 83, inChord(ch)), step = pick(tune(song, bar), [1, 2, 3]);
    for (let k = 0; k < 8; k++) ev.push({ at: k * 0.5 + 0.25, voice: 'pluck', midi: tones[(k * step) % tones.length], dur: 0.2, vel: 0.3 * humanize(rng) });
  }
  return ev.sort((a, b) => a.at - b.at);
}

const BONGOS = [[0, 67, 0.5], [0.5, 62, 0.3], [1, 67, 0.35], [1.5, 62, 0.55], [2, 67, 0.5], [2.5, 62, 0.3], [3, 67, 0.35], [3.5, 62, 0.55]];

function exoticaBar(song, bar, rng) {
  const ch = chordAt(song, bar);
  const ev = [];
  const R = bassRoot(ch, 36);
  for (const [at, iv, dur] of [[0, 0, 1.3], [1.5, 7, 0.45], [2, 0, 1.3], [3.5, 7, 0.45]]) ev.push({ at, voice: 'bass', midi: R + iv, dur, vel: at % 2 ? 0.45 : 0.6 });
  for (const midi of voicing(ch, 53)) ev.push({ at: 0, voice: 'pad', midi, dur: 4, vel: 0.55 });
  for (const [at, midi, v] of BONGOS) if (at === 0 || rng() < 0.85) ev.push({ at, voice: 'bongo', midi, dur: 0.2, vel: v * humanize(rng) });
  for (const at of STRAIGHT) ev.push({ at, voice: 'shaker', dur: 0.1, vel: (at % 1 ? 0.3 : 0.18) * humanize(rng) });

  if (isLastBar(song, bar)) ev.push(cadence(ch, 'vibe', 67));
  else ev.push(...phrase(tune(song, bar), range(64, 84, inScale(ch)), inChord(ch), [0, 1, 1.5, 2, 3], { voice: 'vibe', lo: 67, hi: 79, len: [2, 4], start: 2, last: 2 }));
  if (bar % 2 === 1) {
    const tones = range(55, 72, inChord(ch)), up = rng() < 0.5;
    for (let k = 0; k < 4; k++) ev.push({ at: 2 + k * 0.5, voice: 'marimba', midi: tones[up ? k : tones.length - 1 - k], dur: 0.4, vel: 0.4 * humanize(rng) });
  }
  return ev.sort((a, b) => a.at - b.at);
}

// Slap bass grooves: [beat, interval above the root, length, velocity].
const GROOVES = [
  [[0, 0, 0.45, 0.8], [0.75, 12, 0.15, 0.6], [1.5, 0, 0.3, 0.65], [2.25, 7, 0.2, 0.55], [2.5, 12, 0.15, 0.65], [3, 0, 0.3, 0.6], [3.5, 7, 0.3, 0.55]],
  [[0, 0, 0.9, 0.8], [1, 12, 0.15, 0.6], [1.75, 0, 0.2, 0.55], [2, 0, 0.4, 0.7], [2.75, 12, 0.15, 0.6], [3.25, 7, 0.2, 0.55], [3.75, 12, 0.15, 0.5]],
  [[0, 0, 0.3, 0.8], [0.5, 0, 0.2, 0.5], [0.75, 12, 0.15, 0.6], [1.5, 7, 0.3, 0.6], [2, 0, 0.3, 0.75], [2.5, 12, 0.15, 0.6], [3, 7, 0.25, 0.55], [3.5, 12, 0.15, 0.55]],
];
const COMPS = [[0, 1.5, 2.5], [0.5, 1.75, 3], [0, 0.75, 2, 3.5]];

function citypopBar(song, bar, rng) {
  const ch = chordAt(song, bar);
  const ev = [];
  const R = bassRoot(ch, 36), r = tune(song, bar);
  for (let b = 0; b < 4; b++) {
    ev.push({ at: b, voice: 'kick', dur: 0.5, vel: 0.7 });
    ev.push({ at: b, voice: 'hat', dur: 0.1, vel: 0.14 }, { at: b + 0.5, voice: 'hat', dur: 0.15, vel: 0.26 });
    for (const off of [0.25, 0.75]) if (rng() < 0.6) ev.push({ at: b + off, voice: 'shaker', dur: 0.1, vel: 0.2 * humanize(rng) });
  }
  if (rng() < 0.3) ev.push({ at: 2.5, voice: 'kick', dur: 0.5, vel: 0.45 });
  ev.push({ at: 1, voice: 'snare', dur: 0.3, vel: 0.4 }, { at: 3, voice: 'snare', dur: 0.3, vel: 0.4 });
  for (const [at, iv, dur, vel] of GROOVES[song.groove]) ev.push({ at, voice: 'slap', midi: R + iv, dur, vel });

  if (isLastBar(song, bar)) {
    for (const midi of voicing(ch, 58)) ev.push({ at: 0, voice: 'epiano', midi, dur: 3.5, vel: 0.5 });
    ev.push({ at: 0, voice: 'ride', dur: 2, vel: 0.5 });
  } else {
    const comp = [...pick(r, COMPS)];
    if (rng() < 0.3) comp.push(3.75);
    comp.forEach((at, i) => { for (const midi of voicing(ch, 58)) ev.push({ at, voice: 'epiano', midi, dur: i === 0 ? 1.2 : 0.5, vel: 0.45 * humanize(rng) }); });
    if (r() < 0.6) ev.push(...phrase(r, range(65, 84, inScale(ch)), inChord(ch), STRAIGHT, { voice: 'lead', lo: 69, hi: 79, len: [3, 6] }));
  }
  return ev.sort((a, b) => a.at - b.at);
}

// The two-bar bossa pattern, for the guitar's fingers and the rim.
const CLAVE = [[0, 1.5, 3], [1, 2.5]];

function bossaBar(song, bar, rng) {
  const ch = chordAt(song, bar);
  const ev = [];
  const R = bassRoot(ch, 40);
  ev.push({ at: 0, voice: 'thumb', midi: R, dur: 1.8, vel: 0.7 }, { at: 2, voice: 'thumb', midi: R + 7, dur: 1.8, vel: 0.6 });
  for (const at of CLAVE[mod(bar, 2)]) {
    for (const midi of voicing(ch, 55)) ev.push({ at, voice: 'nylon', midi, dur: 0.9, vel: 0.5 * humanize(rng) });
    ev.push({ at, voice: 'rim', dur: 0.1, vel: 0.3 * humanize(rng) });
  }
  for (const at of STRAIGHT) ev.push({ at, voice: 'brush', dur: 0.5, vel: (at % 1 ? 0.2 : 0.35) * humanize(rng) });

  const r = tune(song, bar);
  if (isLastBar(song, bar)) ev.push(cadence(ch, 'flute', 67));
  else if (r() < 0.75) ev.push(...phrase(r, range(64, 84, inScale(ch)), inChord(ch), STRAIGHT, { voice: 'flute', lo: 67, hi: 79, len: [2, 5], last: 2 }));
  return ev.sort((a, b) => a.at - b.at);
}

const BARS = { lounge: loungeBar, house: houseBar, jazz: jazzBar, exotica: exoticaBar, citypop: citypopBar, bossa: bossaBar };
const known = style => typeof style === 'string' && Object.hasOwn(SONGS, style);

export function styleBar(style, songIndex, barIndex, rng) {
  return BARS[style](SONGS[style][songIndex], barIndex, rng);
}

// The next bar of a style: on through the song, then the style's next song, wrapping around.
export function advance(style, { song, bar }) {
  const songs = SONGS[style];
  return bar + 1 < songs[song].bars ? { song, bar: bar + 1 } : { song: (song + 1) % songs.length, bar: 0 };
}

// ---------- playback ----------

const TICK_MS = 25;
const LOOKAHEAD = 0.1;
const LEAD_IN = 0.06;
const STALE = 0.02;
const OFF = 0.0001;
const STORE_KEY = 'maitre.music';
const mtof = m => 440 * 2 ** ((m - 69) / 12);
// Bus level per style, so changing floors doesn't jump in loudness: levelled on an offline render.
const GAIN = { lounge: 1.6, house: 0.57, jazz: 1.65, exotica: 1.8, citypop: 0.75, bossa: 1.35 };
// The chord stab's lowpass: bright house stabs, soft jazz comping.
const STAB_CUTOFF = { house: 1500, jazz: 900 };

// Noise voices: filter, frequency, Q, attack, tail (seconds), level.
const NOISE = {
  ride: ['highpass', 6500, 0.7, 0.002, 0.35, 0.16],
  hat: ['highpass', 8000, 0.7, 0.002, 0.05, 0.2],
  snare: ['bandpass', 1800, 0.8, 0.002, 0.14, 0.3],
  rim: ['bandpass', 2600, 3, 0.001, 0.04, 0.5],
  brush: ['bandpass', 3800, 0.6, 0.02, 0.16, 0.12],
  shaker: ['highpass', 6000, 0.7, 0.004, 0.05, 0.12],
};

const defaultTimers = {
  setInterval: (fn, ms) => globalThis.setInterval(fn, ms),
  clearInterval: h => globalThis.clearInterval(h),
  setTimeout: (fn, ms) => globalThis.setTimeout(fn, ms),
};

export class MusicController {
  constructor(makeCtx, { rng = Math.random, timers = defaultTimers, storage = null } = {}) {
    this.makeCtx = makeCtx;
    this.rng = rng;
    this.timers = timers;
    this.storage = storage;
    this.ac = null;
    this.master = null;
    this.noiseBuf = null;
    this.timer = null;
    this.session = null;
    this._style = 'off';
    this._volume = 0.6;
    this._default = null;
    this._picked = false;
    this._next = {};
    this._hidden = false;
    // Where a style stood when the page was hidden: { style, song, bar, beats }.
    this._paused = null;
    this._restore();
  }

  _restore() {
    let saved;
    try { saved = JSON.parse(this.storage?.getItem(STORE_KEY)); } catch { return; }
    const { style, volume, picked } = saved ?? {};
    if (known(style)) { this._style = style; this._picked = picked === true; }
    if (typeof volume === 'number' && volume >= 0 && volume <= 1) this._volume = volume;
  }

  _save() {
    try { this.storage?.setItem(STORE_KEY, JSON.stringify({ style: this._style, volume: this._volume, picked: this._picked })); } catch { /* full or blocked: the choice lasts this visit */ }
  }

  get style() { return this._style; }
  get picked() { return this._picked; }
  get volume() { return this._volume; }
  get playing() { return this._style !== 'off' && !!this.session && this.ac?.state === 'running'; }
  // The song being scheduled, as an index into SONGS[style]; null when no song has started.
  get songIndex() { return this.session ? this.session.song : null; }

  setStyle(style) {
    const next = known(style) ? style : 'off';
    if (next === this._style) return;
    this._style = next;
    this._paused = null;
    this._fadeOut();
    if (next === 'off') this._stopTimer();
    else this._startTimer();
  }

  // A hidden page gets its timers throttled, so the scheduler would skip most notes: pause instead, and
  // play on from the next bar of the same song when the page shows again. Only the music: the context is
  // shared with the sound effects, and the bell still rings in a hidden tab.
  setHidden(hidden) {
    hidden = !!hidden;
    if (hidden === this._hidden) return;
    this._hidden = hidden;
    if (!hidden) { if (this._style !== 'off') this._startTimer(); return; }
    this._stopTimer();
    const s = this.session;
    if (s) this._paused = { style: s.style, song: s.song, bar: s.bar, beats: s.beats };
    this._fadeOut();
  }

  _startTimer() {
    if (this.timer !== null || this._hidden || this.ac?.state !== 'running') return;
    this.timer = this.timers.setInterval(() => this.tick(), TICK_MS);
    this.timer?.unref?.();
  }

  _stopTimer() {
    if (this.timer !== null) { this.timers.clearInterval(this.timer); this.timer = null; }
  }

  // The view's theme style. It leads only while music is on and no style was picked by hand.
  setDefault(style) {
    if (!known(style)) return;
    this._default = style;
    if (this._style !== 'off' && !this._picked) this.setStyle(style);
  }

  // A choice in the musician's menu. The view's own style follows the theme; any other style is a hand pick
  // that holds until the user picks again. Off lets the theme lead again.
  pick(style) {
    const next = known(style) ? style : 'off';
    this._picked = next !== 'off' && next !== this._default;
    this.setStyle(next);
    this._save();
  }

  setVolume(v) {
    this._volume = Math.max(0, Math.min(1, Number(v) || 0));
    if (this.master) this.master.gain.setTargetAtTime(this._volume, this.ac.currentTime, 0.05);
    this._save();
  }

  // Call from every user gesture: creates or resumes the context.
  onGesture() {
    if (!this.ac) {
      try { this.ac = this.makeCtx() || null; } catch { this.ac = null; }
      if (!this.ac) return;
      this.master = this.ac.createGain();
      this.master.gain.value = this._volume;
      this.master.connect(this.ac.destination);
      // addEventListener, not onstatechange: the context is shared with the sound effects.
      this.ac.addEventListener?.('statechange', () => this._syncTimer());
    }
    if (this.ac.state !== 'running') {
      try { Promise.resolve(this.ac.resume()).catch(() => {}); } catch { /* stays suspended */ }
    }
    this._syncTimer();
  }

  // The scheduler runs only while there is music to play on a running context.
  _syncTimer() {
    if (this._style !== 'off' && this.ac.state === 'running') this._startTimer();
    else this._stopTimer();
  }

  // Beats since the current style started, on the audio clock; null when silent. Each song keeps its own tempo.
  beatPos() {
    if (!this.playing) return null;
    const now = this.ac.currentTime;
    let m = this.session.marks[0];
    for (const x of this.session.marks) if (x.t <= now) m = x;
    return Math.max(0, m.beats + (now - m.t) / m.beatDur);
  }

  tick() {
    const ac = this.ac;
    if (this._style === 'off' || this._hidden || !ac || ac.state !== 'running') return;
    const now = ac.currentTime;
    if (!this.session) this.session = this._startSession(now);
    const s = this.session;
    // After a stall (background tab) skip ahead instead of bursting late notes.
    while (s.nextBar + s.beatDur * 4 <= now) this._nextBar(s);
    const horizon = now + LOOKAHEAD;
    while (s.nextBar < horizon) {
      for (const e of styleBar(s.style, s.song, s.bar, this.rng)) s.queue.push({ ...e, time: s.nextBar + e.at * s.beatDur, beatDur: s.beatDur });
      this._nextBar(s);
    }
    s.queue.sort((a, b) => a.time - b.time);
    while (s.queue.length && s.queue[0].time < horizon) {
      const e = s.queue.shift();
      if (e.time >= now - STALE) this._play(e, s);
    }
  }

  // A style starts on its next song: the first time on song 0, then on the one after the last it started.
  // After a hidden page it plays on where it was paused.
  _startSession(now) {
    const style = this._style, back = this._paused?.style === style ? this._paused : null;
    this._paused = null;
    const song = back ? back.song : (this._next[style] ?? 0) % SONGS[style].length;
    if (!back) this._next[style] = (song + 1) % SONGS[style].length;
    const bus = this.ac.createGain();
    bus.gain.setValueAtTime(OFF, now);
    bus.gain.setTargetAtTime(GAIN[style], now, 0.05);
    bus.connect(this.master);
    const origin = now + LEAD_IN, beatDur = 60 / SONGS[style][song].bpm, bar = back?.bar ?? 0, beats = back?.beats ?? 0;
    return { bus, style, song, bar, beatDur, nextBar: origin, beats, marks: [{ t: origin, beats, beatDur }], queue: [] };
  }

  _nextBar(s) {
    s.nextBar += s.beatDur * 4;
    s.beats += 4;
    const pos = advance(s.style, { song: s.song, bar: s.bar });
    s.bar = pos.bar;
    if (pos.song === s.song) return;
    s.song = pos.song;
    this._next[s.style] = (pos.song + 1) % SONGS[s.style].length;
    s.beatDur = 60 / SONGS[s.style][pos.song].bpm;
    s.marks.push({ t: s.nextBar, beats: s.beats, beatDur: s.beatDur });
    if (s.marks.length > 3) s.marks.shift();
  }

  _fadeOut() {
    const s = this.session;
    this.session = null;
    if (!s) return;
    const t = this.ac.currentTime;
    s.bus.gain.cancelScheduledValues(t);
    s.bus.gain.setTargetAtTime(0, t, 0.08);
    this.timers.setTimeout(() => { try { s.bus.disconnect(); } catch { /* already gone */ } }, 800);
  }

  _noise() {
    if (!this.noiseBuf) {
      const a = this.ac, len = a.sampleRate;
      this.noiseBuf = a.createBuffer(1, len, a.sampleRate);
      const d = this.noiseBuf.getChannelData(0);
      for (let i = 0; i < len; i++) d[i] = Math.random() * 2 - 1;
    }
    return this.noiseBuf;
  }

  _env(param, t, peak, attack, end) {
    param.setValueAtTime(OFF, t);
    param.linearRampToValueAtTime(peak, t + attack);
    param.exponentialRampToValueAtTime(OFF, end);
  }

  _osc(type, freq, t, end, dest) {
    const o = this.ac.createOscillator();
    o.type = type;
    o.frequency.setValueAtTime(freq, t);
    o.connect(dest); o.start(t); o.stop(end);
    return o;
  }

  _lowpass(t, from, to, fall, q, dest) {
    const f = this.ac.createBiquadFilter();
    f.type = 'lowpass';
    f.frequency.setValueAtTime(from, t);
    if (to !== from) f.frequency.exponentialRampToValueAtTime(to, t + fall);
    f.Q.setValueAtTime(q, t);
    f.connect(dest);
    return f;
  }

  _play(e, s) {
    const a = this.ac, t = Math.max(e.time, a.currentTime), dur = e.dur * e.beatDur;
    const out = a.createGain();
    // Silent until the envelope starts: a sub-sample start can otherwise leak one sample at full gain, a click.
    out.gain.value = 0;
    out.connect(s.bus);
    const v = e.vel, f = e.midi === undefined ? 0 : mtof(e.midi);
    switch (e.voice) {
      case 'bass':
        this._env(out.gain, t, 0.42 * v, 0.01, t + dur + 0.05);
        this._osc('triangle', f, t, t + dur + 0.1, out);
        break;
      case 'thumb':
        this._env(out.gain, t, 0.45 * v, 0.004, t + dur + 0.1);
        this._osc('triangle', f, t, t + dur + 0.15, this._lowpass(t, 1400, 500, 0.3, 0.7, out));
        break;
      case 'slap':
        this._env(out.gain, t, 0.3 * v, 0.003, t + dur + 0.05);
        this._osc('sawtooth', f, t, t + dur + 0.1, this._lowpass(t, 2400, 260, 0.15, 5, out));
        break;
      case 'kick': {
        const o = this._osc('sine', 150, t, t + 0.4, out);
        o.frequency.exponentialRampToValueAtTime(45, t + 0.12);
        this._env(out.gain, t, 0.85 * v, 0.004, t + 0.35);
        break;
      }
      case 'bongo': {
        const o = this._osc('sine', f * 1.5, t, t + 0.22, out);
        o.frequency.exponentialRampToValueAtTime(f, t + 0.025);
        this._env(out.gain, t, 0.3 * v, 0.002, t + 0.18);
        break;
      }
      case 'ride': case 'hat': case 'snare': case 'rim': case 'brush': case 'shaker': {
        const [type, freq, q, attack, tail, level] = NOISE[e.voice];
        const src = a.createBufferSource(); src.buffer = this._noise();
        const bf = a.createBiquadFilter();
        bf.type = type; bf.frequency.setValueAtTime(freq, t); bf.Q.setValueAtTime(q, t);
        this._env(out.gain, t, level * v, attack, t + tail);
        src.connect(bf).connect(out); src.start(t, this.rng() * 0.5); src.stop(t + tail + 0.05);
        break;
      }
      case 'stab': {
        const cut = STAB_CUTOFF[s.style] ?? 900, lp = this._lowpass(t, cut, cut, 0, 0.8, out);
        for (const cents of [-7, 7]) this._osc('square', f, t, t + dur + 0.1, lp).detune.setValueAtTime(cents, t);
        this._env(out.gain, t, 0.05 * v, 0.008, t + dur + 0.05);
        break;
      }
      case 'pad': {
        const lp = this._lowpass(t, 1100, 1100, 0, 0.5, out);
        for (const cents of [-8, 8]) this._osc('sawtooth', f, t, t + dur + 0.5, lp).detune.setValueAtTime(cents, t);
        out.gain.setValueAtTime(OFF, t);
        out.gain.linearRampToValueAtTime(0.022 * v, t + 0.4);
        out.gain.setValueAtTime(0.022 * v, t + dur * 0.8);
        out.gain.exponentialRampToValueAtTime(OFF, t + dur + 0.45);
        break;
      }
      case 'epiano': {
        // Two-operator FM: a bright tine at the attack that mellows as it rings.
        const car = this._osc('sine', f, t, t + dur + 0.45, out);
        const depth = a.createGain();
        depth.gain.setValueAtTime(f * 1.6, t);
        depth.gain.exponentialRampToValueAtTime(f * 0.15, t + 0.35);
        this._osc('sine', f, t, t + dur + 0.45, depth);
        depth.connect(car.frequency);
        this._env(out.gain, t, 0.07 * v, 0.004, t + dur + 0.4);
        break;
      }
      case 'nylon':
        this._env(out.gain, t, 0.07 * v, 0.004, t + dur + 0.3);
        this._osc('sawtooth', f, t, t + dur + 0.35, this._lowpass(t, 2600, 650, 0.25, 0.7, out));
        break;
      case 'pluck':
        this._env(out.gain, t, 0.06 * v, 0.002, t + dur + 0.2);
        this._osc('sawtooth', f, t, t + dur + 0.25, this._lowpass(t, 4200, 900, 0.15, 1.2, out));
        break;
      case 'vibe': case 'marimba': {
        // Mallets: the fundamental plus a fast-dying fourth harmonic; the vibraphone also trembles.
        const vibe = e.voice === 'vibe', end = vibe ? t + dur + 0.6 : t + 0.45;
        let dest = out;
        if (vibe) {
          dest = a.createGain(); dest.gain.setValueAtTime(0.8, t); dest.connect(out);
          const depth = a.createGain(); depth.gain.setValueAtTime(0.2, t); depth.connect(dest.gain);
          this._osc('sine', 5.5, t, end, depth);
        }
        this._osc('sine', f, t, end, dest);
        const hi = a.createGain(); hi.gain.value = 0; hi.connect(dest);
        this._env(hi.gain, t, 0.35, 0.002, t + 0.12);
        this._osc('sine', f * 4, t, t + 0.15, hi);
        this._env(out.gain, t, (vibe ? 0.12 : 0.14) * v, 0.002, end);
        break;
      }
      case 'lead': case 'flute': {
        const sax = e.voice === 'lead';
        const o = this._osc(sax ? 'sawtooth' : 'triangle', f, t, t + dur + 0.2, this._lowpass(t, sax ? 1400 : 3000, sax ? 1400 : 3000, 0, 0.7, out));
        const depth = a.createGain();
        depth.gain.setValueAtTime(0, t); depth.gain.linearRampToValueAtTime(f * (sax ? 0.007 : 0.005), t + Math.min(dur, 0.3));
        this._osc('sine', sax ? 5.2 : 4.6, t, t + dur + 0.2, depth);
        depth.connect(o.frequency);
        const peak = (sax ? 0.09 : 0.11) * v, attack = sax ? 0.05 : 0.07;
        out.gain.setValueAtTime(OFF, t);
        out.gain.linearRampToValueAtTime(peak, t + attack);
        out.gain.setValueAtTime(peak, t + Math.max(attack, dur * 0.85));
        out.gain.exponentialRampToValueAtTime(OFF, t + dur + 0.15);
        break;
      }
    }
  }
}
