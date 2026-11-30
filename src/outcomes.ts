import { appendFileSync, chmodSync, closeSync, mkdirSync, openSync, readSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { HookLine } from './events.js';
import { maitreHome, roomDir } from './paths.js';
import { isStartingNote } from './room-state.js';
import type { RoomRecord } from './rooms.js';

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

// One line per closed room. `rec` is the record as its close wrote it (closedAt and closedBy set).
export function appendOutcome(rec: RoomRecord, extra: { pr: string | null; blocks: number }, env: NodeJS.ProcessEnv = process.env): void {
  const line = {
    room: rec.room,
    project: typeof rec.project === 'string' ? rec.project : null,
    kind: rec.kind,
    taskType: typeof rec.taskType === 'string' ? rec.taskType : null,
    model: rec.model,
    createdAt: rec.createdAt,
    closedAt: rec.closedAt,
    closedBy: rec.closedBy,
    pr: extra.pr,
    blocks: extra.blocks,
  };
  const file = outcomesFile(env);
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  appendFileSync(file, JSON.stringify(line) + '\n', { mode: 0o600 });
  chmodSync(file, 0o600);
}
