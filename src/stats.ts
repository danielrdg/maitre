import { revertsJob, type Revert, type SquashSettings } from './correct.js';
import type { HistoryRead, HistorySession } from './history.js';
import type { Job } from './pass.js';
import { OUTCOMES } from './outcomes.js';
import { spanMs, type Outcome, type OutcomeRead, type SkipReason } from './outcome-read.js';
import { shownText } from './pending.js';
import type { EffectiveTable } from './routing-table.js';
import { TASK_TYPES, type TaskType } from './task-types.js';

export interface Cell {
  taskType: TaskType | 'other';
  guessed: boolean;
  model: string;
  rooms: number;
  v2: number;
  code: number;
  withPr: number;
  merged: number;
  closedUnmerged: number;
  openUnknown: number;
  codeNoPr: number;
  mergeRate?: number;
  noPrShare?: number;
  parkedShare?: number;
  medianBlocks?: number;
  medianOpenMin?: number;
  tooFew: boolean;
}

export interface Summary {
  from?: number;
  to?: number;
  counted: number;
  routed: Cell[];
  hand: Cell[];
  unknown: Cell[];
}

const DAY_MS = 86_400_000;
const at = (o: Outcome): number => o.closedFinalAt ?? o.closedAt ?? o.createdAt;
// The lower middle for an even count.
const median = (xs: number[]): number => [...xs].sort((a, b) => a - b)[Math.floor((xs.length - 1) / 2)];

type CellItem = Pick<Outcome, 'taskType' | 'typeGuessed' | 'model' | 'kind' | 'pr'> &
  Partial<Pick<Outcome, 'v' | 'blocks' | 'parks' | 'closedAt' | 'closedFinalAt' | 'createdAt' | 'lastEventAt' | 'parkedMs' | 'resumedGapMs' | 'stoppedAtCloseMs'>>;

function cellOf(taskType: Cell['taskType'], guessed: boolean, model: string, os: CellItem[], roomColumns: boolean): Cell {
  const code = os.filter((o) => o.kind === 'code');
  const v2 = roomColumns ? os.filter((o) => o.v === 2) : [];
  const merged = code.filter((o) => o.pr === 'MERGED').length;
  const closedUnmerged = code.filter((o) => o.pr === 'CLOSED').length;
  const codeNoPr = code.filter((o) => o.pr === null).length;
  const spans = v2.map((o) => spanMs(o as Outcome)).filter((n): n is number => n !== undefined);
  const cell: Cell = {
    taskType,
    guessed,
    model,
    rooms: os.length,
    v2: v2.length,
    code: code.length,
    withPr: code.length - codeNoPr,
    merged,
    closedUnmerged,
    openUnknown: code.filter((o) => o.pr === 'OPEN').length,
    codeNoPr,
    tooFew: os.length < OUTCOMES.sample,
  };
  if (cell.tooFew) return cell;
  if (merged + closedUnmerged >= OUTCOMES.sample) cell.mergeRate = merged / (merged + closedUnmerged);
  if (code.length > 0) cell.noPrShare = codeNoPr / code.length;
  if (!roomColumns) return cell;
  if (v2.length > 0) cell.parkedShare = v2.filter((o) => (o.parks ?? 0) >= 1).length / v2.length;
  cell.medianBlocks = median(os.map((o) => o.blocks ?? 0));
  if (spans.length >= OUTCOMES.sample) cell.medianOpenMin = median(spans) / 60_000;
  return cell;
}

function cells(os: CellItem[], roomColumns = true): Cell[] {
  const groups = new Map<string, CellItem[]>();
  for (const o of os) {
    const k = JSON.stringify([o.taskType, o.taskType !== 'other' && o.typeGuessed, o.model ?? 'other']);
    groups.set(k, [...(groups.get(k) ?? []), o]);
  }
  const all = [...groups].map(([k, g]) => {
    const [t, guessed, model] = JSON.parse(k) as [Cell['taskType'], boolean, string];
    return cellOf(t, guessed, model, g, roomColumns);
  });
  const rank = (c: Cell): number => (c.taskType === 'other' ? 2 * TASK_TYPES.length + 1 : (TASK_TYPES.indexOf(c.taskType) + (c.guessed ? TASK_TYPES.length : 0)));
  return all.sort((a, b) => rank(a) - rank(b) || (a.model < b.model ? -1 : a.model > b.model ? 1 : 0));
}

export function summarize(outcomes: Outcome[], opts: { now: number; days: number }): Summary {
  const ats = outcomes.map(at);
  const since = opts.now - opts.days * DAY_MS;
  const counted = outcomes.filter((o) => at(o) >= since);
  const section = (via: Outcome['via']): Cell[] => cells(counted.filter((o) => o.via === via));
  return {
    ...(ats.length > 0 ? { from: Math.min(...ats), to: Math.max(...ats) } : {}),
    counted: counted.length,
    routed: section('route'),
    hand: section('hand'),
    unknown: section(null),
  };
}

const COLUMNS = ['type', 'model', 'rooms', 'code', 'pr', 'merged', 'closed', 'open', 'no-pr', 'merge%', 'no-pr%', 'parked%', 'blocks', 'open-min'];
const SKIP_ORDER: SkipReason[] = ['too long', 'not JSON', 'version', 'fields'];
const day = (ms: number): string => new Date(ms).toISOString().slice(0, 10);
const pct = (x: number | undefined): string => (x === undefined ? '-' : `${Math.round(x * 100)}%`);
const num = (x: number | undefined): string => (x === undefined ? '-' : String(Math.round(x * 10) / 10));

function row(c: Cell): string[] {
  return [
    c.taskType !== 'other' && c.guessed ? `${c.taskType}?` : c.taskType,
    c.model,
    String(c.rooms),
    String(c.code),
    String(c.withPr),
    String(c.merged),
    String(c.closedUnmerged),
    String(c.openUnknown),
    String(c.codeNoPr),
    pct(c.mergeRate),
    pct(c.noPrShare),
    pct(c.parkedShare),
    num(c.medianBlocks),
    num(c.medianOpenMin),
  ];
}

function table(title: string, cs: Cell[], note?: string): string[] {
  if (cs.length === 0) return [title, '  none'];
  const rows = [COLUMNS, ...cs.map(row)];
  const widths = COLUMNS.map((_, i) => Math.max(...rows.map((r) => r[i].length)));
  const lines = rows.map((r) => `  ${r.map((v, i) => v.padEnd(widths[i])).join(' ')}`.trimEnd());
  return [title, ...(note === undefined ? [] : [note]), lines[0], ...cs.map((c, i) => (c.tooFew ? `${lines[i + 1]}  too few to read` : lines[i + 1]))];
}

export function formatStats(s: Summary, r: OutcomeRead, days: number): string[] {
  const parts: string[] = [];
  if (r.read === 0) parts.push('outcomes: nothing recorded yet');
  else {
    const range = s.from !== undefined && s.to !== undefined ? `, ${day(s.from)} to ${day(s.to)}` : '';
    parts.push(`outcomes: ${r.read} lines read${r.rotated ? ' (rotated file included)' : ''}${range}`);
    const skips = SKIP_ORDER.filter((k) => (r.skipped[k] ?? 0) > 0);
    if (skips.length > 0) parts.push(`${skips.reduce((n, k) => n + (r.skipped[k] ?? 0), 0)} skipped (${skips.map((k) => `${r.skipped[k]} ${k}`).join(', ')})`);
    if (r.orphans > 0) parts.push(`${r.orphans} updates without their room`);
  }
  return [
    parts.join('; '),
    `rooms closed in the last ${days} days: ${s.counted}`,
    ...table('Routed', s.routed),
    ...table('Opened by hand', s.hand),
    ...table('Origin unknown', s.unknown),
  ];
}

export interface HistorySummary {
  from?: number;
  to?: number;
  counted: number;
  cells: Cell[];
}

export function summarizeHistory(hs: HistorySession[], o: { now: number; days: number }): HistorySummary {
  const ats = hs.map((h) => h.lastEventAt);
  const counted = hs.filter((h) => h.lastEventAt >= o.now - o.days * DAY_MS);
  return {
    ...(ats.length > 0 ? { from: Math.min(...ats), to: Math.max(...ats) } : {}),
    counted: counted.length,
    cells: cells(counted, false),
  };
}

export function formatHistory(h: HistorySummary, r: HistoryRead, days: number): string[] {
  const parts: string[] = [];
  if (r.read === 0) parts.push('history: nothing imported yet (maitre history import)');
  else {
    const range = h.from !== undefined && h.to !== undefined ? `, ${day(h.from)} to ${day(h.to)}` : '';
    parts.push(`history: ${r.read} lines read${r.rotated ? ' (rotated file included)' : ''}${range}`);
    const skips = SKIP_ORDER.filter((k) => (r.skipped[k] ?? 0) > 0);
    if (skips.length > 0) parts.push(`${skips.reduce((n, k) => n + (r.skipped[k] ?? 0), 0)} skipped (${skips.map((k) => `${r.skipped[k]} ${k}`).join(', ')})`);
    if (r.orphans > 0) parts.push(`${r.orphans} updates without their session`);
  }
  return [
    parts.join('; '),
    `sessions in the last ${days} days: ${h.counted}`,
    ...table('Outside maître (your picks)', h.cells, '  these models were picked by you, so their numbers reflect the tasks you gave them'),
  ];
}

export function formatTable(t: EffectiveTable | { error: string }): string[] {
  if ('error' in t) return ['Table in force', `  unreadable: ${t.error}`];
  return [
    'Table in force',
    ...TASK_TYPES.map((type) => `  ${type.padEnd(7)} ${t.table[type].padEnd(6)} ${t.sources[type] === 'file' ? 'routing.json' : 'override'}`),
    ...t.warnings.map((w) => `  warning: ${w}`),
    ...(t.learnWarning === undefined ? [] : [`  warning: ${t.learnWarning}`]),
    '  requests already queued keep the model they were routed with',
  ];
}

export function loadTableSafe(load: () => EffectiveTable): EffectiveTable | { error: string } {
  try {
    return load();
  } catch (err) {
    const m = err instanceof Error ? err.message : String(err);
    return { error: shownText(m.split('\n')[0] ?? '', 200) };
  }
}

export function tableLines(load: () => EffectiveTable): string[] {
  return formatTable(loadTableSafe(load));
}

// One line of state/pass.log: a job's state change.
export interface PassLogLine {
  ts: number;
  url: string;
  from?: string;
  to: string;
}

export interface PassRow {
  project: string;
  prs: number;
  firstPass: number;
  issuesRounds?: number;
  held: number;
  // Jobs of rooms opened by maitre correct: always held for the owner, so counted apart from held.
  correct: number;
  mergedByPass: number;
  mergedByHand: number;
  // Undefined when the base's reverts or the squash settings could not be read, or a merged job has no merge commit.
  reverted?: number;
  tooFew: boolean;
}

const REVERT_MS = 14 * DAY_MS;

export interface ProjectReverts {
  reverts: Revert[];
  squash: SquashSettings;
}

// A job counts in the window by its last update. Merged by the pass: its log has the merging -> merged line.
export function summarizePass(jobs: Job[], log: PassLogLine[], reverts: Map<string, ProjectReverts>, o: { now: number; days: number }): PassRow[] {
  const since = o.now - o.days * DAY_MS;
  const mergedLine = new Map<string, PassLogLine>();
  for (const l of log) if (l.to === 'merged') mergedLine.set(l.url, l);
  const byProject = new Map<string, Job[]>();
  for (const j of jobs) if (j.updatedAt >= since) byProject.set(j.project, [...(byProject.get(j.project) ?? []), j]);
  return [...byProject.keys()].sort().map((project) => {
    const js = byProject.get(project)!;
    const merged = js.filter((j) => j.state === 'merged');
    const byPass = merged.filter((j) => mergedLine.get(j.url)?.from === 'merging').length;
    const rs = reverts.get(project);
    const tooFew = js.length < OUTCOMES.sample;
    const row: PassRow = {
      project,
      prs: js.length,
      firstPass: js.filter((j) => j.verdicts[0]?.verdict === 'PASS').length,
      held: js.filter((j) => j.state === 'held' && j.origin !== 'correct').length,
      correct: js.filter((j) => j.origin === 'correct').length,
      mergedByPass: byPass,
      mergedByHand: merged.length - byPass,
      tooFew,
    };
    if (!tooFew) row.issuesRounds = median(js.map((j) => j.verdicts.filter((v) => v.verdict === 'ISSUES').length));
    if (rs !== undefined && merged.every((j) => j.mergeCommit !== undefined)) {
      row.reverted = merged.filter((j) => {
        const at = mergedLine.get(j.url)?.ts ?? j.updatedAt;
        return rs.reverts.some((r) => r.at >= at && r.at <= at + REVERT_MS && revertsJob(r, j, rs.squash));
      }).length;
    }
    return row;
  });
}

const PASS_COLUMNS = ['project', 'prs', 'pass-1st', 'issues-rounds', 'held', 'correct', 'merged-pass', 'merged-hand', 'reverted-14d'];

// Nothing when no job is in the window, so maitre stats is unchanged without the pass.
export function formatPass(rows: PassRow[]): string[] {
  if (rows.length === 0) return [];
  const cells = rows.map((r) => [shownText(r.project, 40), String(r.prs), String(r.firstPass), num(r.issuesRounds), String(r.held), String(r.correct), String(r.mergedByPass), String(r.mergedByHand), r.reverted === undefined ? '-' : String(r.reverted)]);
  const all = [PASS_COLUMNS, ...cells];
  const widths = PASS_COLUMNS.map((_, i) => Math.max(...all.map((c) => c[i].length)));
  const line = (c: string[]) => `  ${c.map((v, i) => v.padEnd(widths[i])).join(' ')}`.trimEnd();
  return ['Pass', line(PASS_COLUMNS), ...rows.map((r, i) => (r.tooFew ? `${line(cells[i])}  too few to read` : line(cells[i])))];
}
