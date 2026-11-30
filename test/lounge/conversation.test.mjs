import { test } from 'node:test';
import assert from 'node:assert/strict';
import { conversationFeed, CONVERSATION_EVERY_MS } from '../../lounge/js/conversation.js';

function fakeClock() {
  let now = 0;
  const timers = new Map();
  let id = 0;
  return {
    now: () => now,
    setTimer: (fn, ms) => { timers.set(++id, { at: now + ms, fn }); return id; },
    clearTimer: i => { timers.delete(i); },
    pending: () => timers.size,
    tick(ms) {
      now += ms;
      for (const [i, t] of [...timers]) if (t.at <= now) { timers.delete(i); t.fn(); }
    },
  };
}

function setup() {
  const clock = fakeClock();
  const loads = [];
  const changes = [];
  const feed = conversationFeed({
    load: a => new Promise(resolve => loads.push({ a, resolve })),
    onChange: a => changes.push(a),
    now: clock.now, setTimer: clock.setTimer, clearTimer: clock.clearTimer,
  });
  return { feed, clock, loads, changes };
}
const flush = () => new Promise(r => setTimeout(r, 0));

test('refreshes at most every 2 s, with one trailing load so the newest turn always shows', async () => {
  assert.equal(CONVERSATION_EVERY_MS, 2000);
  const { feed, clock, loads, changes } = setup();
  const a = {};
  feed.want(a);
  assert.equal(loads.length, 1, 'loads at once when shown');
  assert.deepEqual(feed.get(a), { turns: null, error: null });
  loads[0].resolve({ ok: true, turns: [{ who: 'user', text: 'hi' }] });
  await flush();
  assert.deepEqual(feed.get(a), { turns: [{ who: 'user', text: 'hi' }], error: null });
  assert.deepEqual(changes, [a]);
  clock.tick(500);
  feed.want(a);
  feed.want(a);
  feed.want(a);
  assert.equal(loads.length, 1, 'inside the 2 s');
  clock.tick(1499);
  assert.equal(loads.length, 1);
  clock.tick(1);
  assert.equal(loads.length, 2, 'one trailing load');
  loads[1].resolve({ ok: false, message: 'offline' });
  await flush();
  assert.deepEqual(feed.get(a), { turns: [{ who: 'user', text: 'hi' }], error: 'offline' }, 'the last turns stay with the error');
  clock.tick(10_000);
  assert.equal(loads.length, 2, 'nothing without a change');
});

test('a change while a load is in flight loads once more after it, never two at a time', async () => {
  const { feed, clock, loads } = setup();
  const a = {};
  feed.want(a);
  clock.tick(3000);
  feed.want(a);
  assert.equal(loads.length, 1, 'one in flight');
  loads[0].resolve({ ok: true, turns: [] });
  await flush();
  assert.equal(loads.length, 2);
});

test('a load for a room no longer shown is dropped; stop forgets the room and its timer', async () => {
  const { feed, clock, loads, changes } = setup();
  const a = {}, b = {};
  feed.want(a);
  feed.want(b);
  assert.equal(feed.get(a), null);
  assert.deepEqual(feed.get(b), { turns: null, error: null });
  loads[0].resolve({ ok: true, turns: [{ who: 'user', text: 'for a' }] });
  await flush();
  assert.deepEqual(feed.get(b), { turns: null, error: null }, 'a\'s turns never shown for b');
  assert.deepEqual(changes, []);
  assert.equal(loads.length, 2, 'b loads once a\'s load is done');
  assert.equal(loads[1].a, b);
  feed.want(b);
  feed.stop();
  assert.equal(clock.pending(), 0);
  loads[1].resolve({ ok: true, turns: [] });
  await flush();
  assert.equal(feed.get(b), null);
  assert.deepEqual(changes, []);
  clock.tick(5000);
  assert.equal(loads.length, 2);
});

test('switching the tab away and back to the same room keeps the 2 s pace', async () => {
  const { feed, clock, loads } = setup();
  const a = {};
  feed.want(a);
  loads[0].resolve({ ok: true, turns: [{ who: 'user', text: 'hi' }] });
  await flush();
  clock.tick(300);
  feed.stop();
  feed.want(a);
  assert.equal(loads.length, 1, 'no load on every toggle');
  assert.deepEqual(feed.get(a), { turns: [{ who: 'user', text: 'hi' }], error: null }, 'the turns it had, meanwhile');
  clock.tick(1700);
  assert.equal(loads.length, 2);
});
