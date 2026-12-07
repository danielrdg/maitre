// Where the name tags go. Pure: stage pixels in, stage pixels out.

// A tag's bottom is at most this far above its figure's head.
export const BAND = 24;
export const NAME_W = 48;
// A crowd that does not fit cuts its names shorter, step by step.
const WIDTHS = [NAME_W, 32, 22, 16];
// Space between two tags in a row, so neighbours don't read as one name.
const GAP = 3;

export function cutName(name, max, measure) {
  if (measure(name) <= max) return name;
  const chars = [...name];
  while (chars.length > 1 && measure(`${chars.join('')}…`) > max) chars.pop();
  return `${chars.join('')}…`;
}

const overlaps = (a, b) => Math.abs(a.x - b.x) < (a.w + b.w) / 2 + GAP && Math.abs(a.y - b.y) < a.h;
const near = (a, b) => Math.abs(a.x - b.x) < NAME_W && Math.abs(a.y - b.y) < BAND + 8;

function crowds(figures) {
  let groups = [];
  figures.forEach((f, i) => {
    const hit = groups.filter(g => g.some(j => near(f, figures[j])));
    groups = [...groups.filter(g => !hit.includes(g)), [...hit.flat(), i]];
  });
  return groups;
}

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

// figures: { x, y (head), rise (clearance for a balloon), name, wrap?(name), alert?, walking? }. Returns, in the
// same order, { text, x, y (tag bottom), w, h } or null for a tag with no room left. Figures that call for the
// owner are placed first and never hide. Walkers are placed last and don't change how short the others are cut.
export function layoutTags(figures, opts) {
  const { measure } = opts;
  const out = figures.map(() => null);
  const placed = [];
  const calling = g => g.some(i => figures[i].alert);
  for (const group of crowds(figures).sort((a, b) => calling(b) - calling(a))) {
    group.sort((i, j) => !!figures[j].alert - !!figures[i].alert || figures[i].x - figures[j].x || i - j);
    const place = (i, step, taken) => {
      const f = figures[i];
      const name = cutName(f.name, WIDTHS[step], measure);
      // A cut-down crowd drops the "needs you" wording: the colour and the balloon still say it.
      const text = step === 0 && f.wrap ? f.wrap(name) : name;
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
