import { existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { readJson, writeJsonAtomic } from './config.js';
import { withFileLock } from './file-lock.js';
import { roomDir, roomsRoot } from './paths.js';
import type { PrState } from './pr-state.js';
import type { HerdrHandle, TerminalHandle, TmuxHandle } from './room-backend.js';

export interface Tally {
  parks: number;
  wakes: number;
  parkedMs: number;
  resumedGapMs: number;
}

// The PR follow-up after the close: the last check, the PR state it saw, the gh or git failures counted since the
// last successful check (at most one an hour), and when the last one was counted. The close writes lastState as the
// baseline, the PR its line recorded: null is "no PR yet", while no lastState at all is a room closed before that,
// whose follow-up still compares against pr.json.
export interface Follow {
  lastAt?: number;
  lastState?: PrState['state'] | null;
  failures?: number;
  lastFailAt?: number;
  done?: true;
}

export interface RoomRecord {
  room: string;
  project?: string;
  kind: 'code' | 'scratch';
  dir: string;
  branch?: string;
  model: string;
  taskType: string;
  // Where the room runs: at most one of the three (backendFor). None of them reads as herdr.
  herdr?: HerdrHandle;
  tmux?: TmuxHandle;
  terminal?: TerminalHandle;
  createdAt: number;
  closedAt?: number;
  closedFinalAt?: number;
  closedBy?: 'janitor' | 'user';
  couch?: { since: number; reasons: string[] };
  // A room found not running with something pending: why the janitor leaves it alone (a dead room is
  // never on the couch, which is for running rooms).
  pending?: { since: number; reasons: string[] };
  // Claude stopped to free the seat; the tab is gone, the worktree, branch and session stay. `run`: the run
  // of the tab whose Claude the park stopped, whose exit line alone says that Claude is gone.
  seat?: { releasedAt: number; session: string; run?: string };
  // The `--run` id of the command in the room's tab (every open and wake names one).
  run?: string;
  // The Claude Code session that ran the open: the lounge seats it in the floor's armchair.
  openedBy?: { session: string };
  // The queuedAt of the queue entry the doorman opened this room from.
  fromQueue?: number;
  // Set on every open since rooms could be woken, and on a room found running: a room closed by hand
  // before M3a has only closedAt, like one whose Claude died, and is never offered for waking.
  resumable?: true;
  via?: 'route' | 'hand';
  // A commis: the room that opened it with `maitre crew spawn`. The record is the ledger: only a spawn or an adopt writes it.
  parent?: string;
  // What a commis told its chef with `maitre crew report`; its cooling time runs from `at`.
  report?: { at: number; text: string };
  // Opened by `maitre correct`: its PR enters the pass but is always held for the owner.
  origin?: 'correct';
  tableModel?: string | null;
  typeGuessed?: true;
  tally?: Tally;
  follow?: Follow;
}

function roomFile(room: string, env: NodeJS.ProcessEnv): string {
  return join(roomDir(room, env), 'room.json');
}

// Only the room name is required: readers already check the other fields they use.
const asRecord = (v: unknown): RoomRecord | undefined =>
  typeof v === 'object' && v !== null && !Array.isArray(v) && typeof (v as RoomRecord).room === 'string' ? (v as RoomRecord) : undefined;

export function readRoom(room: string, env: NodeJS.ProcessEnv = process.env): RoomRecord | undefined {
  return asRecord(readJson(roomFile(room, env)));
}

// Every write of a record happens under its short lock, so a patch (a read, then a write) never drops a
// field another process wrote in between (a close's closedBy, a reopen's new record).
const underLock = <T>(room: string, env: NodeJS.ProcessEnv, fn: () => T): T => withFileLock(`${roomFile(room, env)}.lock`, fn);

export function writeRoom(rec: RoomRecord, env: NodeJS.ProcessEnv = process.env): void {
  underLock(rec.room, env, () => writeJsonAtomic(roomFile(rec.room, env), rec));
}

export function listRooms(env: NodeJS.ProcessEnv = process.env): RoomRecord[] {
  const root = roomsRoot(env);
  let names: string[];
  try {
    names = readdirSync(root);
  } catch {
    return [];
  }
  const out: RoomRecord[] = [];
  for (const name of names.sort()) {
    const file = join(root, name, 'room.json');
    if (!existsSync(file)) continue;
    try {
      const rec = readJson(file);
      if (typeof rec === 'object' && rec !== null && !Array.isArray(rec)) out.push(rec as RoomRecord);
    } catch {
      continue;
    }
  }
  return out;
}

// The record still names the same opening of the room: a reopen writes a new createdAt and tab.
export function sameRoom(a: RoomRecord | undefined, b: RoomRecord): a is RoomRecord {
  return a !== undefined && a.createdAt === b.createdAt && a.herdr?.workspaceId === b.herdr?.workspaceId && a.tmux?.windowId === b.tmux?.windowId && a.terminal?.run === b.terminal?.run;
}

// Read-modify-write against the record on disk, so a close or reopen in between is never overwritten.
// A patch that returns the record unchanged writes nothing.
export function patchRoom(rec: RoomRecord, patch: (r: RoomRecord) => RoomRecord, env: NodeJS.ProcessEnv = process.env): RoomRecord {
  return underLock(rec.room, env, () => {
    const fresh = readRoom(rec.room, env);
    if (!sameRoom(fresh, rec)) return rec;
    const next = patch(fresh);
    if (next !== fresh) writeJsonAtomic(roomFile(rec.room, env), next);
    return next;
  });
}

export type Parked = { since: number; reasons: string[] };

// A couch (or pending) as written by the janitor; anything else is ignored.
export function parked(v: unknown): Parked | undefined {
  if (typeof v !== 'object' || v === null || Array.isArray(v)) return undefined;
  const c = v as Record<string, unknown>;
  if (typeof c.since !== 'number' || !Number.isFinite(c.since) || !Array.isArray(c.reasons)) return undefined;
  return { since: c.since, reasons: c.reasons.filter((r): r is string => typeof r === 'string') };
}

// A couch holds only while the room stays at rest (ready, coffee, or whisky: delivered a PR) with no
// event after it was set. The janitor's resting states.
export function couchHolds(c: Parked, state: string, lastEventAt: number | undefined): boolean {
  return (state === 'ready' || state === 'coffee' || state === 'whisky') && (lastEventAt ?? -Infinity) <= c.since;
}

const count = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) ? v : 0);

export function tallyOf(rec: Pick<RoomRecord, 'tally'>): Tally {
  const t: Partial<Record<keyof Tally, unknown>> = typeof rec.tally === 'object' && rec.tally !== null ? rec.tally : {};
  return { parks: count(t.parks), wakes: count(t.wakes), parkedMs: count(t.parkedMs), resumedGapMs: count(t.resumedGapMs) };
}

export function addTally(rec: RoomRecord, d: Partial<Tally>): RoomRecord {
  const t = tallyOf(rec);
  const add = (k: keyof Tally): number => t[k] + Math.max(0, count(d[k]));
  return { ...rec, tally: { parks: add('parks'), wakes: add('wakes'), parkedMs: add('parkedMs'), resumedGapMs: add('resumedGapMs') } };
}

const PR_STATES: readonly string[] = ['OPEN', 'MERGED', 'CLOSED'];

// A hand-edited follow can hold anything: what is not a finite number or a PR state is dropped.
export function followOf(rec: Pick<RoomRecord, 'follow'>): { lastAt?: number; lastState?: PrState['state'] | null; failures: number; lastFailAt?: number; done: boolean } {
  const f: Partial<Record<keyof Follow, unknown>> = typeof rec.follow === 'object' && rec.follow !== null && !Array.isArray(rec.follow) ? rec.follow : {};
  const { lastAt, lastState, lastFailAt } = f;
  return {
    ...(typeof lastAt === 'number' && Number.isFinite(lastAt) ? { lastAt } : {}),
    ...(lastState === null || (typeof lastState === 'string' && PR_STATES.includes(lastState)) ? { lastState: lastState as PrState['state'] | null } : {}),
    failures: Math.max(0, count(f.failures)),
    ...(typeof lastFailAt === 'number' && Number.isFinite(lastFailAt) ? { lastFailAt } : {}),
    done: f.done === true,
  };
}
