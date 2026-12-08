import { isActive, roomActivity } from './activity.js';
import { settings } from './config.js';
import { backendFor, windowsFor } from './room-backend.js';
import { logDecision } from './janitor.js';
import { memoryHold } from './memory.js';
import { roomSlug } from './paths.js';
import { roomPr } from './pr-state.js';
import {
  dropUnderLock,
  liveReservations,
  pruneReservations,
  readFailed,
  readQueue,
  reserveUnderLock,
  RoomOpening,
  withQueueLock,
  writeFailed,
  writeQueue,
  type QueueEntry,
  type Reservation,
} from './queue.js';
import { readRequests } from './requests.js';
import { deliverToRoom, describeDelivery, type Delivered, isRecord, openRoom, probeRoom, readEventsTail } from './room-open.js';
import { canWake, stillStarting, wakeRoom } from './wake.js';
import { listRooms, readRoom, type RoomRecord } from './rooms.js';
import { withMinutes } from './minutes.js';
import type { Route } from './router.js';

export { appendToQueued, queuedRooms, readFailed, readQueue, RoomOpening, withQueueLock, type QueueEntry } from './queue.js';

// Failed opens in a row before a queued room leaves the queue for queue-failed.json.
export const MAX_ATTEMPTS = 3;
// A queued room whose open failed is tried again at most this often, however often the doorman is woken.
export const RETRY_MS = 60_000;

// An odd or future stamp (a clock set back) does not hold a room back.
function backingOff(e: QueueEntry, now: number): boolean {
  const at = e.lastAttemptAt;
  return typeof at === 'number' && Number.isFinite(at) && at <= now && now - at < RETRY_MS;
}

// 'running': the name's queue entry was already opened by the doorman; the caller delivers to that room.
export type Admitted = { kind: 'open'; release: () => void } | { kind: 'queued'; position: number } | { kind: 'running' };

interface Probe {
  names: Set<string>;
  at: number;
  // There are active rooms and none can be parked (that types) or closed (that reads) by maître.
  stuck: boolean;
}

export const WAITS_FOR_USER = 'waits for you to end a room';

const firstLine = (s: string): string => s.split('\n').map((l) => l.trim()).find((l) => l !== '') ?? '';
const message = (err: unknown): string => firstLine(err instanceof Error ? err.message : String(err)) || 'unknown error';

// The active rooms as herdr sees them. Asked before taking the queue lock: herdr is never called under it.
async function probeActive(env: NodeJS.ProcessEnv): Promise<Probe> {
  const at = Date.now();
  const names = new Set<string>();
  let stuck = true;
  const candidates = listRooms(env)
    .filter(isRecord)
    .map((rec) => ({ rec, activity: roomActivity(rec.room, env), pr: rec.kind === 'code' ? roomPr(rec, env) : undefined }))
    .filter(({ rec, activity, pr }) => isActive(rec, activity, true, pr));
  if (candidates.length > 0) {
    const windows = await windowsFor(
      candidates.map((c) => c.rec),
      async (backend) => {
        await backend.ready(env);
        return backend.list();
      },
    );
    for (const { rec, activity, pr } of candidates) {
      if (!isActive(rec, activity, (await probeRoom(rec, windows, env)) !== 'not running', pr)) continue;
      names.add(rec.room);
      const { canRead, canType } = backendFor(rec);
      if (canRead || canType) stuck = false;
    }
  }
  return { names, at, stuck: stuck && names.size > 0 };
}

// Disk only, so it runs under the lock: a room opened since the probe has its record but may have
// dropped its reservation already, so it counts too. A name counts once.
function seatsTaken(probe: Probe, live: Reservation[], env: NodeJS.ProcessEnv): number {
  const names = new Set(probe.names);
  for (const rec of listRooms(env)) {
    if (isRecord(rec) && rec.closedBy === undefined && typeof rec.createdAt === 'number' && rec.createdAt >= probe.at) names.add(rec.room);
  }
  for (const r of live) names.add(r.room);
  return names.size;
}

// What the sidewalk says of the queue; only `hold` keeps a free seat from being taken.
const waitingReason = (hold: string | undefined, full: boolean, probe: Probe): string | undefined => hold ?? (full && probe.stuck ? WAITS_FOR_USER : undefined);

export async function activeCount(env: NodeJS.ProcessEnv = process.env): Promise<number> {
  return seatsTaken(await probeActive(env), liveReservations(env), env);
}

const opening = (room: string) => new RoomOpening(room);

// With no seat taken the room is seated whatever the memory says: nothing of maître's would free any, and the
// queue would wait for good.
const seatHold = (taken: number, env: NodeJS.ProcessEnv): string | undefined => (taken === 0 ? undefined : memoryHold(env));

// A free seat → the `opening` reservation is written and the caller opens the room outside the lock,
// then calls `release`, on success and on failure. No seat → the room joins the queue.
export async function admit(
  route: Route,
  requestIds: string[],
  env: NodeJS.ProcessEnv = process.env,
  deps: { afterProbe?: () => void | Promise<void> } = {},
): Promise<Admitted> {
  const room = roomSlug(route.room.name);
  if (requestIds.length === 0) throw new Error(`nothing to queue for ${room}: no request ids`);
  const { capacity } = settings(env);
  const probe = await probeActive(env);
  const waiting = queuedEntry(room, env);
  const opened = waiting !== undefined && (await runningHead(waiting, env)) === 'ours' ? waiting : undefined;
  await deps.afterProbe?.();
  return withQueueLock(env, (): Admitted => {
    const live = pruneReservations(env);
    if (live.some((r) => r.room === room)) throw opening(room);
    const queue = readQueue(env);
    const i = queue.findIndex((e) => e.room === room);
    if (i >= 0) {
      const e = queue[i];
      if ((e.route.project ?? null) !== (route.project ?? null)) throw new Error(`a room named ${room} already waits for a seat in ${e.route.project ?? 'scratch'}`);
      // Opened by the doorman from this entry, which a failed settle left behind: the entry is done.
      if (opened !== undefined && sameEntry(e, opened)) {
        queue.splice(i, 1);
        writeQueue(queue, env);
        return { kind: 'running' };
      }
      const added = requestIds.filter((id) => !e.requestIds.includes(id));
      if (added.length > 0) {
        e.requestIds.push(...added);
        writeQueue(queue, env);
      }
      return { kind: 'queued', position: i + 1 };
    }
    // FIFO: with anyone waiting, a newcomer waits behind them and the doorman opens the head first.
    const taken = seatsTaken(probe, live, env);
    const hold = seatHold(taken, env);
    if (queue.length === 0 && taken < capacity && hold === undefined) return { kind: 'open', release: reserveUnderLock(room, env) };
    const waiting = waitingReason(hold, taken >= capacity, probe);
    queue.push({ room, requestIds: [...requestIds], route, queuedAt: Date.now(), attempts: 0, ...(waiting !== undefined ? { waiting } : {}) });
    writeQueue(queue, env);
    return { kind: 'queued', position: queue.length };
  });
}

export async function openQueued(entry: QueueEntry, env: NodeJS.ProcessEnv = process.env): Promise<unknown> {
  const r = entry.route;
  return openRoom(
    {
      name: entry.room,
      ...(typeof r.project === 'string' ? { project: r.project } : {}),
      model: r.model,
      taskType: r.taskType,
      brief: withMinutes(readRequests(entry.requestIds, env), r.continues, r.project, env),
      fromQueue: entry.queuedAt,
      via: 'route',
      tableModel: r.model,
      typeGuessed: r.typeGuessed === true,
    },
    env,
  );
}

const isObject = (v: unknown): v is RoomRecord => typeof v === 'object' && v !== null && !Array.isArray(v);

const sameEntry = (a: QueueEntry, b: QueueEntry) => a.room === b.room && a.queuedAt === b.queuedAt;

// The head's name is registered and running. Opened by the doorman from this very entry (an earlier
// tick that could not take it off the queue): its requests are in that room. Anything else opened that
// name: the requests reached no room, so the entry is kept in queue-failed.json.
export function queuedEntry(room: string, env: NodeJS.ProcessEnv): QueueEntry | undefined {
  try {
    return readQueue(env).find((e) => e.room === room);
  } catch {
    return undefined;
  }
}

export async function runningHead(entry: QueueEntry, env: NodeJS.ProcessEnv): Promise<'ours' | 'other' | undefined> {
  const rec = readRoom(entry.room, env);
  if (!isObject(rec) || !isRecord(rec) || rec.closedBy !== undefined) return undefined;
  await backendFor(rec).ready(env);
  if ((await probeRoom(rec, undefined, env)) === 'not running') return undefined;
  return rec.fromQueue === entry.queuedAt ? 'ours' : 'other';
}

export const OPENED_OUTSIDE = 'opened outside the queue';

// Under the lock, once the open is over: the entry leaves the queue, or its failure is counted.
function settle(entry: QueueEntry, error: string | undefined, now: number, env: NodeJS.ProcessEnv): 'opened' | 'retry' | QueueEntry {
  dropUnderLock(entry.room, env);
  const queue = readQueue(env);
  const i = queue.findIndex((e) => sameEntry(e, entry));
  if (error === undefined) {
    if (i >= 0) {
      queue.splice(i, 1);
      writeQueue(queue, env);
    }
    return 'opened';
  }
  if (i < 0) return 'retry';
  const e = { ...queue[i], attempts: queue[i].attempts + 1, lastError: error, lastAttemptAt: now };
  if (e.attempts < MAX_ATTEMPTS) {
    queue[i] = e;
    writeQueue(queue, env);
    return 'retry';
  }
  writeFailed([...readFailed(env), { ...e, failedAt: Date.now() }], env);
  queue.splice(i, 1);
  writeQueue(queue, env);
  return e;
}

// A queued room that left the queue for queue-failed.json: its requests reached no room.
export interface GaveUp {
  room: string;
  requestIds: string[];
  reason: string;
}

export interface DoormanResult {
  opened: string[];
  gaveUp: GaveUp[];
}

// Opens the oldest queued rooms while seats are free, one at a time. A failed head stays at the head
// (retried a minute later at the earliest) until its third failure in a row moves it to queue-failed.json.
export async function doormanTick(
  env: NodeJS.ProcessEnv = process.env,
  // stopped: the lounge is stopping; no room is opened after it says so.
  deps: { open?: (entry: QueueEntry, env: NodeJS.ProcessEnv) => Promise<unknown>; now?: () => number; stopped?: () => boolean } = {},
): Promise<DoormanResult> {
  const out: DoormanResult = { opened: [], gaveUp: [] };
  try {
    await tick(out, env, deps.open ?? openQueued, deps.now ?? Date.now, deps.stopped ?? (() => false));
    return out;
  } catch (err) {
    // What already happened is reported; the error comes back on the next tick.
    if (out.opened.length > 0 || out.gaveUp.length > 0) return out;
    throw err;
  }
}

async function tick(
  out: DoormanResult,
  env: NodeJS.ProcessEnv,
  open: (entry: QueueEntry, env: NodeJS.ProcessEnv) => Promise<unknown>,
  now: () => number,
  stopped: () => boolean,
): Promise<void> {
  const gaveUp = (e: QueueEntry, reason: string) => {
    logDecision({ room: e.room, decision: 'error', reasons: [reason] }, env);
    out.gaveUp.push({ room: e.room, requestIds: [...e.requestIds], reason });
  };
  for (;;) {
    if (stopped()) return;
    const first = readQueue(env)[0];
    if (first === undefined) return;
    const running = await runningHead(first, env);
    if (running !== undefined) {
      const done = await withQueueLock(env, (): QueueEntry | boolean => {
        const queue = readQueue(env);
        const i = queue.findIndex((e) => sameEntry(e, first));
        if (i < 0) return true;
        // Another process is still opening it: wait for the next tick.
        if (pruneReservations(env).some((r) => r.room === first.room)) return false;
        const [e] = queue.splice(i, 1);
        if (running === 'other') writeFailed([...readFailed(env), { ...e, lastError: OPENED_OUTSIDE, failedAt: Date.now() }], env);
        writeQueue(queue, env);
        return running === 'other' ? e : true;
      });
      if (done === false) return;
      if (done !== true) gaveUp(done, `left the queue: ${OPENED_OUTSIDE}`);
      continue;
    }
    // FIFO: a head waiting out its retry holds the queue.
    if (backingOff(first, now())) return;
    const { capacity } = settings(env);
    const probe = await probeActive(env);
    if (stopped()) return;
    const pick = await withQueueLock(env, () => {
      const head = readQueue(env)[0];
      if (head === undefined || backingOff(head, now())) return undefined;
      const live = pruneReservations(env);
      const taken = seatsTaken(probe, live, env);
      const hold = seatHold(taken, env);
      const queue = readQueue(env);
      const waiting = waitingReason(hold, taken >= capacity, probe);
      if (queue.some((e) => e.waiting !== waiting)) writeQueue(queue.map(({ waiting: _w, ...e }) => ({ ...e, ...(waiting !== undefined ? { waiting } : {}) })), env);
      if (hold !== undefined || live.some((r) => r.room === head.room) || taken >= capacity) return undefined;
      return { entry: head, release: reserveUnderLock(head.room, env) };
    });
    if (pick === undefined) return;
    let error: string | undefined;
    try {
      await open(pick.entry, env);
    } catch (err) {
      error = message(err);
    }
    let outcome: ReturnType<typeof settle>;
    try {
      outcome = await withQueueLock(env, () => settle(pick.entry, error, now(), env));
    } finally {
      pick.release();
    }
    if (outcome === 'opened') out.opened.push(pick.entry.room);
    else if (outcome === 'retry') return;
    else gaveUp(outcome, `left the queue after ${MAX_ATTEMPTS} failed opens: ${error}`);
  }
}

export const INTERRUPTED = 'maître: this room was interrupted: its Claude was killed while it worked (out of memory, a crash or a restart). Check what was left half done, then go on.';

export interface WakeAllDeps {
  wake?: typeof wakeRoom;
  deliver?: (room: string, text: string, env: NodeJS.ProcessEnv) => Promise<Delivered>;
}

// Its run left no exit line (killed with it), or one with a failing code. A parked or closed room has none to tell.
function died(rec: RoomRecord, env: NodeJS.ProcessEnv): boolean {
  if (rec.closedBy !== undefined || rec.seat !== undefined || rec.run === undefined || !canWake(rec, env)) return false;
  const exit = [...readEventsTail(rec.room, env)].reverse().find((l) => l.event === 'MaitreExit' && l.run === rec.run);
  return exit === undefined || exit.code !== undefined;
}

// `maitre room wake --all-dead`: one at a time, under the same memory guard as the seats.
export async function wakeAllDead(env: NodeJS.ProcessEnv = process.env, say: (line: string) => void = console.log, deps: WakeAllDeps = {}): Promise<boolean> {
  const wake = deps.wake ?? wakeRoom;
  const deliver = deps.deliver ?? deliverToRoom;
  const dead: string[] = [];
  const candidates = listRooms(env).filter((rec) => isRecord(rec) && died(rec, env));
  if (candidates.length > 0) {
    const windows = await windowsFor(candidates, async (backend) => {
      await backend.ready(env);
      return backend.list(env);
    });
    for (const rec of candidates) {
      if ((await probeRoom(rec, windows, env)) === 'not running' && !stillStarting(rec, windows, env)) dead.push(rec.room);
    }
  }
  if (dead.length === 0) {
    say('no dead rooms');
    return true;
  }
  let ok = true;
  for (const [i, room] of dead.entries()) {
    const hold = seatHold(await activeCount(env), env);
    if (hold !== undefined) {
      say(`stopped: ${hold}; not woken: ${dead.slice(i).join(', ')} (run it again later)`);
      return false;
    }
    try {
      const woken = await wake(room, env, { request: INTERRUPTED });
      for (const line of woken.lines) say(line);
      // A fresh Claude has the note in its brief already; one waiting on you cannot take it.
      if (woken.resumed && !woken.needsYou) {
        const sent = await deliver(room, INTERRUPTED, env);
        say(describeDelivery(room, sent));
        if (sent.result === 'unsent' || sent.result === 'unconfirmed') ok = false;
      }
    } catch (err) {
      ok = false;
      say(`${room}: ${message(err)}`);
    }
  }
  return ok;
}
