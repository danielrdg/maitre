import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { boot } from '../../lounge/js/main.js';
import { STEP } from '../../lounge/js/sim.js';

// A page just real enough for boot(): every element is a stub, the canvas context swallows any call.
const noop = () => {};
function ctx2d() {
  const store = {};
  return new Proxy(store, {
    get: (o, k) => (k in o ? o[k] : k === 'measureText' ? () => ({ width: 0 }) : k === 'getImageData' ? (x, y, w, h) => ({ data: new Uint8ClampedArray(w * h * 4), width: w, height: h }) : k === 'createImageData' ? (w, h) => ({ data: new Uint8ClampedArray(w * h * 4), width: w, height: h }) : k === 'createLinearGradient' || k === 'createRadialGradient' || k === 'createPattern' ? () => ({ addColorStop: noop }) : noop),
    set: (o, k, v) => { o[k] = v; return true; },
  });
}
let ownerDoc = null;
function element(tag) {
  const e = {
    ownerDocument: ownerDoc, tag, tagName: tag.toUpperCase(), children: [], style: {}, dataset: {}, className: '', textContent: '', width: 0, height: 0,
    classList: { toggle: noop, add: noop, remove: noop, contains: () => false },
    append(...c) { e.children.push(...c); }, appendChild(c) { e.children.push(c); return c; }, replaceChildren(...c) { e.children = c; },
    addEventListener: noop, removeEventListener: noop, setAttribute: noop, remove: noop, focus: noop, contains: () => false,
    querySelector: () => null, querySelectorAll: () => [], getBoundingClientRect: () => ({ left: 0, top: 0, width: 1280, height: 800 }),
    getContext: () => ctx2d(), toDataURL: () => '', insertBefore: noop,
  };
  return e;
}

function page() {
  const frames = [];
  const els = new Map();
  const doc = ownerDoc = {
    documentElement: element('html'), title: '', hidden: false,
    getElementById: id => { if (!els.has(id)) els.set(id, element('div')); return els.get(id); },
    createElement: element, createTextNode: text => ({ tag: '#text', textContent: text }),
    querySelectorAll: () => [], addEventListener: noop, removeEventListener: noop,
  };
  doc.defaultView = {
    location: { search: '' }, performance: { now: () => 0 }, screen: { availWidth: 1920, availHeight: 1080 },
    outerWidth: 1280, outerHeight: 800, innerWidth: 1280, innerHeight: 800, devicePixelRatio: 1,
    setTimeout: () => 0, setInterval: () => 0, clearTimeout: noop, clearInterval: noop, resizeTo: noop, moveTo: noop,
    requestAnimationFrame: fn => { frames.push(fn); return frames.length; }, addEventListener: noop, removeEventListener: noop,
    document: doc,
  };
  return { doc, frames };
}

// The live lounge and the demo are the building: a name that boot() declares must not hide one it imports.
test('the lounge page runs frames in building mode (live and demo) without throwing', () => {
  const sources = [];
  class FakeSource {
    constructor(url) { this.url = url; this.listeners = {}; sources.push(this); }
    addEventListener(type, fn) { this.listeners[type] = fn; }
    close() {}
  }
  const was = globalThis.EventSource, wasDoc = globalThis.document;
  globalThis.EventSource = FakeSource;
  try {
    for (const search of ['', '?demo=1']) {
      const { doc, frames } = page();
      doc.defaultView.location.search = search;
      globalThis.document = doc;
      boot(doc);
      assert.equal(frames.length, 1, `${search || 'live'}: the first frame is queued`);
      if (search === '') {
        const src = sources.at(-1);
        const room = { room: '@s1', session: 's1', model: 'opus', state: 'blocked', since: 1, updatedAt: 1, task: 't', steps: [], subagents: [], kind: 'code', project: 'api',
          block: { kind: 'permission', tool: 'Bash', detail: 'ls', promptId: 'p1' }, outside: { host: 'tmux', plugin: true, label: 'api', folder: '/w/api' } };
        src.listeners.snapshot({ data: JSON.stringify({ rooms: [room], floors: [{ project: 'api', floor: 1, theme: 'deco', locked: false }] }) });
      }
      for (let i = 0; i < 4; i++) frames.shift()(i * 40);
      assert.equal(frames.length, 1, `${search || 'live'}: it keeps asking for frames after four`);
    }
  } finally {
    if (was === undefined) delete globalThis.EventSource; else globalThis.EventSource = was;
    if (wasDoc === undefined) delete globalThis.document; else globalThis.document = wasDoc;
  }
});

// A 403 closes the source before any snapshot: the lounge shows no rooms, so the hint on how to open one stays.
test('a stream closed before the first snapshot shows the empty-lounge hint; one closed after it does not', () => {
  const sources = [];
  class FakeSource {
    constructor() { this.listeners = {}; sources.push(this); }
    addEventListener(type, fn) { this.listeners[type] = fn; }
    close() {}
  }
  const was = globalThis.EventSource, wasDoc = globalThis.document;
  globalThis.EventSource = FakeSource;
  try {
    for (const snapshot of [false, true]) {
      const { doc } = page();
      globalThis.document = doc;
      boot(doc);
      const src = sources.at(-1);
      if (snapshot) src.listeners.snapshot({ data: JSON.stringify({ rooms: [], floors: [] }) });
      src.readyState = 2;
      src.listeners.error();
      const byClass = c => doc.getElementById('stage').children.find(e => e.className === c);
      assert.equal(byClass('notice').style.display, '');
      assert.equal(byClass('empty').style.display, snapshot ? 'none' : '');
    }
  } finally {
    if (was === undefined) delete globalThis.EventSource; else globalThis.EventSource = was;
    if (wasDoc === undefined) delete globalThis.document; else globalThis.document = wasDoc;
  }
});

test('the reception box posts what was typed and shows the reply; Enter again while busy sends nothing', async () => {
  const was = globalThis.EventSource, wasDoc = globalThis.document, wasFetch = globalThis.fetch;
  globalThis.EventSource = class { addEventListener() {} close() {} };
  const posts = [];
  let answer;
  globalThis.fetch = (url, init) => {
    posts.push([url, init.method, JSON.parse(init.body)]);
    return new Promise(resolve => { answer = body => resolve({ ok: true, status: 200, json: async () => body }); });
  };
  try {
    const { doc } = page();
    // The box is built by boot() itself, so its input has to record its listeners from the start.
    doc.createElement = tag => {
      const e = element(tag);
      if (tag === 'input') { e.listeners = {}; e.addEventListener = (type, fn) => { e.listeners[type] = fn; }; }
      return e;
    };
    globalThis.document = doc;
    boot(doc);
    const stage = doc.getElementById('stage');
    const input = stage.children.find(e => e.className === 'ask').children[0];
    const enter = () => input.listeners.keydown({ key: 'Enter', preventDefault: noop });

    input.value = 'fix the login';
    const first = enter();
    input.value = 'and the logout';
    enter(); // not awaited: if it did post, the assert below fails instead of hanging
    assert.deepEqual(posts, [['api/reception', 'POST', { text: 'fix the login' }]]);

    answer({ kind: 'question', id: 'q1', text: 'Which repo?' });
    await first;
    assert.equal(stage.children.findLast(e => e.className === 'pop small say').textContent, 'Which repo?');
  } finally {
    globalThis.fetch = wasFetch;
    if (was === undefined) delete globalThis.EventSource; else globalThis.EventSource = was;
    if (wasDoc === undefined) delete globalThis.document; else globalThis.document = wasDoc;
  }
});

// What scripts/capture-assets.mjs drives: the clock moves only when told, in whole sim steps.
test('a manual capture clock runs the timer queue and scrubs popups to simulation time', () => {
  const wasDoc = globalThis.document;
  try {
    const { doc, frames } = page();
    const win = doc.defaultView;
    win.location.search = '?demo=1&capture=1&seed=42';
    win.__maitreManualClock = true;
    globalThis.document = doc;
    boot(doc);
    assert.equal(frames.length, 0, 'no animation frame drives a manual clock');

    win.__maitreCapture.act('merge');
    const pop = doc.getElementById('stage').children.findLast(el => el.className.startsWith('pop'));
    let removed = false;
    pop.remove = () => { removed = true; };
    assert.equal(pop.style.animationPlayState, 'paused');

    const age = () => -parseFloat(pop.style.animationDelay);
    const advanceSteps = n => win.__maitreCapture.advance(n * STEP * 1000);
    for (let i = 1; i <= 10; i++) {
      advanceSteps(2);
      assert.ok(Math.abs(age() - i * 2 * STEP) < 1e-6, `after ${i} frames the popup is ${age()} s old`);
    }
    advanceSteps(0.5);
    assert.ok(Math.abs(age() - 20 * STEP) < 1e-6, 'half a step draws nothing');
    advanceSteps(0.5);
    assert.ok(Math.abs(age() - 21 * STEP) < 1e-6, 'the two halves make one step');

    advanceSteps(34); // 55 steps: under the popup's 1.9 s
    assert.equal(removed, false);
    advanceSteps(3); // 58 steps: past it, and no wall-clock timer ran
    assert.equal(removed, true);
  } finally {
    if (wasDoc === undefined) delete globalThis.document; else globalThis.document = wasDoc;
  }
});

// The README GIF: &building=1 films the building, and the lift lands on the simulation clock.
test('a building capture opens on the facade and rides to a floor on the manual clock', () => {
  const wasDoc = globalThis.document;
  try {
    const { doc } = page();
    const win = doc.defaultView;
    win.location.search = '?demo=1&capture=1&building=1&seed=42';
    win.__maitreManualClock = true;
    globalThis.document = doc;
    boot(doc);
    const title = () => doc.getElementById('stage').children
      .find(e => e.className === 'tag gold big' && e.style.display !== 'none')?.dataset.text.trim();
    assert.equal(title(), undefined, 'the facade has no floor title');
    win.__maitreCapture.ride(2);
    win.__maitreCapture.advance(8000);
    assert.equal(title(), '2 · api');
  } finally {
    if (wasDoc === undefined) delete globalThis.document; else globalThis.document = wasDoc;
  }
});

test('main.js declares no binding that shadows one of its imports', () => {
  const src = readFileSync(new URL('../../lounge/js/main.js', import.meta.url), 'utf8');
  const imported = new Set();
  for (const m of src.matchAll(/^import \{([^}]*)\} from/gm)) {
    for (const part of m[1].split(',')) imported.add(part.trim().split(/\s+as\s+/).pop());
  }
  imported.delete('');
  const declared = [...src.matchAll(/\b(?:let|const|var|function)\s+([A-Za-z_$][\w$]*)/g)].map(m => m[1]);
  assert.deepEqual(declared.filter(n => imported.has(n)), []);
});
