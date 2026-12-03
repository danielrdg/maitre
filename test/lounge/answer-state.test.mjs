import { test } from 'node:test';
import assert from 'node:assert/strict';
import { answerStates, UNCONFIRMED_MS, MOVED_RETRY_MS } from '../../lounge/js/answer-state.js';

// A clock the test drives: timers run only when tick() passes their time.
function fakeClock() {
  let now = 0;
  const timers = [];
  return {
    setTimer: (fn, ms) => { timers.push({ at: now + ms, fn }); },
    tick(ms) {
      now += ms;
      for (const t of timers.filter(t => t.at <= now)) { timers.splice(timers.indexOf(t), 1); t.fn(); }
    },
  };
}

// send() resolves when the test says so.
function setup(opts = {}) {
  const clock = fakeClock();
  const pending = [];
  const changes = [];
  const results = [];
  const s = answerStates({
    send: (agent, body) => new Promise(resolve => pending.push({ agent, body, resolve })),
    onChange: a => changes.push(a),
    onResult: (a, r) => results.push(r),
    setTimer: clock.setTimer,
    ...opts,
  });
  return { s, clock, pending, changes, results };
}
const flush = () => new Promise(r => setTimeout(r, 0));

test('the fallbacks wait 15 s for an unconfirmed answer and a few seconds for a 409', () => {
  assert.equal(UNCONFIRMED_MS, 15000);
  assert.ok(MOVED_RETRY_MS >= 2000 && MOVED_RETRY_MS <= 5000);
});

test('a second answer for the same block while one is busy or went through sends nothing', async () => {
  const { s, pending } = setup();
  const a = {};
  const first = s.answer(a, 'k1', { toolUseId: 'k1', choice: 'yes-once' });
  assert.equal(s.get(a).phase, 'busy');
  assert.equal(await s.answer(a, 'k1', { toolUseId: 'k1', choice: 'no' }), false);
  assert.equal(pending.length, 1);
  pending[0].resolve({ kind: 'ok', lines: ['sent'] });
  assert.equal(await first, true);
  assert.equal(s.get(a).phase, 'ok');
  assert.equal(await s.answer(a, 'k1', { toolUseId: 'k1', choice: 'no' }), false);
  assert.equal(pending.length, 1, 'never twice');
});

test('a reply lost on the way (timeout, network) is notSent and unconfirmed: the panel says to check the room', async () => {
  const { s, pending } = setup();
  const a = {};
  const p = s.answer(a, 'k1', { choice: 'no' });
  pending[0].resolve({ kind: 'notSent', lines: ['offline'], unconfirmed: true });
  await p;
  assert.deepEqual(s.get(a), { key: 'k1', phase: 'notSent', lines: ['offline'], unconfirmed: true });
});

test('a notSent answer can be tried again', async () => {
  const { s, pending } = setup();
  const a = {};
  const p = s.answer(a, 'k1', { choice: 'no' });
  pending[0].resolve({ kind: 'notSent', lines: ['could not match'], needsYou: true, open: true });
  await p;
  assert.deepEqual(s.get(a), { key: 'k1', phase: 'notSent', lines: ['could not match'], needsYou: true, open: true });
  void s.answer(a, 'k1', { choice: 'no' });
  assert.equal(pending.length, 2);
});

test("a 409 flips to notSent on the room's next state, and the moved note stays over a new block", async () => {
  const { s, pending, clock } = setup();
  const a = {};
  const p = s.answer(a, 'k1', { choice: 'no' });
  pending[0].resolve({ kind: 'moved', lines: ['the room moved on; look again'] });
  await p;
  assert.equal(s.get(a).phase, 'moved');
  s.roomMoved([{}]);
  assert.equal(s.get(a).phase, 'moved', 'another room changes nothing');
  s.roomMoved([a]);
  assert.deepEqual(s.get(a), { key: 'k1', phase: 'notSent', lines: ['the room moved on; look again'] });
  s.shown(a, 'k2');
  assert.equal(s.get(a), null, 'a new block drops the old answer');
  assert.deepEqual(s.note(a), { lines: ['the room moved on; look again'], failed: true }, 'the moved note stays over the new block');
  clock.tick(MOVED_RETRY_MS);
  assert.equal(s.get(a), null);
});

test('a 409 flips to notSent at once when a newer state for the room arrived during the request', async () => {
  const { s, pending } = setup();
  const a = {};
  const p = s.answer(a, 'k1', { choice: 'no' });
  s.roomMoved([a]);
  pending[0].resolve({ kind: 'moved', lines: ['moved'] });
  await p;
  assert.equal(s.get(a).phase, 'notSent');
});

test('a 409 with no newer state flips to notSent after a few seconds', async () => {
  const { s, pending, clock, changes } = setup();
  const a = {};
  const p = s.answer(a, 'k1', { choice: 'no' });
  pending[0].resolve({ kind: 'moved', lines: ['moved'] });
  await p;
  const before = changes.length;
  clock.tick(MOVED_RETRY_MS - 1);
  assert.equal(s.get(a).phase, 'moved');
  clock.tick(1);
  assert.deepEqual(s.get(a), { key: 'k1', phase: 'notSent', lines: ['moved'] });
  assert.equal(changes.length, before + 1, 'the open panel re-renders');
});

test('an unconfirmed ok flips to notSent after 15 s, keeping its lines and needsYou', async () => {
  const { s, pending, clock } = setup();
  const a = {};
  const p = s.answer(a, 'k1', { choice: 'yes-once' });
  pending[0].resolve({ kind: 'ok', lines: ['may not have been delivered; check the room'], needsYou: true, open: true });
  await p;
  assert.equal(s.get(a).phase, 'ok');
  clock.tick(UNCONFIRMED_MS - 1);
  assert.equal(s.get(a).phase, 'ok');
  clock.tick(1);
  assert.deepEqual(s.get(a), { key: 'k1', phase: 'notSent', lines: ['may not have been delivered; check the room'], needsYou: true, open: true, unconfirmed: true });
});

test('a confirmed ok stays disabled, and a fallback does nothing once the state was replaced', async () => {
  const { s, pending, clock } = setup();
  const a = {}, b = {};
  const p = s.answer(a, 'k1', { choice: 'yes-once' });
  pending[0].resolve({ kind: 'ok', lines: ['sent'] });
  await p;
  clock.tick(UNCONFIRMED_MS * 2);
  assert.equal(s.get(a).phase, 'ok', 'a confirmed answer never re-enables');

  const q = s.answer(b, 'k1', { choice: 'yes-once' });
  pending[1].resolve({ kind: 'ok', lines: ['maybe'], needsYou: true });
  await q;
  s.shown(b, 'k2');
  clock.tick(UNCONFIRMED_MS);
  assert.equal(s.get(b), null, 'the timer does not bring back a dropped answer');
});

test('a reply that lands after the block changed is dropped', async () => {
  const { s, pending, results } = setup();
  const a = {};
  const p = s.answer(a, 'k1', { choice: 'no' });
  s.shown(a, 'k2');
  assert.equal(s.get(a).phase, 'busy', 'a busy answer is kept until its reply');
  void s.answer(a, 'k2', { choice: 'no' });
  pending[0].resolve({ kind: 'ok', lines: ['old'] });
  assert.equal(await p, false);
  assert.equal(s.get(a).key, 'k2');
  assert.equal(s.get(a).phase, 'busy');
  assert.deepEqual(results, []);
  await flush();
});

test("the last ok's lines are a note until a new block or the panel closes", async () => {
  const { s, pending, results } = setup();
  const a = {};
  const p = s.answer(a, 'k1', { choice: 'dev' });
  pending[0].resolve({ kind: 'ok', lines: ['answered "dev"'] });
  await p;
  assert.deepEqual(results, [{ kind: 'ok', lines: ['answered "dev"'] }]);
  s.shown(a, undefined);
  assert.equal(s.get(a), null, 'the block is gone');
  assert.deepEqual(s.note(a), { lines: ['answered "dev"'], failed: false });
  assert.equal(s.note({}), null);
  s.shown(a, 'k2');
  assert.equal(s.note(a), null, 'a new block clears it');

  const q = s.answer(a, 'k2', { choice: 'x' });
  pending[1].resolve({ kind: 'ok', lines: ['again'] });
  await q;
  s.closed();
  assert.equal(s.note(a), null, 'closing the panel clears it');
});

test('sticky: a 409 or an unpicked answer keeps the prompt locked until another prompt shows', async () => {
  const sticky = a => a.session === true;
  const { s, clock, pending } = setup({ sticky });
  const a = { session: true };
  const p = s.answer(a, 'prompt:p1', { prompt: 'p1', choice: 'no' });
  pending[0].resolve({ kind: 'moved', lines: ['this prompt moved on; look again'] });
  await p;
  clock.tick(MOVED_RETRY_MS * 10);
  s.roomMoved([a]);
  assert.equal(s.get(a).phase, 'moved', 'neither the retry timer nor a new state of the session reopens it');
  assert.equal(await s.answer(a, 'prompt:p1', { prompt: 'p1', choice: 'yes-once' }), false);
  assert.equal(pending.length, 1);
  s.shown(a, 'prompt:p2');
  assert.equal(s.get(a), null, 'a new prompt starts clean');

  const b = { session: true };
  const q = s.answer(b, 'prompt:p3', { prompt: 'p3', choice: 'no' });
  pending[1].resolve({ kind: 'ok', lines: ['sent, but the session has not picked it up yet; check it'], needsYou: true });
  await q;
  clock.tick(UNCONFIRMED_MS * 10);
  assert.equal(s.get(b).phase, 'ok', 'never re-enabled after an unpicked answer');
  assert.equal(s.get(b).needsYou, true);
});

test('without sticky (a room) the 409 and the unconfirmed fallbacks still reopen', async () => {
  const { s, clock, pending } = setup({ sticky: a => a.session === true });
  const room = {};
  const p = s.answer(room, 'k', { choice: 'no' });
  pending[0].resolve({ kind: 'moved', lines: ['x'] });
  await p;
  clock.tick(MOVED_RETRY_MS);
  assert.equal(s.get(room).phase, 'notSent');
});
