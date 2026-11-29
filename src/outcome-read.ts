import { closeSync, constants, fstatSync, openSync, readSync } from 'node:fs';
import { OUTCOMES, outcomesFile, type CloseHow } from './outcomes.js';
import { MODEL } from './room-open.js';
import { isTaskType, type TaskType } from './task-types.js';

export type SkipReason = 'too long' | 'not JSON' | 'version' | 'fields';

type PrValue = 'OPEN' | 'MERGED' | 'CLOSED';

export interface Outcome {
  v: 1 | 2;
  room: string;
  createdAt: number;
  project: string | null;
  kind: 'code' | 'scratch' | null;
  taskType: TaskType | 'other';
  typeGuessed: boolean;
  model: string | null;
  tableModel: string | null;
  via: 'route' | 'hand' | null;
  closedAt?: number;
  closedFinalAt?: number;
  closedBy?: 'janitor' | 'user';
  closedHow: CloseHow | 'janitor' | null;
  lastEventAt?: number;
  pr: PrValue | null;
  blocks: number;
  parks?: number;
  wakes?: number;
  parkedMs?: number;
  resumedGapMs?: number;
  stoppedAtCloseMs?: number;
}

export type OutcomeUpdate = { room: string; createdAt: number; pr: PrValue; prSeenAt: number };

export function parseOutcomeLine(text: string): { close: Outcome } | { update: OutcomeUpdate } | { skip: SkipReason } {
  if (Buffer.byteLength(text, 'utf8') > OUTCOMES.readLineBytes) return { skip: 'too long' };
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    return { skip: 'not JSON' };
  }
  if (typeof json !== 'object' || json === null || Array.isArray(json)) return { skip: 'not JSON' };
  const o = json as Record<string, unknown>;
  if (o.v !== undefined && o.v !== 2) return { skip: 'version' };
  const room = o.room;
  const createdAt = num(o.createdAt);
  if (typeof room !== 'string' || createdAt === undefined) return { skip: 'fields' };
  if (o.update !== undefined) {
    const pr = prOf(o.update === 'pr' ? o.pr : undefined);
    const prSeenAt = num(o.prSeenAt);
    return pr === null || prSeenAt === undefined ? { skip: 'fields' } : { update: { room, createdAt, pr, prSeenAt } };
  }
  const v = o.v === 2 ? 2 : 1;
  const pr = prOf(o.pr);
  const closedBy = o.closedBy === 'janitor' || o.closedBy === 'user' ? o.closedBy : undefined;
  const optional = (k: string): number | undefined => num(o[k]);
  const out: Outcome = {
    v,
    room,
    createdAt,
    project: typeof o.project === 'string' ? Array.from(o.project).slice(0, OUTCOMES.projectChars).join('') : null,
    kind: o.kind === 'code' || o.kind === 'scratch' ? o.kind : null,
    taskType: isTaskType(o.taskType) ? o.taskType : 'other',
    typeGuessed: o.typeGuessed === true,
    model: modelOf(o.model),
    tableModel: v === 2 ? modelOf(o.tableModel) : null,
    via: v === 2 && (o.via === 'route' || o.via === 'hand') ? o.via : null,
    closedHow: v === 2 ? (HOWS.includes(o.closedHow as string) ? (o.closedHow as CloseHow) : null) : derivedHow(closedBy, pr),
    pr,
    blocks: num(o.blocks) ?? 0,
  };
  const set = <K extends 'closedAt' | 'closedFinalAt' | 'lastEventAt' | 'parks' | 'wakes' | 'parkedMs' | 'resumedGapMs' | 'stoppedAtCloseMs'>(k: K) => {
    const n = optional(k);
    if (n !== undefined) out[k] = n;
  };
  set('closedAt');
  if (closedBy !== undefined) out.closedBy = closedBy;
  if (v === 2) for (const k of ['closedFinalAt', 'lastEventAt', 'parks', 'wakes', 'parkedMs', 'resumedGapMs', 'stoppedAtCloseMs'] as const) set(k);
  return { close: out };
}

export type Parsed = ReturnType<typeof parseOutcomeLine>;

const HOWS: readonly string[] = ['hand', 'idle', 'stopped', 'merged', 'pr-closed'];
const PRS: readonly string[] = ['OPEN', 'MERGED', 'CLOSED'];
const num = (v: unknown): number | undefined => (typeof v === 'number' && Number.isFinite(v) ? v : undefined);
const modelOf = (v: unknown): string | null => (typeof v === 'string' && MODEL.test(v) ? v : null);
const prOf = (v: unknown): PrValue | null => (typeof v === 'string' && PRS.includes(v) ? (v as PrValue) : null);

function derivedHow(by: 'janitor' | 'user' | undefined, pr: PrValue | null): Outcome['closedHow'] {
  if (by === 'user') return 'hand';
  if (by !== 'janitor') return null;
  return pr === 'MERGED' ? 'merged' : pr === 'CLOSED' ? 'pr-closed' : 'janitor';
}

export function joinOutcomes(parsed: Parsed[]): { outcomes: Outcome[]; orphans: number } {
  const key = (room: string, createdAt: number): string => JSON.stringify([room, createdAt]);
  const closes = new Map<string, Outcome>();
  const newest = new Map<string, { pr: PrValue; prSeenAt: number }>();
  let orphans = 0;
  const updates: OutcomeUpdate[] = [];
  for (const p of parsed) {
    if ('close' in p) {
      const k = key(p.close.room, p.close.createdAt);
      closes.delete(k);
      closes.set(k, p.close);
    } else if ('update' in p) updates.push(p.update);
  }
  for (const u of updates) {
    const k = key(u.room, u.createdAt);
    if (!closes.has(k)) {
      orphans++;
      continue;
    }
    const seen = newest.get(k);
    if (seen === undefined || u.prSeenAt >= seen.prSeenAt) newest.set(k, { pr: u.pr, prSeenAt: u.prSeenAt });
  }
  const outcomes = [...closes].map(([k, o]) => {
    const n = newest.get(k);
    return n === undefined ? o : { ...o, pr: n.pr };
  });
  return { outcomes, orphans };
}

export function spanMs(o: Outcome): number | undefined {
  if (o.v === 1 || o.lastEventAt === undefined || o.lastEventAt < o.createdAt) return undefined;
  const span = o.lastEventAt - o.createdAt - (o.resumedGapMs ?? 0);
  return span < 0 ? undefined : span;
}

export interface OutcomeRead {
  outcomes: Outcome[];
  read: number;
  skipped: Partial<Record<SkipReason, number>>;
  orphans: number;
  rotated: boolean;
  warning?: string;
}

// Opened without blocking and checked to be a file after opening: a FIFO put there must not hang a reader.
// The newest `cap` bytes; a cut that lands mid-line drops that line's tail, one that lands on a line start keeps it.
function readTail(path: string, cap: number): Buffer | undefined {
  let fd: number | undefined;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW);
    const st = fstatSync(fd);
    if (!st.isFile()) throw new Error('not a regular file');
    const cut = Math.max(0, st.size - cap);
    const from = Math.max(0, cut - 1);
    const buf = Buffer.alloc(st.size - from);
    let got = 0;
    while (got < buf.length) {
      const n = readSync(fd, buf, got, buf.length - got, from + got);
      if (n === 0) break;
      got += n;
    }
    const data = buf.subarray(0, got);
    if (cut === 0) return data;
    if (data[0] === 0x0a) return data.subarray(1);
    const nl = data.indexOf(0x0a, 1);
    return nl === -1 ? Buffer.alloc(0) : data.subarray(nl + 1);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw e;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

export function readOutcomes(env: NodeJS.ProcessEnv = process.env, opts: { capBytes?: number } = {}): OutcomeRead {
  const cap = opts.capBytes ?? OUTCOMES.readCapBytes;
  const file = outcomesFile(env);
  const parsed: Parsed[] = [];
  const skipped: OutcomeRead['skipped'] = {};
  let read = 0;
  let rotated = false;
  try {
    for (const path of [`${file}.1`, file]) {
      const data = readTail(path, cap);
      if (data === undefined) continue;
      if (path !== file) rotated = true;
      for (const raw of data.toString('utf8').split('\n')) {
        if (raw.trim() === '') continue;
        const p = parseOutcomeLine(raw);
        read++;
        if ('skip' in p) skipped[p.skip] = (skipped[p.skip] ?? 0) + 1;
        else parsed.push(p);
      }
    }
  } catch (e) {
    const why = (e as NodeJS.ErrnoException).code ?? (e as Error).message;
    return { outcomes: [], read: 0, skipped: {}, orphans: 0, rotated: false, warning: `outcomes unreadable: ${String(why).split('\n')[0]}` };
  }
  return { ...joinOutcomes(parsed), read, skipped, rotated };
}
