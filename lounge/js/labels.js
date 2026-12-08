// Where the name tags go. Pure: stage pixels in, stage pixels out.

// A tag's bottom is at most this far above its figure's head.
export const BAND = 24;
export const NAME_W = 48;
// Names show whole while they fit; a crowd that does not fit cuts them shorter, step by step.
const WIDTHS = [Infinity, NAME_W, 32, 22, 16];
// Silkscreen merges the dots of '…' into an underscore at tag size.
export const CUT = '..';
// Space between two tags in a row, so neighbours don't read as one name.
const GAP = 3;

// Cut in the middle: rooms of one task share how they start, and differ at the end. A subagent's tag is cut at
// the end, to keep the type it starts with.
export function cutName(name, max, measure) {
  if (measure(name) <= max) return name;
  const chars = [...name];
  let cut;
  for (let keep = chars.length - 1; keep > 0; keep--) {
    const tail = name.includes('↳') ? 0 : Math.floor(keep / 2);
    cut = `${chars.slice(0, keep - tail).join('')}${CUT}${chars.slice(chars.length - tail).join('')}`;
    if (measure(cut) <= max) break;
  }
  return cut;
}

// A subagent is labelled "<room> ↳ <type>": its tag leads with the type.
export const tagName = label => {
  const [room, type] = label.split(' ↳ ');
  return type ? `↳ ${type} · ${room}` : label;
};

// Names that read the same once cut are numbered in front, where no cut reaches, in the order given.
function cutApart(names, max, measure) {
  const cuts = names.map(name => cutName(name, max, measure));
  let n = 0;
  return cuts.map((cut, i) => (cuts.indexOf(cut) === cuts.lastIndexOf(cut) ? cut : cutName(`${++n} ${names[i]}`, max, measure)));
}

// Rectangles hang above their y. A balloon needs no space beside it.
const overlaps = (a, b) => Math.abs(a.x - b.x) < (a.w + b.w) / 2 + (b.balloon ? 0 : GAP) && a.y - a.h < b.y && b.y - b.h < a.y;
// Where scene.js draws the balloon over a head.
const balloonOf = f => ({ x: f.x + 0.5, y: f.y, w: 9, h: 9, balloon: true });

// The first free place for one tag: the lowest row first, centred or shifted while it still spans its figure.
function placeOne(f, text, placed, { measure, h, width }) {
  const w = measure(text) + 1;
  const rise = f.rise || 0;
  const onStage = f.x >= 0 && f.x <= width;
  for (let lift = rise; lift <= BAND; lift += h) {
    for (const dx of [0, -w / 4, w / 4, -w / 2, w / 2]) {
      const x = onStage ? Math.min(width - w / 2, Math.max(w / 2, f.x + dx)) : f.x + dx;
      const tag = { text, x, y: f.y - lift, w, h };
      if (Math.abs(x - f.x) <= w / 2 && !placed.some(p => overlaps(tag, p))) return tag;
    }
  }
  return null;
}

// figures: { x, y (head), rise (clearance for a balloon), balloon?, name, crowd?, wrap?(name), alert?, walking? }. `crowd` is
// the kind of spot: names are cut shorter and numbered only within one. Returns, in the same order, { text, x, y (tag bottom), w, h } or null for a tag with no room left. Figures that call for the
// owner are placed first and never hide. Walkers are placed last and don't change how short the others are cut.
export function layoutTags(figures, opts) {
  const { measure } = opts;
  const out = figures.map(() => null);
  const placed = figures.filter(f => f.balloon).map(balloonOf);
  const crowds = [...new Set(figures.map(f => f.crowd))].map(c => [...figures.keys()].filter(i => figures[i].crowd === c));
  const calling = g => g.some(i => figures[i].alert);
  for (const group of crowds.sort((a, b) => calling(b) - calling(a))) {
    group.sort((i, j) => !!figures[j].alert - !!figures[i].alert || figures[i].x - figures[j].x || i - j);
    // Only standing figures are numbered, in arrival order, so a passing walker renumbers nobody.
    const still = group.filter(i => !figures[i].walking).sort((i, j) => i - j);
    const names = WIDTHS.map(max => {
      const apart = cutApart(still.map(i => figures[i].name), max, measure);
      return new Map(group.map(i => [i, apart[still.indexOf(i)] ?? cutName(figures[i].name, max, measure)]));
    });
    const place = (i, step, taken) => {
      const f = figures[i];
      const name = names[step].get(i);
      // A cut-down crowd drops the "needs you" wording: the colour and the balloon still say it.
      const text = WIDTHS[step] >= NAME_W && f.wrap ? f.wrap(name) : name;
      const tag = placeOne(f, text, taken, opts)
        // No room left: a calling figure's tag takes its own spot anyway.
        ?? (f.alert && step === WIDTHS.length - 1 ? { text, x: f.x, y: f.y - (f.rise || 0), w: measure(text) + 1, h: opts.h } : null);
      if (tag) { taken.push(tag); out[i] = tag; }
      return tag;
    };
    const standing = group.filter(i => !figures[i].walking);
    let step = 0, taken = [...placed];
    for (; step < WIDTHS.length; step++) {
      taken = [...placed];
      standing.forEach(i => { out[i] = null; });
      if (standing.map(i => place(i, step, taken)).every(Boolean) || step === WIDTHS.length - 1) break;
    }
    for (const i of group) if (figures[i].walking) place(i, step, taken);
    placed.push(...taken.slice(placed.length));
  }
  return out;
}
