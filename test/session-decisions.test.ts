import { mock, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import type { Block } from '../src/room-state.js';
import { DecisionBoard, HOLD_MS, MAX_OPEN, STALE_MS, BOX_LINES, answerOptions, roomKey, type AnswerOptions } from '../src/session-decisions.js';
import { isSessionId } from '../src/text.js';

const ROOT = fileURLToPath(new URL('../../', import.meta.url));
const S = '0a1b2c3d-0000-4000-8000-000000000001';
const NEVER = new Promise<void>(() => {});

function rig(opts: { holdMs?: number; staleMs?: number } = {}) {
  const clock = { t: 1_000 };
  const board = new DecisionBoard({ now: () => clock.t, ...opts });
  const delivered: [string, string, unknown][] = [];
  board.onDelivered((s, p, d) => delivered.push([s, p, d]));
  return { clock, board, delivered };
}

const settled = (p: Promise<unknown>): Promise<'pending' | 'done'> => Promise.race([p.then(() => 'done' as const), new Promise<'pending'>((ok) => setImmediate(() => ok('pending')))]);

test('a decision resolves the waiting poll; pickedUp turns true once delivered', async () => {
  const { board, delivered } = rig();
  board.open(S, 'p1');
  const poll = board.poll(S, 'p1', NEVER);
  assert.equal(await settled(poll), 'pending');
  assert.equal(board.decide(S, 'p1', { behavior: 'allow' }), 'ok');
  assert.deepEqual(await poll, { kind: 'decision', decision: { behavior: 'allow' } });
  const picked = board.pickedUp(S, 'p1', 3_000);
  assert.equal(await settled(picked), 'pending', 'not picked up until the response was written');
  assert.equal(delivered.length, 0);
  board.delivered(S, 'p1');
  assert.equal(await picked, true);
  assert.deepEqual(delivered, [[S, 'p1', { behavior: 'allow' }]]);
});

test('a decision nobody polled for is kept for the next poll, and the response that never finished does not consume it', async () => {
  const { board, delivered } = rig();
  board.open(S, 'p1');
  assert.equal(board.decide(S, 'p1', { behavior: 'deny', message: 'no' }), 'ok');
  assert.equal(board.isOpen(S, 'p1'), false, 'decided is not open');
  const first = await board.poll(S, 'p1', NEVER);
  assert.deepEqual(first, { kind: 'decision', decision: { behavior: 'deny', message: 'no' } });
  assert.equal(delivered.length, 0, 'the first response never finished');
  assert.deepEqual(await board.poll(S, 'p1', NEVER), first, 'the next poll gets it again');
  board.delivered(S, 'p1');
  assert.equal(delivered.length, 1);
  assert.deepEqual(await board.poll(S, 'p1', NEVER), { kind: 'gone' }, 'delivered once, then gone');
  board.delivered(S, 'p1');
  assert.equal(delivered.length, 1, 'a second delivered call says nothing');
});

test('pickedUp is false when the delivery does not come in time, and for a prompt the board never held', async () => {
  const { board } = rig();
  board.open(S, 'p1');
  board.decide(S, 'p1', { behavior: 'allow' });
  mock.timers.enable({ apis: ['setTimeout'] });
  try {
    const picked = board.pickedUp(S, 'p1', 3_000);
    mock.timers.tick(2_999);
    assert.equal(await settled(picked), 'pending');
    mock.timers.tick(1);
    assert.equal(await picked, false);
  } finally {
    mock.timers.reset();
  }
  assert.equal(await board.pickedUp(S, 'nope', 3_000), false, 'an unknown prompt is not picked up');
});

test('a second decision on the same prompt is moved', () => {
  const { board } = rig();
  board.open(S, 'p1');
  assert.equal(board.decide(S, 'p1', { behavior: 'allow' }), 'ok');
  assert.equal(board.decide(S, 'p1', { behavior: 'deny', message: 'x' }), 'moved');
  assert.equal(board.decide(S, 'unknown', { behavior: 'allow' }), 'moved');
  board.delivered(S, 'p1');
  assert.equal(board.decide(S, 'p1', { behavior: 'allow' }), 'moved', 'and after delivery');
});

test('close answers the poll and every later poll with gone', async () => {
  const { board } = rig();
  board.open(S, 'p1');
  const poll = board.poll(S, 'p1', NEVER);
  board.close(S, 'p1');
  assert.deepEqual(await poll, { kind: 'gone' });
  assert.deepEqual(await board.poll(S, 'p1', NEVER), { kind: 'gone' });
  assert.equal(board.isOpen(S, 'p1'), false);
  assert.equal(board.decide(S, 'p1', { behavior: 'allow' }), 'moved');
  assert.equal(await board.pickedUp(S, 'p1', 10), false);
});

test('close and closeSession on ids the board never held are no-ops', () => {
  const { board } = rig();
  board.close(S, 'never');
  board.closeSession(S);
  assert.equal(board.isOpen(S, 'never'), false);
});

test('closeSession closes every prompt of that session only', async () => {
  const { board } = rig();
  board.open(S, 'p1');
  board.open(S, 'p2');
  board.open('other', 'p3');
  const poll = board.poll(S, 'p2', NEVER);
  board.closeSession(S);
  assert.deepEqual(await poll, { kind: 'gone' });
  assert.equal(board.isOpen(S, 'p1'), false);
  assert.equal(board.isOpen('other', 'p3'), true);
});

test('close drops a decision not yet delivered: a late poll gets gone and nothing is delivered', async () => {
  const { board, delivered } = rig();
  board.open(S, 'p1');
  board.decide(S, 'p1', { behavior: 'allow' });
  const picked = board.pickedUp(S, 'p1', 3_000);
  board.close(S, 'p1');
  assert.equal(await picked, false);
  assert.deepEqual(await board.poll(S, 'p1', NEVER), { kind: 'gone' });
  board.delivered(S, 'p1');
  assert.equal(delivered.length, 0);
  board.open(S, 'p2');
  board.decide(S, 'p2', { behavior: 'allow' });
  board.closeSession(S);
  assert.deepEqual(await board.poll(S, 'p2', NEVER), { kind: 'gone' });
});

test('a prompt with no poll for 35 s is no longer open, and a poll opens it again', async () => {
  const { clock, board } = rig();
  board.open(S, 'p1');
  const poll1 = board.poll(S, 'p1', NEVER);
  void poll1;
  clock.t += STALE_MS - 1;
  assert.equal(board.isOpen(S, 'p1'), true);
  clock.t += 1;
  assert.equal(board.isOpen(S, 'p1'), false);
  void board.poll(S, 'p1', NEVER);
  assert.equal(board.isOpen(S, 'p1'), true);
  board.close(S, 'p1');
});

test('a prompt opened but never polled is open for 35 s (opened counts as seen)', () => {
  const { clock, board } = rig();
  board.open(S, 'p1');
  clock.t += STALE_MS - 1;
  assert.equal(board.isOpen(S, 'p1'), true);
  clock.t += 1;
  assert.equal(board.isOpen(S, 'p1'), false);
  assert.equal(STALE_MS, 35_000);
});

test('a poll ends with wait after 25 s, and not before', async () => {
  const { board } = rig();
  board.open(S, 'p1');
  mock.timers.enable({ apis: ['setTimeout'] });
  try {
    const poll = board.poll(S, 'p1', NEVER);
    mock.timers.tick(HOLD_MS - 1);
    assert.equal(await settled(poll), 'pending');
    mock.timers.tick(1);
    assert.deepEqual(await poll, { kind: 'wait' });
  } finally {
    mock.timers.reset();
  }
  assert.equal(HOLD_MS, 25_000);
});

test('a poll whose connection closed ends with wait, and the decision goes to the next poll', async () => {
  const { board } = rig();
  board.open(S, 'p1');
  let close!: () => void;
  const closed = new Promise<void>((ok) => (close = ok));
  const poll = board.poll(S, 'p1', closed);
  close();
  assert.deepEqual(await poll, { kind: 'wait' });
  board.decide(S, 'p1', { behavior: 'allow' });
  assert.deepEqual(await board.poll(S, 'p1', NEVER), { kind: 'decision', decision: { behavior: 'allow' } });
});

test('a newer poll for the same prompt replaces the older one', async () => {
  const { board } = rig();
  board.open(S, 'p1');
  const older = board.poll(S, 'p1', NEVER);
  const newer = board.poll(S, 'p1', NEVER);
  assert.deepEqual(await older, { kind: 'wait' });
  board.decide(S, 'p1', { behavior: 'allow' });
  assert.deepEqual(await newer, { kind: 'decision', decision: { behavior: 'allow' } });
});

test('MAX_OPEN closes the oldest', async () => {
  const { board } = rig();
  board.open(S, 'first');
  const poll = board.poll(S, 'first', NEVER);
  for (let i = 0; i < MAX_OPEN; i++) board.open('x', `p${i}`);
  assert.deepEqual(await poll, { kind: 'gone' });
  assert.equal(board.isOpen(S, 'first'), false);
  assert.equal(board.isOpen('x', 'p0'), true);
  assert.equal(board.isOpen('x', `p${MAX_OPEN - 1}`), true);
});

test('a delivered prompt no longer counts toward MAX_OPEN', () => {
  const { board } = rig();
  board.open(S, 'first');
  board.decide(S, 'first', { behavior: 'allow' });
  board.delivered(S, 'first');
  board.open(S, 'live');
  for (let i = 0; i < MAX_OPEN - 1; i++) board.open('x', `p${i}`);
  assert.equal(board.isOpen(S, 'live'), true);
});

test('a decision nobody collects within 35 s is dropped at the next open', async () => {
  const { clock, board } = rig();
  board.open(S, 'p1');
  board.decide(S, 'p1', { behavior: 'allow' });
  clock.t += STALE_MS;
  board.open(S, 'p2');
  assert.deepEqual(await board.poll(S, 'p1', NEVER), { kind: 'gone' });
});

test('onDelivered listeners all hear every delivery', () => {
  const { board, delivered } = rig();
  const second: string[] = [];
  board.onDelivered((_s, p) => second.push(p));
  board.open(S, 'p1');
  board.decide(S, 'p1', { behavior: 'answer', label: 'Green' });
  board.delivered(S, 'p1');
  assert.deepEqual(delivered, [[S, 'p1', { behavior: 'answer', label: 'Green' }]]);
  assert.deepEqual(second, ['p1']);
});

const CASES = JSON.parse(readFileSync(`${ROOT}test/fixtures/answer-options-cases.json`, 'utf8')) as { name: string; block: Block; options: AnswerOptions }[];

test('answerOptions matches every shared case', () => {
  assert.ok(CASES.length >= 10);
  for (const c of CASES) assert.deepEqual(answerOptions(c.block), c.options, c.name);
});

test("the panel's input-box height matches BOX_LINES", () => {
  const src = readFileSync(`${ROOT}lounge/js/panel.js`, 'utf8');
  const m = /const BOX_LINES = (\d+);/.exec(src);
  assert.ok(m, 'panel.js declares BOX_LINES');
  assert.equal(Number(m[1]), BOX_LINES);
  assert.match(readFileSync(`${ROOT}lounge/style.css`, 'utf8'), new RegExp(`\\.stuck \\.input \\{[^}]*max-height: max\\(${BOX_LINES}lh`));
});

test('the hook holds a poll as long as the lounge does', () => {
  const src = readFileSync(`${ROOT}plugin/hooks/lounge.mjs`, 'utf8');
  const hold = /const HOLD_MS = ([\d_]+);/.exec(src);
  assert.ok(hold, 'the hook declares HOLD_MS');
  assert.equal(Number(hold[1]!.replace(/_/g, '')), HOLD_MS);
  const pollMs = /const POLL_MS = HOLD_MS \+ ([\d_]+);/.exec(src);
  assert.ok(pollMs, 'the hook declares POLL_MS as HOLD_MS plus a margin');
  assert.ok(Number(pollMs[1]!.replace(/_/g, '')) > 0, 'the hook waits longer than the lounge holds');
});

test("a room's key lives next to session keys and no session id can spell it", () => {
  const { board } = rig();
  const key = roomKey('api');
  assert.equal(isSessionId(key), false);
  board.open(key, 'p1');
  board.open('api', 'p1');
  board.closeSession('api');
  assert.equal(board.isOpen(key, 'p1'), true);
  assert.equal(board.decide(key, 'p1', { behavior: 'allow' }), 'ok');
});
