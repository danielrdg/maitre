import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { sendRequest, sendAnswer, sendMessage, sendSessionAnswer, openSession, sendSessionMessage, fetchConversation, fetchSessionConversation, answerTimeout, MESSAGE_TIMEOUT_MS, ANSWER_TIMEOUT_MS, replyView, openTerminal, wakeRoom, oneWakeAtATime, receptionSession, promptPlacement, bootPrompt, SERVER_TEXT, loungePlacement, CLOSE_AFTER_MS } from '../../lounge/js/reception.js';
import { t } from '../../lounge/js/i18n.js';

const json = (status, body) => ({ ok: status >= 200 && status < 300, status, json: async () => body });

function fakeFetch(reply) {
  const calls = [];
  const fn = async (url, init) => {
    calls.push({ url, init });
    return typeof reply === 'function' ? reply(url, init) : reply;
  };
  fn.calls = calls;
  return fn;
}

test('sendRequest posts JSON with the maître header and no answers key when there is none', async () => {
  const f = fakeFetch(json(200, { kind: 'question', id: '7', text: 'Which repo?' }));
  const reply = await sendRequest('fix the login', undefined, f);
  assert.deepEqual(reply, { kind: 'question', id: '7', text: 'Which repo?' });
  assert.equal(f.calls.length, 1);
  const { url, init } = f.calls[0];
  assert.equal(url, 'api/reception');
  assert.equal(init.method, 'POST');
  assert.equal(init.credentials, 'same-origin');
  assert.equal(init.headers['content-type'], 'application/json');
  assert.equal(init.headers['x-maitre-request'], '1');
  assert.deepEqual(JSON.parse(init.body), { text: 'fix the login' });
  assert.equal('answers' in JSON.parse(init.body), false);
});

test('sendRequest sends answers when it answers a question', async () => {
  const f = fakeFetch(json(200, { kind: 'dispatched', id: '7', room: 'api', lines: ['sent to api'], needsYou: false }));
  await sendRequest('the api repo', '7', f);
  assert.deepEqual(JSON.parse(f.calls[0].init.body), { text: 'the api repo', answers: '7' });
});

test('sendRequest maps a rejected fetch to the offline message', async () => {
  const f = async () => { throw new TypeError('Failed to fetch'); };
  assert.deepEqual(await sendRequest('hi', undefined, f), { kind: 'error', message: t('reception.offline') });
  assert.deepEqual(await sendRequest('hi', undefined, f, 'pt-BR'), { kind: 'error', message: t('reception.offline', 'pt-BR') });
});

test('sendRequest passes the server error shape through on a non-200', async () => {
  const f = fakeFetch(json(429, { kind: 'error', message: 'the maître is busy, try again' }));
  assert.deepEqual(await sendRequest('hi', undefined, f), { kind: 'error', message: 'the maître is busy, try again' });
});

test('sendRequest turns a body that is not a reply into an error instead of throwing', async () => {
  const notJson = { ok: false, status: 403, json: async () => { throw new SyntaxError('Unexpected token'); } };
  const r1 = await sendRequest('hi', undefined, fakeFetch(notJson));
  assert.equal(r1.kind, 'error');
  assert.ok(r1.message.length > 0);
  const r2 = await sendRequest('hi', undefined, fakeFetch(json(200, { kind: 'surprise' })));
  assert.equal(r2.kind, 'error');
  const r3 = await sendRequest('hi', undefined, fakeFetch(json(200, { kind: 'dispatched', id: '1', room: 'r', lines: 'nope', needsYou: false })));
  assert.equal(r3.kind, 'error');
});

test('sendRequest treats a non-2xx response with a success shape as an error', async () => {
  for (const body of [{ kind: 'dispatched', id: '1', room: 'r', lines: [], needsYou: false }, { kind: 'question', id: '1', text: 'q' }]) {
    assert.deepEqual(await sendRequest('hi', undefined, fakeFetch(json(500, body))), { kind: 'error', message: t('reception.badReply', 'en', { status: 500 }) });
  }
});

test('a reply warning is shown, and keeps a dispatched box open', async () => {
  const warning = 'could not check open rooms (x) — routed as if none were open';
  const d = await sendRequest('hi', undefined, fakeFetch(json(200, { kind: 'dispatched', id: '1', room: 'api', lines: ['sent'], needsYou: false, warning })));
  assert.deepEqual(replyView(d), { balloon: `sent\n${warning}`, keepOpen: true });
  const q = await sendRequest('hi', undefined, fakeFetch(json(200, { kind: 'question', id: '1', text: 'Which?', warning })));
  assert.deepEqual(replyView(q), { balloon: `Which?\n${warning}`, keepOpen: true, answers: '1' });
});

test('replyView: a dispatched reply with nothing to look at closes after 3 s', () => {
  const v = replyView({ kind: 'dispatched', id: '3', room: 'api', lines: ['room api created', 'sent'], needsYou: false }, 'en');
  assert.deepEqual(v, { balloon: 'room api created\nsent', keepOpen: false, closeAfterMs: 3000 });
  assert.equal(CLOSE_AFTER_MS, 3000);
});

test('replyView: a dispatched reply that needs you stays open', () => {
  const v = replyView({ kind: 'dispatched', id: '3', room: 'api', lines: ['room api created', 'answer the folder-trust question in its terminal'], needsYou: true }, 'en');
  assert.deepEqual(v, { balloon: 'room api created\nanswer the folder-trust question in its terminal', keepOpen: true });
  assert.equal('closeAfterMs' in v, false);
});

test('replyView: a question stays open and carries the id to answer', () => {
  assert.deepEqual(replyView({ kind: 'question', id: '12', text: 'Which repo?' }, 'en'),
    { balloon: 'Which repo?', keepOpen: true, answers: '12' });
});

test('replyView: an error stays open with its message', () => {
  assert.deepEqual(replyView({ kind: 'error', message: 'the maître is busy, try again' }, 'en'),
    { balloon: 'the maître is busy, try again', keepOpen: true });
});

test('receptionSession threads the question id into the answer and ignores a double submit', async () => {
  let release;
  const replies = [
    json(200, { kind: 'question', id: '4', text: 'Which repo?' }),
    json(429, { kind: 'error', message: 'the maître is busy, try again' }),
    json(200, { kind: 'dispatched', id: '4', room: 'api', lines: ['sent'], needsYou: false }),
    json(200, { kind: 'question', id: '5', text: 'And then?' }),
  ];
  const f = fakeFetch(() => new Promise(r => { release = () => r(replies.shift()); }));
  const s = receptionSession({ fetchImpl: f });

  const first = s.submit('fix the login');
  assert.equal(s.busy, true);
  assert.equal(await s.submit('again'), null, 'a second submit while one is in flight is dropped');
  assert.equal(await s.submit('   '), null);
  release();
  assert.deepEqual(await first, { kind: 'question', view: { balloon: 'Which repo?', keepOpen: true, answers: '4' } });
  assert.equal(s.busy, false);

  const busy = s.submit('the api repo'); release(); await busy;
  const ok = s.submit('the api repo'); release(); await ok;
  assert.deepEqual(f.calls.map(c => JSON.parse(c.init.body)), [
    { text: 'fix the login' },
    { text: 'the api repo', answers: '4' },
    { text: 'the api repo', answers: '4' },
  ], 'an error keeps the pending answer, a dispatch clears it');

  const next = s.submit('new thing'); release(); await next;
  assert.deepEqual(JSON.parse(f.calls[3].init.body), { text: 'new thing' });
  s.reset();
  const after = s.submit('fresh'); release(); await after;
  assert.deepEqual(JSON.parse(f.calls[4].init.body), { text: 'fresh' }, 'reset drops the pending question');
});

test('receptionSession frees itself when the fetch throws', async () => {
  const s = receptionSession({ fetchImpl: async () => { throw new Error('down'); } });
  const v = await s.submit('hi');
  assert.deepEqual(v, { kind: 'error', view: { balloon: t('reception.offline'), keepOpen: true } });
  assert.equal(s.busy, false);
});

test('openTerminal posts to the room terminal endpoint and reports errors', async () => {
  const ok = fakeFetch(json(200, { kind: 'ok' }));
  assert.deepEqual(await openTerminal('my room', ok), { ok: true });
  assert.equal(ok.calls[0].url, 'api/rooms/my%20room/terminal');
  assert.equal(ok.calls[0].init.method, 'POST');
  assert.equal(ok.calls[0].init.headers['x-maitre-request'], '1');
  assert.equal(ok.calls[0].init.headers['content-type'], 'application/json');
  assert.equal(ok.calls[0].init.body, '{}');
  assert.deepEqual(await openTerminal('api', fakeFetch(json(200, { kind: 'ok', note: 'look for the window' }))), { ok: true, note: 'look for the window' });

  assert.deepEqual(await openTerminal('api', fakeFetch(json(409, { kind: 'error', message: 'api is not running' }))),
    { ok: false, message: 'api is not running' });
  const down = await openTerminal('api', async () => { throw new TypeError('Failed to fetch'); });
  assert.deepEqual(down, { ok: false, message: t('reception.offline') });
  const odd = await openTerminal('api', fakeFetch({ ok: false, status: 404, json: async () => { throw new SyntaxError('x'); } }));
  assert.equal(odd.ok, false);
  assert.ok(odd.message.length > 0);
});

test('promptPlacement centers 560x180 in the work area, offsets included', () => {
  assert.deepEqual(promptPlacement({ availLeft: 66, availTop: 32, availWidth: 1854, availHeight: 1048 }), { x: 713, y: 466 });
  assert.deepEqual(promptPlacement({ availWidth: 1920, availHeight: 1080 }), { x: 680, y: 450 });
});

test('loungePlacement grows a window that opened at the prompt size to 1280x800, centered in the work area', () => {
  const screen = { availLeft: 66, availTop: 32, availWidth: 1854, availHeight: 1048 };
  assert.deepEqual(loungePlacement({ outerWidth: 560, outerHeight: 180 }, screen), { w: 1280, h: 800, x: 353, y: 156 });
  assert.deepEqual(loungePlacement({ outerWidth: 1000, outerHeight: 300 }, { availWidth: 1920, availHeight: 1080 }), { w: 1280, h: 800, x: 320, y: 140 });
  assert.deepEqual(loungePlacement({ outerWidth: 600, outerHeight: 700 }, { availWidth: 1920, availHeight: 1080 }), { w: 1280, h: 800, x: 320, y: 140 });
});

test('loungePlacement clamps to a small work area', () => {
  assert.deepEqual(loungePlacement({ outerWidth: 560, outerHeight: 180 }, { availLeft: 0, availTop: 27, availWidth: 1024, availHeight: 741 }), { w: 1024, h: 741, x: 0, y: 27 });
});

test('loungePlacement leaves a window the user sized alone, and does nothing when the size is unknown', () => {
  const screen = { availWidth: 1920, availHeight: 1080 };
  assert.equal(loungePlacement({ outerWidth: 640, outerHeight: 400 }, screen), null);
  assert.equal(loungePlacement({ outerWidth: 1920, outerHeight: 1080 }, screen), null);
  assert.equal(loungePlacement({ outerWidth: 0, outerHeight: 0 }, screen), null);
  assert.equal(loungePlacement({}, screen), null);
  assert.equal(loungePlacement({ outerWidth: 560, outerHeight: 180 }, {}), null);
  assert.equal(loungePlacement({ outerWidth: 560, outerHeight: 180 }, { availWidth: 0, availHeight: 0 }), null);
});

test('the lounge and the prompt ask Chrome not to offer a translation', () => {
  for (const page of ['index.html', 'prompt.html']) {
    const html = readFileSync(new URL(`../../lounge/${page}`, import.meta.url), 'utf8');
    assert.match(html, /<html lang="en" translate="no">/, page);
    assert.match(html, /<meta name="google" content="notranslate">/, page);
  }
});

test('wakeRoom posts to the room wake endpoint and hands back the wake lines or the error', async () => {
  const ok = fakeFetch(json(200, { kind: 'woken', room: 'my room', lines: ['woke my room: resumed its session'], needsYou: false }));
  assert.deepEqual(await wakeRoom('my room', ok), { ok: true, lines: ['woke my room: resumed its session'] });
  assert.equal(ok.calls[0].url, 'api/rooms/my%20room/wake');
  assert.equal(ok.calls[0].init.method, 'POST');
  assert.equal(ok.calls[0].init.headers['x-maitre-request'], '1');
  assert.deepEqual(await wakeRoom('p', fakeFetch(json(409, { kind: 'error', message: 'p is closing' }))), { ok: false, message: 'p is closing' });
  assert.deepEqual(await wakeRoom('p', async () => { throw new TypeError('Failed to fetch'); }), { ok: false, message: t('reception.offline') });
  const odd = await wakeRoom('p', fakeFetch(json(200, { kind: 'woken', lines: [5] })));
  assert.equal(odd.ok, false);
  assert.ok(odd.message.length > 0);
});

test('a reply the user never saw is held: a hidden question never captures the next text', async () => {
  const replies = [
    json(200, { kind: 'question', id: '7', text: 'Which repo?' }),
    json(200, { kind: 'dispatched', id: '8', room: 'x', lines: ['ok'], needsYou: false }),
  ];
  const f = fakeFetch(() => replies.shift());
  const s = receptionSession({ fetchImpl: f });
  const reply = await s.submit('fix the login');
  s.hold(reply);
  assert.equal(s.held, reply, 'kept for the next time the box opens');
  await s.submit('something else');
  assert.deepEqual(JSON.parse(f.calls[1].init.body), { text: 'something else' }, 'not an answer to a question it never showed');
  assert.equal(s.held, null, 'a new request supersedes the unseen reply');
});

test('a held question, once shown, takes the next text as its answer', async () => {
  const f = fakeFetch(() => json(200, { kind: 'question', id: '7', text: 'Which repo?' }));
  const s = receptionSession({ fetchImpl: f });
  const reply = await s.submit('fix the login');
  s.hold(reply);
  assert.equal(s.take(), reply, 'shown when the box reopens or the lobby comes back');
  assert.equal(s.take(), null, 'only once');
  await s.submit('the api repo');
  assert.deepEqual(JSON.parse(f.calls[1].init.body), { text: 'the api repo', answers: '7' });
});

test('closing the box while a request is in flight does not drop the question it brings back', async () => {
  let release;
  const f = fakeFetch(() => (release ? json(200, { kind: 'dispatched', id: '9', room: 'x', lines: [], needsYou: false })
    : new Promise(r => { release = () => r(json(200, { kind: 'question', id: '9', text: 'Sure?' })); })));
  const s = receptionSession({ fetchImpl: f });
  const pending = s.submit('do it');
  s.reset();
  release();
  const reply = await pending;
  s.hold(reply);
  assert.equal(s.take(), reply);
  await s.submit('yes');
  assert.deepEqual(JSON.parse(f.calls[1].init.body), { text: 'yes', answers: '9' }, 'the answer still reaches its question');
});

test('resetting the box while a question is held keeps it: it is answered once shown', async () => {
  const f = fakeFetch(() => json(200, { kind: 'question', id: '41', text: 'Which project?' }));
  const s = receptionSession({ fetchImpl: f });
  s.hold(await s.submit('fix the test'));
  s.reset();
  assert.equal(s.take().view.answers, '41');
  await s.submit('webshop');
  assert.deepEqual(JSON.parse(f.calls[1].init.body), { text: 'webshop', answers: '41' });
});

test('one wake at a time: Wake on another room while one wakes says so, the same room again says nothing, and the next wake runs', async () => {
  let open;
  const calls = [];
  const wakes = oneWakeAtATime(async (who) => {
    calls.push(who);
    if (who === 'a') await new Promise((r) => { open = r; });
    return { ok: true, lines: [`woke ${who}`] };
  });
  const a = wakes.run('a');
  assert.equal(wakes.waking, 'a');
  assert.deepEqual(await wakes.run('b', 'en'), { ok: false, message: t('panel.otherWaking', 'en') });
  assert.deepEqual(await wakes.run('b', 'pt-BR'), { ok: false, message: t('panel.otherWaking', 'pt-BR') });
  assert.notEqual(t('panel.otherWaking', 'pt-BR'), t('panel.otherWaking', 'en'));
  assert.equal(await wakes.run('a'), null);
  open();
  assert.deepEqual(await a, { ok: true, lines: ['woke a'] });
  assert.equal(wakes.waking, null);
  assert.deepEqual(await wakes.run('b'), { ok: true, lines: ['woke b'] });
  assert.deepEqual(calls, ['a', 'b']);
});

test('sendAnswer posts the answer to the room with the lounge headers and passes an ok through', async () => {
  const f = fakeFetch(json(200, { kind: 'ok', lines: ['api: answered "Ship it"'] }));
  const r = await sendAnswer('api', { toolUseId: 'tu1', choice: 'Ship it' }, f);
  assert.deepEqual(r, { kind: 'ok', lines: ['api: answered "Ship it"'] });
  const { url, init } = f.calls[0];
  assert.equal(url, 'api/rooms/api/answer');
  assert.equal(init.method, 'POST');
  assert.equal(init.credentials, 'same-origin');
  assert.equal(init.headers['x-maitre-request'], '1');
  assert.equal(init.headers['content-type'], 'application/json');
  assert.deepEqual(JSON.parse(init.body), { toolUseId: 'tu1', choice: 'Ship it' });
  await sendAnswer('a b', { blockSince: 5, text: 'hi' }, f);
  assert.equal(f.calls[1].url, 'api/rooms/a%20b/answer');
  const needs = await sendAnswer('api', { toolUseId: 'tu1', choice: 'no' }, fakeFetch(json(200, { kind: 'ok', lines: ['sent'], needsYou: true, open: true })));
  assert.deepEqual(needs, { kind: 'ok', lines: ['sent'], needsYou: true, open: true });
});

test('sendAnswer: notSent keeps its lines and open, a 409 is moved, anything else is notSent with a line', async () => {
  assert.deepEqual(await sendAnswer('api', { toolUseId: 't', choice: 'no' }, fakeFetch(json(200, { kind: 'notSent', lines: ['could not match the prompt on screen; answer in the tab'], needsYou: true, open: true }))),
    { kind: 'notSent', lines: ['could not match the prompt on screen; answer in the tab'], needsYou: true, open: true });
  assert.deepEqual(await sendAnswer('api', { toolUseId: 't', choice: 'no' }, fakeFetch(json(409, { kind: 'error', message: 'the room moved on; look again' }))),
    { kind: 'moved', lines: ['the room moved on; look again'] });
  assert.deepEqual(await sendAnswer('api', { toolUseId: 't', choice: 'no' }, fakeFetch({ ok: false, status: 409, json: async () => { throw new SyntaxError('x'); } })),
    { kind: 'moved', lines: [t('panel.movedOn')] });
  assert.deepEqual(await sendAnswer('api', { toolUseId: 't', choice: 'no' }, fakeFetch(json(404, { kind: 'error', message: 'no room named api' }))),
    { kind: 'notSent', lines: ['no room named api'] });
  assert.deepEqual(await sendAnswer('api', { toolUseId: 't', choice: 'no' }, async () => { throw new TypeError('Failed to fetch'); }, 'pt-BR'),
    { kind: 'notSent', lines: [t('reception.offline', 'pt-BR')], unconfirmed: true }, 'the request may have reached the lounge');
  assert.deepEqual(await sendAnswer('api', { toolUseId: 't', choice: 'no' }, fakeFetch(json(200, { kind: 'ok', lines: [1] }))),
    { kind: 'notSent', lines: [t('reception.badReply', 'en', { status: 200 })] });
  assert.deepEqual(await sendAnswer('api', { toolUseId: 't', choice: 'no' }, fakeFetch(json(200, { kind: 'ok', lines: ['x'], open: 'yes' }))),
    { kind: 'ok', lines: ['x'] }, 'open only when true');
});

test('sendAnswer gives up after its timeout: a fetch that never answers is notSent', async () => {
  const seen = [];
  const hang = (url, init) => new Promise((_, reject) => {
    seen.push(init.signal);
    init.signal.addEventListener('abort', () => reject(init.signal.reason));
  });
  // AbortSignal.timeout does not hold the event loop open; this does, until the abort lands.
  const keep = setTimeout(() => {}, 5000);
  const r = await sendAnswer('api', { toolUseId: 't', choice: 'no' }, hang, 'en', { timeoutMs: 20 });
  clearTimeout(keep);
  assert.deepEqual(r, { kind: 'notSent', lines: [t('reception.offline')], unconfirmed: true });
  assert.ok(seen[0] instanceof AbortSignal);
  const f = fakeFetch(json(200, { kind: 'ok', lines: ['x'] }));
  await sendAnswer('api', { toolUseId: 't', choice: 'no' }, f);
  assert.ok(f.calls[0].init.signal instanceof AbortSignal, 'a timeout by default');
  assert.equal(ANSWER_TIMEOUT_MS, 30000);
});

test('sendAnswer still sends, and still times out, on a browser without AbortSignal.timeout', async () => {
  const own = Object.getOwnPropertyDescriptor(AbortSignal, 'timeout');
  Object.defineProperty(AbortSignal, 'timeout', { value: undefined, configurable: true, writable: true });
  try {
    const f = fakeFetch(json(200, { kind: 'ok', lines: ['x'] }));
    // A short timeout: the fallback's timer would otherwise hold the test process for 30 s.
    assert.deepEqual(await sendAnswer('api', { toolUseId: 't', choice: 'no' }, f, 'en', { timeoutMs: 50 }), { kind: 'ok', lines: ['x'] });
    assert.equal(f.calls.length, 1);
    assert.ok(f.calls[0].init.signal instanceof AbortSignal);
    const hang = (url, init) => new Promise((_, reject) => init.signal.addEventListener('abort', () => reject(new Error('aborted'))));
    assert.deepEqual(await sendAnswer('api', { toolUseId: 't', choice: 'no' }, hang, 'en', { timeoutMs: 20 }),
      { kind: 'notSent', lines: [t('reception.offline')], unconfirmed: true });
  } finally {
    Object.defineProperty(AbortSignal, 'timeout', own);
  }
});

test('fetchConversation reads the room\'s turns with the lounge header, keeping only well-formed ones', async () => {
  const f = fakeFetch(json(200, { turns: [{ who: 'user', text: 'hi' }, { who: 'assistant', text: 'hello' }, { who: 'system', text: 'x' }, { who: 'user', text: 3 }] }));
  assert.deepEqual(await fetchConversation('a b', f), { ok: true, turns: [{ who: 'user', text: 'hi' }, { who: 'assistant', text: 'hello' }] });
  const { url, init } = f.calls[0];
  assert.equal(url, 'api/rooms/a%20b/conversation');
  assert.equal(init.method, 'GET');
  assert.equal(init.credentials, 'same-origin');
  assert.equal(init.headers['x-maitre-request'], '1');
  assert.equal(init.body, undefined);
  assert.ok(init.signal instanceof AbortSignal);
  assert.deepEqual(await fetchConversation('p', fakeFetch(json(404, { kind: 'error', message: 'no room named p' }))), { ok: false, message: 'no room named p' });
  assert.deepEqual(await fetchConversation('p', fakeFetch(json(200, { turns: 'x' }))), { ok: false, message: t('reception.badReply', 'en', { status: 200 }) });
  assert.deepEqual(await fetchConversation('p', async () => { throw new TypeError('Failed to fetch'); }, 'pt-BR'), { ok: false, message: t('reception.offline', 'pt-BR') });
});

test('fetchConversation and fetchSessionConversation keep a tool step; the session one reads its own route', async () => {
  const turns = [{ who: 'user', text: 'hi' }, { who: 'tool', text: 'Read /a' }, { who: 'assistant', text: 'ok' }, { who: 'tool', text: 7 }, { who: 'x', text: 'no' }];
  const want = [{ who: 'user', text: 'hi' }, { who: 'tool', text: 'Read /a' }, { who: 'assistant', text: 'ok' }];
  assert.deepEqual(await fetchConversation('p', fakeFetch(json(200, { turns }))), { ok: true, turns: want });
  const f = fakeFetch(json(200, { turns }));
  assert.deepEqual(await fetchSessionConversation('s-1', f), { ok: true, turns: want });
  const { url, init } = f.calls[0];
  assert.equal(url, 'api/sessions/s-1/conversation');
  assert.equal(init.method, 'GET');
  assert.equal(init.credentials, 'same-origin');
  assert.equal(init.headers['x-maitre-request'], '1');
  assert.equal(init.body, undefined);
  assert.deepEqual(await fetchSessionConversation('s-1', fakeFetch(json(409, { kind: 'error', message: 'not running' }))), { ok: false, message: 'not running' });
  assert.deepEqual(await fetchSessionConversation('s-1', async () => { throw new TypeError('x'); }, 'pt-BR'), { ok: false, message: t('reception.offline', 'pt-BR') });
});

test('sendMessage posts { text } to the room and answers like sendAnswer; a 409 is notSent, never moved', async () => {
  const f = fakeFetch(json(200, { kind: 'ok', lines: ['sent to api'] }));
  assert.deepEqual(await sendMessage('api', 'two\nlines', f), { kind: 'ok', lines: ['sent to api'] });
  assert.equal(f.calls[0].url, 'api/rooms/api/message');
  assert.equal(f.calls[0].init.method, 'POST');
  assert.equal(f.calls[0].init.headers['x-maitre-request'], '1');
  assert.deepEqual(JSON.parse(f.calls[0].init.body), { text: 'two\nlines' });
  assert.ok(f.calls[0].init.signal instanceof AbortSignal);
  assert.deepEqual(await sendMessage('api', 'x', fakeFetch(json(200, { kind: 'ok', lines: ['busy'], needsYou: true, open: true }))), { kind: 'ok', lines: ['busy'], needsYou: true, open: true });
  assert.deepEqual(await sendMessage('api', 'x', fakeFetch(json(200, { kind: 'notSent', lines: ['p: a draft sits in its input box'], needsYou: true, open: true }))),
    { kind: 'notSent', lines: ['p: a draft sits in its input box'], needsYou: true, open: true });
  assert.deepEqual(await sendMessage('api', 'x', fakeFetch(json(409, { kind: 'error', message: 'conflict' }))), { kind: 'notSent', lines: ['conflict'] });
  assert.deepEqual(await sendMessage('api', 'x', fakeFetch(json(400, { kind: 'error', message: 'the text is too long' }))), { kind: 'notSent', lines: ['the text is too long'] });
  assert.deepEqual(await sendMessage('api', 'x', async () => { throw new TypeError('Failed to fetch'); }), { kind: 'notSent', lines: [t('reception.offline')], unconfirmed: true });
  const hang = (url, init) => new Promise((_, reject) => init.signal.addEventListener('abort', () => reject(new Error('aborted'))));
  const keep = setTimeout(() => {}, 5000);
  assert.deepEqual(await sendMessage('api', 'x', hang, 'en', { timeoutMs: 20 }), { kind: 'notSent', lines: [t('reception.offline')], unconfirmed: true });
  clearTimeout(keep);
});

test('a message, and a declared answer typed as one, wait 75 s for the lounge; a hook answer keeps 30 s', async () => {
  assert.equal(MESSAGE_TIMEOUT_MS, 75000);
  assert.deepEqual(answerTimeout({ blockSince: 5, choice: 'Ship it' }), { timeoutMs: MESSAGE_TIMEOUT_MS });
  assert.deepEqual(answerTimeout({ toolUseId: 't', choice: 'no' }), { timeoutMs: ANSWER_TIMEOUT_MS });
  const own = Object.getOwnPropertyDescriptor(AbortSignal, 'timeout');
  const asked = [];
  Object.defineProperty(AbortSignal, 'timeout', { value: ms => { asked.push(ms); return new AbortController().signal; }, configurable: true, writable: true });
  try {
    await sendMessage('api', 'x', fakeFetch(json(200, { kind: 'ok', lines: ['sent'] })));
    await sendAnswer('api', { toolUseId: 't', choice: 'no' }, fakeFetch(json(200, { kind: 'ok', lines: ['sent'] })));
  } finally {
    Object.defineProperty(AbortSignal, 'timeout', own);
  }
  assert.deepEqual(asked, [75000, 30000]);
});

const MOVED = 'this prompt moved on; look again';
const NOT_PICKED = 'sent, but the session has not picked it up yet; check it';

test('sendSessionAnswer posts to api/sessions/<encoded id>/answer; 409 is moved', async () => {
  const f = fakeFetch(json(200, { kind: 'ok', lines: ['answered'] }));
  const r = await sendSessionAnswer('s 1', { prompt: 'p1', choice: 'no', message: 'later' }, f);
  assert.deepEqual(r, { kind: 'ok', lines: ['answered'] });
  const { url, init } = f.calls[0];
  assert.equal(url, 'api/sessions/s%201/answer');
  assert.equal(init.method, 'POST');
  assert.equal(init.headers['x-maitre-request'], '1');
  assert.deepEqual(JSON.parse(init.body), { prompt: 'p1', choice: 'no', message: 'later' });
  assert.ok(init.signal, 'it gives up after a timeout');

  assert.deepEqual(await sendSessionAnswer('s1', { prompt: 'p1', choice: 'no' }, fakeFetch(json(409, { kind: 'error', message: MOVED }))),
    { kind: 'moved', lines: [MOVED] });
  assert.deepEqual(await sendSessionAnswer('s1', { prompt: 'p1', choice: 'no' }, fakeFetch({ ok: false, status: 409, json: async () => { throw new SyntaxError('x'); } })),
    { kind: 'moved', lines: [t('session.moved')] });
  assert.deepEqual(await sendSessionAnswer('s1', { prompt: 'p1', choice: 'no' }, fakeFetch(json(200, { kind: 'ok', lines: [NOT_PICKED], needsYou: true }))),
    { kind: 'ok', lines: [NOT_PICKED], needsYou: true });
  assert.deepEqual(await sendSessionAnswer('s1', { prompt: 'p1', choice: 'no' }, fakeFetch(json(400, { kind: 'error', message: 'invalid prompt id' }))),
    { kind: 'notSent', lines: ['invalid prompt id'] });
  assert.deepEqual(await sendSessionAnswer('s1', { prompt: 'p1', choice: 'no' }, async () => { throw new TypeError('Failed to fetch'); }),
    { kind: 'notSent', lines: [t('reception.offline')], unconfirmed: true });
});

test("sendSessionAnswer shows the server's refusals in the page's language", async () => {
  const pt = (status, message) => sendSessionAnswer('s1', { prompt: 'p1', choice: 'x' }, fakeFetch(json(status, { kind: 'error', message })), 'pt-BR');
  assert.deepEqual(await pt(409, MOVED), { kind: 'moved', lines: [t('session.moved', 'pt-BR')] });
  assert.deepEqual(await pt(400, 'approve it in the session'), { kind: 'notSent', lines: [t('session.approveInSession', 'pt-BR')] });
  assert.deepEqual(await pt(400, 'answer it in the session'), { kind: 'notSent', lines: [t('session.answerInSession', 'pt-BR')] });
  assert.deepEqual(await sendSessionAnswer('s1', { prompt: 'p1', choice: 'x' }, fakeFetch(json(200, { kind: 'ok', lines: [NOT_PICKED], needsYou: true })), 'pt-BR'),
    { kind: 'ok', lines: [t('session.notPicked', 'pt-BR')], needsYou: true });
  assert.deepEqual(await sendSessionAnswer('s1', { prompt: 'p1', choice: 'x' }, fakeFetch(json(200, { kind: 'ok', lines: ['answered'] })), 'pt-BR'),
    { kind: 'ok', lines: [t('session.answered', 'pt-BR')] });
  for (const k of ['moved', 'notPicked', 'approveInSession', 'answerInSession', 'answered']) assert.notEqual(t(`session.${k}`, 'pt-BR'), t(`session.${k}`, 'en'), k);
  assert.equal(t('session.moved'), MOVED);
  assert.equal(t('session.notPicked'), NOT_PICKED);
});

test('openSession and sendSessionMessage post to their routes and map errors', async () => {
  const open = fakeFetch(json(200, { kind: 'ok' }));
  assert.deepEqual(await openSession('s 1', open), { ok: true });
  assert.equal(open.calls[0].url, 'api/sessions/s%201/open');
  assert.equal(open.calls[0].init.method, 'POST');
  assert.equal(open.calls[0].init.headers['x-maitre-request'], '1');
  assert.deepEqual(await openSession('s1', fakeFetch(json(409, { kind: 'error', message: 'not running' }))), { ok: false, message: 'not running' });
  assert.deepEqual(await openSession('s1', async () => { throw new TypeError('Failed to fetch'); }, 'pt-BR'), { ok: false, message: t('reception.offline', 'pt-BR') });
  assert.deepEqual(await openSession('s1', fakeFetch({ ok: false, status: 500, json: async () => { throw new SyntaxError('x'); } })), { ok: false, message: t('reception.badReply', 'en', { status: 500 }) });
  assert.deepEqual(await openSession('s1', fakeFetch(json(200, { kind: 'nope' }))), { ok: false, message: t('reception.badReply', 'en', { status: 200 }) });

  const msg = fakeFetch(json(200, { kind: 'ok', lines: ['typed into the terminal as you; the session received it'] }));
  assert.deepEqual(await sendSessionMessage('s 1', 'hi', msg), { kind: 'ok', lines: ['typed into the terminal as you; the session received it'] });
  assert.equal(msg.calls[0].url, 'api/sessions/s%201/message');
  assert.deepEqual(JSON.parse(msg.calls[0].init.body), { text: 'hi' });
  assert.deepEqual(await sendSessionMessage('s1', 'hi', fakeFetch(json(409, { kind: 'error', message: 'not running' }))), { kind: 'notSent', lines: ['not running'] });
  assert.deepEqual(await sendSessionMessage('s1', 'hi', async () => { throw new TypeError('x'); }), { kind: 'notSent', lines: [t('reception.offline')], unconfirmed: true });
  assert.equal(MESSAGE_TIMEOUT_MS, 75_000);
});

test("the page's copies of the server's answer texts are the server's own", () => {
  const src = readFileSync(new URL('../../src/session-decisions.ts', import.meta.url), 'utf8');
  for (const text of [MOVED, NOT_PICKED, 'approve it in the session', 'answer it in the session', 'answered']) {
    assert.ok(src.includes(`'${text}'`), text);
  }
  assert.ok(src.includes(`export const MOVED = '${MOVED}'`) && src.includes(`export const NOT_PICKED = '${NOT_PICKED}'`));
});

test("the page's copies of the follow-up and open texts are the server's own", () => {
  const read = name => readFileSync(new URL(`../../src/${name}`, import.meta.url), 'utf8');
  const src = ['session-decisions.ts', 'session-actions.ts', 'session-routes.ts', 'lounge-reception.ts'].map(read).join('\n');
  for (const text of SERVER_TEXT.keys()) {
    const literal = text.replace('2000', '${MAX_MESSAGE}');
    assert.ok(src.includes(`'${text}'`) || src.includes(`"${text}"`) || src.includes(`\`${literal}\``), text);
  }
  assert.ok(src.includes('const MAX_MESSAGE = 2_000;'));
  // English is the server's text word for word; pt-BR has its own.
  const keys = [...SERVER_TEXT.entries()].map(([text, key]) => [key, text]);
  for (const [key, text] of keys) {
    assert.equal(t(key, 'en'), text, key);
    assert.notEqual(t(key, 'pt-BR'), key, `${key} has a pt-BR entry`);
    assert.notEqual(t(key, 'pt-BR'), text, `${key} is translated`);
  }
  // Every string the follow-up can answer with is in the map, so none reaches a pt-BR page in English.
  const actions = read('session-actions.ts');
  const answers = [...actions.matchAll(/^export const (TYPED|TYPED_UNCONFIRMED|NOT_TYPED|NOT_SUBMITTED[A-Z_]*|MAYBE_TYPED|NO_TRANSCRIPT|REFUSE_[A-Z_]+|TWO_AT_ONCE) = (?:'([^']+)'|"([^"]+)");$/gm)].map(m => m[2] ?? m[3]);
  assert.ok(answers.length >= 14, `found ${answers.length}`);
  for (const text of answers) assert.ok(SERVER_TEXT.has(text), `${text} is in SERVER_TEXT`);
});

test('a session follow-up and open say the server\'s lines in the page\'s language, and leave other text alone', async () => {
  const ok = lines => fakeFetch(json(200, { kind: 'ok', lines }));
  const typed = 'typed into the terminal as you; the session received it';
  assert.deepEqual((await sendSessionMessage('s', 'hi', ok([typed]), 'pt-BR')).lines, [t('session.typed', 'pt-BR')]);
  assert.deepEqual((await sendSessionMessage('s', 'hi', ok([typed]), 'en')).lines, [typed]);
  const unconfirmed = 'typed into the terminal, but the session has not shown it yet; check the session';
  assert.deepEqual((await sendSessionMessage('s', 'hi', ok([unconfirmed]), 'pt-BR')).lines, [t('session.typedUnconfirmed', 'pt-BR')]);
  const notSent = lines => fakeFetch(json(200, { kind: 'notSent', lines }));
  assert.deepEqual((await sendSessionMessage('s', 'hi', notSent(['the text is in the terminal but Enter failed; check the session']), 'pt-BR')).lines, [t('session.notSubmitted', 'pt-BR')]);
  assert.deepEqual((await sendSessionMessage('s', 'hi', notSent(['something new']), 'pt-BR')).lines, ['something new'], 'an unknown line is shown as sent');
  for (const [text, key] of SERVER_TEXT) {
    const m = await sendSessionMessage('s', 'hi', fakeFetch(json(409, { kind: 'error', message: text })), 'pt-BR');
    assert.deepEqual(m, { kind: 'notSent', lines: [t(key, 'pt-BR')] }, text);
    assert.deepEqual(await openSession('s', fakeFetch(json(409, { kind: 'error', message: text })), 'pt-BR'), { ok: false, message: t(key, 'pt-BR') }, text);
  }
  assert.deepEqual(await openSession('s', fakeFetch(json(409, { kind: 'error', message: 'room x is not running' })), 'pt-BR'), { ok: false, message: 'room x is not running' });
});

test('the quick prompt names its input in the window language', () => {
  for (const [lang, label] of [['en', 'maître · reception'], ['pt-BR', 'maître · recepção']]) {
    const attrs = {};
    const input = { setAttribute: (k, v) => { attrs[k] = v; }, addEventListener() {}, focus() {} };
    bootPrompt({
      defaultView: { location: { search: `?lang=${lang}` }, screen: {}, resizeTo() {}, moveTo() {} },
      documentElement: {},
      getElementById: id => (id === 'ask' ? input : {}),
      addEventListener() {},
    });
    assert.equal(attrs['aria-label'], label, lang);
  }
});
