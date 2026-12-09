import { t } from './i18n.js';
import { MODEL } from './sprites.js';
import { PR_LINK } from './live.js';
import { STYLE_IDS } from './music.js';

// Every piece of agent-sourced text goes through textContent.

const letter = i => String.fromCharCode(65 + i);
const DECLARED_TOOL = 'maitre status';
// CANNOT_TYPE in src/room-open.ts, as the line after the room's name.
export const CANNOT_TYPE = 'needs you: type it in its window';
export const cannotType = lines => (lines ?? []).some(l => l.endsWith(`: ${CANNOT_TYPE}`));
// The only permissions the server answers; any other tool is answered in the terminal.
const ANSWERABLE_TOOLS = new Set(['Bash', 'Edit', 'Write']);
const MAX_TEXT = 2000;
const MAX_REASON = 500;

const questionsOf = b => (b.questions || []).map(q => ({
  text: q.question,
  options: (q.options || []).map((o, i) => ({ key: letter(i), text: o.label, detail: o.description || '' })),
}));

function readOnlyLive(b, lang, note = t('panel.answerInTerminal', lang)) {
  const questions = questionsOf(b);
  return {
    readOnly: true,
    intro: b.kind === 'permission' ? t('panel.permission', lang, { tool: b.tool }) : null,
    reason: questions.length ? null : b.detail,
    questions,
    note,
  };
}

// Claude Code's folder-trust dialog, noted by maître: the server sends keys only once it matched it on screen.
function trustBlock(b, lang) {
  const question = t('panel.trustQuestion', lang);
  if (b.answered === true) return { readOnly: true, intro: null, reason: null, questions: [{ text: question, options: [] }], note: t('panel.answerSent', lang) };
  return {
    live: true, kind: 'trust', key: `trust:${b.since}`, id: { blockSince: b.since }, intro: null, question,
    folder: typeof b.folder === 'string' ? b.folder : '',
    options: [
      { key: null, text: t('panel.trustYes', lang), detail: '', body: { trust: 'yes' } },
      { key: null, text: t('panel.trustNo', lang), detail: '', body: { trust: 'no' }, confirm: t('panel.trustNoConfirm', lang) },
    ],
    freeText: false,
  };
}

// Only the room's own terminal can answer a block the lounge can't match: a multi question, one without an id,
// a permission for another tool, maître's own starting note, a parked room, or one run by hand.
function liveBlock(b, lang, answerable, note) {
  if (!answerable) return readOnlyLive(b, lang, note);
  // The server sent it filtered: its labels are not the room's, and could look like each other.
  if (b.hidden === true) return readOnlyLive(b, lang, t('panel.hiddenChars', lang));
  const options = qs => (qs[0]?.options || []).map((o, i) => ({ key: letter(i), text: o.label, detail: o.description || '', choice: o.label }));
  const qs = b.questions || [];
  if (b.tool === DECLARED_TOOL) {
    if (b.starting === true && b.trust === true && Number.isFinite(b.since)) return trustBlock(b, lang);
    if (b.starting === true || !Number.isFinite(b.since)) return readOnlyLive(b, lang);
    if (b.inWindow === true) return readOnlyLive(b, lang, t('panel.answerInWindow', lang));
    if (b.answered === true) {
      return { readOnly: true, intro: null, reason: null, questions: [{ text: qs[0]?.question ?? b.detail, options: [] }], note: t('panel.answerSent', lang) };
    }
    return {
      live: true, kind: 'declared', key: `declared:${b.since}`, id: { blockSince: b.since },
      intro: null, question: qs[0]?.question ?? b.detail, options: options(qs), freeText: true,
    };
  }
  if (typeof b.toolUseId !== 'string' || !b.toolUseId) return readOnlyLive(b, lang);
  // Only a room that cannot be typed into has a prompt id: it is answered through its hook, by the sessions' rule.
  if (typeof b.promptId === 'string') return hookRoomBlock(b, lang);
  const base = { live: true, key: b.toolUseId, id: { toolUseId: b.toolUseId } };
  if (b.kind === 'permission') {
    if (!ANSWERABLE_TOOLS.has(b.tool)) return readOnlyLive(b, lang);
    const cut = b.truncated === true;
    const choices = cut ? ['no'] : ['yes-once', 'no'];
    return {
      ...base, kind: 'permission', intro: t('panel.permission', lang, { tool: b.tool }), question: null,
      input: typeof b.input === 'string' ? b.input : b.detail, truncated: cut,
      options: choices.map(c => ({ key: null, text: t(c === 'no' ? 'panel.no' : 'panel.yesOnce', lang), detail: '', choice: c })),
      freeText: false, ...(cut ? { note: t('panel.inputCut', lang) } : {}),
    };
  }
  if (qs.length !== 1 || qs[0].multiSelect === true || !(qs[0].options || []).length) return readOnlyLive(b, lang);
  return { ...base, kind: 'question', intro: null, question: qs[0].question, options: options(qs), freeText: true };
}

// A session's prompt gets buttons by the server's rule (answerOptions in src/session-decisions.ts); this is its copy,
// held to it by test/fixtures/answer-options-cases.json. The server sends a hidden question filtered and marked, so the
// raw-character check below is only the fail-safe: it reads a superset of what the server calls hidden (HIDE holds all
// of \p{Cf}, so a zero-width joiner between two emoji, which the server allows, is read-only here). Stricter never
// means an extra button.
const APPROVE = { kind: 'none', why: 'approve it in the session' };
const ANSWER = { kind: 'none', why: 'answer it in the session' };
const VARIATION = /[︀-️\u{e0100}-\u{e01ef}]/gu;
const JOINS = /[‍︀-️\u{e0100}-\u{e01ef}]/gu;
const HIDE = '\\p{Cf}\\u2028\\u2029\\u034f\\u115f\\u1160\\u3164\\uffa0';
const HIDDEN_LINE = new RegExp(`[\\p{Cc}${HIDE}]`, 'u');
const HIDDEN_BODY = new RegExp(`[\\0-\\x08\\x0b-\\x1f\\x7f-\\x9f${HIDE}]`, 'u');
const hiddenIn = (re, text) => re.test(String(text ?? '').replace(VARIATION, ''));
const bare = text => text.replace(/\s+/g, '');

function lookalike(q) {
  const seen = new Map();
  for (const o of q.options || []) {
    const key = bare(String(o.label).replace(JOINS, ''));
    const was = seen.get(key);
    if (was !== undefined && was !== bare(String(o.label))) return true;
    seen.set(key, bare(String(o.label)));
  }
  return false;
}

const blockHidden = b => (b.questions || []).some(q => hiddenIn(HIDDEN_BODY, q.question) || lookalike(q)
  || (q.options || []).some(o => hiddenIn(HIDDEN_LINE, o.label) || hiddenIn(HIDDEN_BODY, o.description)));

// BOX_LINES in src/session-decisions.ts: the input box's height in lines (style.css).
const BOX_LINES = 12;
const overBox = b => String(typeof b.input === 'string' ? b.input : b.detail ?? '').split('\n').length > BOX_LINES;

export function sessionOptions(b) {
  if (b.tool === '') return ANSWER;
  if (b.kind === 'permission') {
    if (b.tool === 'ExitPlanMode' || b.sandboxOff === true) return APPROVE;
    return { kind: 'permission', choices: b.truncated === true || overBox(b) ? ['no'] : ['yes-once', 'no'] };
  }
  const qs = b.questions ?? [];
  const q = qs[0];
  if (q === undefined || qs.length !== 1 || q.multiSelect === true || b.truncated === true || b.hidden === true || blockHidden(b)) return ANSWER;
  return { kind: 'question', labels: (q.options || []).map(o => o.label) };
}

// A session's prompt, answered through its hook: buttons only for what sessionOptions allows, and only when the
// plugin's events are current and the prompt has the id the answer names. Anything else is the session's to answer.
function sessionBlock(b, lang, outside, hasSession) {
  const waits = b.tool === '' ? t(b.kind === 'permission' ? 'panel.waitsPermission' : 'panel.waitsQuestion', lang) : undefined;
  const readOnly = note => ({ ...readOnlyLive(b, lang, note), ...(waits ? { intro: waits } : {}) });
  if (outside.outdated === true) return readOnly(t('panel.outdated', lang));
  if (outside.plugin !== true) return readOnly(t('panel.noPlugin', lang));
  const inSession = t('panel.answerInSession', lang);
  const id = b.promptId;
  if (typeof id !== 'string' || !id || !hasSession) return readOnly(inSession);
  const o = sessionOptions(b);
  if (o.kind === 'none') return readOnly(inSession);
  const base = { live: true, session: true, key: `prompt:${id}`, id: { prompt: id } };
  if (o.kind === 'permission') {
    const cut = b.truncated === true;
    const note = cut ? 'panel.inputCutSession' : o.choices.includes('yes-once') ? null : 'panel.inputLongSession';
    return {
      ...base, kind: 'permission', intro: t('panel.permission', lang, { tool: b.tool }), question: null,
      input: typeof b.input === 'string' ? b.input : b.detail, truncated: cut, denyReason: true,
      options: o.choices.map(c => ({ key: null, text: t(c === 'no' ? 'panel.no' : 'panel.yesOnce', lang), detail: '', choice: c })),
      freeText: false, ...(note ? { note: t(note, lang) } : {}),
    };
  }
  const q = b.questions[0];
  if (!o.labels.length) return readOnly(inSession);
  return {
    ...base, kind: 'question', intro: null, question: q.question,
    options: (q.options || []).map((x, i) => ({ key: letter(i), text: x.label, detail: x.description || '', choice: x.label })),
    freeText: false,
  };
}

function hookRoomBlock(b, lang) {
  const m = sessionBlock(b, lang, { plugin: true }, true);
  if (m.readOnly) return readOnlyLive(b, lang);
  const { session: _session, denyReason: _reason, ...rest } = m;
  return { ...rest, whole: true, key: b.toolUseId, id: { toolUseId: b.toolUseId } };
}

// A start on an earlier day is dated: the hour alone would point at today.
function startedText(at, lang, now) {
  const d = new Date(at);
  const time = d.toLocaleTimeString(lang, { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
  return d.toDateString() === new Date(now).toDateString() ? time : `${d.toLocaleDateString(lang, { day: '2-digit', month: '2-digit' })} ${time}`;
}

// The app has no link to a session: the note says how to find it in the sidebar.
function appNoteOf(outside, lang, now) {
  const parts = [outside.folder, Number.isFinite(outside.startedAt) ? t('panel.since', lang, { time: startedText(outside.startedAt, lang, now) }) : ''].filter(Boolean);
  const details = parts.length ? ` (${parts.join(', ')})` : '';
  return outside.titled === true && outside.label
    ? t('panel.appNote', lang, { details, title: outside.label })
    : t('panel.appNoteUntitled', lang, { details });
}

// Why the lounge cannot take the person to this session, first match.
function outsideNoteOf(outside, lang, appNote) {
  if (outside.outdated === true) return t('panel.outdated', lang);
  if (outside.plugin !== true) return t('panel.noPlugin', lang);
  if (appNote) return appNote;
  if (outside.host === 'terminal') return t('panel.terminalNote', lang);
  return undefined;
}

function usageFor(info, lang, now) {
  if (!info.live) {
    return { usageLabel: t('panel.inRoom', lang), usage: t('panel.usage', lang, { minutes: info.minutes ?? 0, tokens: info.tokens ?? '—' }) };
  }
  if (!Number.isFinite(info.since)) return { usageLabel: undefined, usage: undefined };
  const minutes = Math.max(0, Math.floor((now - info.since) / 60000));
  return { usageLabel: t('panel.inState', lang), usage: t('panel.minutes', lang, { minutes }) };
}

// The demo's boss is the house advisor; a live one orchestrates the rooms it opened or its subagents.
export function stateText(agent, lang) {
  const rooms = agent.state === 'boss' && agent.info?.openedRooms;
  if (rooms) return t(rooms === 1 ? 'state.orchestratingRooms.one' : 'state.orchestratingRooms.many', lang, { n: rooms });
  if (agent.state === 'sleep' && agent.info?.hold) return t('state.hold', lang);
  const n = (agent.state === 'boss' || agent.state === 'bossSide') && agent.info?.orchestrating;
  if (n) return t(n === 1 ? 'state.orchestrating.one' : 'state.orchestrating.many', lang, { n });
  return t(`state.${agent.state}`, lang);
}

export function panelModel(agent, lang = 'en', now = Date.now()) {
  const info = agent.info || {};
  const modelKey = MODEL[agent.look.model] && agent.look.model !== 'tux' ? agent.look.model : 'queued';
  const b = agent.state === 'blocked' ? info.block : undefined;
  // Only a live room's main agent has a terminal; a subagent's id is `<room>/<id>`. A queued room has no tab yet,
  // a parked one no longer has one: it is woken instead.
  // Another session under a room's marker (info.guest) has no tab of its own either.
  // A session of Claude Code that is no room's (info.outside) has no room: only the lounge's view of it, and what its hooks allow.
  const outside = info.live && info.outside && typeof info.outside === 'object' ? info.outside : undefined;
  const hasSid = typeof info.session === 'string' && info.session !== '';
  const guest = !outside && info.live && info.guest === true;
  const room = info.live && !outside && !guest && !String(agent.id).includes('/') && agent.state !== 'queue' ? String(agent.id) : undefined;
  const parked = room !== undefined && info.parked === true;
  // Only a room maître opened is answered, written to or read from the lounge: the server has no other.
  const registered = room !== undefined && info.registered === true;
  // A room sent without a kind is still starting, and its record may not be written yet: not called hand-run.
  const placed = info.kind === 'code' || info.kind === 'scratch';
  const handRun = room !== undefined && !registered && placed ? t('panel.handRun', lang) : undefined;
  const block = !b ? undefined : info.live ? (outside ? sessionBlock(b, lang, outside, hasSid) : liveBlock(b, lang, registered && !parked, guest ? t('panel.guest', lang) : handRun)) : {
    reason: b.reason,
    options: b.options.map((o, i) => ({ key: 'ABC'[i], text: o.text, detail: o.detail, recommended: !!o.recommended })),
  };
  const appNote = outside?.host === 'desktop' ? appNoteOf(outside, lang, now) : undefined;
  const outsideNote = outside ? outsideNoteOf(outside, lang, appNote) : undefined;
  // A cut title ends in … , which the app's own title does not have.
  const appTitle = appNote && outside.titled === true ? outside.label.replace(/…$/, '') : '';
  return {
    title: agent.label === 'haiku' ? agent.id : agent.label,
    model: t(`model.${modelKey}`, lang),
    modelColor: MODEL[modelKey][0],
    stateKey: agent.state,
    state: parked ? t('state.parked', lang) : stateText(agent, lang),
    task: info.task || '—',
    where: info.where || '—',
    steps: [...(info.steps || [])],
    ...(typeof info.reply === 'string' && info.reply.trim() ? { reply: info.reply } : {}),
    minutes: info.minutes ?? 0,
    tokens: info.tokens ?? '—',
    ...usageFor(info, lang, now),
    // The server finds a room's tab by its record: a room run by hand has none, and opens in its own terminal.
    ...(room === undefined ? {} : parked ? { wake: true, room } : registered ? { terminal: true, room } : { room, ...(b || !placed ? {} : { handRun: t('panel.handRunIdle', lang) }) }),
    ...(registered || (outside && hasSid) ? { conversation: true } : {}),
    ...(guest && !b ? { guest: t('panel.guestIdle', lang) } : {}),
    ...(outside ? {
      outside: true, followUp: outside.message === true && hasSid,
      ...(hasSid ? { session: info.session } : {}),
      ...(outside.open && hasSid ? { open: outside.open } : {}),
      ...(appNote ? { appNote } : {}), ...(appTitle ? { appTitle } : {}),
      ...(outsideNote ? { outsideNote } : {}),
    } : {}),
    ...waitLine(agent, info, lang, now),
    ...(info.live && info.waitingOn ? { waitingOn: info.waitingOn } : {}),
    ...(info.live && info.prUrl ? { prUrl: info.prUrl } : {}),
    ...noticeFor(info, lang),
    ...passLine(info.pass, lang),
    block,
  };
}

// A PR notice: its text as the server cleaned it, and a link only to a GitHub PR.
function noticeFor(info, lang) {
  const n = info.live ? info.notice : undefined;
  if (!n || typeof n.text !== 'string') return {};
  return { notice: { label: t(`notice.${n.kind}`, lang), text: n.text, ...(typeof n.url === 'string' && PR_LINK.test(n.url) ? { url: n.url } : {}) } };
}

// Where the pass is with the room's PR.
function passLine(p, lang) {
  if (!p) return {};
  const vars = { n: p.round, max: p.maxRounds ?? '?', reason: p.reason || '—' };
  return { pass: `${t(`pass.${p.state}`, lang, vars)} · ${p.sha}` };
}

// When a hold ends: the time, with the day when it is not today.
function holdTime(until, lang, now) {
  const time = new Date(until).toLocaleTimeString(lang, { hour: '2-digit', minute: '2-digit', hour12: false });
  return new Date(until).toDateString() === new Date(now).toDateString() ? time : `${new Date(until).toLocaleDateString(lang, { day: '2-digit', month: '2-digit' })} ${time}`;
}

// Why a live room is on the sidewalk or the couch, or what it holds for.
function waitLine(agent, info, lang, now) {
  if (!info.live) return {};
  if (info.hold) return { wait: t(now >= info.hold.until ? 'panel.holdDue' : 'panel.hold', lang, { time: holdTime(info.hold.until, lang, now), reason: info.hold.reason }) };
  if (info.parked === true) return { wait: t('panel.parked', lang) };
  if (agent.state === 'queue' && Number.isInteger(info.queuePosition)) return { wait: [t('panel.queued', lang, { n: info.queuePosition }), info.queueReason].filter(Boolean).join(' · ') };
  if (agent.state === 'sleep' && Array.isArray(info.couchReasons)) return { wait: t('panel.couch', lang, { reasons: info.couchReasons.join('; ') }) };
  return {};
}

function el(doc, tag, cls, text) {
  const e = doc.createElement(tag);
  if (cls) e.className = cls;
  if (text != null) e.textContent = text;
  return e;
}

// `code` spans in agent text become bold, still as text nodes.
export function appendMarked(doc, parent, text) {
  String(text).split('`').forEach((part, i) => {
    if (!part) return;
    parent.append(i % 2 ? el(doc, 'b', null, part) : doc.createTextNode(part));
  });
}

// Fills a translated template where some {vars} are DOM nodes.
function appendTemplate(doc, parent, template, vars) {
  for (const part of template.split(/(\{\w+\})/)) {
    const m = /^\{(\w+)\}$/.exec(part);
    const v = m ? vars[m[1]] : part;
    if (v == null || v === '') continue;
    parent.append(typeof v === 'string' ? doc.createTextNode(v) : v);
  }
}

// onTerminal() resolves to null when the terminal opened, else to the error message.
function terminalRow(doc, lang, onTerminal, error, hot = false) {
  const row = el(doc, 'div', 'term');
  const btn = el(doc, 'button', hot ? 'opt hot' : 'opt', t('panel.openTerminal', lang));
  const err = el(doc, 'div', 'termerr');
  // A failure's message, or { note }: what a room with no terminal to open says instead.
  const showError = message => {
    const note = message?.note;
    err.className = note ? 'note' : 'termerr';
    err.textContent = note ?? (message ? t('panel.terminalFailed', lang, { message }) : '');
    err.style.display = message ? '' : 'none';
  };
  showError(error);
  btn.addEventListener('click', () => {
    if (btn.disabled) return;
    btn.disabled = true;
    new Promise(r => r(onTerminal()))
      .then(showError, e => showError(String(e?.message ?? e)))
      .finally(() => { btn.disabled = false; });
  });
  row.append(btn, err);
  return row;
}

// onWake() resolves to { ok: true, lines } or { ok: false, message }, or null when nothing is to be told.
// `waking` and `result` survive a re-render, which a room event triggers.
function wakeRow(doc, lang, onWake, { waking = false, result = null } = {}) {
  const row = el(doc, 'div', 'term');
  const btn = el(doc, 'button', 'opt', t(waking ? 'panel.waking' : 'panel.wake', lang));
  btn.disabled = waking;
  const out = el(doc, 'div', 'woke');
  const show = r => { if (r) fillWake(doc, lang, out, r); };
  show(result);
  btn.addEventListener('click', () => {
    if (btn.disabled) return;
    btn.disabled = true;
    btn.textContent = t('panel.waking', lang);
    new Promise(r => r(onWake()))
      .then(show, e => show({ ok: false, message: String(e?.message ?? e) }))
      .finally(() => { btn.disabled = false; btn.textContent = t('panel.wake', lang); });
  });
  row.append(btn, out);
  return row;
}

function fillWake(doc, lang, out, r) {
  out.className = r.ok ? 'woke' : 'termerr';
  out.replaceChildren(...(r.ok ? r.lines.map(l => el(doc, 'div', null, l)) : [el(doc, 'div', null, t('panel.wakeFailed', lang, { message: r.message }))]));
  return out;
}

const wakeLines = (doc, lang, r) => fillWake(doc, lang, el(doc, 'div', 'woke'), r);

// A note, with the button that copies the session's title when it is the app's.
function noteRow(doc, lang, text, title, onCopyTitle, label = 'panel.copyTitle') {
  const row = el(doc, 'div', 'note', text);
  if (!title || !onCopyTitle) return row;
  const btn = el(doc, 'button', 'copy', t(label, lang));
  btn.addEventListener('click', () => {
    // A refused clipboard leaves the button as it was: the title is in the note to read.
    new Promise(r => r(onCopyTitle(title))).then(() => { btn.textContent = t('panel.copied', lang); }, () => {});
  });
  row.append(btn);
  return row;
}

function prLink(doc, lang, url) {
  const a = el(doc, 'a', null, t('panel.prLink', lang));
  a.href = url;
  a.target = '_blank';
  a.rel = 'noopener noreferrer';
  return a;
}

function noticeBox(doc, lang, n) {
  const box = el(doc, 'div', 'prnote');
  box.append(el(doc, 'b', null, n.label), el(doc, 'div', null, n.text));
  if (n.url) box.append(prLink(doc, lang, n.url));
  return box;
}

// onRoomAnswer(body) answers a live block; answerState ({ key, phase, lines, open }), draft ({ key, open, text })
// and answerNote ({ lines, failed }, shown once its block is gone) are kept by the caller, since a room event
// re-renders the panel. Phases: busy, ok and moved keep the buttons
// disabled, notSent re-enables them.
// conversation ({ tab, onTab, turns, error, text, onDraft, onMessage, state }) gives a live room, or a session, its tabs: the
// details, and its last turns. With the conversation tab open the panel is a drawer (the class `drawer`), and the figure's
// pending prompt is pinned above the message field. turns null: still loading.
// A session's figure (model.outside) takes onSessionAnswer and sessionAnswerState in place of the room's pair, and
// answers, drafts and notes work the same. onOpenSession opens its pane (openError: the last failure). onSessionMessage
// sends the follow-up field's text, which sits at the foot of the conversation tab; sessionMessageState is its answer
// state, messageDraft/onMessageDraft the typed text.
export function renderPanel(root, model, onAnswer, {
  lang = 'en', portrait = null, onClose = null, onTerminal = null, terminalError = null, onWake = null, waking = false, wakeResult = null,
  onRoomAnswer = null, answerState = null, draft = null, onDraft = null, answerNote = null, conversation = null,
  onSessionAnswer = null, sessionAnswerState = null, onOpenSession = null, openError = null,
  onSessionMessage = null, sessionMessageState = null, messageDraft = '', onMessageDraft = null, onCopyTitle = null, now = Date.now,
} = {}) {
  const doc = root.ownerDocument;
  // A room event re-renders the panel while the user may be typing an answer.
  const active = doc.activeElement;
  const typing = !!active && (active.tagName === 'INPUT' || active.tagName === 'TEXTAREA') && !!root.contains?.(active);
  const typingIn = typing ? active.className : '';
  const typingTag = typing ? active.tagName : '';
  const caret = typing && Number.isInteger(active.selectionStart) ? [active.selectionStart, active.selectionEnd ?? active.selectionStart] : null;
  // The turns stay where the user scrolled them, unless they were at the newest one.
  const figure = model.room ?? model.session;
  const before = turnLists.get(root);
  const scroll = before !== undefined && before.figure === figure && typeof before.list.scrollTop === 'number'
    ? (before.list.scrollHeight - before.list.scrollTop - before.list.clientHeight < 24 ? 'end' : before.list.scrollTop) : 'end';
  turnLists.delete(root);
  // The last reply stays where the user scrolled it; a new one starts at the top. Read before the node is detached.
  const reply = replies.get(root);
  const replyScroll = reply !== undefined && reply.figure === figure && reply.text === model.reply ? reply.node.scrollTop : undefined;
  replies.delete(root);
  usageNodes.delete(root);
  root.replaceChildren();

  const session = model.outside === true;
  const answerFn = session ? onSessionAnswer : onRoomAnswer;
  const answerNow = session ? sessionAnswerState : answerState;
  const liveBlockShown = model.block?.live && answerFn;
  const state = liveBlockShown && answerNow?.key === model.block.key ? answerNow : null;
  // A newer prompt draws its buttons where the older one's were: a click meant for those must not answer it.
  const shownKey = session && model.block?.live ? model.block.key : undefined;
  const seen = sessionKeys.get(root);
  const keyAt = seen !== undefined && seen.session === model.session ? (seen.key === shownKey ? seen.at : now()) : -Infinity;
  sessionKeys.set(root, { session: model.session, key: shownKey, at: keyAt });
  const settling = () => session && now() - keyAt < SWAP_MS;
  // The card of the figure's pending prompt, the same in the details and in the conversation: { node, refocus }.
  const promptCard = () => {
    const b = model.block;
    if (b?.readOnly) return { node: readOnlyBlock(doc, b, lang), refocus: null };
    if (!b?.live) return null;
    if (!liveBlockShown) {
      return { node: readOnlyBlock(doc, { ...b, questions: [], reason: b.input ?? b.question, note: t(session ? 'panel.answerInSession' : 'panel.answerInTerminal', lang) }, lang), refocus: null };
    }
    return answerBlock(doc, b, lang, answerFn, state, draft?.key === b.key ? draft : null, onDraft, settling);
  };

  const close = el(doc, 'button', 'x', '×');
  close.title = t('panel.close', lang);
  close.addEventListener('click', () => onClose && onClose());

  const head = el(doc, 'div', 'head');
  const pic = el(doc, 'div');
  if (portrait) pic.append(portrait);
  const id = el(doc, 'div');
  const modelChip = el(doc, 'span', 'chip', model.model);
  modelChip.style.background = model.modelColor;
  const stateChip = el(doc, 'span', 'chip', model.state);
  stateChip.style.background = model.block ? '#ff8b7b' : '#f7e7c6';
  id.append(el(doc, 'h4', null, model.title), modelChip, stateChip);
  head.append(pic, id);

  const list = el(doc, 'ul');
  for (const s of model.steps) list.append(el(doc, 'li', null, s));

  const convo = conversation && model.conversation ? conversation : null;
  // The open conversation is a full-height drawer: its parts sit in one column, so the turns take what the card and the field leave.
  const drawer = convo?.tab === 'conversation';
  root.classList?.toggle('drawer', drawer);
  const top = drawer ? el(doc, 'div', 'drawerbody') : root;
  if (drawer) root.append(top);
  top.append(close, head);
  if (convo) top.append(tabRow(doc, lang, convo, !!model.block));
  if (drawer) {
    const pinned = [];
    const card = promptCard();
    if (card) pinned.push(card.node);
    if (answerNote?.lines.length && !state) pinned.push(fillLines(doc, el(doc, 'div', answerNote.failed ? 'termerr' : 'woke'), answerNote.lines));
    const follow = session && model.followUp && onSessionMessage
      ? followUp(doc, lang, model, { onSessionMessage, state: sessionMessageState, text: messageDraft, onDraft: onMessageDraft })
      : session && model.outside ? { node: noteRow(doc, lang, model.appNote ?? t('panel.answerInSession', lang), model.appTitle, onCopyTitle), refocus: () => {} } : null;
    const shown = conversationView(doc, lang, convo, { running: model.terminal === true, session, pinned, follow: follow?.node, onCopy: onCopyTitle });
    top.append(shown.node);
    turnLists.set(root, { figure, list: shown.list });
    if (typeof shown.list.scrollHeight === 'number') shown.list.scrollTop = scroll === 'end' ? shown.list.scrollHeight : scroll;
    if (model.terminal && onTerminal) top.append(terminalRow(doc, lang, onTerminal, terminalError, convo.state?.open === true));
    // Two fields can hold the caret, the prompt's and the message's: the one that had it gets it back.
    if (typing) {
      if (typingTag === 'TEXTAREA') (follow ?? shown).refocus(caret);
      else if (card?.refocus && (!session || typingIn === 'reason')) card.refocus(caret);
    }
    return;
  }
  if (model.wait) root.append(el(doc, 'div', 'wait', model.wait));
  if (model.waitingOn) root.append(el(doc, 'div', 'lbl', t('panel.waitingOn', lang)), el(doc, 'div', 'val', model.waitingOn));
  // A notice about this PR already links it.
  if (model.prUrl && model.prUrl !== model.notice?.url) {
    const row = el(doc, 'div', 'val');
    row.append(prLink(doc, lang, model.prUrl));
    root.append(row);
  }
  if (model.notice) root.append(el(doc, 'div', 'lbl', t('panel.notice', lang)), noticeBox(doc, lang, model.notice));
  if (model.pass) root.append(el(doc, 'div', 'lbl', t('panel.pass', lang)), el(doc, 'div', 'val', model.pass));
  root.append(
    el(doc, 'div', 'lbl', t('panel.doing', lang)), el(doc, 'div', 'val', model.task),
    el(doc, 'div', 'lbl', t('panel.where', lang)), el(doc, 'div', 'val', model.where),
    el(doc, 'div', 'lbl', t('panel.steps', lang)), list,
  );
  if (model.reply) {
    const node = el(doc, 'div', 'reply', model.reply);
    root.append(el(doc, 'div', 'lbl', t('panel.lastReply', lang)), node);
    if (replyScroll !== undefined) node.scrollTop = replyScroll;
    replies.set(root, { figure, text: model.reply, node });
  }
  if (model.usage != null) {
    const usage = el(doc, 'div', 'val', model.usage);
    usageNodes.set(root, usage);
    root.append(el(doc, 'div', 'lbl', model.usageLabel), usage);
  }
  if (session && model.outsideNote && model.outsideNote !== model.block?.note) root.append(noteRow(doc, lang, model.outsideNote, model.outsideNote === model.appNote ? model.appTitle : '', onCopyTitle));
  if (session && model.open && onOpenSession) root.append(terminalRow(doc, lang, onOpenSession, openError));
  if (model.terminal && onTerminal) root.append(terminalRow(doc, lang, onTerminal, terminalError, state?.open === true));
  if (model.handRun) root.append(el(doc, 'div', 'note', model.handRun));
  if (model.guest) root.append(el(doc, 'div', 'note', model.guest));
  if (answerNote?.lines.length && !state) root.append(fillLines(doc, el(doc, 'div', answerNote.failed ? 'termerr' : 'woke'), answerNote.lines));
  if (model.wake && onWake) root.append(wakeRow(doc, lang, onWake, { waking, result: wakeResult }));
  // A woken room leaves the couch before the wake answers: its lines (a question in its tab, a fresh
  // Claude) are still shown.
  else if (model.room && wakeResult) root.append(wakeLines(doc, lang, wakeResult));

  const card = promptCard();
  if (card) {
    root.append(card.node);
    if (typing && card.refocus && (!session || typingIn === 'reason')) card.refocus(caret);
    return;
  }

  const done = el(doc, 'div');
  if (model.block) {
    const stuck = el(doc, 'div', 'stuck');
    stuck.append(el(doc, 'b', null, t('panel.blocked', lang)), doc.createTextNode(' '));
    appendMarked(doc, stuck, model.block.reason);

    const answer = (key, text) => {
      stuck.remove();
      const msg = el(doc, 'div', 'done');
      appendTemplate(doc, msg, t('panel.done', lang), { name: el(doc, 'b', null, model.title), key, text });
      done.replaceChildren(msg);
      onAnswer({ key, text });
    };

    for (const o of model.block.options) {
      const b = el(doc, 'button', 'opt');
      b.append(el(doc, 'span', 'k', o.key), doc.createTextNode(o.text));
      if (o.recommended) b.append(el(doc, 'span', 'rec', t('panel.recommended', lang)));
      b.append(el(doc, 'small', null, o.detail));
      b.addEventListener('click', () => answer(o.key, o.text));
      stuck.append(b);
    }

    const other = el(doc, 'div', 'other');
    const input = el(doc, 'input');
    input.placeholder = t('panel.other', lang);
    const send = el(doc, 'button', 'send', t('panel.send', lang));
    const submit = () => { const v = input.value.trim(); if (v) answer(t('panel.freeText', lang), v); };
    send.addEventListener('click', submit);
    input.addEventListener('keydown', e => { if (e.key === 'Enter') submit(); });
    other.append(input, send);
    stuck.append(other);
    root.append(stuck);
  }
  root.append(done);
}


const turnLists = new WeakMap();
const replies = new WeakMap();
// Per panel root: the line that ages on its own.
const usageNodes = new WeakMap();

// Rewrites only that line: a full render would redraw the portrait and move the scroll.
export function refreshUsage(root, model) {
  const node = usageNodes.get(root);
  if (node && model.usage != null) node.textContent = model.usage;
}

// Per panel root: the session and live block key last drawn, and when that key appeared.
const sessionKeys = new WeakMap();
const SWAP_MS = 800;

function tabRow(doc, lang, convo, blocked) {
  const row = el(doc, 'div', 'tabs');
  for (const [key, label] of [['details', 'panel.tabDetails'], ['conversation', 'panel.tabConversation']]) {
    const on = convo.tab === key;
    const b = el(doc, 'button', `tab${on ? ' on' : ''}${key === 'details' && blocked ? ' alert' : ''}`, t(label, lang));
    b.setAttribute('aria-pressed', String(on));
    b.addEventListener('click', () => { if (!on && convo.onTab) convo.onTab(key); });
    row.append(b);
  }
  return row;
}

// The figure's turns, oldest first, as text, and a tool step as one muted line. Then its pending prompt (`pinned`, the
// cards of the details tab), and the message field: a running room's own, or a session's follow-up (`follow`, built by
// followUp). Enter sends, Shift+Enter starts a new line. state is the message's answer state: busy, and an ok that may
// not have arrived yet, keep the field disabled.
function conversationView(doc, lang, convo, { running, session = false, pinned = [], follow = null, onCopy = null }) {
  const box = el(doc, 'div', 'convo');
  const list = el(doc, 'div', 'turns');
  if (convo.error) list.append(el(doc, 'div', 'termerr', t('convo.failed', lang, { message: convo.error })));
  if (convo.turns == null) {
    if (!convo.error) list.append(el(doc, 'div', 'note', t('convo.loading', lang)));
  } else if (!convo.turns.length) list.append(el(doc, 'div', 'note', t(session ? 'convo.emptySession' : 'convo.empty', lang)));
  else {
    for (const turn of convo.turns) {
      if (turn.who === 'tool') {
        list.append(el(doc, 'div', 'turn tool', `↳ ${turn.text}`));
        continue;
      }
      const row = el(doc, 'div', `turn ${turn.who === 'user' ? 'user' : 'assistant'}`);
      row.append(el(doc, 'b', null, t(turn.who === 'user' ? 'convo.you' : 'convo.room', lang)), el(doc, 'div', 'say', turn.text));
      list.append(row);
    }
  }
  box.append(list, ...pinned);
  if (follow) box.append(follow);
  let refocus = () => {};
  if (!running) return { node: box, list, refocus };

  const state = convo.state;
  const locked = state != null && (state.phase === 'busy' || (state.phase === 'ok' && state.needsYou === true));
  const form = el(doc, 'div', 'other msg');
  const input = el(doc, 'textarea');
  input.rows = 2;
  input.placeholder = t('convo.placeholder', lang);
  input.maxLength = MAX_TEXT;
  input.value = convo.text ?? '';
  const go = el(doc, 'button', 'send', t('panel.send', lang));
  const submit = () => {
    // The lounge refuses tabs (Claude Code reads one as a completion key): pasted code keeps its indent.
    const v = input.value.replace(/\t/g, '  ').trim();
    if (!v || input.disabled || go.disabled) return;
    input.disabled = go.disabled = true;
    convo.onMessage?.(v);
  };
  input.addEventListener('input', () => convo.onDraft?.(input.value));
  input.addEventListener('keydown', e => {
    if (e.key !== 'Enter' || e.shiftKey || e.isComposing) return;
    e.preventDefault();
    submit();
  });
  go.addEventListener('click', submit);
  input.disabled = go.disabled = locked;
  form.append(input, go);
  box.append(form);
  if (state) {
    const out = el(doc, 'div', state.phase === 'ok' ? 'woke' : state.phase === 'busy' ? 'note' : 'termerr');
    box.append(fillLines(doc, out, state.phase === 'busy' ? [t('panel.sending', lang)] : state.lines));
    if (state.unconfirmed && state.phase === 'notSent') box.append(el(doc, 'div', 'note', t('convo.checkRoom', lang)));
    if (state.phase === 'notSent' && cannotType(state.lines) && convo.text) box.append(noteRow(doc, lang, convo.text, convo.text, onCopy, 'panel.copyText'));
  }
  refocus = caret => {
    if (input.disabled || !input.focus) return;
    input.focus();
    if (caret && input.setSelectionRange) input.setSelectionRange(...caret);
  };
  return { node: box, list, refocus };
}

// The message field of a session's panel: the server types the text into the session's own terminal, so it arrives as
// the user's. Enter sends, Shift+Enter starts a new line; the typed text outlives a re-render.
function followUp(doc, lang, model, { onSessionMessage, state, text, onDraft }) {
  const box = el(doc, 'div', 'follow-box');
  box.append(el(doc, 'div', 'lbl', t('panel.typedNote', lang)));
  const locked = state != null && (state.phase === 'busy' || (state.phase === 'ok' && state.needsYou === true));
  const form = el(doc, 'div', 'other msg');
  const input = el(doc, 'textarea', 'follow');
  input.rows = 2;
  input.placeholder = t('panel.followPlaceholder', lang);
  input.maxLength = MAX_TEXT;
  input.value = text ?? '';
  const go = el(doc, 'button', 'send', t('panel.send', lang));
  const submit = () => {
    const v = input.value.trim();
    if (!v || input.disabled || go.disabled) return;
    input.disabled = go.disabled = true;
    onSessionMessage(v);
  };
  input.addEventListener('input', () => onDraft && onDraft(input.value));
  input.addEventListener('keydown', e => {
    if (e.key !== 'Enter' || e.shiftKey || e.isComposing) return;
    e.preventDefault();
    submit();
  });
  go.addEventListener('click', submit);
  input.disabled = go.disabled = locked;
  form.append(input, go);
  box.append(form);
  if (state) {
    const out = el(doc, 'div', state.phase === 'ok' ? 'woke' : state.phase === 'busy' ? 'note' : 'termerr');
    box.append(fillLines(doc, out, state.phase === 'busy' ? [t('panel.sending', lang)] : state.lines));
    if (state.unconfirmed && state.phase === 'notSent') box.append(el(doc, 'div', 'note', t('panel.checkSession', lang)));
  }
  const refocus = caret => {
    if (input.disabled || !input.focus) return;
    input.focus();
    if (caret && input.setSelectionRange) input.setSelectionRange(...caret);
  };
  return { node: box, refocus };
}

function fillLines(doc, out, lines) {
  out.replaceChildren(...lines.map(l => el(doc, 'div', null, l)));
  return out;
}

// A live block the lounge can answer. Room text stays verbatim and is only ever textContent.
function answerBlock(doc, block, lang, onRoomAnswer, state, draft, onDraft, settling = () => false) {
  const stuck = el(doc, 'div', 'stuck');
  const head = el(doc, 'div', null);
  head.append(el(doc, 'b', null, t('panel.blocked', lang)));
  if (block.intro) head.append(doc.createTextNode(' ' + block.intro));
  stuck.append(head);
  // A session's box has no height cap (style.css): "Yes" approves all of it, so none of it may scroll out of view.
  if (block.input != null) stuck.append(el(doc, 'div', block.session || block.whole ? 'input whole' : 'input', block.input));
  if (block.question) stuck.append(el(doc, 'div', 'q', block.question));
  if (block.folder) stuck.append(el(doc, 'div', 'input', block.folder));
  if (block.note) stuck.append(el(doc, 'div', 'note', block.note));

  const locked = state != null && state.phase !== 'notSent';
  const controls = [];
  let refocus = () => {};
  const send = body => {
    if (controls.some(c => c.disabled)) return;
    for (const c of controls) c.disabled = true;
    onRoomAnswer({ ...block.id, ...body });
  };
  // A session's "No" carries the reason typed above it: Claude reads it as the denial's message.
  let reason = null;
  if (block.denyReason) {
    reason = el(doc, 'input', 'reason');
    reason.placeholder = t('panel.denyReason', lang);
    reason.maxLength = MAX_REASON;
    reason.value = draft?.text ?? '';
    reason.addEventListener('input', () => onDraft && onDraft({ key: block.key, text: reason.value }));
    controls.push(reason);
    stuck.append(reason);
    refocus = caret => {
      if (reason.disabled || !reason.focus) return;
      reason.focus();
      if (caret && reason.setSelectionRange) reason.setSelectionRange(...caret);
    };
  }
  for (const o of block.options) {
    const b = el(doc, 'button', 'opt');
    // An option with a confirm text asks first; the question asked outlives a re-render through the draft.
    let armed = !!o.confirm && draft?.armed === o.body?.trust;
    if (o.key) b.append(el(doc, 'span', 'k', o.key));
    b.append(doc.createTextNode(armed ? o.confirm : o.text));
    if (o.detail) b.append(el(doc, 'small', null, o.detail));
    b.addEventListener('click', () => {
      if (b.disabled || settling()) return;
      if (o.confirm && !armed) {
        armed = true;
        b.replaceChildren(doc.createTextNode(o.confirm));
        if (onDraft) onDraft({ key: block.key, armed: o.body.trust });
        return;
      }
      const note = reason && o.choice === 'no' ? reason.value.trim() : '';
      send(o.body ?? { choice: o.choice, ...(note ? { message: note } : {}) });
    });
    controls.push(b);
    stuck.append(b);
  }

  if (block.freeText) {
    const reveal = el(doc, 'button', 'opt', t('panel.typeSomething', lang));
    const other = el(doc, 'div', 'other');
    const input = el(doc, 'input');
    input.placeholder = t('panel.typeHere', lang);
    input.maxLength = MAX_TEXT;
    input.value = draft?.text ?? '';
    const go = el(doc, 'button', 'send', t('panel.send', lang));
    const open = draft?.open === true;
    other.style.display = open ? '' : 'none';
    const report = () => onDraft && onDraft({ key: block.key, open: other.style.display !== 'none', text: input.value });
    reveal.addEventListener('click', () => {
      if (reveal.disabled) return;
      other.style.display = '';
      report();
      if (input.focus) input.focus();
    });
    input.addEventListener('input', report);
    const submit = () => { const v = input.value.trim(); if (v) send({ text: v }); };
    go.addEventListener('click', () => { if (!go.disabled) submit(); });
    input.addEventListener('keydown', e => { if (e.key === 'Enter' && !e.isComposing) submit(); });
    other.append(input, go);
    controls.push(reveal, input, go);
    stuck.append(reveal, other);
    refocus = caret => {
      if (other.style.display === 'none' || input.disabled || !input.focus) return;
      input.focus();
      if (caret && input.setSelectionRange) input.setSelectionRange(...caret);
    };
  }
  for (const c of controls) c.disabled = locked;

  if (state) {
    const out = el(doc, 'div', state.phase === 'ok' ? 'woke' : state.phase === 'busy' ? 'note' : 'termerr');
    stuck.append(fillLines(doc, out, state.phase === 'busy' ? [t('panel.sending', lang)] : state.lines));
    if (state.unconfirmed && state.phase === 'notSent') stuck.append(el(doc, 'div', 'note', t(block.session ? 'panel.checkSession' : 'panel.checkRoom', lang)));
  }
  return { node: stuck, refocus };
}

// Agent text stays verbatim here: a command's backticks are not markup.
function readOnlyBlock(doc, block, lang) {
  const stuck = el(doc, 'div', 'stuck');
  const head = el(doc, 'div', null);
  head.append(el(doc, 'b', null, t('panel.blocked', lang)));
  if (block.intro) head.append(doc.createTextNode(' ' + block.intro));
  stuck.append(head);
  if (block.reason) stuck.append(el(doc, 'div', block.intro ? 'cmd' : 'q', block.reason));
  for (const q of block.questions) {
    if (q.text) stuck.append(el(doc, 'div', 'q', q.text));
    for (const o of q.options) {
      const row = el(doc, 'div', 'ro');
      row.append(el(doc, 'span', 'k', o.key), doc.createTextNode(o.text));
      if (o.detail) row.append(el(doc, 'small', null, o.detail));
      stuck.append(row);
    }
  }
  stuck.append(el(doc, 'div', 'note', block.note));
  return stuck;
}

export const MUSIC_STYLES = ['off', ...STYLE_IDS];

export function musicMenuModel(style, volume, lang = 'en') {
  return {
    title: t('music.title', lang),
    quip: t('quip.sax', lang),
    options: MUSIC_STYLES.map(key => ({ key, label: t(`music.${key}`, lang), selected: key === style })),
    volume: Math.round(Math.max(0, Math.min(1, volume)) * 100),
    volumeLabel: t('music.volume', lang),
    close: t('panel.close', lang),
  };
}

export function renderMusicMenu(root, model, { onStyle = null, onVolume = null, onClose = null } = {}) {
  const doc = root.ownerDocument;
  root.replaceChildren();
  const close = el(doc, 'button', 'x', '×');
  close.title = model.close;
  close.addEventListener('click', () => onClose && onClose());

  const row = el(doc, 'div', 'seg');
  for (const o of model.options) {
    const b = el(doc, 'button', 'opt' + (o.selected ? ' on' : ''), o.label);
    b.setAttribute('aria-pressed', String(o.selected));
    b.addEventListener('click', () => onStyle && onStyle(o.key));
    row.append(b);
  }

  const vol = el(doc, 'input', 'vol');
  vol.type = 'range'; vol.min = '0'; vol.max = '100'; vol.step = '1';
  vol.value = String(model.volume);
  vol.setAttribute('aria-label', model.volumeLabel);
  vol.addEventListener('input', () => onVolume && onVolume(Number(vol.value) / 100));

  root.append(close, el(doc, 'h4', null, model.title), el(doc, 'div', 'quip', model.quip), row,
    el(doc, 'div', 'lbl', model.volumeLabel), vol);
}
