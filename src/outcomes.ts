import { closeSync, constants, fchmodSync, fstatSync, lstatSync, mkdirSync, openSync, readSync, renameSync, writeSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { HookLine } from './events.js';
import { tryFileLock } from './file-lock.js';
import { warnOnce } from './floors.js';
import { maitreHome, roomDir, roomSlug } from './paths.js';
import { message } from './pending.js';
import type { PrState } from './pr-state.js';
import { MODEL } from './room-open.js';
import { isStartingNote } from './room-state.js';
import { addTally, tallyOf, type RoomRecord } from './rooms.js';
import { isTaskType } from './task-types.js';

export const OUTCOMES = {
  followMs: 14 * 24 * 60 * 60 * 1000,
  followFailures: 10,
  followFailGapMs: 60 * 60 * 1000,
  rotateBytes: 1024 * 1024,
  readCapBytes: 1.5 * 1024 * 1024,
  readLineBytes: 4096,
  writeLineBytes: 2048,
  sample: 5,
  projectChars: 100,
} as const;

const READ_CHUNK = 64 * 1024;
// Hook lines are capped far below this, as in the event tail: a longer line is not ours.
const MAX_LINE = 1024 * 1024;

export function outcomesFile(env: NodeJS.ProcessEnv = process.env): string {
  return join(maitreHome(env), 'state', 'outcomes.jsonl');
}

// A block, or the first line of an opening: its Claude's SessionStart, or maître's starting note when a
// folder-trust question holds the session back.
function kindOf(line: string): { block: boolean; ts?: number; opens?: number } {
  if (!line.includes('PermissionRequest') && !line.includes('MaitreStatus') && !line.includes('SessionStart')) return { block: false };
  let v: unknown;
  try {
    v = JSON.parse(line);
  } catch {
    return { block: false };
  }
  if (typeof v !== 'object' || v === null || Array.isArray(v)) return { block: false };
  const l = v as Pick<HookLine, 'event' | 'status' | 'starting' | 'ts'>;
  const ts = typeof l.ts === 'number' ? l.ts : undefined;
  if (l.event === 'PermissionRequest') return { block: true, ...(ts !== undefined ? { ts } : {}) };
  if (l.event === 'SessionStart') return { block: false, ...(ts !== undefined ? { opens: ts } : {}) };
  if (l.event !== 'MaitreStatus' || l.status !== 'blocked') return { block: false };
  return isStartingNote(l) ? { block: false, ...(ts !== undefined ? { opens: ts } : {}) } : { block: true, ...(ts !== undefined ? { ts } : {}) };
}

// How long before its record an opening's first lines can be: its tab's start and the folder-trust wait.
const OPEN_LEAD_MS = 60_000;

// The room's events.jsonl, a chunk at a time. With `openedAt` (the record's createdAt), only the blocks of that
// opening count: a reopened name keeps its folder and the lines of earlier openings. An opening's first lines can
// come up to OPEN_LEAD_MS before its record, or after it when no trust step was waited on. So a block counts from
// OPEN_LEAD_MS before `openedAt`, and after the opening's last SessionStart or starting note in that lead; the ones
// after `openedAt` (a wake, a /clear) never cut it.
export function countBlocks(room: string, env: NodeJS.ProcessEnv = process.env, openedAt?: number): number {
  let fd: number;
  try {
    fd = openSync(join(roomDir(room, env), 'events.jsonl'), 'r');
  } catch {
    return 0;
  }
  let count = 0;
  try {
    const buf = Buffer.alloc(READ_CHUNK);
    let partial: Buffer[] = [];
    let partialLen = 0;
    let skipping = false;
    const take = (line: Buffer) => {
      if (!skipping) {
        const k = kindOf(line.toString('utf8'));
        const lead = openedAt === undefined ? -Infinity : openedAt - OPEN_LEAD_MS;
        if (k.block && (k.ts ?? Infinity) >= lead) count++;
        else if (openedAt !== undefined && k.opens !== undefined && k.opens >= lead && k.opens <= openedAt) count = 0;
      }
      skipping = false;
      partial = [];
      partialLen = 0;
    };
    for (let n = readSync(fd, buf, 0, READ_CHUNK, null); n > 0; n = readSync(fd, buf, 0, READ_CHUNK, null)) {
      let start = 0;
      for (let nl = buf.indexOf(0x0a); nl !== -1 && nl < n; nl = buf.indexOf(0x0a, start)) {
        const piece = buf.subarray(start, nl);
        take(partialLen === 0 ? piece : Buffer.concat([...partial, piece]));
        start = nl + 1;
      }
      if (start < n && !skipping) {
        partial.push(Buffer.from(buf.subarray(start, n)));
        partialLen += n - start;
        if (partialLen > MAX_LINE) {
          partial = [];
          partialLen = 0;
          skipping = true;
        }
      }
    }
    if (partialLen > 0) take(Buffer.concat(partial));
  } finally {
    closeSync(fd);
  }
  return count;
}

// The record as a close leaves it, and how long its Claude had been stopped: since its park, or since the
// room was found dead.
export function finalClose(fresh: RoomRecord, by: 'janitor' | 'user', now: number, stopped: boolean): { record: RoomRecord; stoppedAtCloseMs: number } {
  const { seat, pending: _p, couch: _c, ...rest } = fresh;
  const releasedAt = num(seat?.releasedAt);
  let record: RoomRecord = { ...rest, closedAt: fresh.closedAt ?? now, closedFinalAt: now, closedBy: by };
  if (releasedAt !== null) record = addTally(record, { parkedMs: now - releasedAt });
  const since = releasedAt ?? num(fresh.closedAt) ?? now;
  return { record, stoppedAtCloseMs: stopped ? Math.max(0, now - since) : 0 };
}

export type CloseHow = 'hand' | 'idle' | 'stopped' | 'merged' | 'pr-closed';

export interface CloseFacts {
  closedHow: CloseHow;
  closedFinalAt: number;
  lastEventAt?: number;
  pr: PrState['state'] | null;
  blocks: number;
  stoppedAtCloseMs: number;
}

const HOWS: readonly string[] = ['hand', 'idle', 'stopped', 'merged', 'pr-closed'];
const PR_STATES: readonly string[] = ['OPEN', 'MERGED', 'CLOSED'];

const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);
const modelOf = (v: unknown): string | null => (typeof v === 'string' && MODEL.test(v) ? v : null);
const prOf = (v: unknown): PrState['state'] | null => (typeof v === 'string' && PR_STATES.includes(v) ? (v as PrState['state']) : null);

// A hand-edited record can hold anything: every field is bounded here so the line always fits writeLineBytes.
function slugged(room: unknown): string {
  try {
    return typeof room === 'string' ? roomSlug(room) : '';
  } catch {
    return '';
  }
}

export function buildCloseLine(rec: RoomRecord, f: CloseFacts): Record<string, unknown> {
  const tally = tallyOf(rec);
  return {
    v: 2,
    room: slugged(rec.room),
    project: typeof rec.project === 'string' ? Array.from(rec.project).slice(0, OUTCOMES.projectChars).join('') : null,
    kind: rec.kind === 'code' ? 'code' : 'scratch',
    taskType: isTaskType(rec.taskType) ? rec.taskType : 'other',
    ...(rec.typeGuessed === true ? { typeGuessed: true } : {}),
    model: modelOf(rec.model),
    tableModel: modelOf(rec.tableModel),
    via: rec.via === 'route' || rec.via === 'hand' ? rec.via : null,
    createdAt: num(rec.createdAt),
    closedAt: num(rec.closedAt),
    closedFinalAt: num(f.closedFinalAt),
    closedBy: rec.closedBy === 'janitor' || rec.closedBy === 'user' ? rec.closedBy : null,
    closedHow: HOWS.includes(f.closedHow) ? f.closedHow : null,
    lastEventAt: num(f.lastEventAt),
    pr: prOf(f.pr),
    blocks: num(f.blocks),
    parks: tally.parks,
    wakes: tally.wakes,
    parkedMs: tally.parkedMs,
    resumedGapMs: tally.resumedGapMs,
    stoppedAtCloseMs: num(f.stoppedAtCloseMs),
  };
}

export function buildUpdateLine(u: { room: string; createdAt: number; pr: PrState['state']; prSeenAt: number }): Record<string, unknown> {
  return { v: 2, update: 'pr', room: slugged(u.room), createdAt: num(u.createdAt), pr: prOf(u.pr), prSeenAt: num(u.prSeenAt) };
}

// Throws on a refusal or an I/O error; the caller warns. O_NOFOLLOW: a symlink planted as the file is never written
// through. O_NONBLOCK: a FIFO with no reader fails the open instead of blocking the process.
export function appendOutcomeLine(obj: object, env: NodeJS.ProcessEnv = process.env, opts: { rotateBytes?: number } = {}): void {
  const buf = Buffer.from(JSON.stringify(obj) + '\n', 'utf8');
  if (buf.length > OUTCOMES.writeLineBytes) throw new Error('outcome line over 2 KB');
  const file = outcomesFile(env);
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  const rotateBytes = opts.rotateBytes ?? OUTCOMES.rotateBytes;
  const big = (): boolean => {
    try {
      const st = lstatSync(file);
      return st.isFile() && st.size > rotateBytes;
    } catch {
      return false;
    }
  };
  // One rotation at a time; while another process holds the lock, or when the rotation fails, the line goes to the current file.
  try {
    if (big()) {
      tryFileLock(`${file}.lock`, () => {
        if (big()) renameSync(file, `${file}.1`);
      }, { waitMs: 200 });
    }
  } catch (err) {
    warnOnce(`could not rotate ${file}: ${message(err)}`);
  }
  const fd = openSync(file, constants.O_WRONLY | constants.O_APPEND | constants.O_CREAT | constants.O_NOFOLLOW | constants.O_NONBLOCK, 0o600);
  try {
    if (!fstatSync(fd).isFile()) throw new Error(`${file} is not a regular file`);
    fchmodSync(fd, 0o600);
    if (writeSync(fd, buf) !== buf.length) throw new Error('outcome line not fully written');
  } finally {
    closeSync(fd);
  }
}
