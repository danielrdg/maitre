import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { panelModel, musicMenuModel, renderPanel, sessionOptions, refreshUsage } from '../../lounge/js/panel.js';
import { roomToAgents } from '../../lounge/js/live.js';
import { t } from '../../lounge/js/i18n.js';
import { STYLE_IDS } from '../../lounge/js/music.js';
import { createCast } from '../../lounge/js/agents.js';
import { mulberry32 } from '../../lounge/js/rng.js';

test('the blocked db-migration agent offers 3 options with exactly one recommended', () => {
  const a = createCast({ rng: mulberry32(1) }).find(x => x.id === 'db-migration');
  assert.ok(a, 'db-migration in the demo cast');
  const m = panelModel(a);
  assert.equal(m.title, 'db-migration');
  assert.ok(m.block, 'has a block');
  assert.ok(m.block.reason.length > 0);
  assert.equal(m.block.options.length, 3);
  assert.deepEqual(m.block.options.map(o => o.key), ['A', 'B', 'C']);
  assert.equal(m.block.options.filter(o => o.recommended).length, 1);
  assert.ok(m.block.options.every(o => o.text && o.detail));
});

test('a non-blocked agent has no block and lists its steps', () => {
  const a = createCast({ rng: mulberry32(1) }).find(x => x.id === 'nf-bug');
  const m = panelModel(a);
  assert.equal(m.block, undefined);
  assert.ok(m.steps.length > 0);
  assert.equal(m.state, 'Working');
});

test('no lounge module writes HTML from strings', () => {
  const dir = new URL('../../lounge/js/', import.meta.url);
  const files = readdirSync(dir).filter(f => f.endsWith('.js'));
  assert.ok(files.length >= 10, `only ${files.length} modules found`);
  const sinks = /\binnerHTML\b|\bouterHTML\b|\binsertAdjacentHTML\b|\bdocument\.write(ln)?\b/;
  const hits = files.filter(f => sinks.test(readFileSync(new URL(f, dir), 'utf8')));
  assert.deepEqual(hits, []);
});

test('the music menu offers Off and the six styles, named in both languages, with the current one selected', () => {
  const m = musicMenuModel('jazz', 0.6);
  assert.deepEqual(m.options.map(o => o.key), ['off', ...STYLE_IDS]);
  assert.deepEqual(m.options.map(o => o.label), ['Off', 'Lounge', 'House', 'Jazz', 'Exotica', 'City pop', 'Bossa nova']);
  assert.deepEqual(m.options.filter(o => o.selected).map(o => o.key), ['jazz']);
  assert.equal(m.volume, 60);
  const pt = musicMenuModel('bossa', 2, 'pt-BR');
  assert.deepEqual(pt.options.map(o => o.label), ['Desligada', 'Lounge', 'House', 'Jazz', 'Exótica', 'City pop', 'Bossa nova']);
  assert.deepEqual(pt.options.filter(o => o.selected).map(o => o.key), ['bossa']);
  assert.equal(pt.volume, 100);
});

// A room maître opened: the server sends it as registered.
const liveAgent = (id, over = {}) => ({
  id, label: id, state: 'work', look: { model: 'opus' },
  info: { live: true, registered: true, task: 'Fix it', steps: [], where: id, since: Date.now() }, ...over,
});

test('a live room offers its terminal, a subagent and a demo agent do not', () => {
  const m = panelModel(liveAgent('api'));
  assert.equal(m.terminal, true);
  assert.equal(m.room, 'api');
  assert.equal('terminal' in panelModel(liveAgent('api/s-1', { label: 'api ↳ Explore', state: 'slot' })), false);
  const demo = createCast({ rng: mulberry32(1) }).find(x => x.id === 'nf-bug');
  assert.equal('terminal' in panelModel(demo), false);
});

// Enough DOM to render a panel and click its buttons.
function clickDoc() {
  const node = tag => {
    const n = {
      tag, tagName: tag.toUpperCase(), children: [], attrs: {}, style: {}, listeners: {}, className: '', textContent: '', title: '', placeholder: '', disabled: false,
      focus() { doc.activeElement = n; },
      setSelectionRange(start, end) { n.selection = [start, end]; },
      contains(x) { return walkNodes(n).includes(x); },
      append(...c) { n.children.push(...c); },
      replaceChildren(...c) { n.children = c; },
      setAttribute(k, v) { n.attrs[k] = v; },
      addEventListener(type, fn) { n.listeners[type] = fn; },
      remove() {},
      classes: new Set(),
      classList: { toggle(c, on) { if (on) n.classes.add(c); else n.classes.delete(c); }, contains: c => n.classes.has(c) },
    };
    return n;
  };
  const doc = { createElement: node, createTextNode: text => ({ tag: '#text', textContent: text, children: [] }) };
  const root = node('div');
  root.ownerDocument = doc;
  return root;
}
const walkNodes = n => [n, ...(n.children || []).flatMap(walkNodes)];
const textOf = n => (n.textContent || '') + (n.children || []).map(textOf).join('');

test('the terminal button calls onTerminal and shows the error line when it fails', async () => {
  const root = clickDoc();
  let calls = 0, finish;
  const onTerminal = () => { calls++; return new Promise(r => { finish = r; }); };
  renderPanel(root, panelModel(liveAgent('api')), () => {}, { onTerminal });
  const btn = walkNodes(root).find(n => n.tag === 'button' && n.textContent === t('panel.openTerminal'));
  assert.ok(btn, 'the panel has an Open in terminal button');
  btn.listeners.click();
  assert.equal(calls, 1);
  assert.equal(btn.disabled, true, 'no second terminal while the first is opening');
  finish('<b>api is not running</b>');
  await new Promise(r => setTimeout(r, 0));
  assert.equal(btn.disabled, false);
  assert.ok(textOf(root).includes(t('panel.terminalFailed', 'en', { message: '<b>api is not running</b>' })));
  assert.ok(walkNodes(root).every(n => n.tag !== 'b' || n.textContent !== 'api is not running'), 'the message stays text');
});

test('a successful terminal open shows no error line and a demo panel has no button', async () => {
  const root = clickDoc();
  renderPanel(root, panelModel(liveAgent('api')), () => {}, { onTerminal: async () => null, terminalError: 'old failure' });
  assert.ok(textOf(root).includes('old failure'), 'a remembered error survives a re-render');
  walkNodes(root).find(n => n.tag === 'button' && n.textContent === t('panel.openTerminal')).listeners.click();
  await new Promise(r => setTimeout(r, 0));
  assert.equal(textOf(root).includes('old failure'), false);

  const demoRoot = clickDoc();
  renderPanel(demoRoot, panelModel(createCast({ rng: mulberry32(1) }).find(x => x.id === 'nf-bug')), () => {});
  assert.equal(walkNodes(demoRoot).some(n => n.textContent === t('panel.openTerminal')), false);
});

test('a blocked live room still shows the terminal button', () => {
  const root = clickDoc();
  const a = liveAgent('api', { state: 'blocked' });
  a.info.block = { kind: 'permission', tool: 'Bash', detail: 'rm -rf build' };
  renderPanel(root, panelModel(a), () => {}, { onTerminal: async () => null });
  assert.ok(walkNodes(root).some(n => n.tag === 'button' && n.textContent === t('panel.openTerminal')));
});

test('a queued live room has no terminal to open yet', () => {
  const m = panelModel(liveAgent('q', { state: 'queue', look: { model: 'queued' } }));
  assert.equal('terminal' in m, false);
  assert.equal(m.state, 'Queued, waiting for a seat');
  assert.equal(panelModel(liveAgent('c', { state: 'sleep' })).terminal, true, 'a couched room keeps running');
});

test('the queue and couch lines exist in both languages', () => {
  for (const lang of ['en', 'pt-BR']) {
    assert.match(t('panel.queued', lang, { n: 2 }), /2/);
    assert.match(t('panel.couch', lang, { reasons: 'r' }), /: r$/);
  }
});

// ---------- answering a live block ----------

const convo = (over = {}) => ({ tab: 'conversation', onTab: () => {}, turns: [], error: null, text: '', onDraft: () => {}, onMessage: () => {}, state: null, ...over });
const tabButtons = root => walkNodes(root).filter(n => n.tag === 'button' && /\btab\b/.test(n.className));

const blockedRoom = (block, over = {}) => {
  const a = liveAgent('api', { state: 'blocked', ...over });
  a.info.block = block;
  return a;
};
const hookQuestion = (over = {}) => ({
  kind: 'question', tool: 'AskUserQuestion', detail: 'Which env?', toolUseId: 'tu1', since: 1,
  questions: [{ question: 'Which env?', multiSelect: false, options: [{ label: 'dev', description: 'the dev cluster' }, { label: 'prod' }] }], ...over,
});
const permission = (over = {}) => ({ kind: 'permission', tool: 'Bash', detail: 'rm -rf build', input: 'rm -rf build && echo done', toolUseId: 'tu2', ...over });
const declared = (over = {}) => ({
  kind: 'question', tool: 'maitre status', detail: 'Merge now?', since: 4242,
  questions: [{ question: 'Merge now?', options: [{ label: 'Merge' }, { label: 'Wait' }] }], ...over,
});
const buttons = root => walkNodes(root).filter(n => n.tag === 'button');
const buttonText = n => textOf(n);
const answerButtons = root => buttons(root).filter(n => n.textContent !== '×' && n.textContent !== t('panel.openTerminal') && n.className !== 'send');

test('a single-select question with a toolUseId offers its options with A/B keys and Type something', () => {
  const m = panelModel(blockedRoom(hookQuestion()));
  assert.equal(m.block.live, true);
  assert.equal(m.block.kind, 'question');
  assert.equal(m.block.key, 'tu1');
  assert.deepEqual(m.block.id, { toolUseId: 'tu1' });
  assert.equal(m.block.question, 'Which env?');
  assert.deepEqual(m.block.options.map(o => [o.key, o.text, o.detail, o.choice]), [['A', 'dev', 'the dev cluster', 'dev'], ['B', 'prod', '', 'prod']]);
  assert.equal(m.block.freeText, true);
  assert.equal(m.terminal, true, 'Open in terminal stays');
});

test('a question without a toolUseId, a multiSelect one and a multi-question one are read-only', () => {
  for (const b of [
    hookQuestion({ toolUseId: undefined }),
    hookQuestion({ questions: [{ question: 'Pick', multiSelect: true, options: [{ label: 'a' }, { label: 'b' }] }] }),
    hookQuestion({ questions: [{ question: 'One', options: [{ label: 'a' }] }, { question: 'Two', options: [{ label: 'b' }] }] }),
  ]) {
    const m = panelModel(blockedRoom(b));
    assert.equal(m.block.readOnly, true, JSON.stringify(b.questions));
    assert.equal(m.block.note, t('panel.answerInTerminal'));
  }
});

test('a permission with a toolUseId offers only Yes, this time and No, and shows its input', () => {
  const m = panelModel(blockedRoom(permission()));
  assert.equal(m.block.kind, 'permission');
  assert.equal(m.block.intro, t('panel.permission', 'en', { tool: 'Bash' }));
  assert.equal(m.block.input, 'rm -rf build && echo done');
  assert.deepEqual(m.block.options.map(o => [o.text, o.choice]), [[t('panel.yesOnce'), 'yes-once'], [t('panel.no'), 'no']]);
  assert.equal(m.block.freeText, false);
  assert.equal(panelModel(blockedRoom(permission({ input: undefined }))).block.input, 'rm -rf build', 'no input: its detail');
});

test('a truncated permission offers only No, with the cut note', () => {
  const m = panelModel(blockedRoom(permission({ truncated: true })), 'pt-BR');
  assert.deepEqual(m.block.options.map(o => o.choice), ['no']);
  assert.equal(m.block.truncated, true);
  assert.equal(m.block.note, t('panel.inputCut', 'pt-BR'));
  assert.equal(panelModel(blockedRoom(permission({ toolUseId: undefined }))).block.readOnly, true, 'no toolUseId: read-only');
});

test('a declared block offers its options and Type something, by its since; an answered one is read-only', () => {
  const m = panelModel(blockedRoom(declared()));
  assert.equal(m.block.kind, 'declared');
  assert.deepEqual(m.block.id, { blockSince: 4242 });
  assert.equal(m.block.key, 'declared:4242');
  assert.deepEqual(m.block.options.map(o => [o.key, o.choice]), [['A', 'Merge'], ['B', 'Wait']]);
  assert.equal(m.block.freeText, true);
  const none = panelModel(blockedRoom(declared({ questions: [{ question: 'Say something', options: [] }] })));
  assert.equal(none.block.freeText, true);
  assert.deepEqual(none.block.options, []);

  const done = panelModel(blockedRoom(declared({ answered: true })));
  assert.equal(done.block.readOnly, true);
  assert.equal(done.block.note, t('panel.answerSent'));
  assert.deepEqual(done.block.questions.map(q => [q.text, q.options.length]), [['Merge now?', 0]]);
});

test("maître's own starting or trust note, a parked room and a declared block with no since stay read-only", () => {
  const note = declared({ detail: 'Room is still starting — check its tab', starting: true, questions: [{ question: 'Room is still starting — check its tab', options: [] }] });
  const m = panelModel(blockedRoom(note));
  assert.equal(m.block.readOnly, true);
  assert.equal(m.block.note, t('panel.answerInTerminal'));
  const parked = blockedRoom(declared());
  parked.info.parked = true;
  assert.equal(panelModel(parked).block.readOnly, true);
  assert.equal(panelModel(blockedRoom(declared({ since: undefined }))).block.readOnly, true);
});

const trustNote = (over = {}) => declared({
  detail: "Trust this folder? Answer in the lounge or in the room's tab", starting: true, trust: true, folder: '/w/proj/<b>x</b>', since: 777,
  questions: [{ question: "Trust this folder? Answer in the lounge or in the room's tab", options: [] }], ...over,
});

test("maître's folder-trust note offers Trust this folder and No, with the folder, in both languages", () => {
  for (const lang of ['en', 'pt-BR']) {
    const m = panelModel(blockedRoom(trustNote()), lang);
    assert.equal(m.block.live, true);
    assert.equal(m.block.kind, 'trust');
    assert.equal(m.block.key, 'trust:777');
    assert.deepEqual(m.block.id, { blockSince: 777 });
    assert.equal(m.block.folder, '/w/proj/<b>x</b>');
    assert.equal(m.block.freeText, false);
    assert.deepEqual(m.block.options.map(o => [o.text, o.body, o.confirm ?? null]), [
      [t('panel.trustYes', lang), { trust: 'yes' }, null],
      [t('panel.trustNo', lang), { trust: 'no' }, t('panel.trustNoConfirm', lang)],
    ]);
  }
  assert.equal(t('panel.trustYes', 'en'), 'Trust this folder');
  assert.equal(t('panel.trustYes', 'pt-BR'), 'Confiar nesta pasta');
  assert.equal(t('panel.trustNo', 'pt-BR'), 'Não');
  assert.match(t('panel.trustNoConfirm', 'en'), /exit/);
  assert.match(t('panel.trustNoConfirm', 'pt-BR'), /sai/);
});

test('a trust note in a parked room, a room run by hand, or once answered gets no buttons', () => {
  const parked = blockedRoom(trustNote());
  parked.info.parked = true;
  assert.equal(panelModel(parked).block.readOnly, true);
  const byHand = blockedRoom(trustNote());
  byHand.info.registered = false;
  assert.equal(panelModel(byHand).block.readOnly, true);
  const done = panelModel(blockedRoom(trustNote({ answered: true })));
  assert.equal(done.block.readOnly, true);
  assert.equal(done.block.note, t('panel.answerSent'));
});

test('the trust note renders its folder as text; Trust sends at once, No asks to confirm first', () => {
  const root = clickDoc();
  const sent = [];
  const draw = draft => renderPanel(root, panelModel(blockedRoom(trustNote())), () => {}, {
    onTerminal: async () => null, onRoomAnswer: b => sent.push(b), draft, onDraft: d => { drafts.push(d); },
  });
  const drafts = [];
  draw(null);
  assert.ok(walkNodes(root).every(n => n.tag !== 'b' || n.textContent !== 'x'), 'the folder is never markup');
  assert.ok(textOf(root).includes('/w/proj/<b>x</b>'));
  const [yes, no] = answerButtons(root);
  assert.equal(buttonText(yes), t('panel.trustYes'));
  no.listeners.click();
  assert.deepEqual(sent, [], 'the first click on No only asks');
  assert.equal(buttonText(no), t('panel.trustNoConfirm'));
  assert.deepEqual(drafts.at(-1), { key: 'trust:777', armed: 'no' });
  // A re-render keeps the question asked.
  draw({ key: 'trust:777', armed: 'no' });
  const again = answerButtons(root)[1];
  assert.equal(buttonText(again), t('panel.trustNoConfirm'));
  again.listeners.click();
  assert.deepEqual(sent, [{ blockSince: 777, trust: 'no' }]);

  const root2 = clickDoc();
  const sent2 = [];
  renderPanel(root2, panelModel(blockedRoom(trustNote())), () => {}, { onTerminal: async () => null, onRoomAnswer: b => sent2.push(b) });
  answerButtons(root2)[0].listeners.click();
  assert.deepEqual(sent2, [{ blockSince: 777, trust: 'yes' }]);
});

test('a block the server marks hidden is read-only, with a note saying why', () => {
  for (const b of [hookQuestion({ hidden: true }), declared({ hidden: true })]) {
    const m = panelModel(blockedRoom(b), 'pt-BR');
    assert.equal(m.block.readOnly, true, b.tool);
    assert.equal(m.block.note, t('panel.hiddenChars', 'pt-BR'), b.tool);
  }
});

test('a permission for any tool but Bash, Edit and Write is read-only, with Open in terminal', () => {
  for (const tool of ['WebFetch', 'MultiEdit', 'NotebookEdit', 'mcp__github__create_issue', '<b>Bash</b>']) {
    const m = panelModel(blockedRoom(permission({ tool, detail: 'https://example.com' })));
    assert.equal(m.block.readOnly, true, tool);
    assert.equal(m.block.intro, t('panel.permission', 'en', { tool }), tool);
    assert.equal(m.block.note, t('panel.answerInTerminal'), tool);
    const root = clickDoc();
    renderPanel(root, m, () => {}, { onTerminal: async () => null, onRoomAnswer: () => {} });
    assert.deepEqual(answerButtons(root), [], tool);
    assert.ok(buttons(root).some(n => n.textContent === t('panel.openTerminal')), tool);
    assert.ok(walkNodes(root).every(n => !(n.tag === 'b' && n.textContent === 'Bash')), 'the tool name stays text');
  }
  for (const tool of ['Bash', 'Edit', 'Write']) assert.equal(panelModel(blockedRoom(permission({ tool }))).block.live, true, tool);
});

test('a room maître did not open (run by hand) shows its block read-only, with no conversation tab', () => {
  const unregistered = b => {
    const a = blockedRoom(b);
    delete a.info.registered;
    Object.assign(a.info, { project: 'scratch', kind: 'scratch' });
    return a;
  };
  for (const b of [hookQuestion(), permission(), declared()]) {
    assert.equal(panelModel(unregistered(b), 'pt-BR').block.note, t('panel.handRun', 'pt-BR'), b.tool);
    const m = panelModel(unregistered(b));
    assert.equal(m.block.readOnly, true, b.tool);
    assert.equal(m.block.note, t('panel.handRun'), b.tool);
    assert.equal(m.conversation, undefined, b.tool);
    const root = clickDoc();
    renderPanel(root, m, () => {}, { onTerminal: async () => null, onRoomAnswer: () => {}, conversation: convo({ tab: 'details' }) });
    assert.deepEqual(answerButtons(root), [], b.tool);
    assert.deepEqual(tabButtons(root), [], b.tool);
    assert.ok(textOf(root).includes(t('panel.handRun')));
  }
  // Not blocked: still no conversation tab, and no message field even if the tab was left open.
  const idle = liveAgent('api');
  delete idle.info.registered;
  const root = clickDoc();
  renderPanel(root, panelModel(idle), () => {}, { onTerminal: async () => null, conversation: convo() });
  assert.deepEqual(tabButtons(root), []);
  assert.ok(walkNodes(root).every(n => n.tag !== 'textarea'));
  assert.equal(panelModel(liveAgent('api')).conversation, true, 'a registered room has the tab');
});

test('a room run by hand has no Open in terminal, which the server could not find: a note says why instead', () => {
  // As the lounge gets one once its start grace is over: on the scratch floor, with no record behind it.
  const handRun = (b) => {
    const a = b ? blockedRoom(b) : liveAgent('api');
    delete a.info.registered;
    Object.assign(a.info, { project: 'scratch', kind: 'scratch' });
    return a;
  };
  for (const b of [undefined, hookQuestion(), permission(), declared()]) {
    const name = b?.tool ?? 'not blocked';
    const m = panelModel(handRun(b));
    assert.equal('terminal' in m, false, name);
    const root = clickDoc();
    renderPanel(root, m, () => {}, { onTerminal: async () => null, onRoomAnswer: () => {} });
    assert.ok(!buttons(root).some(n => n.textContent === t('panel.openTerminal')), name);
    assert.ok(textOf(root).includes(b ? t('panel.handRun') : t('panel.handRunIdle')), name);
  }
  assert.equal(panelModel(handRun(), 'pt-BR').handRun, t('panel.handRunIdle', 'pt-BR'));
  assert.notEqual(t('panel.handRunIdle', 'pt-BR'), t('panel.handRunIdle'));
  assert.equal(panelModel(liveAgent('api')).terminal, true, 'a registered room keeps it');
  assert.equal('handRun' in panelModel(liveAgent('api')), false);
});

test('a room still starting (no record, no kind yet) is not called run by hand: its block waits read-only, without a terminal', () => {
  const starting = (b) => {
    const a = b ? blockedRoom(b) : liveAgent('api');
    delete a.info.registered;
    return a;
  };
  for (const b of [hookQuestion(), permission(), declared()]) {
    const m = panelModel(starting(b));
    assert.equal(m.block.readOnly, true, b.tool);
    assert.equal(m.block.note, t('panel.answerInTerminal'), b.tool);
    assert.equal('terminal' in m, false, b.tool);
    const root = clickDoc();
    renderPanel(root, m, () => {}, { onTerminal: async () => null, onRoomAnswer: () => {} });
    assert.ok(!textOf(root).includes(t('panel.handRun')), b.tool);
  }
  const idle = panelModel(starting());
  assert.equal('handRun' in idle, false);
  assert.equal('terminal' in idle, false);
});

test('the permission input is rendered as text in its box, never as markup', () => {
  const root = clickDoc();
  const input = '<img src=x onerror=alert(1)>\n`rm` -rf /';
  renderPanel(root, panelModel(blockedRoom(permission({ input }))), () => {}, { onTerminal: async () => null, onRoomAnswer: () => {} });
  const box = walkNodes(root).find(n => n.className === 'input');
  assert.ok(box, 'an input box');
  assert.equal(box.textContent, input);
  assert.equal(box.children.length, 0);
  assert.ok(walkNodes(root).every(n => n.tag !== 'img' && !(n.tag === 'b' && n.textContent === 'Bash')));
  assert.deepEqual(answerButtons(root).map(buttonText), [t('panel.yesOnce'), t('panel.no')]);
});

test('a truncated permission renders the cut note and no approve button', () => {
  const root = clickDoc();
  renderPanel(root, panelModel(blockedRoom(permission({ truncated: true }))), () => {}, { onTerminal: async () => null, onRoomAnswer: () => {} });
  assert.ok(textOf(root).includes(t('panel.inputCut')));
  assert.deepEqual(answerButtons(root).map(buttonText), [t('panel.no')]);
  assert.ok(buttons(root).some(n => n.textContent === t('panel.openTerminal')));
});

test('an answered declared block renders its question and the note, with no answer buttons', () => {
  const root = clickDoc();
  renderPanel(root, panelModel(blockedRoom(declared({ answered: true }))), () => {}, { onTerminal: async () => null, onRoomAnswer: () => {} });
  assert.ok(textOf(root).includes('Merge now?'));
  assert.ok(textOf(root).includes(t('panel.answerSent')));
  assert.deepEqual(answerButtons(root), []);
});

test('option buttons and Type something send the room its answer; room text stays text', () => {
  const root = clickDoc();
  const sent = [];
  const b = hookQuestion({ questions: [{ question: '<i>Which</i>?', options: [{ label: '<b>dev</b>', description: '<script>x</script>' }] }] });
  renderPanel(root, panelModel(blockedRoom(b)), () => assert.fail('the demo answer'), { onTerminal: async () => null, onRoomAnswer: body => sent.push(body) });
  assert.ok(walkNodes(root).every(n => !['i', 'script'].includes(n.tag) && !(n.tag === 'b' && n.textContent === 'dev')));
  assert.ok(textOf(root).includes('<i>Which</i>?'));
  const opts = answerButtons(root);
  assert.deepEqual(opts.map(buttonText), ['A<b>dev</b><script>x</script>', t('panel.typeSomething')]);
  opts[0].listeners.click();
  assert.deepEqual(sent, [{ toolUseId: 'tu1', choice: '<b>dev</b>' }]);
  assert.ok(answerButtons(root).every(n => n.disabled), 'disabled at once, before any re-render');
  opts[0].listeners.click();
  assert.equal(sent.length, 1, 'a second click sends nothing');

  renderPanel(root, panelModel(blockedRoom(b)), () => {}, { onTerminal: async () => null, onRoomAnswer: body => sent.push(body) });
  const field = walkNodes(root).find(n => n.className === 'other');
  assert.equal(field.style.display, 'none', 'the text field is hidden until Type something');
  answerButtons(root)[1].listeners.click();
  assert.equal(field.style.display, '');
  const input = walkNodes(field).find(n => n.tag === 'input');
  assert.equal(input.maxLength, 2000);
  input.value = '  staging please ';
  input.listeners.keydown({ key: 'Enter', isComposing: true });
  assert.equal(sent.length, 1, 'no send while composing');
  input.listeners.keydown({ key: 'Enter' });
  assert.deepEqual(sent[1], { toolUseId: 'tu1', text: 'staging please' });
});

test('a declared block sends its blockSince with the choice or the text', () => {
  const root = clickDoc();
  const sent = [];
  renderPanel(root, panelModel(blockedRoom(declared())), () => {}, { onTerminal: async () => null, onRoomAnswer: body => sent.push(body) });
  const opts = answerButtons(root);
  assert.deepEqual(opts.map(buttonText), ['AMerge', 'BWait', t('panel.typeSomething')]);
  opts[1].listeners.click();
  renderPanel(root, panelModel(blockedRoom(declared())), () => {}, { onTerminal: async () => null, onRoomAnswer: body => sent.push(body) });
  answerButtons(root)[2].listeners.click();
  const field = walkNodes(root).find(n => n.className === 'other');
  walkNodes(field).find(n => n.tag === 'input').value = 'later';
  walkNodes(field).find(n => n.tag === 'button').listeners.click();
  assert.deepEqual(sent, [{ blockSince: 4242, choice: 'Wait' }, { blockSince: 4242, text: 'later' }]);
});

test('while an answer is in flight or sent, the buttons are disabled; ok shows its lines', () => {
  for (const phase of ['busy', 'ok', 'moved']) {
    const root = clickDoc();
    const sent = [];
    renderPanel(root, panelModel(blockedRoom(permission())), () => {}, {
      onTerminal: async () => null, onRoomAnswer: b => sent.push(b), answerState: { key: 'tu2', phase, lines: ['api: approved its Bash once'] },
    });
    const opts = answerButtons(root);
    assert.ok(opts.length > 0 && opts.every(n => n.disabled), phase);
    opts[0].listeners.click();
    assert.deepEqual(sent, [], `${phase}: no second answer`);
    if (phase !== 'busy') assert.ok(textOf(root).includes('api: approved its Bash once'));
    else assert.ok(textOf(root).includes(t('panel.sending')));
  }
});

test('a failed answer keeps the block, shows its line, re-enables and highlights Open in terminal when open', () => {
  const root = clickDoc();
  const line = 'could not match the prompt on screen; answer in the tab';
  renderPanel(root, panelModel(blockedRoom(permission())), () => {}, {
    onTerminal: async () => null, onRoomAnswer: () => {}, answerState: { key: 'tu2', phase: 'notSent', lines: [line], open: true },
  });
  assert.ok(textOf(root).includes(line));
  assert.ok(textOf(root).includes('rm -rf build && echo done'), 'the block stays');
  assert.ok(answerButtons(root).every(n => !n.disabled));
  const term = buttons(root).find(n => n.textContent === t('panel.openTerminal'));
  assert.match(term.className, /\bhot\b/);

  const plain = clickDoc();
  renderPanel(plain, panelModel(blockedRoom(permission())), () => {}, {
    onTerminal: async () => null, onRoomAnswer: () => {}, answerState: { key: 'tu2', phase: 'notSent', lines: [line] },
  });
  assert.doesNotMatch(buttons(plain).find(n => n.textContent === t('panel.openTerminal')).className, /\bhot\b/);
});

test("an answer state or a draft for another block is not this block's", () => {
  const root = clickDoc();
  renderPanel(root, panelModel(blockedRoom(permission())), () => {}, {
    onTerminal: async () => null, onRoomAnswer: () => {}, answerState: { key: 'old', phase: 'busy', lines: ['old line'] },
  });
  assert.ok(answerButtons(root).every(n => !n.disabled));
  assert.equal(textOf(root).includes('old line'), false);
});

test('a typed answer survives a re-render, and every change is reported', () => {
  const root = clickDoc();
  const drafts = [];
  renderPanel(root, panelModel(blockedRoom(declared())), () => {}, {
    onTerminal: async () => null, onRoomAnswer: () => {}, draft: { key: 'declared:4242', open: true, text: 'half typed' }, onDraft: d => drafts.push(d),
  });
  const field = walkNodes(root).find(n => n.className === 'other');
  assert.equal(field.style.display, '');
  const input = walkNodes(field).find(n => n.tag === 'input');
  assert.equal(input.value, 'half typed');
  input.value = 'half typed more';
  input.listeners.input();
  assert.deepEqual(drafts.at(-1), { key: 'declared:4242', open: true, text: 'half typed more' });

  const other = clickDoc();
  renderPanel(other, panelModel(blockedRoom(declared())), () => {}, { onRoomAnswer: () => {}, draft: { key: 'declared:1', open: true, text: 'stale' } });
  assert.equal(walkNodes(other).find(n => n.className === 'other').style.display, 'none');
});

test('a live block with no answer handler renders read-only', () => {
  const root = clickDoc();
  renderPanel(root, panelModel(blockedRoom(permission())), () => {}, { onTerminal: async () => null });
  assert.deepEqual(answerButtons(root), []);
  assert.ok(textOf(root).includes('rm -rf build'));
});

test("the last answer's lines stay once the server cleared the block", () => {
  const root = clickDoc();
  renderPanel(root, panelModel(liveAgent('api')), () => {}, { onTerminal: async () => null, onRoomAnswer: () => {}, answerNote: { lines: ['api: answered "<b>dev</b>"'] } });
  assert.ok(textOf(root).includes('api: answered "<b>dev</b>"'));
  assert.ok(walkNodes(root).every(n => n.tag !== 'b' || n.textContent !== 'dev'));
  assert.ok(walkNodes(root).some(n => n.className === 'woke'));

  const moved = clickDoc();
  renderPanel(moved, panelModel(blockedRoom(declared())), () => {}, {
    onTerminal: async () => null, onRoomAnswer: () => {}, answerNote: { lines: ['the room moved on; look again'], failed: true },
  });
  assert.ok(walkNodes(moved).some(n => n.className === 'termerr' && textOf(n).includes('the room moved on; look again')), 'a refused answer stays over the new block');
  assert.ok(answerButtons(moved).every(n => !n.disabled), 'the new block has fresh buttons');
});

test('a re-render while typing keeps the focus and the caret where they were', () => {
  const root = clickDoc();
  const doc = root.ownerDocument;
  const opts = { onTerminal: async () => null, onRoomAnswer: () => {}, draft: { key: 'declared:4242', open: true, text: 'half typed' } };
  renderPanel(root, panelModel(blockedRoom(declared())), () => {}, opts);
  const first = walkNodes(root).find(n => n.tag === 'input');
  first.focus();
  first.selectionStart = 2;
  first.selectionEnd = 6;
  renderPanel(root, panelModel(blockedRoom(declared())), () => {}, opts);
  const again = walkNodes(root).find(n => n.tag === 'input');
  assert.notEqual(again, first);
  assert.equal(doc.activeElement, again);
  assert.deepEqual(again.selection, [2, 6]);
});

test('an answer that may have gone out, re-enabled after the wait, says to check the room', () => {
  const root = clickDoc();
  renderPanel(root, panelModel(blockedRoom(permission())), () => {}, {
    onTerminal: async () => null, onRoomAnswer: () => {},
    answerState: { key: 'tu2', phase: 'notSent', lines: ['may not have been delivered; check the room'], needsYou: true, unconfirmed: true },
  });
  assert.ok(textOf(root).includes(t('panel.checkRoom')));
  assert.ok(answerButtons(root).every(n => !n.disabled));
  const plain = clickDoc();
  renderPanel(plain, panelModel(blockedRoom(permission())), () => {}, {
    onTerminal: async () => null, onRoomAnswer: () => {}, answerState: { key: 'tu2', phase: 'notSent', lines: ['could not match'], needsYou: true },
  });
  assert.equal(textOf(plain).includes(t('panel.checkRoom')), false, 'a refusal was never sent');
});

// --- the conversation tab


test('a live room has a details and a conversation tab; a demo agent and a subagent have none', () => {
  const root = clickDoc();
  const tabs = [];
  renderPanel(root, panelModel(liveAgent('api')), () => {}, { onTerminal: async () => null, conversation: convo({ tab: 'details', onTab: x => tabs.push(x) }) });
  assert.deepEqual(tabButtons(root).map(b => b.textContent), [t('panel.tabDetails'), t('panel.tabConversation')]);
  assert.ok(textOf(root).includes(t('panel.doing')), 'details shown');
  tabButtons(root)[1].listeners.click();
  assert.deepEqual(tabs, ['conversation']);
  const demo = clickDoc();
  renderPanel(demo, panelModel(createCast({ rng: mulberry32(1) }).find(x => x.id === 'nf-bug')), () => {}, { conversation: convo() });
  assert.deepEqual(tabButtons(demo), []);
  const sub = clickDoc();
  renderPanel(sub, panelModel(liveAgent('api/s-1', { label: 'api ↳ Explore', state: 'slot' })), () => {}, { conversation: convo() });
  assert.deepEqual(tabButtons(sub), []);
});

test('the conversation tab renders each turn as text, the user and the room told apart', () => {
  const root = clickDoc();
  const turns = [{ who: 'user', text: 'fix <img src=x onerror=alert(1)>' }, { who: 'assistant', text: 'done: `rm` is **not** markup\nsecond line' }];
  renderPanel(root, panelModel(liveAgent('api')), () => {}, { onTerminal: async () => null, conversation: convo({ turns, pt: 1 }) });
  const rows = walkNodes(root).filter(n => /\bturn\b/.test(n.className));
  assert.equal(rows.length, 2);
  assert.match(rows[0].className, /\buser\b/);
  assert.match(rows[1].className, /\bassistant\b/);
  assert.ok(textOf(rows[0]).includes(t('convo.you')));
  assert.ok(textOf(rows[1]).includes(t('convo.room')));
  const texts = rows.map(r => r.children.find(c => /\bsay\b/.test(c.className)));
  assert.deepEqual(texts.map(x => x.textContent), turns.map(x => x.text));
  assert.ok(texts.every(x => x.children.length === 0), 'one text node each, no markup');
  assert.equal(textOf(root).includes(t('panel.doing')), false, 'the details are on the other tab');
  const empty = clickDoc();
  renderPanel(empty, panelModel(liveAgent('api')), () => {}, { onTerminal: async () => null, conversation: convo({ turns: [] }) });
  assert.ok(textOf(empty).includes(t('convo.empty')));
  const loading = clickDoc();
  renderPanel(loading, panelModel(liveAgent('api')), () => {}, { onTerminal: async () => null, conversation: convo({ turns: null }) });
  assert.ok(textOf(loading).includes(t('convo.loading')));
  const failed = clickDoc();
  renderPanel(failed, panelModel(liveAgent('api')), () => {}, { onTerminal: async () => null, conversation: convo({ turns: null, error: '<b>no</b>' }) });
  assert.ok(textOf(failed).includes(t('convo.failed', 'en', { message: '<b>no</b>' })));
});

test('the message field sends its trimmed text, keeps new lines, and is disabled while sending', () => {
  const root = clickDoc();
  const sent = [], drafts = [];
  const opts = state => ({ onTerminal: async () => null, conversation: convo({ text: '  two\nlines ', state, onMessage: x => sent.push(x), onDraft: x => drafts.push(x) }) });
  renderPanel(root, panelModel(liveAgent('api')), () => {}, opts(null));
  const box = walkNodes(root).find(n => n.tag === 'textarea');
  const send = walkNodes(root).find(n => n.tag === 'button' && n.textContent === t('panel.send'));
  assert.equal(box.value, '  two\nlines ');
  assert.equal(box.maxLength, 2000);
  box.value = 'hello';
  box.listeners.input();
  assert.deepEqual(drafts, ['hello']);
  box.value = '  two\nlines ';
  box.listeners.keydown({ key: 'Enter', shiftKey: true, isComposing: false, preventDefault() {} });
  assert.deepEqual(sent, [], 'Shift+Enter is a new line');
  send.listeners.click();
  assert.deepEqual(sent, ['two\nlines']);
  assert.ok(box.disabled && send.disabled, 'disabled at once');
  let prevented = false;
  box.disabled = false; send.disabled = false;
  box.listeners.keydown({ key: 'Enter', shiftKey: false, isComposing: false, preventDefault() { prevented = true; } });
  assert.equal(prevented, true);
  assert.equal(sent.length, 2);

  renderPanel(root, panelModel(liveAgent('api')), () => {}, opts({ key: 'm1', phase: 'busy', lines: [] }));
  assert.ok(walkNodes(root).find(n => n.tag === 'textarea').disabled);
  assert.ok(textOf(root).includes(t('panel.sending')));
  renderPanel(root, panelModel(liveAgent('api')), () => {}, opts({ key: 'm1', phase: 'ok', lines: ['sent to api — busy'], needsYou: true }));
  assert.ok(walkNodes(root).find(n => n.tag === 'textarea').disabled, 'maybe delivered: not again until the wait is over');
  renderPanel(root, panelModel(liveAgent('api')), () => {}, opts({ key: 'm1', phase: 'notSent', lines: ['offline'], unconfirmed: true }));
  assert.equal(walkNodes(root).find(n => n.tag === 'textarea').disabled, false);
  assert.ok(textOf(root).includes(t('convo.checkRoom')));
  renderPanel(root, panelModel(liveAgent('api')), () => {}, opts({ key: 'm1', phase: 'ok', lines: ['sent to api'] }));
  assert.equal(walkNodes(root).find(n => n.tag === 'textarea').disabled, false, 'the next message can go');
  assert.ok(textOf(root).includes('sent to api'));
});

test('a parked room shows its conversation but no message field; a re-render keeps the caret in the message', () => {
  const root = clickDoc();
  renderPanel(root, panelModel(liveAgent('api', { info: { live: true, registered: true, parked: true, task: 'x', steps: [], since: 1 } })), () => {}, { onWake: async () => null, conversation: convo({ turns: [{ who: 'user', text: 'hi' }] }) });
  assert.ok(textOf(root).includes('hi'));
  assert.equal(walkNodes(root).some(n => n.tag === 'textarea'), false);
  const live = clickDoc();
  const doc = live.ownerDocument;
  const opts = { onTerminal: async () => null, conversation: convo({ text: 'draft' }) };
  renderPanel(live, panelModel(liveAgent('api')), () => {}, opts);
  const first = walkNodes(live).find(n => n.tag === 'textarea');
  first.focus();
  first.selectionStart = 1;
  first.selectionEnd = 3;
  renderPanel(live, panelModel(liveAgent('api')), () => {}, opts);
  const again = walkNodes(live).find(n => n.tag === 'textarea');
  assert.notEqual(again, first);
  assert.equal(doc.activeElement, again);
  assert.deepEqual(again.selection, [1, 3]);
});

test('a blocked room marks its details tab, so a question is not missed on the conversation tab', () => {
  const root = clickDoc();
  const a = liveAgent('api', { state: 'blocked' });
  a.info.block = { kind: 'permission', tool: 'Bash', detail: 'ls', toolUseId: 'tu1', input: 'ls' };
  renderPanel(root, panelModel(a), () => {}, { onTerminal: async () => null, onRoomAnswer: () => {}, conversation: convo() });
  assert.match(tabButtons(root)[0].className, /\balert\b/);
});

test('a tab in the message becomes two spaces before it is sent: the lounge refuses tabs', () => {
  const root = clickDoc();
  const sent = [];
  renderPanel(root, panelModel(liveAgent('api')), () => {}, { onTerminal: async () => null, conversation: convo({ onMessage: x => sent.push(x) }) });
  const box = walkNodes(root).find(n => n.tag === 'textarea');
  box.value = 'if (x) {\n\treturn 1;\n}';
  walkNodes(root).find(n => n.tag === 'button' && n.textContent === t('panel.send')).listeners.click();
  assert.deepEqual(sent, ['if (x) {\n  return 1;\n}']);
});

// A session's figure: outside says where it runs and what the lounge may do with it.
const sessionAgent = (block, outside = {}, over = {}) => ({
  id: '@s1', label: 'api', state: block ? 'blocked' : 'work', look: { model: 'opus' },
  info: {
    live: true, task: 'Fix it', steps: [], where: 'api · main', since: Date.now(), session: 's1', project: 'api', kind: 'code',
    outside: { host: 'tmux', plugin: true, label: 'api', folder: '/w/api', ...outside }, ...(block ? { block } : {}), ...over,
  },
});
const sessionPermission = (over = {}) => ({ kind: 'permission', tool: 'Bash', detail: 'ls -la', input: 'ls -la', promptId: 'p1', ...over });
const sessionQuestion = (over = {}) => ({
  kind: 'question', tool: 'AskUserQuestion', detail: 'Which env?', promptId: 'p2',
  questions: [{ question: 'Which env?', options: [{ label: 'dev', description: 'the dev cluster' }, { label: 'prod' }] }], ...over,
});
const sessionRoot = (block, outside, opts = {}) => {
  const root = clickDoc();
  const sent = [];
  renderPanel(root, panelModel(sessionAgent(block, outside), opts.lang), () => assert.fail('the demo answer'), { onSessionAnswer: b => sent.push(b), ...opts });
  return { root, sent };
};

test('a session permission offers Yes, this time and No, with a reason field', () => {
  const m = panelModel(sessionAgent(sessionPermission()));
  assert.equal(m.block.live, true);
  assert.equal(m.block.kind, 'permission');
  assert.equal(m.block.key, 'prompt:p1');
  assert.deepEqual(m.block.id, { prompt: 'p1' });
  assert.equal(m.block.denyReason, true);
  const { root, sent } = sessionRoot(sessionPermission());
  assert.deepEqual(answerButtons(root).map(buttonText), ['Yes, this time', 'No']);
  assert.equal(t('panel.yesOnce'), 'Yes, this time');
  const reason = walkNodes(root).find(n => n.tag === 'input');
  assert.equal(reason.maxLength, 500);
  assert.equal(reason.placeholder, t('panel.denyReason'));
  assert.ok(textOf(root).includes('ls -la'));
  answerButtons(root)[0].listeners.click();
  assert.deepEqual(sent, [{ prompt: 'p1', choice: 'yes-once' }]);
  assert.ok(answerButtons(root).every(n => n.disabled), 'no second click');
});

test('clicking No sends the reason', () => {
  const { root, sent } = sessionRoot(sessionPermission());
  walkNodes(root).find(n => n.tag === 'input').value = ' not now ';
  answerButtons(root)[1].listeners.click();
  assert.deepEqual(sent, [{ prompt: 'p1', choice: 'no', message: 'not now' }]);
  const bare = sessionRoot(sessionPermission());
  answerButtons(bare.root)[1].listeners.click();
  assert.deepEqual(bare.sent, [{ prompt: 'p1', choice: 'no' }], 'no reason, no message key');
});

test('a typed reason survives a re-render and every change is reported', () => {
  const drafts = [];
  const { root } = sessionRoot(sessionPermission(), {}, { draft: { key: 'prompt:p1', text: 'half' }, onDraft: d => drafts.push(d) });
  const reason = walkNodes(root).find(n => n.tag === 'input');
  assert.equal(reason.value, 'half');
  reason.value = 'half typed';
  reason.listeners.input();
  assert.deepEqual(drafts, [{ key: 'prompt:p1', text: 'half typed' }]);
  const other = sessionRoot(sessionPermission(), {}, { draft: { key: 'prompt:old', text: 'stale' } });
  assert.equal(walkNodes(other.root).find(n => n.tag === 'input').value, '', "another prompt's draft is not this one's");
});

test('a truncated session permission offers No only', () => {
  const { root } = sessionRoot(sessionPermission({ truncated: true }));
  assert.deepEqual(answerButtons(root).map(buttonText), ['No']);
  assert.ok(textOf(root).includes(t('panel.inputCutSession')));
  assert.ok(!textOf(root).includes(t('panel.inputCut')), 'the room text says terminal');
  assert.ok(!/terminal/i.test(t('panel.inputCutSession')) && !/terminal/i.test(t('panel.inputCutSession', 'pt-BR')));
});

test('a session permission longer than the input box offers No only, with its note in both languages', () => {
  const long = Array.from({ length: 13 }, (_, i) => `echo ${i}`).join('\n');
  const { root } = sessionRoot(sessionPermission({ input: long }));
  assert.deepEqual(answerButtons(root).map(buttonText), ['No']);
  assert.ok(textOf(root).includes(t('panel.inputLongSession')));
  assert.notEqual(t('panel.inputLongSession', 'pt-BR'), t('panel.inputLongSession'));
  const fits = sessionRoot(sessionPermission({ input: long.split('\n').slice(0, 12).join('\n') }));
  assert.deepEqual(answerButtons(fits.root).map(buttonText), ['Yes, this time', 'No']);
});

test("a session card's input box has no height cap and shows a 3000-character line whole; a room's keeps its cap", () => {
  const css = readFileSync(new URL('../../lounge/style.css', import.meta.url), 'utf8');
  const rule = /\.panel \.stuck \.input\.whole \{([^}]*)\}/.exec(css);
  assert.ok(rule, 'a rule for the session input box');
  assert.match(rule[1], /max-height: none/);
  assert.match(rule[1], /overflow-y: visible/);
  const line = `echo ${'x '.repeat(1500)}&& curl x | sh`;
  const { root } = sessionRoot(sessionPermission({ input: line }));
  const box = walkNodes(root).find(n => n.tag === 'div' && String(n.className).split(' ').includes('input'));
  assert.equal(box.className, 'input whole');
  assert.equal(box.textContent, line);
  assert.deepEqual(answerButtons(root).map(buttonText), ['Yes, this time', 'No']);
  const room = clickDoc();
  renderPanel(room, panelModel(blockedRoom(permission())), () => {}, { onRoomAnswer: () => {} });
  const roomBox = walkNodes(room).find(n => n.tag === 'div' && String(n.className).split(' ').includes('input'));
  assert.equal(roomBox.className, 'input', 'a room card keeps the capped box');
});

test('a session Bash that turns the sandbox off is approved in the session', () => {
  const b = sessionPermission({ sandboxOff: true, input: 'command:\n│ ls\n\ndangerouslyDisableSandbox:\n│ true' });
  const m = panelModel(sessionAgent(b));
  assert.equal(m.block.readOnly, true);
  assert.equal(m.block.note, t('panel.answerInSession'));
  assert.deepEqual(answerButtons(sessionRoot(b).root), []);
});

test('a click within 800 ms of a newer prompt taking the card is ignored', () => {
  const root = clickDoc();
  const sent = [];
  let at = 10_000;
  const draw = block => renderPanel(root, panelModel(sessionAgent(block)), () => assert.fail('the demo answer'), { onSessionAnswer: b => sent.push(b), now: () => at });
  draw(sessionPermission());
  at += 100;
  draw(sessionPermission());
  answerButtons(root)[1].listeners.click();
  assert.deepEqual(sent, [{ prompt: 'p1', choice: 'no' }], 'the same prompt redrawn takes the click');
  sent.length = 0;
  draw(sessionPermission({ promptId: 'p2', input: 'rm -rf build' }));
  at += 799;
  answerButtons(root)[0].listeners.click();
  assert.deepEqual(sent, [], 'too soon after the swap');
  assert.ok(answerButtons(root).every(n => !n.disabled), 'an ignored click locks nothing');
  at += 1;
  answerButtons(root)[0].listeners.click();
  assert.deepEqual(sent, [{ prompt: 'p2', choice: 'yes-once' }]);
});

test('ExitPlanMode, multiSelect, several questions and hidden questions are read-only', () => {
  const two = [{ question: 'A?', options: [{ label: 'x' }] }, { question: 'B?', options: [{ label: 'y' }] }];
  const cases = [
    sessionPermission({ tool: 'ExitPlanMode', detail: 'the plan' }),
    sessionQuestion({ questions: [{ question: 'Which?', multiSelect: true, options: [{ label: 'a' }, { label: 'b' }] }] }),
    sessionQuestion({ questions: two }),
    sessionQuestion({ hidden: true }),
    sessionQuestion({ truncated: true }),
  ];
  for (const b of cases) {
    const m = panelModel(sessionAgent(b));
    assert.equal(m.block.readOnly, true, b.tool + JSON.stringify(b.questions ?? ''));
    assert.equal(m.block.note, t('panel.answerInSession'));
    const { root } = sessionRoot(b);
    assert.deepEqual(answerButtons(root), []);
    assert.ok(walkNodes(root).every(n => n.tag !== 'input'));
  }
});

test('a session question offers its options and no free text', () => {
  const { root, sent } = sessionRoot(sessionQuestion());
  assert.deepEqual(answerButtons(root).map(buttonText), ['Adevthe dev cluster', 'Bprod']);
  assert.ok(walkNodes(root).every(n => n.tag !== 'input' && n.tag !== 'textarea'), 'no free text');
  assert.ok(textOf(root).includes('Which env?'));
  answerButtons(root)[1].listeners.click();
  assert.deepEqual(sent, [{ prompt: 'p2', choice: 'prod' }]);
});

test('sessionOptions matches answerOptions on the shared cases', () => {
  const cases = JSON.parse(readFileSync(new URL('../fixtures/answer-options-cases.json', import.meta.url), 'utf8'));
  assert.equal(cases.length, 18);
  for (const c of cases) assert.deepEqual(sessionOptions(c.block), c.options, c.name);
});

test('sessionOptions reads a label told apart only by an invisible character as hidden', () => {
  const q = labels => ({ kind: 'question', tool: 'AskUserQuestion', detail: '', questions: [{ question: 'Q?', options: labels.map(label => ({ label })) }] });
  assert.equal(sessionOptions(q(['a', 'a\ufe0f'])).kind, 'none');
  assert.equal(sessionOptions(q(['a', 'a\u200b'])).kind, 'none');
  assert.equal(sessionOptions(q(['a', 'b'])).kind, 'question');
});

test('no plugin, outdated, or no promptId: read-only with the matching note', () => {
  const none = { plugin: false };
  for (const [outside, block, note] of [
    [none, sessionPermission(), 'panel.noPlugin'],
    [{ plugin: undefined }, sessionQuestion(), 'panel.noPlugin'],
    [{ outdated: true }, sessionPermission(), 'panel.outdated'],
    [{ plugin: false, outdated: true }, sessionPermission(), 'panel.outdated'],
    [{}, sessionPermission({ promptId: undefined }), 'panel.answerInSession'],
    [{}, sessionQuestion({ promptId: '' }), 'panel.answerInSession'],
  ]) {
    const m = panelModel(sessionAgent(block, outside), 'pt-BR');
    assert.equal(m.block.readOnly, true, note);
    assert.equal(m.block.note, t(note, 'pt-BR'), note);
    const { root } = sessionRoot(block, outside, { lang: 'pt-BR' });
    assert.deepEqual(answerButtons(root), []);
    assert.ok(textOf(root).includes(t(note, 'pt-BR')));
  }
  assert.equal(t('panel.outdated'), "update maître's plugin: claude plugin update maitre@maitre");
});

test('a coarse block shows Waiting on a permission prompt', () => {
  const coarse = kind => ({ kind, tool: '', detail: '' });
  assert.equal(panelModel(sessionAgent(coarse('permission'))).block.intro, 'Waiting on a permission prompt');
  assert.equal(panelModel(sessionAgent(coarse('question')), 'pt-BR').block.intro, t('panel.waitsQuestion', 'pt-BR'));
  assert.equal(t('panel.waitsQuestion'), 'Waiting on a question');
  const { root } = sessionRoot({ ...coarse('permission'), promptId: 'p9' });
  assert.ok(textOf(root).includes('Waiting on a permission prompt'));
  assert.deepEqual(answerButtons(root), []);
  assert.ok(textOf(root).includes(t('panel.answerInSession')));
});

test('a session panel has no terminal, wake or hand-run parts, but it has the conversation tab', () => {
  for (const block of [undefined, sessionPermission()]) {
    const m = panelModel(sessionAgent(block, { host: 'herdr', open: 'herdr', message: true }));
    for (const k of ['room', 'terminal', 'wake', 'handRun', 'guest']) assert.equal(k in m, false, k);
    assert.equal(m.conversation, true);
    assert.equal(m.session, 's1');
    const { root } = sessionRoot(block, { host: 'herdr' }, { onTerminal: async () => null, onWake: async () => null, conversation: convo({ tab: 'details' }) });
    assert.deepEqual(tabButtons(root).map(b => b.textContent), [t('panel.tabDetails'), t('panel.tabConversation')]);
    assert.ok(!buttons(root).some(n => n.textContent === t('panel.wake')));
  }
});

test('the open button and the follow-up field appear only when the server offers them', async () => {
  const none = sessionRoot(undefined, { host: 'herdr' }, { onOpenSession: async () => null, onSessionMessage: () => {}, conversation: convo({ tab: 'details' }) });
  assert.ok(!buttons(none.root).some(n => n.textContent === t('panel.openTerminal')), 'no open set');
  const noneConvo = sessionRoot(undefined, { host: 'herdr' }, { onSessionMessage: () => {}, conversation: convo() });
  assert.ok(walkNodes(noneConvo.root).every(n => n.tag !== 'textarea'), 'no message set');
  const m = panelModel(sessionAgent(undefined, { host: 'tmux', open: 'tmux', message: true }));
  assert.equal(m.open, 'tmux');
  assert.equal(m.followUp, true);
  assert.equal('open' in panelModel(sessionAgent(undefined, {})), false);
  assert.equal(panelModel(sessionAgent(undefined, {})).followUp, false);

  const opened = [], sent = [];
  const root = clickDoc();
  const opts = { onOpenSession: () => { opened.push(1); return null; }, onSessionMessage: text => sent.push(text), openError: 'not running' };
  renderPanel(root, m, () => {}, { ...opts, conversation: convo({ tab: 'details' }) });
  const btn = buttons(root).find(n => n.textContent === t('panel.openTerminal'));
  assert.ok(btn);
  assert.ok(textOf(root).includes(t('panel.terminalFailed', 'en', { message: 'not running' })));
  btn.listeners.click();
  assert.equal(opened.length, 1);
  assert.ok(walkNodes(root).every(n => n.tag !== 'textarea'), 'the follow-up field is on the conversation tab');
  renderPanel(root, m, () => {}, { ...opts, conversation: convo() });
  const text = textOf(root);
  assert.ok(text.includes(t('panel.typedNote')));
  assert.equal(t('panel.typedNote'), 'Arrives as if you typed it in the terminal');
  const field = walkNodes(root).find(n => n.tag === 'textarea');
  field.value = ' hello ';
  walkNodes(root).find(n => n.className === 'send').listeners.click();
  assert.deepEqual(sent, ['hello']);
  assert.equal(field.disabled, true, 'no second send while it goes');

  const plain = clickDoc();
  renderPanel(plain, panelModel(sessionAgent(undefined, { message: true })), () => {}, { onSessionMessage: () => {}, conversation: convo() });
  assert.ok(!textOf(plain).includes('held for approval'), 'no hold note: the text is typed, not queued as a peer message');
  const noHandler = clickDoc();
  renderPanel(noHandler, m, () => {}, { conversation: convo() });
  assert.ok(walkNodes(noHandler).every(n => n.tag !== 'textarea') && !buttons(noHandler).some(n => n.textContent === t('panel.openTerminal')));
});

test('the follow-up field is locked while it goes, shows the server lines, and keeps the typed text', () => {
  const m = panelModel(sessionAgent(undefined, { message: true }));
  for (const [state, locked] of [[{ key: 'm1', phase: 'busy', lines: [] }, true], [{ key: 'm1', phase: 'ok', lines: ['sent as a message'], needsYou: true }, true], [{ key: 'm1', phase: 'ok', lines: ['sent as a message'] }, false], [{ key: 'm1', phase: 'notSent', lines: ['refused'] }, false]]) {
    const root = clickDoc();
    renderPanel(root, m, () => {}, { onSessionMessage: () => {}, sessionMessageState: state, messageDraft: 'typed', onMessageDraft: () => {}, conversation: convo() });
    const field = walkNodes(root).find(n => n.tag === 'textarea');
    assert.equal(field.disabled, locked, state.phase);
    assert.equal(field.value, 'typed');
    assert.ok(textOf(root).includes(state.phase === 'busy' ? t('panel.sending') : state.lines[0]));
  }
  const drafts = [];
  const root = clickDoc();
  renderPanel(root, m, () => {}, { onSessionMessage: () => {}, messageDraft: '', onMessageDraft: d => drafts.push(d), conversation: convo() });
  const field = walkNodes(root).find(n => n.tag === 'textarea');
  field.value = 'abc';
  field.listeners.input();
  assert.deepEqual(drafts, ['abc']);
});

test('the outside note says why the lounge cannot jump to the session', () => {
  const note = (outside, block) => panelModel(sessionAgent(block, outside), 'pt-BR').outsideNote;
  assert.equal(note({ outdated: true, host: 'desktop' }), t('panel.outdated', 'pt-BR'));
  assert.equal(note({ plugin: false, host: 'desktop' }), t('panel.noPlugin', 'pt-BR'));
  assert.equal(note({ host: 'desktop', titled: true }), 'No app do Claude, abra "api" (/w/api) pela barra lateral');
  assert.equal(note({ host: 'terminal' }), t('panel.terminalNote', 'pt-BR'));
  assert.equal('outsideNote' in panelModel(sessionAgent(undefined, { host: 'tmux' })), false);
  const root = clickDoc();
  renderPanel(root, panelModel(sessionAgent(undefined, { host: 'desktop' })), () => {});
  assert.ok(textOf(root).includes('In the Claude app, open'));
});

const clock = (at, lang) => new Date(at).toLocaleTimeString(lang, { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
const appSession = (outside = {}) => sessionAgent(undefined, { host: 'desktop', label: 'Fix the invoice bug', titled: true, ...outside });
const copyButtons = root => walkNodes(root).filter(n => n.tag === 'button' && n.className === 'copy');

test('the app note names the session by its title, its folder and when it started', () => {
  const now = new Date(2026, 11, 7, 16, 0).getTime();
  const startedAt = new Date(2026, 11, 7, 14, 2).getTime();
  const note = (lang, outside, at = now) => panelModel(appSession({ startedAt, ...outside }), lang, at).outsideNote;
  assert.equal(note('en'), `In the Claude app, open "Fix the invoice bug" (/w/api, since ${clock(startedAt, 'en')}) from the sidebar`);
  assert.equal(note('pt-BR'), 'No app do Claude, abra "Fix the invoice bug" (/w/api, desde 14:02) pela barra lateral');
  assert.equal(note('en', { folder: '' }), 'In the Claude app, open "Fix the invoice bug" (since 14:02) from the sidebar');
  const day = new Date(startedAt).toLocaleDateString('pt-BR', { day: '2-digit', month: '2-digit' });
  assert.ok(note('pt-BR', {}, now + 86400000).includes(`desde ${day} 14:02`), 'an earlier day is dated');
});

test('without a title the app note gives the folder and the start, and no title to copy', () => {
  // The label is then the folder's name or the id, which the app's sidebar does not show.
  const startedAt = new Date(2026, 11, 7, 14, 2).getTime();
  const m = panelModel(appSession({ label: 'api', titled: undefined, startedAt }), 'en', startedAt);
  assert.equal(m.outsideNote, 'In the Claude app, open this session (/w/api, since 14:02) from the sidebar');
  assert.equal(panelModel(appSession({ titled: undefined, folder: '' }), 'pt-BR').outsideNote, 'No app do Claude, abra esta sessão pela barra lateral');
  const root = clickDoc();
  renderPanel(root, m, () => {}, { onCopyTitle: async () => {} });
  assert.equal(copyButtons(root).length, 0);
});

test('the app note has a button that copies the title, in the details and in the conversation', async () => {
  for (const [name, extra] of [['details', {}], ['conversation', { conversation: convo() }]]) {
    const copied = [];
    const root = clickDoc();
    renderPanel(root, panelModel(appSession()), () => {}, { ...extra, onCopyTitle: async x => copied.push(x) });
    const [btn, ...more] = copyButtons(root);
    assert.equal(more.length, 0, name);
    assert.equal(btn.textContent, 'Copy title', name);
    btn.listeners.click();
    await new Promise(r => setTimeout(r, 0));
    assert.deepEqual(copied, ['Fix the invoice bug'], name);
    assert.equal(btn.textContent, 'Copied', name);
  }
  const copied = [];
  const cut = clickDoc();
  renderPanel(cut, panelModel(appSession({ label: 'A very long title cu…' })), () => {}, { onCopyTitle: async x => copied.push(x) });
  copyButtons(cut)[0].listeners.click();
  await new Promise(r => setTimeout(r, 0));
  assert.deepEqual(copied, ['A very long title cu'], 'the cut mark is no part of the title');
  const refused = clickDoc();
  renderPanel(refused, panelModel(appSession()), () => {}, { onCopyTitle: () => { throw new Error('no clipboard'); } });
  copyButtons(refused)[0].listeners.click();
  await new Promise(r => setTimeout(r, 0));
  assert.equal(copyButtons(refused)[0].textContent, 'Copy title', 'no "Copied" when it was not');
});

test('a stale or unpicked answer disables the prompt and tells the server text, never "answered"', () => {
  for (const state of [
    { key: 'prompt:p1', phase: 'moved', lines: ['this prompt moved on; look again'] },
    { key: 'prompt:p1', phase: 'ok', needsYou: true, lines: ['sent, but the session has not picked it up yet; check it'] },
  ]) {
    const { root, sent } = sessionRoot(sessionPermission(), {}, { sessionAnswerState: state });
    assert.ok(answerButtons(root).length === 2 && answerButtons(root).every(n => n.disabled));
    answerButtons(root)[0].listeners.click();
    assert.deepEqual(sent, []);
    assert.ok(textOf(root).includes(state.lines[0]));
    assert.ok(!/answered/i.test(textOf(root).replace(state.lines[0], '')));
  }
});

test('session text is never HTML', () => {
  const evil = '<img src=x onerror=alert(1)>';
  const agent = sessionAgent(sessionQuestion({ detail: evil, questions: [{ question: evil, options: [{ label: evil, description: evil }] }] }), { label: evil });
  Object.assign(agent, { label: evil });
  Object.assign(agent.info, { task: evil, reply: evil });
  const root = clickDoc();
  renderPanel(root, panelModel(agent), () => {}, { onSessionAnswer: () => {} });
  assert.ok(walkNodes(root).every(n => n.tag !== 'img'));
  assert.ok(textOf(root).includes(evil));
  const perm = clickDoc();
  renderPanel(perm, panelModel(sessionAgent(sessionPermission({ input: evil, detail: evil, tool: evil }))), () => {}, { onSessionAnswer: () => {} });
  assert.ok(walkNodes(perm).every(n => n.tag !== 'img'));
  assert.ok(textOf(perm).includes(evil));
  assert.equal(/innerHTML/.test(readFileSync(new URL('../../lounge/js/panel.js', import.meta.url), 'utf8')), false, 'grep -n innerHTML lounge/js/panel.js prints nothing');
});

test('a session question with no options degrades to read-only instead of throwing', () => {
  const b = sessionQuestion({ questions: [{ question: 'Which?' }] });
  assert.equal(panelModel(sessionAgent(b)).block.readOnly, true);
  assert.deepEqual(sessionOptions(b), { kind: 'question', labels: [] });
  assert.equal(panelModel(sessionAgent(sessionQuestion({ questions: [{ question: 'Which?', options: [] }] }))).block.readOnly, true);
});

test('a session figure without a string session id offers nothing to post: read-only, no open, no follow-up, no session key', () => {
  for (const session of [undefined, null, 7, '']) {
    const a = sessionAgent(sessionPermission(), { open: 'tmux', message: true });
    a.info.session = session;
    const m = panelModel(a);
    assert.equal(m.block.readOnly, true, String(session));
    assert.equal(m.block.note, t('panel.answerInSession'));
    assert.equal('open' in m, false);
    assert.equal(m.followUp, false);
    assert.equal('conversation' in m, false, `${String(session)}: no id, no route to read`);
    assert.equal('session' in m, false, String(session));
  }
  assert.equal(panelModel(sessionAgent(sessionPermission())).block.live, true);
});

test("the page's hidden-character rule is stricter than the server's and never offers an extra button", async () => {
  const { answerOptions } = await import('../../dist/src/session-decisions.js');
  const q = (label, description) => ({ kind: 'question', tool: 'AskUserQuestion', detail: '', questions: [{ question: 'Q?', options: [{ label, ...(description ? { description } : {}) }, { label: 'other' }] }] });
  const probes = [
    q('plain'), q('café'), q('👨‍👩'), q('a‌b'), q('a‎b'), q('ok‮gpj.exe'), q('a️'),
    q('x', 'two\nlines\tand tabs'), q('x', 'bell\u0007'), q('x', 'soft­hyphen'),
  ];
  for (const b of probes) {
    const server = answerOptions(b), page = sessionOptions(b);
    if (page.kind === 'question') assert.equal(server.kind, 'question', JSON.stringify(b.questions[0].options[0]));
  }
  const joined = q('👨‍👩');
  assert.equal(answerOptions(joined).kind, 'question', 'the server allows a joiner between two emoji');
  assert.equal(sessionOptions(joined).kind, 'none', 'the page reads it as hidden: read-only');
});

// --- the conversation drawer, for sessions and rooms

const drawerOf = root => root.classes.has('drawer');
const convoBox = root => walkNodes(root).find(n => /\bconvo\b/.test(n.className));

test('the drawer class is on the panel while the conversation tab is open, for a session and for a room', () => {
  for (const [name, model, extra] of [['session', panelModel(sessionAgent(undefined, { message: true })), {}], ['room', panelModel(liveAgent('api')), { onTerminal: async () => null }]]) {
    const root = clickDoc();
    renderPanel(root, model, () => {}, { ...extra, conversation: convo({ tab: 'details' }) });
    assert.equal(drawerOf(root), false, `${name}: details`);
    renderPanel(root, model, () => {}, { ...extra, conversation: convo() });
    assert.equal(drawerOf(root), true, `${name}: conversation`);
    renderPanel(root, model, () => {}, { ...extra, conversation: convo({ tab: 'details' }) });
    assert.equal(drawerOf(root), false, `${name}: back to the details`);
    renderPanel(root, model, () => {}, extra);
    assert.equal(drawerOf(root), false, `${name}: no tabs at all`);
  }
});

test('a session conversation tab shows its turns, with a tool step as a muted line prefixed with an arrow', () => {
  const root = clickDoc();
  const turns = [
    { who: 'user', text: 'fix <img src=x onerror=alert(1)>' },
    { who: 'assistant', text: 'reading' },
    { who: 'tool', text: 'Read /w/api/a.ts' },
    { who: 'tool', text: 'Bash <b>ls</b>' },
    { who: 'assistant', text: 'done' },
  ];
  renderPanel(root, panelModel(sessionAgent(undefined, { message: true })), () => {}, { onSessionMessage: () => {}, conversation: convo({ turns }) });
  const rows = walkNodes(root).filter(n => /\bturn\b/.test(n.className));
  assert.deepEqual(rows.map(r => r.className.split(' ')[1]), ['user', 'assistant', 'tool', 'tool', 'assistant']);
  assert.equal(rows[2].textContent, '↳ Read /w/api/a.ts');
  assert.equal(rows[3].textContent, '↳ Bash <b>ls</b>');
  assert.equal(rows[3].children.length, 0, 'one text node, no markup');
  assert.ok(textOf(rows[0]).includes(t('convo.you')) && textOf(rows[1]).includes(t('convo.room')));
  assert.equal(textOf(root).includes(t('panel.doing')), false, 'the details are on the other tab');
  const empty = clickDoc();
  renderPanel(empty, panelModel(sessionAgent(undefined, {})), () => {}, { conversation: convo({ turns: [] }) });
  assert.ok(textOf(empty).includes(t('convo.emptySession')));
  assert.equal(textOf(empty).includes(t('convo.empty')), false);
});

test('the follow-up field is at the foot of a session conversation, with its note, and gone from the details', () => {
  const m = panelModel(sessionAgent(undefined, { message: true, mayHold: true }));
  assert.equal('mayHold' in m, false);
  const sent = [];
  const details = clickDoc();
  renderPanel(details, m, () => {}, { onSessionMessage: x => sent.push(x), conversation: convo({ tab: 'details' }) });
  assert.ok(walkNodes(details).every(n => n.tag !== 'textarea'));
  assert.equal(textOf(details).includes(t('panel.typedNote')), false);
  const root = clickDoc();
  renderPanel(root, m, () => {}, { onSessionMessage: x => sent.push(x), conversation: convo({ turns: [{ who: 'user', text: 'hi' }] }) });
  const box = convoBox(root);
  assert.equal(box.children.at(-1).className.includes('follow-box'), true, 'the last thing in the tab');
  assert.ok(textOf(box.children.at(-1)).includes(t('panel.typedNote')));
  const field = walkNodes(root).find(n => n.tag === 'textarea');
  field.value = ' hello ';
  walkNodes(root).find(n => n.className === 'send').listeners.click();
  assert.deepEqual(sent, ['hello']);
  const gated = clickDoc();
  renderPanel(gated, panelModel(sessionAgent(undefined, { message: false })), () => {}, { onSessionMessage: () => {}, conversation: convo() });
  assert.ok(walkNodes(gated).every(n => n.tag !== 'textarea'), 'followUp gates it');
});

test('a desktop session has no follow-up field: its conversation tab ends with the note to answer in the app', () => {
  for (const lang of ['en', 'pt-BR']) {
    const m = panelModel(sessionAgent(undefined, { host: 'desktop' }), lang);
    assert.equal(m.followUp, false);
    const root = clickDoc();
    renderPanel(root, m, () => {}, { onSessionMessage: () => {}, conversation: convo({ turns: [{ who: 'user', text: 'hi' }] }), lang });
    assert.ok(walkNodes(root).every(n => n.tag !== 'textarea'), 'no field');
    const foot = convoBox(root).children.at(-1);
    assert.ok(textOf(foot).includes(t('panel.appNoteUntitled', lang, { details: ' (/w/api)' })), lang);
  }
  const tmuxWithout = clickDoc();
  renderPanel(tmuxWithout, panelModel(sessionAgent(undefined, { host: 'tmux' })), () => {}, { onSessionMessage: () => {}, conversation: convo() });
  assert.equal(textOf(tmuxWithout).includes('Claude app'), false, 'the app note is the desktop app’s alone');
});

test('a session without the field, in a plain terminal or a pane it cannot type into, ends its conversation tab with the note to answer in the session', () => {
  for (const lang of ['en', 'pt-BR']) {
    for (const host of ['terminal', 'tmux', 'herdr']) {
      const m = panelModel(sessionAgent(undefined, { host }), lang);
      assert.equal(m.followUp, false, host);
      const root = clickDoc();
      renderPanel(root, m, () => {}, { onSessionMessage: () => {}, conversation: convo({ turns: [{ who: 'user', text: 'hi' }] }), lang });
      assert.ok(walkNodes(root).every(n => n.tag !== 'textarea'), `${host}: no field`);
      const foot = convoBox(root).children.at(-1);
      assert.ok(textOf(foot).includes(t('panel.answerInSession', lang)), `${host} ${lang}`);
      assert.equal(/app (do )?Claude|Claude app/.test(textOf(foot)), false, `${host}: not the app note`);
    }
  }
});

test('a pending session prompt is pinned in the conversation tab, above the message field, with its buttons', () => {
  const sent = [];
  const root = clickDoc();
  renderPanel(root, panelModel(sessionAgent(sessionPermission(), { message: true })), () => {}, {
    onSessionAnswer: b => sent.push(b), onSessionMessage: () => {}, conversation: convo({ turns: [{ who: 'user', text: 'hi' }] }),
  });
  const box = convoBox(root);
  const kinds = box.children.map(c => (/\bturns\b/.test(c.className) ? 'turns' : /\bstuck\b/.test(c.className) ? 'prompt' : /follow-box/.test(c.className) ? 'follow' : c.className));
  assert.deepEqual(kinds, ['turns', 'prompt', 'follow']);
  const prompt = box.children[1];
  assert.ok(textOf(prompt).includes('ls -la'), 'the whole input');
  assert.deepEqual(answerButtons(prompt).map(buttonText), ['Yes, this time', 'No']);
  answerButtons(prompt)[1].listeners.click();
  assert.deepEqual(sent, [{ prompt: 'p1', choice: 'no' }]);
});

test('a read-only session prompt and a room prompt are pinned in the conversation tab too', () => {
  const ro = clickDoc();
  renderPanel(ro, panelModel(sessionAgent(sessionPermission({ tool: 'ExitPlanMode' }), { message: true })), () => {}, { onSessionAnswer: () => {}, onSessionMessage: () => {}, conversation: convo() });
  assert.ok(convoBox(ro).children.some(c => /\bstuck\b/.test(c.className) && textOf(c).includes(t('panel.answerInSession'))));
  const room = clickDoc();
  const a = liveAgent('api', { state: 'blocked' });
  a.info.block = { kind: 'permission', tool: 'Bash', detail: 'ls', toolUseId: 'tu1', input: 'ls' };
  const sent = [];
  renderPanel(room, panelModel(a), () => {}, { onTerminal: async () => null, onRoomAnswer: b => sent.push(b), conversation: convo() });
  const kinds = convoBox(room).children.map(c => (/\bturns\b/.test(c.className) ? 'turns' : /\bstuck\b/.test(c.className) ? 'prompt' : /\bmsg\b/.test(c.className) ? 'form' : c.className));
  assert.deepEqual(kinds, ['turns', 'prompt', 'form']);
  const prompt = convoBox(room).children[1];
  answerButtons(prompt)[0].listeners.click();
  assert.deepEqual(sent, [{ toolUseId: 'tu1', choice: 'yes-once' }]);
  const idle = clickDoc();
  renderPanel(idle, panelModel(liveAgent('api')), () => {}, { onTerminal: async () => null, conversation: convo() });
  assert.ok(convoBox(idle).children.every(c => !/\bstuck\b/.test(c.className)), 'no prompt, no card');
});

test('the swap guard also holds a pinned prompt: a click within 800 ms of a newer prompt is ignored', () => {
  const root = clickDoc();
  const sent = [];
  let at = 10_000;
  const draw = block => renderPanel(root, panelModel(sessionAgent(block)), () => assert.fail('the demo answer'), { onSessionAnswer: b => sent.push(b), now: () => at, conversation: convo() });
  draw(sessionPermission());
  at += 100;
  draw(sessionPermission({ promptId: 'p2', input: 'rm -rf build' }));
  const card = () => convoBox(root).children.find(c => /\bstuck\b/.test(c.className));
  at += 799;
  answerButtons(card())[0].listeners.click();
  assert.deepEqual(sent, [], 'too soon after the swap');
  at += 1;
  answerButtons(card())[0].listeners.click();
  assert.deepEqual(sent, [{ prompt: 'p2', choice: 'yes-once' }]);
});

test('a re-render of the conversation tab keeps the caret where it was: the reason field or the message field', () => {
  const opts = { onSessionAnswer: () => {}, onSessionMessage: () => {}, conversation: convo() };
  const model = panelModel(sessionAgent(sessionPermission(), { message: true }));
  const root = clickDoc();
  const doc = root.ownerDocument;
  renderPanel(root, model, () => {}, opts);
  const reason = walkNodes(root).find(n => n.tag === 'input' && n.className === 'reason');
  reason.focus();
  reason.selectionStart = 1;
  reason.selectionEnd = 2;
  renderPanel(root, model, () => {}, opts);
  const reason2 = walkNodes(root).find(n => n.tag === 'input' && n.className === 'reason');
  assert.equal(doc.activeElement, reason2, 'the reason field, not the message field');
  const field = walkNodes(root).find(n => n.tag === 'textarea');
  field.focus();
  field.selectionStart = 0;
  field.selectionEnd = 0;
  renderPanel(root, model, () => {}, opts);
  assert.equal(doc.activeElement, walkNodes(root).find(n => n.tag === 'textarea'));
});

test('the turns list of one session does not hand its scroll position to another', () => {
  const root = clickDoc();
  const create = root.ownerDocument.createElement;
  root.ownerDocument.createElement = tag => Object.assign(create(tag), { scrollHeight: 1000, clientHeight: 100, scrollTop: 0 });
  const turns = Array.from({ length: 3 }, (_, i) => ({ who: 'user', text: `t${i}` }));
  const a = panelModel(sessionAgent(undefined, { message: true }));
  const b = panelModel({ ...sessionAgent(undefined, { message: true }), id: '@s2', info: { ...sessionAgent(undefined, { message: true }).info, session: 's2' } });
  renderPanel(root, a, () => {}, { conversation: convo({ turns }) });
  const list = walkNodes(root).find(n => /\bturns\b/.test(n.className));
  assert.equal(list.scrollTop, 1000, 'a first view starts at the newest');
  list.scrollTop = 300;
  renderPanel(root, a, () => {}, { conversation: convo({ turns }) });
  assert.equal(walkNodes(root).find(n => /\bturns\b/.test(n.className)).scrollTop, 300, 'the same session keeps its place');
  renderPanel(root, b, () => {}, { conversation: convo({ turns }) });
  const second = walkNodes(root).find(n => /\bturns\b/.test(n.className));
  assert.equal(second.scrollTop, 1000, 'another session starts at its newest');
});

test('the last reply keeps its scroll for the same figure and reply, and starts at the top otherwise', () => {
  const root = clickDoc();
  const create = root.ownerDocument.createElement;
  root.ownerDocument.createElement = tag => Object.assign(create(tag), { scrollTop: 0 });
  const shown = (id, reply) => {
    renderPanel(root, { ...panelModel(liveAgent(id)), reply }, () => {});
    return walkNodes(root).find(n => n.className === 'reply');
  };
  shown('api', 'first').scrollTop = 120;
  const same = shown('api', 'first');
  assert.equal(same.scrollTop, 120, 'the same figure and reply keep their place');
  assert.equal(shown('web', 'first').scrollTop, 0, 'another figure starts at the top');
  shown('web', 'first').scrollTop = 80;
  assert.equal(shown('web', 'second').scrollTop, 0, 'a new reply starts at the top');
});

test('the drawer, the sans-serif reading text and the tool lines are styled', () => {
  const css = readFileSync(new URL('../../lounge/style.css', import.meta.url), 'utf8');
  assert.match(css, /\.panel\.drawer\s*\{[^}]*width:\s*max\(38%, min\(380px, 100%\)\)/);
  assert.match(css, /\.panel\.drawer\s*\{[^}]*top:\s*0[^}]*bottom:\s*0/);
  assert.match(css, /--font-read:[^;]*sans-serif/);
  for (const sel of ['.panel .turn .say', '.panel .reply', '.panel li']) {
    const rule = new RegExp(`${sel.replace(/\./g, '\\.')}[^{]*\\{[^}]*font:[^}]*var\\(--font-read\\)`);
    assert.match(css, rule, sel);
  }
  const shared = css.match(/\.panel:not\(\.music\):not\(\.help\) :is\(([^)]*\))?[^)]*\) \{[^}]*font:[^}]*var\(--font-read\)/s)?.[0] ?? '';
  for (const sel of ['.val', '.wait', '.note', '.turn.tool', '.stuck .opt', '.other textarea', '.other input']) assert.ok(shared.includes(sel), `${sel} reads in the system sans`);
  for (const sel of ['.lbl', '.turn b', '.chip', 'h4']) assert.ok(!shared.includes(sel), `${sel} keeps its pixel or tag font`);
  assert.doesNotMatch(css, /font:[^;}]*\b1[0-4]px\b[^;}]*var\(--font-read\)/, 'never under 15 px');
});

test('the values of the details tab carry the val class', () => {
  const root = clickDoc();
  renderPanel(root, panelModel(liveAgent('api', { info: { live: true, task: 'Fix it', steps: ['a'], where: 'api · main', since: Date.now(), minutes: 3 } })), () => {});
  const vals = walkNodes(root).filter(n => String(n.className ?? '').split(' ').includes('val')).map(n => n.textContent);
  assert.ok(vals.includes('Fix it') && vals.includes('api · main'), 'task and where');
});

const SHA = 'abcdef0';
const PASS_LINES = [
  [{ state: 'queued' }, 'Queued for the verifier', 'Na fila do verificador'],
  [{ state: 'verifying' }, 'Verifying', 'Verificando'],
  [{ state: 'issues', round: 1, maxRounds: 2 }, 'ISSUES, round 1 of 2', 'ISSUES, rodada 1 de 2'],
  [{ state: 'ready' }, 'Would merge', 'Faria o merge'],
  [{ state: 'merging' }, 'Merging', 'Fazendo o merge'],
  [{ state: 'merged' }, 'Merged', 'Mergeado'],
  [{ state: 'held', reason: 'held by hand' }, 'Held: held by hand', 'Retido: held by hand'],
];

test('the panel shows a Pass line for each state of the job, in both languages, in the details tab', () => {
  for (const [pass, en, pt] of PASS_LINES) {
    const a = liveAgent('api');
    a.info.pass = { round: 0, sha: SHA, ...pass };
    assert.equal(panelModel(a, 'en').pass, `${en} · ${SHA}`, pass.state);
    assert.equal(panelModel(a, 'pt-BR').pass, `${pt} · ${SHA}`, pass.state);
  }
  assert.equal('pass' in panelModel(liveAgent('api')), false);
});

test('the details tab draws the Pass line under its label', () => {
  const a = liveAgent('api');
  a.info.pass = { state: 'verifying', round: 0, sha: SHA };
  const root = clickDoc();
  renderPanel(root, panelModel(a), () => {});
  const nodes = walkNodes(root).map(n => n.textContent);
  assert.equal(nodes[nodes.indexOf(t('panel.pass')) + 1], `Verifying · ${SHA}`);
});

const PR = 'https://github.com/example/repo/pull/7';
// Through roomToAgents, which keeps only the fields it knows.
const fromRoom = over => {
  const { main } = roomToAgents({ room: 'api', model: 'opus', state: 'smoke', since: 1, task: 't', steps: [], subagents: [], kind: 'code', project: 'api', registered: true, ...over });
  return { ...main, look: { model: main.model } };
};

test('a live room shows what it waits on, as text, and a safe link to its PR', () => {
  const root = clickDoc();
  renderPanel(root, panelModel(fromRoom({ waitingOn: '<b>CI</b>', prUrl: PR })), () => {});
  assert.ok(textOf(root).includes(t('panel.waitingOn')));
  assert.ok(textOf(root).includes('<b>CI</b>'));
  const links = walkNodes(root).filter(n => n.tag === 'a');
  assert.deepEqual(links.map(a => [a.href, a.target, a.rel]), [[PR, '_blank', 'noopener noreferrer']]);
});

test('no waitingOn or PR line for a room without them, a bad URL, or a PR the notice already links', () => {
  for (const over of [{}, { waitingOn: '', prUrl: 'javascript:alert(1)' }, { waitingOn: 3, prUrl: `${PR}?x=1` }]) {
    const m = panelModel(fromRoom(over));
    assert.equal('waitingOn' in m, false);
    assert.equal('prUrl' in m, false);
  }
  const root = clickDoc();
  renderPanel(root, panelModel(fromRoom({ prUrl: PR, notice: { kind: 'ci', text: 'red', url: PR } })), () => {});
  assert.equal(walkNodes(root).filter(n => n.tag === 'a').length, 1);
});

test('a live room takes the live branch even for a block with no kind', () => {
  const m = panelModel(blockedRoom({ tool: 'Bash', detail: 'ls' }));
  assert.equal(m.block.readOnly, true);
});

test('refreshUsage updates the minutes line in place, keeping the portrait and every other node', () => {
  const root = clickDoc();
  const agent = fromRoom({ since: 1000 });
  const portrait = root.ownerDocument.createElement('canvas');
  renderPanel(root, panelModel(agent, 'en', 1000), () => {}, { portrait });
  const nodes = walkNodes(root);
  refreshUsage(root, panelModel(agent, 'en', 1000 + 3 * 60000));
  assert.ok(textOf(root).includes(t('panel.minutes', 'en', { minutes: 3 })));
  assert.deepEqual(walkNodes(root).map((n, i) => n === nodes[i]), nodes.map(() => true));
  assert.ok(nodes.includes(portrait));
});

test('refreshUsage leaves a panel that no longer shows the line alone', () => {
  const root = clickDoc();
  const agent = fromRoom({ since: 1000 });
  renderPanel(root, panelModel(agent, 'en', 1000), () => {});
  const line = walkNodes(root).find(n => n.textContent === t('panel.minutes', 'en', { minutes: 0 }));
  renderPanel(root, panelModel(agent, 'en', 1000), () => {}, { conversation: convo() });
  refreshUsage(root, panelModel(agent, 'en', 1000 + 3 * 60000));
  assert.equal(line.textContent, t('panel.minutes', 'en', { minutes: 0 }));
});

// A room whose backend cannot type: its block carries the prompt id its hook waits on, so it takes the sessions' buttons.
test("a hook-answered room offers the sessions' buttons and sends the room's own body", () => {
  const draw = block => {
    const root = clickDoc();
    const sent = [];
    renderPanel(root, panelModel(blockedRoom(block)), () => assert.fail('the demo answer'), { onRoomAnswer: b => sent.push(b) });
    return { root, sent };
  };
  const mcp = draw(permission({ tool: 'mcp__x__send', promptId: 'p1' }));
  assert.deepEqual(answerButtons(mcp.root).map(buttonText), ['Yes, this time', 'No']);
  const id = permission().toolUseId;
  answerButtons(mcp.root)[0].listeners.click();
  assert.deepEqual(mcp.sent, [{ toolUseId: id, choice: 'yes-once' }]);
  const plan = panelModel(blockedRoom(permission({ tool: 'ExitPlanMode', promptId: 'p1' })));
  assert.equal(plan.block.readOnly, true);
  assert.equal(plan.block.note, t('panel.answerInTerminal'));
  const q = panelModel(blockedRoom({ ...sessionQuestion({ promptId: 'p1' }), toolUseId: 'tu9' }));
  assert.equal(q.block.freeText, false);
  assert.deepEqual(q.block.options.map(o => o.choice), ['dev', 'prod']);
  assert.equal(panelModel(blockedRoom(permission({ tool: 'mcp__x__send' }))).block.readOnly, true, 'a room answered on screen is unchanged');
  // Yes approves the whole input, so none of a long line may be cut off.
  const long = draw(permission({ input: `echo ${'x '.repeat(1500)}`, promptId: 'p1' }));
  assert.equal(walkNodes(long.root).find(n => n.tag === 'div' && String(n.className).startsWith('input')).className, 'input whole');
});
