import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { Outcome, PrValue } from '../src/outcome-read.js';
import { ROUTING_FILE, effectiveTable, type EffectiveTable, type ModelTable, type RouteModel } from '../src/routing-table.js';
import { readJson } from '../src/config.js';
import { LEARN, formatSuggestions, pasteRouting, suggest, type Counts, type Reason, type Verdict } from '../src/suggest.js';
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

test('13b. a line opened at the same time as the restart point does not count', () => {
  const opus = out({ model: 'opus', tableModel: 'opus', pr: 'MERGED', createdAt: NOW - 10 * DAY });
  const tied = out({ pr: 'CLOSED', createdAt: NOW - 10 * DAY });
  const after = settled(0, 7, { createdAt: NOW - 5 * DAY });
  for (const lines of [[opus, tied, ...after], [tied, opus, ...after]]) {
    const v = verdict(lines, 'change');
    assert.equal(why(v), 'too-few');
    assert.equal(v.counts.settled, 7);
  }
});

test('14b. the target-cell check judges each run on the model below on its own', () => {
  const opus = { model: 'opus', tableModel: 'opus' } as const;
  const haiku = { model: 'haiku', tableModel: 'haiku' } as const;
  const lines = [
    ...settled(15, 0, { createdAt: NOW - 40 * DAY }),
    ...settled(2, 6, { ...haiku, createdAt: NOW - 30 * DAY }),
    ...settled(3, 5, { createdAt: NOW - 20 * DAY }),
    ...settled(15, 0, { ...opus, createdAt: NOW - 10 * DAY }),
  ];
  const v = verdict(lines, 'change', { change: 'opus' });
  assert.equal(v.suggestion, undefined);
  assert.ok(v.reason?.why === 'target', JSON.stringify(v.reason));
  assert.equal(v.reason.target, 'sonnet');
  assert.equal(v.reason.counts.settled, 8);
  assert.equal(v.reason.counts.merged, 3);

  // Two runs fire; the reason carries the newer one.
  const two = [
    ...settled(2, 6, { createdAt: NOW - 50 * DAY }),
    out({ ...haiku, pr: 'MERGED', createdAt: NOW - 40 * DAY }),
    ...settled(3, 5, { createdAt: NOW - 20 * DAY }),
    ...settled(15, 0, { ...opus, createdAt: NOW - 10 * DAY }),
  ];
  const w = verdict(two, 'change', { change: 'opus' });
  assert.ok(w.reason?.why === 'target', JSON.stringify(w.reason));
  assert.equal(w.reason.counts.merged, 3);
  assert.equal(w.reason.counts.since, NOW - 20 * DAY);

  // An older run fires even when the newest does not.
  const older = [
    ...settled(2, 6, { createdAt: NOW - 50 * DAY }),
    out({ ...haiku, pr: 'MERGED', createdAt: NOW - 40 * DAY }),
    ...settled(2, 0, { createdAt: NOW - 20 * DAY }),
    ...settled(15, 0, { ...opus, createdAt: NOW - 10 * DAY }),
  ];
  const o = verdict(older, 'change', { change: 'opus' });
  assert.ok(o.reason?.why === 'target', JSON.stringify(o.reason));
  assert.equal(o.reason.counts.settled, 8);
  assert.equal(o.reason.counts.merged, 2);
});

test('14c. a bad pooled record on the model below blocks Try down even when no run reaches 8 settled', () => {
  const opus = { model: 'opus', tableModel: 'opus' } as const;
  const breakers: [string, Outcome[]][] = [
    ['one haiku line', [out({ model: 'haiku', tableModel: 'haiku', pr: 'MERGED', createdAt: NOW - 40 * DAY })]],
    ['three opus lines', many(3, { ...opus, pr: 'MERGED', createdAt: NOW - 40 * DAY })],
  ];
  for (const [name, breaker] of breakers) {
    const lines = [
      ...settled(0, 4, { createdAt: NOW - 50 * DAY }),
      ...breaker,
      ...settled(0, 4, { createdAt: NOW - 30 * DAY }),
      ...settled(15, 0, { ...opus, createdAt: NOW - 10 * DAY }),
    ];
    const v = verdict(lines, 'change', { change: 'opus' });
    assert.equal(v.suggestion, undefined, name);
    assert.ok(v.reason?.why === 'target', `${name}: ${JSON.stringify(v.reason)}`);
    assert.equal(v.reason.target, 'sonnet', name);
    assert.equal(v.reason.counts.settled, 8, name);
    assert.equal(v.reason.counts.merged, 0, name);
  }
});

test('14d. a line on another model opened at the same time as a line on the model below ends the run, in either order', () => {
  const opus = { model: 'opus', tableModel: 'opus' } as const;
  const haikuAt = (at: number): Outcome => out({ model: 'haiku', tableModel: 'haiku', pr: 'MERGED', createdAt: at });
  const tiedSonnet = out({ pr: 'CLOSED', createdAt: NOW - 30 * DAY });
  const tiedHaiku = haikuAt(NOW - 30 * DAY);
  // Pooled, sonnet is 15 of 23 (65%): only a 7 + 1 run of closed lines could block.
  const head = [...settled(15, 0, { createdAt: NOW - 60 * DAY }), haikuAt(NOW - 55 * DAY), ...settled(0, 7, { createdAt: NOW - 40 * DAY })];
  const tail = settled(15, 0, { ...opus, createdAt: NOW - 10 * DAY });
  for (const [name, tie] of [
    ['sonnet first', [tiedSonnet, tiedHaiku]],
    ['haiku first', [tiedHaiku, tiedSonnet]],
  ] as const) {
    const v = verdict([...head, ...tie, ...tail], 'change', { change: 'opus' });
    assert.deepEqual(v.suggestion, { rule: 'down', to: 'sonnet' }, `${name}: ${JSON.stringify(v.reason)}`);
  }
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

const upChange = (): Verdict[] => suggest(settled(4, 4), effectiveTable(SHIPPED, { routing: { models: {} } }), { now: NOW });
const tableFor = (config: unknown) => effectiveTable(SHIPPED, config);
const sugg = (type: TaskType, model: RouteModel, rule: 'up' | 'down', to: RouteModel): Verdict => ({
  taskType: type,
  model,
  counts: { lines: 8, code: 8, merged: 4, closedUnmerged: 4, settled: 8, open: 0, noPr: 0, mergeRate: 0.5, noPrShare: 0, since: NOW - 3 * DAY },
  suggestion: { rule, to },
});
const none = (type: TaskType, model: RouteModel, reason: Reason): Verdict => ({
  taskType: type,
  model,
  counts: { lines: 0, code: 0, merged: 0, closedUnmerged: 0, settled: 0, open: 0, noPr: 0 },
  reason,
});
const applied = (t: EffectiveTable, vs: Verdict[]): ModelTable => {
  const m = { ...t.table };
  for (const v of vs) if (v.suggestion) m[v.taskType] = v.suggestion.to;
  return m;
};
const ctx = { configPath: '/x/config.json', unreadable: false };
const rest = (vs: Verdict[], t: EffectiveTable): Verdict[] => TASK_TYPES.filter((x) => !vs.some((v) => v.taskType === x)).map((x) => none(x, t.table[x], { why: 'no-code' }));
const full = (vs: Verdict[], t: EffectiveTable): Verdict[] => TASK_TYPES.map((x) => vs.find((v) => v.taskType === x) ?? rest(vs, t).find((v) => v.taskType === x)!);

test('4.1 paste block keeps overrides and adds the suggestion', () => {
  const t = tableFor({ routing: { models: { simple: 'sonnet' } } });
  const vs = full([sugg('change', 'sonnet', 'up', 'opus')], t);
  const p = pasteRouting(vs, t);
  assert.deepEqual(p, { routing: { learn: true, models: { simple: 'sonnet', change: 'opus' } } });
  assert.deepEqual(effectiveTable(SHIPPED, p).table, applied(t, vs));
});

test('4.2 back to the shipped model drops the key', () => {
  const t = tableFor({ routing: { models: { build: 'sonnet' } } });
  assert.equal(t.fileTable.build, 'opus');
  const vs = full([sugg('build', 'sonnet', 'up', 'opus')], t);
  const p = pasteRouting(vs, t);
  assert.deepEqual(p, { routing: { learn: true } });
  assert.deepEqual(effectiveTable(SHIPPED, p).table, applied(t, vs));
});

test('4.3 an override equal to the shipped model is kept', () => {
  const t = tableFor({ routing: { models: { change: 'sonnet' } } });
  const vs = full([sugg('build', 'opus', 'down', 'sonnet')], t);
  const p = pasteRouting(vs, t);
  assert.deepEqual(p, { routing: { learn: true, models: { change: 'sonnet', build: 'sonnet' } } });
  assert.deepEqual(effectiveTable(SHIPPED, p).table, applied(t, vs));
});

test('4.5 dropped entries and keys are named, and only then', () => {
  const vs = (t: EffectiveTable) => full([sugg('change', 'sonnet', 'up', 'opus')], t);
  const t = tableFor({ routing: { models: { change: 'gpt', nope: 'opus' }, extra: 1 } });
  assert.equal(t.droppedModels, 2);
  const text = formatSuggestions(vs(t), t, ctx);
  const intro = text.findIndex((l) => l.includes('To apply'));
  assert.deepEqual(text.slice(intro + 1, intro + 3), ['  invalid entries in routing.models are left out', '  1 other key in routing is left out']);
  assert.equal(text[intro + 3], '  "routing": {');
  assert.equal(text.at(-1), '  }');
  const two = tableFor({ routing: { models: {}, extra: 1, more: 2 } });
  assert.ok(formatSuggestions(vs(two), two, ctx).includes('  2 other keys in routing are left out'));
  const clean = tableFor({ routing: { models: { simple: 'sonnet' } } });
  const plain = formatSuggestions(vs(clean), clean, ctx).join('\n');
  assert.ok(!plain.includes('left out'));
});

test('4.5b dropped counts with no suggestion print neither line', () => {
  const t = tableFor({ routing: { models: { change: 'gpt' }, extra: 1 } });
  assert.equal(t.droppedModels, 1);
  assert.equal(t.droppedRoutingKeys, 1);
  const text = formatSuggestions(full([], t), t, ctx);
  assert.equal(text.length, 6);
  assert.ok(!text.join('\n').includes('left out'));
});

test('4.6 two suggestions share one block; type lines in TASK_TYPES order', () => {
  const t = tableFor({});
  const vs = full([sugg('build', 'opus', 'down', 'sonnet'), sugg('change', 'sonnet', 'up', 'opus')], t);
  const text = formatSuggestions(vs, t, ctx);
  const typeLines = text.filter((l) => /^ {2}(simple|explore|change|build|decide) /.test(l));
  assert.deepEqual(typeLines.map((l) => l.trim().split(' ')[0]), [...TASK_TYPES]);
  assert.equal(text.filter((l) => l.includes('To apply')).length, 1);
  const member = text.slice(text.findIndex((l) => l.includes('To apply')) + 1);
  assert.equal(member[0], '  "routing": {');
  assert.equal(member.at(-1), '  }');
  const json = member.map((l) => l.slice(2)).join('\n');
  assert.deepEqual(JSON.parse(`{${json}}`), { routing: { learn: true, models: { change: 'opus', build: 'sonnet' } } });
  assert.deepEqual(JSON.parse(`{${json}}`), pasteRouting(vs, t));
  assert.ok(json.indexOf('"change"') < json.indexOf('"build"'));
  assert.ok(text.find((l) => l.includes('build'))!.endsWith('(an experiment)'));
  assert.ok(text.includes('  To apply, replace the "routing" key in /x/config.json with:'));
});

test('4.7 unreadable is exactly two lines', () => {
  const t = tableFor({});
  assert.deepEqual(formatSuggestions([], t, { configPath: '/x', unreadable: true }), [
    'Suggestions (routing.learn; last 90 days; the thresholds are provisional)',
    '  outcomes unreadable; no suggestions',
  ]);
});

test('4.8 no suggestion: title and five lines, no block', () => {
  const t = tableFor({});
  const text = formatSuggestions(full([], t), t, ctx);
  assert.equal(text.length, 6);
  assert.equal(pasteRouting(full([], t), t), undefined);
  assert.ok(!text.join('\n').includes('To apply'));
});

test('4.9 every Reason variant names its number', () => {
  const t = tableFor({});
  const c = (extra: Partial<Counts>): Counts => ({ lines: 9, code: 9, merged: 4, closedUnmerged: 3, settled: 7, open: 5, noPr: 2, mergeRate: 4 / 7, noPrShare: 2 / 9, since: NOW - 3 * DAY, ...extra });
  const line = (reason: Reason, counts: Counts = c({})): string => {
    const v: Verdict = { taskType: 'change', model: 'sonnet', counts, reason };
    return formatSuggestions(full([v], t), t, ctx).find((l) => l.startsWith('  change'))!;
  };
  assert.match(line({ why: 'no-code' }), /no code rooms to judge/);
  const ns = line({ why: 'no-settled' }, c({ settled: 0, open: 5, noPr: 2 }));
  assert.match(ns, /5 open/);
  assert.match(ns, /2 .*no PR/);
  const few = line({ why: 'too-few' });
  assert.match(few, /7 settled PRs/);
  assert.match(few, new RegExp(`needs ${LEARN.upSettled}`));
  assert.match(line({ why: 'top' }, c({ settled: 9, merged: 4 })), /9 settled.*opus/);
  const between = line({ why: 'between' }, c({ settled: 10, merged: 7, mergeRate: 0.7 }));
  assert.match(between, /70%/);
  assert.match(between, /60%/);
  assert.match(between, /90%/);
  assert.match(line({ why: 'down-unmet', unmet: 'settled' }, c({ settled: 12 })), new RegExp(`12 settled.*needs ${LEARN.downSettled}`));
  assert.match(line({ why: 'down-unmet', unmet: 'newest-closed' }), new RegExp(`closed unmerged among the newest ${LEARN.downNewest}`));
  assert.match(line({ why: 'down-unmet', unmet: 'no-pr-share' }, c({ code: 20, noPr: 6, noPrShare: 0.3 })), /6 of 20.*30%.*25%/);
  assert.match(line({ why: 'bottom' }), /already on haiku/);
  assert.match(line({ why: 'target', target: 'haiku', counts: c({ settled: 9, merged: 3, mergeRate: 1 / 3 }) }), /haiku.*9 settled.*33%/);
});

test('4.10 an Up suggestion prints the target context only with settled lines there', () => {
  const t = tableFor({});
  const withT = (target: Counts): string => {
    const v = sugg('change', 'sonnet', 'up', 'opus');
    v.suggestion!.target = target;
    return formatSuggestions(full([v], t), t, ctx).find((l) => l.startsWith('  change'))!;
  };
  const base = sugg('change', 'sonnet', 'up', 'opus').counts;
  assert.match(withT({ ...base, settled: 3, merged: 3, mergeRate: 1 }), /; opus here before: 3 settled, 100%$/);
  assert.doesNotMatch(withT({ ...base, settled: 0, merged: 0, closedUnmerged: 0, mergeRate: undefined }), /here before/);
  const l = withT({ ...base, settled: 0, merged: 0, closedUnmerged: 0, mergeRate: undefined });
  assert.match(l, /up to opus: 8 settled PRs since 2026-11-28, 4 merged \(50%\), Up needs 8 under 60%$/);
  assert.equal(upChange().length, 5);
});

test('4.11 an out-of-range open time prints unknown for the since date', () => {
  const t = tableFor({});
  const vs = suggest([...settled(3, 4), out({ pr: 'CLOSED', createdAt: -1e16 })], t, { now: NOW });
  const v = vs.find((x) => x.taskType === 'change')!;
  assert.equal(v.counts.since, -1e16);
  const l = formatSuggestions(vs, t, ctx).find((x) => x.startsWith('  change'))!;
  assert.match(l, /up to opus: 8 settled PRs since unknown, /);
});

test('4.12 percentages round down', () => {
  const t = tableFor({});
  const changeLine = (v: Verdict): string => formatSuggestions(full([v], t), t, ctx).find((l) => l.startsWith('  change'))!;
  const up = (merged: number, settled: number): Verdict => {
    const v = sugg('change', 'sonnet', 'up', 'opus');
    v.counts = { ...v.counts, merged, closedUnmerged: settled - merged, settled, mergeRate: merged / settled };
    return v;
  };
  assert.match(changeLine(up(43, 72)), /, 43 merged \(59%\), /);
  assert.match(changeLine(up(29, 50)), /, 29 merged \(58%\), /);
  const between: Verdict = { ...up(899, 1000), suggestion: undefined, reason: { why: 'between' } };
  assert.match(changeLine(between), /\(89%\), between/);
});
