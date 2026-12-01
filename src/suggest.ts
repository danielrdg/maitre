import type { Outcome } from './outcome-read.js';
import { MODELS, type EffectiveTable, type RouteModel } from './routing-table.js';
import { TASK_TYPES, type TaskType } from './task-types.js';

// Provisional: set from the 29-11 outline, before any real data. Recalibrate from the record.
export const LEARN = { windowDays: 90, upSettled: 8, upBelow: 0.6, downSettled: 15, downAtLeast: 0.9, downNewest: 10, downNoPrBelow: 0.25 } as const;

export interface Counts {
  lines: number;
  code: number;
  merged: number;
  closedUnmerged: number;
  settled: number;
  open: number;
  noPr: number;
  mergeRate?: number;
  noPrShare?: number;
  since?: number;
}

export type Reason =
  | { why: 'no-code' }
  | { why: 'no-settled' }
  | { why: 'too-few' }
  | { why: 'top' }
  | { why: 'between' }
  | { why: 'down-unmet'; unmet: 'settled' | 'newest-closed' | 'no-pr-share' }
  | { why: 'bottom' }
  | { why: 'target'; target: RouteModel; counts: Counts };

export interface Verdict {
  taskType: TaskType;
  model: RouteModel;
  counts: Counts;
  suggestion?: { rule: 'up' | 'down'; to: RouteModel; target?: Counts };
  reason?: Reason;
}

const DAY_MS = 86_400_000;
const at = (o: Outcome): number => o.closedFinalAt ?? o.closedAt ?? o.createdAt;
const isModel = (x: string | null): x is RouteModel => x !== null && (MODELS as readonly string[]).includes(x);

function countsOf(os: Outcome[]): Counts {
  const code = os.filter((o) => o.kind === 'code');
  const merged = code.filter((o) => o.pr === 'MERGED').length;
  const closedUnmerged = code.filter((o) => o.pr === 'CLOSED').length;
  const noPr = code.filter((o) => o.pr === null).length;
  const c: Counts = {
    lines: os.length,
    code: code.length,
    merged,
    closedUnmerged,
    settled: merged + closedUnmerged,
    open: code.filter((o) => o.pr === 'OPEN').length,
    noPr,
  };
  if (c.settled > 0) c.mergeRate = merged / c.settled;
  if (c.code > 0) c.noPrShare = noPr / c.code;
  if (os.length > 0) c.since = os.reduce((m, o) => Math.min(m, o.createdAt), Infinity);
  return c;
}

const upFires = (c: Counts): boolean => c.settled >= LEARN.upSettled && c.mergeRate! < LEARN.upBelow;

function verdictFor(taskType: TaskType, model: RouteModel, lines: Outcome[]): Verdict {
  const restart = lines.reduce((m, o) => (o.tableModel === model ? m : Math.max(m, o.createdAt)), -Infinity);
  const cell = lines.filter((o) => o.tableModel === model && o.createdAt > restart);
  const counts = countsOf(cell);
  const v: Verdict = { taskType, model, counts };
  const i = MODELS.indexOf(model);
  const cellOn = (m: RouteModel): Counts => countsOf(lines.filter((o) => o.tableModel === m));

  if (counts.code === 0) return { ...v, reason: { why: 'no-code' } };
  if (counts.settled === 0) return { ...v, reason: { why: 'no-settled' } };
  if (counts.settled < LEARN.upSettled) return { ...v, reason: { why: 'too-few' } };
  if (upFires(counts)) {
    if (i === MODELS.length - 1) return { ...v, reason: { why: 'top' } };
    const to = MODELS[i + 1];
    const target = cellOn(to);
    return { ...v, suggestion: target.lines > 0 ? { rule: 'up', to, target } : { rule: 'up', to } };
  }
  if (counts.mergeRate! < LEARN.downAtLeast) return { ...v, reason: { why: 'between' } };
  if (counts.settled < LEARN.downSettled) return { ...v, reason: { why: 'down-unmet', unmet: 'settled' } };
  const newest = cell
    .filter((o) => o.kind === 'code' && (o.pr === 'MERGED' || o.pr === 'CLOSED'))
    .sort((a, b) => at(b) - at(a) || Number(b.pr === 'CLOSED') - Number(a.pr === 'CLOSED'))
    .slice(0, LEARN.downNewest);
  if (newest.some((o) => o.pr === 'CLOSED')) return { ...v, reason: { why: 'down-unmet', unmet: 'newest-closed' } };
  if (counts.noPrShare! >= LEARN.downNoPrBelow) return { ...v, reason: { why: 'down-unmet', unmet: 'no-pr-share' } };
  if (i === 0) return { ...v, reason: { why: 'bottom' } };
  const to = MODELS[i - 1];
  const target = cellOn(to);
  if (upFires(target)) return { ...v, reason: { why: 'target', target: to, counts: target } };
  return { ...v, suggestion: { rule: 'down', to } };
}

export function suggest(outcomes: Outcome[], t: EffectiveTable, o: { now: number }): Verdict[] {
  const from = o.now - LEARN.windowDays * DAY_MS;
  const counting = outcomes.filter(
    (x) => x.v === 2 && x.via === 'route' && !x.typeGuessed && isModel(x.model) && x.tableModel === x.model && at(x) >= from,
  );
  return TASK_TYPES.map((type) => verdictFor(type, t.table[type], counting.filter((x) => x.taskType === type)));
}
