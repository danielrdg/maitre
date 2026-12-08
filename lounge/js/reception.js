import { t, normalizeLang } from './i18n.js';

// Talks to the lounge service's reception. Every piece of server text is shown with textContent.

export const CLOSE_AFTER_MS = 3000;
export const PROMPT_W = 560;
export const PROMPT_H = 180;
export const LOUNGE_W = 1280;
export const LOUNGE_H = 800;

const HEADERS = { 'content-type': 'application/json', 'x-maitre-request': '1' };

const isStr = v => typeof v === 'string';

function asReply(body) {
  if (body === null || typeof body !== 'object') return null;
  const warned = isStr(body.warning) ? { warning: body.warning } : {};
  if (body.kind === 'question' && isStr(body.id) && isStr(body.text)) return { kind: 'question', id: body.id, text: body.text, ...warned };
  if (body.kind === 'dispatched' && isStr(body.id) && isStr(body.room) && Array.isArray(body.lines) && body.lines.every(isStr)
    && typeof body.needsYou === 'boolean') {
    return { kind: 'dispatched', id: body.id, room: body.room, lines: [...body.lines], needsYou: body.needsYou, ...warned };
  }
  if (body.kind === 'error' && isStr(body.message)) return { kind: 'error', message: body.message };
  return null;
}

export async function post(url, body, fetchImpl, { signal } = {}) {
  const init = { method: 'POST', credentials: 'same-origin', headers: { ...HEADERS }, body: JSON.stringify(body), ...(signal ? { signal } : {}) };
  const res = await fetchImpl(url, init);
  let parsed = null;
  try { parsed = await res.json(); } catch { /* the server's own 403/404 answers are plain text */ }
  return { status: res.status, ok: res.ok, body: parsed };
}

// `answers` is the id of the question being answered; the key is left out when there is none.
export async function sendRequest(text, answers, fetchImpl = fetch, lang = 'en') {
  let res;
  try {
    res = await post('api/reception', answers == null ? { text } : { text, answers }, fetchImpl);
  } catch {
    return { kind: 'error', message: t('reception.offline', lang) };
  }
  const reply = asReply(res.body);
  if (reply && (res.ok || reply.kind === 'error')) return reply;
  return { kind: 'error', message: t('reception.badReply', lang, { status: res.status }) };
}

export function replyView(reply, lang = 'en') {
  if (reply?.kind === 'dispatched') {
    const said = reply.lines.length ? reply.lines.join('\n') : reply.room;
    const balloon = reply.warning ? `${said}\n${reply.warning}` : said;
    // A warning (a possible duplicate room, say) stays up to be read.
    return reply.needsYou || reply.warning ? { balloon, keepOpen: true } : { balloon, keepOpen: false, closeAfterMs: CLOSE_AFTER_MS };
  }
  if (reply?.kind === 'question') return { balloon: reply.warning ? `${reply.text}\n${reply.warning}` : reply.text, keepOpen: true, answers: reply.id };
  if (reply?.kind === 'error') return { balloon: reply.message, keepOpen: true };
  return { balloon: t('reception.offline', lang), keepOpen: true };
}

// One conversation with the maître. A question's id rides on the next request; an error keeps it,
// so a retry after "busy" still answers the question. A second submit while one is in flight is
// dropped: the server would store and dispatch it twice.
// A reply that lands while its box is out of sight is held (hold) until it is shown (take). A held question
// is never answered by text the user typed without seeing it: a new request drops it.
export function receptionSession({ lang = 'en', fetchImpl } = {}) {
  let answers, busy = false, held = null;
  return {
    get busy() { return busy; },
    get held() { return held; },
    // A held question is still to be shown: closing the box does not drop it.
    reset() { if (held?.kind !== 'question') answers = undefined; },
    hold(reply) { held = reply; },
    take() { const h = held; held = null; return h; },
    async submit(text) {
      if (busy || !String(text).trim()) return null;
      if (held) { if (held.kind === 'question') answers = undefined; held = null; }
      busy = true;
      try {
        const reply = await sendRequest(text, answers, fetchImpl, lang);
        if (reply.kind === 'question') answers = reply.id;
        else if (reply.kind === 'dispatched') answers = undefined;
        return { kind: reply.kind, view: replyView(reply, lang) };
      } finally {
        busy = false;
      }
    },
  };
}

export const openTerminal = (room, fetchImpl, lang) => openAt(`api/rooms/${encodeURIComponent(room)}/terminal`, fetchImpl, lang);

// A session's own terminal pane, from the registry's facts only: the id is all the page sends.
export async function openSession(session, fetchImpl, lang = 'en') {
  const r = await openAt(`api/sessions/${encodeURIComponent(session)}/open`, fetchImpl, lang);
  return r.ok ? r : { ...r, message: said(lang, r.message) };
}

async function openAt(url, fetchImpl = fetch, lang = 'en') {
  let res;
  try {
    res = await post(url, {}, fetchImpl);
  } catch {
    return { ok: false, message: t('reception.offline', lang) };
  }
  if (res.ok && res.body?.kind === 'ok') return { ok: true };
  const message = isStr(res.body?.message) ? res.body.message : t('reception.badReply', lang, { status: res.status });
  return { ok: false, message };
}

export const ANSWER_TIMEOUT_MS = 30_000;
// A message (and a declared block's answer, which is one) may wait for the room's delivery lock, then its
// confirm window and box watch: the lounge can take longer than for a key sent to a prompt. Longer than the
// lounge's worst case (about 56 s), so the page does not give up on a message still on its way.
export const MESSAGE_TIMEOUT_MS = 75_000;

export const answerTimeout = body => ({ timeoutMs: body?.blockSince !== undefined ? MESSAGE_TIMEOUT_MS : ANSWER_TIMEOUT_MS });

// Never throws: a browser without AbortSignal.timeout gets a timer, one without AbortController no timeout.
export function timeoutSignal(ms) {
  try {
    if (typeof AbortSignal.timeout === 'function') return AbortSignal.timeout(ms);
    const c = new AbortController();
    setTimeout(() => c.abort(), ms);
    return c.signal;
  } catch {
    return undefined;
  }
}

// Resolves to { kind: 'ok' | 'notSent' | 'moved', lines, needsYou?, open?, unconfirmed? }. A 409 is "moved":
// the room is no longer at the block the panel showed. A reply lost on the way (a timeout, the network) is
// unconfirmed: the lounge may have sent it all the same.
export function sendAnswer(room, body, fetchImpl = fetch, lang = 'en', { timeoutMs = ANSWER_TIMEOUT_MS } = {}) {
  return deliver(`api/rooms/${encodeURIComponent(room)}/answer`, body, fetchImpl, lang, timeoutMs, true);
}

// What the lounge says to a session, word for word the server's (src/session-decisions.ts, session-actions.ts,
// session-routes.ts, lounge-reception.ts; a test pins each): said() shows them in the page's language, and anything
// else as the server sent it.
export const SERVER_TEXT = new Map([
  ['this prompt moved on; look again', 'session.moved'],
  ['sent, but the session has not picked it up yet; check it', 'session.notPicked'],
  ['approve it in the session', 'session.approveInSession'],
  ['answer it in the session', 'session.answerInSession'],
  ['answered', 'session.answered'],
  ['not running', 'session.notRunning'],
  ['cannot open this session from the lounge', 'session.cannotOpen'],
  ['cannot message this session from the lounge', 'session.cannotMessage'],
  ['could not start a terminal', 'session.noTerminalStart'],
  ['the request must be an empty JSON object', 'session.emptyObject'],
  ['no display; run maitre in a terminal', 'session.noDisplay'],
  ['no terminal found; install x-terminal-emulator or gnome-terminal', 'session.noTerminal'],
  ['the request must be a JSON object with a text', 'session.textNotObject'],
  ['the request holds an unknown field', 'session.textUnknownField'],
  ['the text must be a non-empty string', 'session.textEmpty'],
  ['the text is too long (at most 2000 characters)', 'session.textTooLong'],
  ['the text holds hidden or control characters; type it in the tab', 'session.textHidden'],
  ['typed into the terminal as you; the session received it', 'session.typed'],
  ['typed into the terminal, but the session has not shown it yet; check the session', 'session.typedUnconfirmed'],
  ['could not type into the terminal', 'session.notTyped'],
  ['the text is in the terminal but Enter failed; check the session', 'session.notSubmitted'],
  ["the text is in the session's input box but was not submitted; check the session", 'session.notSubmittedCheck'],
  ["the text may be in the session's input box; check it", 'session.maybeTyped'],
  ["cannot find the session's transcript to confirm it; nothing was sent", 'session.noTranscript'],
  ['a text that starts with # or ? switches the session prompt to another mode; type it in the terminal', 'session.refuseModeKey'],
  ['a text that starts with - is not typed into a herdr pane yet; type it in the terminal', 'session.refuseDash'],
  ['cannot tell that the terminal pane belongs to this session; type it in the terminal', 'session.refusePane'],
  ['the session does not hold its terminal right now (suspended, or another program in front); check the session', 'session.refuseForeground'],
  ['the session is busy; send it when it is idle', 'session.refuseBusy'],
  ['the session is waiting for an answer; answer it first', 'session.refuseWaiting'],
  ['the terminal pane is in scroll or copy mode; leave that mode first', 'session.refuseInMode'],
  ['something is already typed at the session prompt; send or clear it first', 'session.refuseDraft'],
  ['cannot tell whether the session prompt is empty; type it in the terminal', 'session.refuseUnknownPrompt'],
  ['a text that starts with ! runs a shell command; type it in the terminal', 'session.refuseBang'],
  ['a text that starts with / is a command; type it in the terminal', 'session.refuseSlash'],
  ['the text holds a carriage return; remove it', 'session.refuseCr'],
  ['a text that ends with a backslash would not be sent; remove it', 'session.refuseBackslash'],
  ['the text holds hidden or control characters; type it in the terminal', 'session.refuseHidden'],
  ['a message is already on its way to this session', 'session.twoAtOnce'],
]);

export function said(lang, line) {
  return SERVER_TEXT.has(line) ? t(SERVER_TEXT.get(line), lang) : line;
}

// A session's prompt, answered like a room's block: a 409 is "moved", and the reply may say the session has not
// picked the answer up (needsYou).
export async function sendSessionAnswer(session, body, fetchImpl = fetch, lang = 'en', { timeoutMs = ANSWER_TIMEOUT_MS } = {}) {
  const r = await deliver(`api/sessions/${encodeURIComponent(session)}/answer`, body, fetchImpl, lang, timeoutMs, true, t('session.moved', lang));
  return { ...r, lines: r.lines.map(l => said(lang, l)) };
}

export async function sendSessionMessage(session, text, fetchImpl = fetch, lang = 'en', { timeoutMs = MESSAGE_TIMEOUT_MS } = {}) {
  const r = await deliver(`api/sessions/${encodeURIComponent(session)}/message`, { text }, fetchImpl, lang, timeoutMs, false);
  return { ...r, lines: r.lines.map(l => said(lang, l)) };
}

// The message field's text for the room, answered like sendAnswer; there is no block to move on from.
export function sendMessage(room, text, fetchImpl = fetch, lang = 'en', { timeoutMs = MESSAGE_TIMEOUT_MS } = {}) {
  return deliver(`api/rooms/${encodeURIComponent(room)}/message`, { text }, fetchImpl, lang, timeoutMs, false);
}

async function deliver(url, body, fetchImpl, lang, timeoutMs, moves, movedText = t('panel.movedOn', lang)) {
  const signal = timeoutSignal(timeoutMs);
  let res;
  try {
    res = await post(url, body, fetchImpl, { signal });
  } catch {
    return { kind: 'notSent', lines: [t('reception.offline', lang)], unconfirmed: true };
  }
  const b = res.body;
  if (moves && res.status === 409) return { kind: 'moved', lines: [isStr(b?.message) ? b.message : movedText] };
  if (res.ok && (b?.kind === 'ok' || b?.kind === 'notSent') && Array.isArray(b.lines) && b.lines.every(isStr)) {
    return { kind: b.kind, lines: [...b.lines], ...(b.needsYou === true ? { needsYou: true } : {}), ...(b.open === true ? { open: true } : {}) };
  }
  const message = !res.ok && isStr(b?.message) ? b.message : t('reception.badReply', lang, { status: res.status });
  return { kind: 'notSent', lines: [message] };
}

const VOICES = new Set(['user', 'assistant', 'tool']);

async function readConversation(url, fetchImpl, lang, timeoutMs) {
  const signal = timeoutSignal(timeoutMs);
  let res, body = null;
  try {
    res = await fetchImpl(url, {
      method: 'GET', credentials: 'same-origin', headers: { 'x-maitre-request': '1' }, ...(signal ? { signal } : {}),
    });
    try { body = await res.json(); } catch { /* the server's own 403/404 answers are plain text */ }
  } catch {
    return { ok: false, message: t('reception.offline', lang) };
  }
  if (res.ok && Array.isArray(body?.turns)) {
    return { ok: true, turns: body.turns.filter(x => VOICES.has(x?.who) && isStr(x.text)).map(x => ({ who: x.who, text: x.text })) };
  }
  return { ok: false, message: !res.ok && isStr(body?.message) ? body.message : t('reception.badReply', lang, { status: res.status }) };
}

// Resolves to { ok: true, turns: [{ who: 'user' | 'assistant' | 'tool', text }] }, or { ok: false, message }.
export function fetchConversation(room, fetchImpl = fetch, lang = 'en', { timeoutMs = ANSWER_TIMEOUT_MS } = {}) {
  return readConversation(`api/rooms/${encodeURIComponent(room)}/conversation`, fetchImpl, lang, timeoutMs);
}

// A session's turns, by its id alone: the server finds the transcript.
export function fetchSessionConversation(session, fetchImpl = fetch, lang = 'en', { timeoutMs = ANSWER_TIMEOUT_MS } = {}) {
  return readConversation(`api/sessions/${encodeURIComponent(session)}/conversation`, fetchImpl, lang, timeoutMs);
}

// Resolves to { ok: true, lines } with the wake's own lines, or { ok: false, message }.
export async function wakeRoom(room, fetchImpl = fetch, lang = 'en') {
  let res;
  try {
    res = await post(`api/rooms/${encodeURIComponent(room)}/wake`, {}, fetchImpl);
  } catch {
    return { ok: false, message: t('reception.offline', lang) };
  }
  const b = res.body;
  if (res.ok && b?.kind === 'woken' && Array.isArray(b.lines) && b.lines.every(isStr)) return { ok: true, lines: [...b.lines] };
  const message = !res.ok && isStr(b?.message) ? b.message : t('reception.badReply', lang, { status: res.status });
  return { ok: false, message };
}

// One wake at a time. run(who) resolves to the wake's answer; to null for the room already waking (its
// button is busy); and, while another room wakes, to an answer that says so.
export function oneWakeAtATime(wake) {
  let current = null;
  return {
    get waking() { return current; },
    async run(who, lang = 'en') {
      if (current === who) return null;
      if (current !== null) return { ok: false, message: t('panel.otherWaking', lang) };
      current = who;
      try { return await wake(who); } finally { current = null; }
    },
  };
}

// Chrome ignores size and position flags when the profile already runs, so the page places itself.
export function promptPlacement(screen) {
  const left = screen.availLeft ?? 0, top = screen.availTop ?? 0;
  return { x: Math.round(left + (screen.availWidth - PROMPT_W) / 2), y: Math.round(top + (screen.availHeight - PROMPT_H) / 2) };
}

// A lounge window opened while the prompt keeps the profile warm inherits the prompt's 560x180.
// Only a window that small is resized, so a window the user sized is left alone.
export function loungePlacement(outer, screen) {
  const { outerWidth: ow, outerHeight: oh } = outer;
  if (!(ow > 0 && oh > 0) || (ow >= 640 && oh >= 400)) return null;
  if (!(screen.availWidth > 0 && screen.availHeight > 0)) return null;
  const w = Math.min(LOUNGE_W, screen.availWidth), h = Math.min(LOUNGE_H, screen.availHeight);
  const left = screen.availLeft ?? 0, top = screen.availTop ?? 0;
  return { w, h, x: Math.round(left + (screen.availWidth - w) / 2), y: Math.round(top + (screen.availHeight - h) / 2) };
}

export function bootPrompt(doc = document) {
  const win = doc.defaultView;
  const lang = normalizeLang(new URLSearchParams(win.location.search).get('lang') || 'en');
  const tr = (key, vars) => t(key, lang, vars);
  doc.documentElement.lang = lang;
  doc.title = tr('prompt.title');
  try {
    win.resizeTo(PROMPT_W, PROMPT_H);
    const { x, y } = promptPlacement(win.screen);
    win.moveTo(x, y);
  } catch { /* an unplaced window still works */ }

  const input = doc.getElementById('ask');
  const say = doc.getElementById('say');
  input.placeholder = tr('reception.placeholder');
  input.setAttribute('aria-label', tr('prompt.title'));
  const session = receptionSession({ lang });
  const show = (text, cls = '') => { say.textContent = text; say.className = cls ? `say ${cls}` : 'say'; };

  // On the document: the input is disabled while a request is in flight.
  doc.addEventListener('keydown', e => { if (e.key === 'Escape') win.close(); });
  input.addEventListener('keydown', async e => {
    if (e.key !== 'Enter' || e.isComposing) return;
    e.preventDefault();
    if (session.busy || !input.value.trim()) return;
    input.disabled = true;
    show(tr('reception.thinking'), 'thinking');
    const done = await session.submit(input.value);
    if (!done) { input.disabled = false; return; }
    const { kind, view } = done;
    show(view.balloon, kind);
    if (view.closeAfterMs) {
      input.value = '';
      win.setTimeout(() => {
        win.close();
        win.setTimeout(() => { show(`${view.balloon}\n${tr('prompt.done')}`); input.disabled = false; input.focus(); }, 500);
      }, view.closeAfterMs);
      return;
    }
    if (kind !== 'error') input.value = '';
    input.disabled = false;
    input.focus();
  });
  input.focus();
}
