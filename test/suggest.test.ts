import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { Outcome, PrValue } from '../src/outcome-read.js';
import { ROUTING_FILE, effectiveTable, type ModelTable } from '../src/routing-table.js';
import { readJson } from '../src/config.js';
import { suggest, type Verdict } from '../src/suggest.js';
import { TASK_TYPES, type TaskType } from '../src/task-types.js';

const DAY = 86_400_000;
const HOUR = 3_600_000;
const NOW = Date.UTC(2026, 11, 1, 12);
const SHIPPED = readJson(ROUTING_FILE) as ModelTable;

let seq = 0;
const out = (extra: Partial<Outcome> = {}): Outcome => ({
  v: 2,
  room: `r${seq++}`,
  createdAt: NOW - 3 * DAY,
  project: 'p',
  kind: 'code',
  taskType: 'change',
  typeGuessed: false,
  model: 'sonnet',
  tableModel: 'sonnet',
  via: 'route',
  closedAt: NOW - DAY,
  closedFinalAt: NOW - DAY,
  closedHow: 'idle',
  pr: null,
  blocks: 0,
  ...extra,
});

const closedAt = (at: number): Partial<Outcome> => ({ closedAt: at, closedFinalAt: at });
const many = (n: number, extra: Partial<Outcome> = {}): Outcome[] => Array.from({ length: n }, () => out(extra));
const settled = (merged: number, closed: number, extra: Partial<Outcome> = {}): Outcome[] => [
  ...many(merged, { pr: 'MERGED', ...extra }),
  ...many(closed, { pr: 'CLOSED', ...extra }),
];
// prs[0] is the newest by close time; every line closes an hour apart.
const byClose = (prs: PrValue[], extra: Partial<Outcome> = {}): Outcome[] =>
  prs.map((pr, i) => out({ pr, ...closedAt(NOW - DAY - i * HOUR), ...extra }));
const prsWith = (n: number, closedAtIndex: number[]): PrValue[] =>
  Array.from({ length: n }, (_, i) => (closedAtIndex.includes(i) ? 'CLOSED' : 'MERGED'));

// The close time of the 10th newest line.
const at9 = (lines: Outcome[]): number => lines[9].closedFinalAt!;

const verdict = (os: Outcome[], type: TaskType, models: Record<string, string> = {}): Verdict => {
  const v = suggest(os, effectiveTable(SHIPPED, { routing: { models } }), { now: NOW }).find((x) => x.taskType === type);
  assert.ok(v, `no verdict for ${type}`);
  return v;
};
const why = (v: Verdict): string | undefined => v.reason?.why;

test('1. Up at the boundary', () => {
  const up = verdict(settled(4, 4), 'change');
  assert.equal(up.model, 'sonnet');
  assert.deepEqual(up.suggestion, { rule: 'up', to: 'opus' });
  assert.equal(up.reason, undefined);
  assert.equal(up.counts.settled, 8);
  assert.equal(up.counts.mergeRate, 0.5);

  const few = verdict(settled(3, 4), 'change');
  assert.equal(few.suggestion, undefined);
  assert.equal(why(few), 'too-few');
});

test('2. Up threshold edge', () => {
  const at60 = verdict(settled(6, 4), 'change');
  assert.equal(at60.suggestion, undefined);
  assert.equal(why(at60), 'between');

  const at50 = verdict(settled(5, 5), 'change');
  assert.deepEqual(at50.suggestion, { rule: 'up', to: 'opus' });

  const at59 = verdict(settled(13, 9), 'change');
  assert.ok(at59.counts.mergeRate! > 0.59 && at59.counts.mergeRate! < 0.6);
  assert.deepEqual(at59.suggestion, { rule: 'up', to: 'opus' });
});

test('3. top: Up on opus has nowhere to go', () => {
  const v = verdict(settled(2, 6, { taskType: 'build', model: 'opus', tableModel: 'opus' }), 'build');
  assert.equal(v.model, 'opus');
  assert.equal(v.suggestion, undefined);
  assert.equal(why(v), 'top');
});

test('4. Try down at the boundary', () => {
  const opus = { taskType: 'build', model: 'opus', tableModel: 'opus' } as const;
  const down = verdict(settled(15, 0, opus), 'build');
  assert.deepEqual(down.suggestion, { rule: 'down', to: 'sonnet' });
  assert.equal(down.reason, undefined);
  assert.equal(down.counts.noPrShare, 0);

  const short = verdict(settled(14, 0, opus), 'build');
  assert.equal(short.suggestion, undefined);
  assert.deepEqual(short.reason, { why: 'down-unmet', unmet: 'settled' });
});

test('5. Try down rate edge', () => {
  const at90 = verdict(byClose(prsWith(20, [18, 19])), 'change');
  assert.deepEqual(at90.suggestion, { rule: 'down', to: 'haiku' });

  const at85 = verdict(byClose(prsWith(20, [17, 18, 19])), 'change');
  assert.equal(at85.suggestion, undefined);
  assert.equal(why(at85), 'between');

  const at89 = verdict(byClose(prsWith(19, [17, 18])), 'change');
  assert.ok(at89.counts.mergeRate! > 0.89 && at89.counts.mergeRate! < 0.9);
  assert.equal(why(at89), 'between');
});

test('6. newest-closed looks at the newest 10 settled by close time', () => {
  const tenth = verdict(byClose(prsWith(20, [9])), 'change');
  assert.equal(tenth.suggestion, undefined);
  assert.deepEqual(tenth.reason, { why: 'down-unmet', unmet: 'newest-closed' });

  const eleventh = verdict(byClose(prsWith(20, [10])), 'change');
  assert.deepEqual(eleventh.suggestion, { rule: 'down', to: 'haiku' });

  // Close time decides, not creation order.
  const lines = byClose(prsWith(20, [3])).map((o, i) => ({ ...o, createdAt: NOW - 10 * DAY + i * HOUR }));
  assert.deepEqual(verdict(lines, 'change').reason, { why: 'down-unmet', unmet: 'newest-closed' });
});

test('6b. a close-time tie at the newest-10 edge counts the CLOSED line as newer', () => {
  const merged = byClose(prsWith(19, []));
  const tied = out({ pr: 'CLOSED', ...closedAt(at9(merged)) });
  for (const [name, lines] of [
    ['CLOSED first', [tied, ...merged]],
    ['CLOSED last', [...merged, tied]],
  ] as const) {
    assert.deepEqual(verdict([...lines], 'change').reason, { why: 'down-unmet', unmet: 'newest-closed' }, name);
  }
});

test('7. the no-PR share', () => {
  const at25 = verdict([...settled(15, 0), ...many(5, { pr: null })], 'change');
  assert.equal(at25.counts.noPrShare, 0.25);
  assert.equal(at25.suggestion, undefined);
  assert.deepEqual(at25.reason, { why: 'down-unmet', unmet: 'no-pr-share' });

  const at21 = verdict([...settled(15, 0), ...many(4, { pr: null })], 'change');
  assert.deepEqual(at21.suggestion, { rule: 'down', to: 'haiku' });

  const at24 = verdict([...settled(19, 0), ...many(6, { pr: null })], 'change');
  assert.equal(at24.counts.noPrShare, 0.24);
  assert.deepEqual(at24.suggestion, { rule: 'down', to: 'haiku' });
});

test('8. bottom: Try down on haiku has nowhere to go', () => {
  const v = verdict(settled(15, 0, { taskType: 'simple', model: 'haiku', tableModel: 'haiku' }), 'simple');
  assert.equal(v.model, 'haiku');
  assert.equal(v.suggestion, undefined);
  assert.equal(why(v), 'bottom');
});

test('9. no-code', () => {
  const v = verdict(many(10, { kind: 'scratch' }), 'change');
  assert.equal(v.suggestion, undefined);
  assert.equal(why(v), 'no-code');
  assert.equal(v.counts.lines, 10);
  assert.equal(v.counts.code, 0);
  assert.equal(v.counts.noPrShare, undefined);
});

test('10. no-settled', () => {
  const v = verdict([...many(3, { pr: 'OPEN' }), ...many(2, { pr: null })], 'change');
  assert.equal(v.suggestion, undefined);
  assert.equal(why(v), 'no-settled');
  assert.equal(v.counts.open, 3);
  assert.equal(v.counts.noPr, 2);
  assert.equal(v.counts.settled, 0);
  assert.equal(v.counts.mergeRate, undefined);
  assert.equal(v.counts.noPrShare, 0.4);
});

test('11. lines that never count', () => {
  const junk: [string, Partial<Outcome>][] = [
    ['hand', { via: 'hand' }],
    ['via null', { via: null }],
    ['v1', { v: 1 }],
    ['guessed', { typeGuessed: true }],
    ['ran on another model', { model: 'opus', tableModel: 'sonnet' }],
    ['closed 91 days ago', { createdAt: NOW - 92 * DAY, ...closedAt(NOW - 91 * DAY) }],
    ['not a route model', { model: 'gpt-x', tableModel: 'gpt-x', createdAt: NOW - 2 * DAY }],
  ];
  for (const [name, extra] of junk) {
    // 5 of 9 is Up; one more merged line would make it 6 of 10, between.
    const up = verdict([...settled(5, 4), out({ pr: 'MERGED', ...extra })], 'change');
    assert.deepEqual(up.suggestion, { rule: 'up', to: 'opus' }, name);
    assert.equal(up.counts.settled, 9, name);

    // 3 of 7 is too few; one more closed line would make it 3 of 8, Up.
    const few = verdict([...settled(3, 4), out({ pr: 'CLOSED', ...extra })], 'change');
    assert.equal(why(few), 'too-few', name);
    assert.equal(few.counts.settled, 7, name);
  }
});

test('12. the window ignores nothing else', () => {
  const cases: [string, Partial<Outcome>][] = [
    ['60 days', { createdAt: NOW - 61 * DAY, ...closedAt(NOW - 60 * DAY) }],
    ['89.5 days', { createdAt: NOW - 91 * DAY, ...closedAt(NOW - 89.5 * DAY) }],
    ['exactly 90 days', { createdAt: NOW - 91 * DAY, ...closedAt(NOW - 90 * DAY) }],
    ['2099', { ...closedAt(Date.UTC(2099, 0, 1)) }],
    ['final close inside, first close outside', { createdAt: NOW - 101 * DAY, closedAt: NOW - 100 * DAY, closedFinalAt: NOW - DAY }],
  ];
  for (const [name, extra] of cases) {
    const v = verdict([...settled(3, 4), out({ pr: 'CLOSED', ...extra })], 'change');
    assert.deepEqual(v.suggestion, { rule: 'up', to: 'opus' }, name);
    assert.equal(v.counts.settled, 8, name);
  }
  const closedOnly = out({ pr: 'CLOSED', closedFinalAt: undefined, closedAt: NOW - 89.5 * DAY });
  assert.equal(verdict([...settled(3, 4), closedOnly], 'change').counts.settled, 8);
});

test('13. a later line on another model restarts the cell', () => {
  const before = settled(0, 8, { createdAt: NOW - 20 * DAY });
  const opus = out({ model: 'opus', tableModel: 'opus', pr: 'MERGED', createdAt: NOW - 10 * DAY });
  const after = [out({ pr: 'CLOSED', createdAt: NOW - 5 * DAY }), out({ pr: 'CLOSED', createdAt: NOW - 4 * DAY })];

  const few = verdict([...before, opus, ...after], 'change');
  assert.equal(why(few), 'too-few');
  assert.equal(few.counts.settled, 2);
  assert.equal(few.counts.lines, 2);
  assert.equal(few.counts.since, NOW - 5 * DAY);

  const more = settled(0, 8, { createdAt: NOW - 3 * DAY });
  const up = verdict([...before, opus, ...after, ...more], 'change');
  assert.equal(up.suggestion?.rule, 'up');
  assert.equal(up.suggestion?.to, 'opus');
  assert.equal(up.counts.settled, 10);
  assert.equal(up.counts.since, NOW - 5 * DAY);
  assert.equal(up.suggestion?.target?.lines, 1);
});

test('14. a bad record on the model below blocks Try down', () => {
  const sonnet = settled(2, 6, { createdAt: NOW - 20 * DAY });
  const opus = settled(15, 0, { model: 'opus', tableModel: 'opus', createdAt: NOW - 10 * DAY });

  const v = verdict([...sonnet, ...opus], 'change', { change: 'opus' });
  assert.equal(v.model, 'opus');
  assert.equal(v.suggestion, undefined);
  assert.equal(v.counts.settled, 15);
  assert.equal(v.reason?.why, 'target');
  assert.ok(v.reason?.why === 'target');
  assert.equal(v.reason.target, 'sonnet');
  assert.equal(v.reason.counts.settled, 8);
  assert.equal(v.reason.counts.merged, 2);
  assert.equal(v.reason.counts.mergeRate, 0.25);

  // Seven settled below are too few to block.
  const thin = verdict([...settled(2, 5, { createdAt: NOW - 20 * DAY }), ...opus], 'change', { change: 'opus' });
  assert.deepEqual(thin.suggestion, { rule: 'down', to: 'sonnet' });
});

test('15. a good record on the model above does not block Up, and rides along', () => {
  const opus = settled(15, 0, { model: 'opus', tableModel: 'opus', createdAt: NOW - 20 * DAY });
  const sonnet = settled(2, 6, { createdAt: NOW - 10 * DAY });

  const v = verdict([...opus, ...sonnet], 'change');
  assert.equal(v.model, 'sonnet');
  assert.equal(v.reason, undefined);
  assert.equal(v.suggestion?.rule, 'up');
  assert.equal(v.suggestion?.to, 'opus');
  assert.equal(v.suggestion?.target?.settled, 15);
  assert.equal(v.suggestion?.target?.mergeRate, 1);
});

test('16. one verdict per type, in TASK_TYPES order', () => {
  const lines = [...settled(4, 4), ...settled(15, 0, { taskType: 'simple', model: 'haiku', tableModel: 'haiku' })];
  const snapshot = structuredClone(lines);
  const t = effectiveTable(SHIPPED, {});
  const vs = suggest(lines, t, { now: NOW });
  assert.deepEqual(lines, snapshot);
  assert.deepEqual(
    vs.map((v) => v.taskType),
    [...TASK_TYPES],
  );
  for (const v of vs) {
    assert.equal(v.model, t.table[v.taskType]);
    assert.ok((v.suggestion === undefined) !== (v.reason === undefined), v.taskType);
  }
  assert.equal(why(vs.find((v) => v.taskType === 'build')!), 'no-code');
  assert.equal(vs.find((v) => v.taskType === 'build')!.counts.since, undefined);
});
