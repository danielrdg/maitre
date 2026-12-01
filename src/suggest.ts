import type { Outcome } from './outcome-read.js';
import { MODELS, type EffectiveTable, type ModelTable, type RouteModel } from './routing-table.js';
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

function runsOn(model: RouteModel, lines: Outcome[]): Outcome[][] {
  const runs: Outcome[][] = [];
  let run: Outcome[] | undefined;
  // On a tie, the line on another model comes first, so it ends the run (as the restart point does).
  const order = (a: Outcome, b: Outcome): number => a.createdAt - b.createdAt || Number(a.tableModel === model) - Number(b.tableModel === model);
  for (const o of [...lines].sort(order)) {
    if (o.tableModel !== model) run = undefined;
    else if (run !== undefined) run.push(o);
    else runs.push((run = [o]));
  }
  return runs;
}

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
  const pooled = cellOn(to);
  const blocking = runsOn(to, lines).map(countsOf).filter(upFires).at(-1) ?? (upFires(pooled) ? pooled : undefined);
  if (blocking !== undefined) return { ...v, reason: { why: 'target', target: to, counts: blocking } };
  return { ...v, suggestion: { rule: 'down', to } };
}

export function suggest(outcomes: Outcome[], t: EffectiveTable, o: { now: number }): Verdict[] {
  const from = o.now - LEARN.windowDays * DAY_MS;
  const counting = outcomes.filter(
    (x) => x.v === 2 && x.via === 'route' && !x.typeGuessed && isModel(x.model) && x.tableModel === x.model && at(x) >= from,
  );
  return TASK_TYPES.map((type) => verdictFor(type, t.table[type], counting.filter((x) => x.taskType === type)));
}

const TITLE = `Suggestions (routing.learn; last ${LEARN.windowDays} days; the thresholds are provisional)`;
// Round down, so a rate just under a threshold never prints as the threshold; the epsilon undoes float error (0.58 * 100 is 57.99…).
const pctOf = (x: number): string => `${Math.floor(x * 100 + 1e-9)}%`;
const pct = (x: number | undefined): string => pctOf(x ?? 0);
const day = (ms: number | undefined): string => {
  const d = new Date(ms ?? NaN);
  return Number.isFinite(d.getTime()) ? d.toISOString().slice(0, 10) : 'unknown';
};

function suggestionText(v: Verdict): string {
  const s = v.suggestion!;
  const c = v.counts;
  const seen = `${c.settled} settled PRs since ${day(c.since)}, ${c.merged} merged (${pct(c.mergeRate)})`;
  if (s.rule === 'down') {
    return `try down to ${s.to}: ${seen}; Try down needs ${LEARN.downSettled} at ${pctOf(LEARN.downAtLeast)} or more, none closed unmerged among the newest ${LEARN.downNewest}, no-PR share under ${pctOf(LEARN.downNoPrBelow)} (an experiment)`;
  }
  const before = s.target !== undefined && s.target.settled > 0 ? `; ${s.to} here before: ${s.target.settled} settled, ${pct(s.target.mergeRate)}` : '';
  return `up to ${s.to}: ${seen}, Up needs ${LEARN.upSettled} under ${pctOf(LEARN.upBelow)}${before}`;
}

function reasonText(v: Verdict): string {
  const c = v.counts;
  const r = v.reason!;
  switch (r.why) {
    case 'no-code':
      return 'no code rooms to judge';
    case 'no-settled':
      return `no settled PRs yet: ${c.open} open, ${c.noPr} with no PR`;
    case 'too-few':
      return `no suggestion: ${c.settled} settled PRs since ${day(c.since)}, a rule needs ${LEARN.upSettled}`;
    case 'top':
      return `no suggestion: ${c.settled} settled PRs, ${c.merged} merged (${pct(c.mergeRate)}), but already on opus`;
    case 'between':
      return `no suggestion: ${c.merged} merged of ${c.settled} settled (${pct(c.mergeRate)}), between Up (under ${pctOf(LEARN.upBelow)}) and Try down (${pctOf(LEARN.downAtLeast)} or more)`;
    case 'down-unmet':
      if (r.unmet === 'settled') return `no suggestion: ${c.settled} settled PRs, Try down needs ${LEARN.downSettled}`;
      if (r.unmet === 'newest-closed') return `no suggestion: a PR closed unmerged among the newest ${LEARN.downNewest}, Try down needs none`;
      return `no suggestion: ${c.noPr} of ${c.code} code rooms have no PR (${pct(c.noPrShare)}), Try down needs under ${pctOf(LEARN.downNoPrBelow)}`;
    case 'bottom':
      return `no suggestion: ${c.settled} settled PRs, ${c.merged} merged (${pct(c.mergeRate)}), but already on haiku`;
    case 'target':
      return `no suggestion: Try down to ${r.target} blocked, ${r.target} here before: ${r.counts.settled} settled, ${pct(r.counts.mergeRate)}, under ${pctOf(LEARN.upBelow)} with ${LEARN.upSettled} needed`;
  }
}

export interface PasteRouting {
  routing: { learn: true; models?: Partial<ModelTable> };
}

export function pasteRouting(vs: Verdict[], t: EffectiveTable): PasteRouting | undefined {
  if (!vs.some((v) => v.suggestion)) return undefined;
  const models: Partial<ModelTable> = {};
  for (const type of TASK_TYPES) {
    const s = vs.find((v) => v.taskType === type)?.suggestion;
    if (s !== undefined) {
      if (s.to !== t.fileTable[type]) models[type] = s.to;
    } else if (t.sources[type] === 'override') models[type] = t.table[type];
  }
  return { routing: Object.keys(models).length > 0 ? { learn: true, models } : { learn: true } };
}

export function formatSuggestions(vs: Verdict[], t: EffectiveTable, ctx: { configPath: string; unreadable: boolean }): string[] {
  if (ctx.unreadable) return [TITLE, '  outcomes unreadable; no suggestions'];
  const lines = [TITLE];
  for (const type of TASK_TYPES) {
    const v = vs.find((x) => x.taskType === type);
    if (v === undefined) continue;
    lines.push(`  ${type.padEnd(7)} ${v.model.padEnd(6)} ${v.suggestion ? suggestionText(v) : reasonText(v)}`);
  }
  const block = pasteRouting(vs, t);
  if (block !== undefined) {
    lines.push(`  To apply, replace the "routing" key in ${ctx.configPath} with:`);
    if (t.droppedModels > 0) lines.push('  invalid entries in routing.models are left out');
    if (t.droppedRoutingKeys === 1) lines.push('  1 other key in routing is left out');
    if (t.droppedRoutingKeys > 1) lines.push(`  ${t.droppedRoutingKeys} other keys in routing are left out`);
    // The member alone, without the outer braces: its lines already sit at the two-space section indent.
    lines.push(...JSON.stringify(block, null, 2).split('\n').slice(1, -1));
  }
  return lines;
}
