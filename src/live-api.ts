import type { IncomingMessage, ServerResponse } from 'node:http';
import { isClosing } from './closing.js';
import { bootId, countsAsActivity, type HookLine } from './events.js';
import { DEFAULTS, loadConfig, passSettings } from './config.js';
import { SCRATCH, openFloors, warnOnce, type Floor, type Warn } from './floors.js';
import { backendFor, foreign } from './room-backend.js';
import type { LoungeAuth, TicketStore } from './lounge-server.js';
import { existsSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { roomDir } from './paths.js';
import { jobFile, readJob, type Job } from './pass.js';
import { shownText } from './pending.js';
import { ownsPr, patchPr, readPr, readsNotice, type PrState } from './pr-state.js';
import { queueFile, readQueue, type QueueEntry } from './queue.js';
import { isRecord } from './room-open.js';
import { couchHolds, parked, readRoom, type RoomRecord } from './rooms.js';
import { DECLARED_TOOL, RoomSessions, isStartingNote, newRun, modelKey, shownBlock, startingOnly, type RoomState } from './room-state.js';
import { safeLine } from './text.js';
import { isSessionId, offersWake, unfinishedClose } from './wake.js';
import { notAllowed } from './lounge-server.js';

const PING_MS = 15_000;
// Unsent bytes a stream may hold: past it the client is dropped, and EventSource reconnects to a fresh snapshot.
const SSE_BACKLOG = 1024 * 1024;
const WATCH_MS = 1_000;
const NOTICE_MAX = 200;
const NAME_MAX = 100;
const DANCES_OVER = new Set(['ready', 'coffee', 'whisky', 'couch', 'parked']);
// How long a room with no record waits in the lobby before it counts under scratch: an open writes room.json
// right after the room's first event, while one run by hand never does.
const START_GRACE_MS = 10_000;
// The only links the lounge is given: the page puts it in an href.
const PR_LINK = /^https:\/\/github\.com\/[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+\/pull\/\d+$/;

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

// EPERM: the pid exists, as another user's.
function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}

// A project or branch name as it goes on the stream, floor keys included.
const shownName = (name: string): string => shownText(name, NAME_MAX);

// A queued room has no events: what the lounge shows comes from its queue entry alone.
function queuedState(e: QueueEntry, position: number): RoomState {
  const project = typeof e.route.project === 'string' && e.route.project !== '' ? shownName(e.route.project) : undefined;
  return {
    room: e.room,
    session: '',
    model: 'unknown',
    state: 'queue',
    since: e.queuedAt,
    updatedAt: e.queuedAt,
    task: '',
    steps: [],
    subagents: [],
    ...(project !== undefined ? { project } : {}),
    kind: project !== undefined ? 'code' : 'scratch',
    queuePosition: position,
    ...(e.waiting !== undefined ? { queueReason: shownText(e.waiting, NAME_MAX) } : {}),
  };
}

// A session that opened rooms of a floor that are not closed: how many, and when it opened the first.
export type Opener = { session: string; rooms: number; since: number };
export type LiveFloor = Floor & { openers?: Opener[] };

// A room whose backend cannot be typed into: an unreadable record is left to fail where it is used.
function cannotType(rec: RoomRecord): boolean {
  try {
    return !backendFor(rec).canType;
  } catch {
    return false;
  }
}

export class LiveRooms {
  // Holds the reducer's own return values: they carry its private bookkeeping into the next reduce.
  private readonly rooms = new Map<string, RoomState>();
  // Each room's sessions: `own` is what `rooms` holds; the others are shown as guests (guestKey).
  private readonly sessions = new Map<string, RoomSessions>();
  private readonly listeners = new Set<(room: RoomState) => void>();
  // The newest line of the room's own Claude that counts as activity: any after `couch.since` makes the couch
  // stale. maître's starting note is left out: it says nothing about a Claude being there. So are other sessions'
  // lines: they never reopen, wake or uncouch the room here (the janitor's roomActivity counts them as busy).
  private readonly lastEvent = new Map<string, number>();
  // What each room was last sent as, so refresh() sends only what changed.
  private readonly shown = new Map<string, { state: string; json: string; floor: string | undefined }>();
  private readonly floorListeners = new Set<(floors: LiveFloor[]) => void>();
  // The floors last told, and the open projects they came from. Unset until the first refresh: the boot
  // replay passes rooms that ended long ago through live states, and must not give them a floor.
  private told: { json: string; floors: LiveFloor[]; open: string } | undefined;
  private readonly warn: Warn;
  private queue: { stamp: string; rooms: Map<string, RoomState> } = { stamp: '', rooms: new Map() };
  // Entries the doorman opened (a record stamped with their queuedAt): shown queued until the room's own
  // events reach the tail, so the agent walks from the sidewalk to its table instead of out and back in.
  private readonly handoff = new Map<string, RoomState>();

  // Every Claude Code session no room folds (src/sessions.ts): their views go through emit(), keyed `@<session>`.
  private readonly sources = new Set<SessionSource>();

  // The newest real prompt per room (the main agent's, not synthetic): a PR notice older than it is read.
  private readonly lastPrompt = new Map<string, number>();
  // When each room's current opening sent its first line: where its start grace runs from.
  private readonly firstSeen = new Map<string, number>();
  private readonly now: () => number;
  private readonly alive: (pid: number) => boolean;
  private readonly bootId: string;
  // Rooms whose directory was seen: one that goes away after that takes its room with it.
  private readonly onDisk = new Set<string>();

  constructor(
    private readonly env: NodeJS.ProcessEnv = process.env,
    opts: { now?: () => number; warn?: Warn; alive?: (pid: number) => boolean; bootId?: string } = {},
  ) {
    this.alive = opts.alive ?? pidAlive;
    this.bootId = opts.bootId ?? bootId();
    this.now = opts.now ?? Date.now;
    this.warn = opts.warn ?? warnOnce;
  }

  // Keyed by room.json's mtime: the file is read again only when it changes.
  private readonly registry = new Map<string, { stamp: string; rec: RoomRecord | undefined }>();
  // pr.json, keyed the same way.
  private readonly prs = new Map<string, { stamp: string; pr: PrState | undefined }>();

  // This opening's PR (as roomPr reads it): one an earlier room of the same name left says nothing.
  private prOf(rec: RoomRecord): PrState | undefined {
    let stamp: string;
    try {
      const st = statSync(join(roomDir(rec.room, this.env), 'pr.json'));
      stamp = `${st.mtimeMs}:${st.size}`;
    } catch {
      this.prs.delete(rec.room);
      return undefined;
    }
    let hit = this.prs.get(rec.room);
    if (hit?.stamp !== stamp) {
      hit = { stamp, pr: readPr(rec.room, this.env) };
      this.prs.set(rec.room, hit);
    }
    const pr = hit.pr;
    return pr !== undefined && ownsPr(rec, pr) ? pr : undefined;
  }

  // Pass job records, keyed by file and mtime the same way.
  private readonly jobs = new Map<string, { stamp: string; job: Job | undefined }>();

  // The pass job of a room's own PR, as the lounge is sent it; a closed job says nothing.
  private passOf(project: string, number: number): RoomState['pass'] {
    const file = jobFile(project, number, this.env);
    let stamp: string;
    try {
      const st = statSync(file);
      stamp = `${st.mtimeMs}:${st.size}`;
    } catch {
      this.jobs.delete(file);
      return undefined;
    }
    let hit = this.jobs.get(file);
    if (hit?.stamp !== stamp) {
      hit = { stamp, job: readJob(project, number, this.env) };
      this.jobs.set(file, hit);
    }
    const job = hit.job;
    if (job === undefined || job.state === 'closed') return undefined;
    const out: NonNullable<RoomState['pass']> = { state: job.state, round: job.round, sha: shownText(job.headSha.slice(0, 7), 7) };
    if (job.state === 'held' && typeof job.holdReason === 'string') out.reason = shownText(job.holdReason, NOTICE_MAX);
    if (job.state === 'issues') {
      try {
        out.maxRounds = passSettings(loadConfig(this.env), project).pass.maxRounds;
      } catch {
        out.maxRounds = DEFAULTS.maxRounds;
      }
    }
    return out;
  }

  // Claude stopped with the room still open: released for its seat, or gone with a session to resume.
  // Gone is an exit line, or closedAt (found not running) with nothing since: a reboot writes no exit line.
  // A room being closed is not parked: its tab closes before closedBy is written.
  private parked(state: RoomState): boolean {
    const rec = this.record(state.room);
    if (rec === undefined || rec.closedBy !== undefined) return false;
    const dead =
      state.state === 'exit' || (typeof rec.closedAt === 'number' && (this.lastEvent.get(state.room) ?? state.updatedAt) <= rec.closedAt);
    if (!dead || !offersWake(rec) || unfinishedClose(rec, this.env)) return false;
    const seat: unknown = rec.seat;
    if (typeof seat === 'object' && seat !== null && isSessionId((seat as { session?: unknown }).session)) return true;
    if (!isSessionId(state.session)) return false;
    try {
      if (foreign(rec, this.env)) return false;
    } catch {
      return false;
    }
    return !isClosing(state.room, this.env);
  }

  // A real prompt after a notice: the room was told, the notice goes (pr.json too).
  private promptSeen(line: HookLine): void {
    if (!readsNotice(line) || typeof line.ts !== 'number') return;
    this.lastPrompt.set(line.room, Math.max(this.lastPrompt.get(line.room) ?? -Infinity, line.ts));
    const rec = this.record(line.room);
    const since = rec && this.prOf(rec)?.notice?.since;
    if (since === undefined || !(line.ts > since)) return;
    try {
      patchPr(line.room, ({ notice, ...pr }) => (notice !== undefined && line.ts > notice.since ? pr : undefined), this.env);
    } catch {
      // shown as read all the same
    }
  }

  private record(room: string): RoomRecord | undefined {
    let stamp: string;
    try {
      const st = statSync(join(roomDir(room, this.env), 'room.json'));
      stamp = `${st.mtimeMs}:${st.size}`;
    } catch {
      this.registry.delete(room);
      return undefined;
    }
    const hit = this.registry.get(room);
    if (hit?.stamp === stamp) return hit.rec;
    let rec: RoomRecord | undefined;
    try {
      rec = readRoom(room, this.env);
    } catch {
      rec = undefined;
    }
    this.registry.set(room, { stamp, rec });
    return rec;
  }

  // Same mtime keying. A queue that cannot be read keeps the last one shown, and is tried again next time.
  private readQueued(): Map<string, RoomState> {
    let stamp = '';
    try {
      const st = statSync(queueFile(this.env));
      stamp = `${st.mtimeMs}:${st.size}`;
    } catch {
      // no queue: nobody waits
    }
    if (stamp === this.queue.stamp) return this.queue.rooms;
    try {
      const entries = stamp === '' ? [] : readQueue(this.env);
      const rooms = new Map(entries.map((e, i) => [e.room, queuedState(e, i + 1)]));
      for (const [room, q] of this.queue.rooms) if (!rooms.has(room) && this.openedFrom(q)) this.handoff.set(room, q);
      this.queue = { stamp, rooms };
    } catch {
      // half-written or corrupt
    }
    return this.queue.rooms;
  }

  // `kind` on the wire says where a room belongs: a room sent without one is still starting, and waits in the lobby.
  private view(reduced: RoomState, isParked = false): RoomState {
    const block = reduced.block === undefined ? undefined : shownBlock(startingOnly(reduced) ? { ...reduced.block, starting: true as const } : reduced.block);
    // The room's own text (a status line or a watch command): cleaned like a block's detail.
    const waitingOn = reduced.waitingOn === undefined ? undefined : safeLine(reduced.waitingOn);
    const state = block === reduced.block && waitingOn === reduced.waitingOn ? reduced : { ...reduced, ...(block ? { block } : {}), ...(waitingOn !== undefined ? { waitingOn } : {}) };
    const rec = this.record(state.room);
    // A record that went away starts a fresh grace, from the first time it is missed.
    if (!rec && state.state !== 'exit' && !this.firstSeen.has(state.room)) this.firstSeen.set(state.room, this.now());
    const starting = this.now() - (this.firstSeen.get(state.room) ?? -Infinity) < START_GRACE_MS;
    if (!rec) return starting ? state : { ...state, kind: 'scratch' };
    // A closed record seen with lines after its close is an earlier opening's: this one may not have written its own yet.
    if (rec.closedBy !== undefined && starting) return state;
    this.firstSeen.delete(state.room);
    const out: RoomState = { ...state };
    // As the answer, message and conversation routes read the registry; a hand-run room has no record.
    if (isRecord(rec) && rec.closedBy === undefined) out.registered = true;
    if (out.block?.tool === DECLARED_TOOL && cannotType(rec)) out.block = Object.assign({}, out.block, { inWindow: true });
    if (typeof rec.project === 'string' && rec.project !== '') out.project = shownName(rec.project);
    if (typeof rec.branch === 'string' && rec.branch !== '') out.branch = shownName(rec.branch);
    out.kind = rec.kind === 'code' || rec.kind === 'scratch' ? rec.kind : out.project !== undefined ? 'code' : 'scratch';
    if (state.model === 'unknown' && typeof rec.model === 'string') out.model = modelKey(rec.model);
    const couch = parked(rec.couch);
    if (couch !== undefined && couchHolds(couch, state.state, this.lastEvent.get(state.room) ?? state.updatedAt)) {
      out.state = 'couch';
      out.couchReasons = couch.reasons;
    }
    if (isParked) out.state = 'parked';
    if (out.state === 'exit') return out;
    const pr = this.prOf(rec);
    if (out.prUrl === undefined && pr !== undefined && PR_LINK.test(pr.url)) out.prUrl = pr.url;
    const pass = pr !== undefined && out.project !== undefined ? this.passOf(rec.project!, pr.number) : undefined;
    if (pass !== undefined) out.pass = pass;
    const n = pr?.notice;
    if (n !== undefined && (this.lastPrompt.get(state.room) ?? -Infinity) <= n.since) {
      out.notice = { kind: n.kind, text: shownText(n.text, NOTICE_MAX), ...(PR_LINK.test(n.url) ? { url: n.url } : {}) };
    }
    // Only over a room at rest: one that works or needs you keeps its state, its alert and its bell.
    if (pr?.state === 'MERGED' && pr.dance !== undefined && this.now() < pr.dance.until && DANCES_OVER.has(out.state)) {
      if (out.state === 'parked') out.parked = true;
      out.state = 'dance';
      delete out.couchReasons;
    }
    return out;
  }

  private openedFrom(q: RoomState): boolean {
    const rec = this.record(q.room);
    return rec !== undefined && rec.closedBy === undefined && rec.fromQueue === q.since;
  }

  // Closed with minutes and nothing since: a room whose Claude died never wrote its exit line.
  private closed(state: RoomState): boolean {
    const rec = this.record(state.room);
    if (rec?.closedBy === undefined) return false;
    return typeof rec.closedAt !== 'number' || (this.lastEvent.get(state.room) ?? state.updatedAt) <= rec.closedAt;
  }

  // The entry stays in queue.json while its room opens: a session that started after it was queued wins.
  private present(room: string): RoomState | undefined {
    const live = this.rooms.get(room);
    let queued = this.queue.rooms.get(room);
    if (queued === undefined) {
      queued = this.handoff.get(room);
      if (queued !== undefined && ((live !== undefined && live.updatedAt > queued.since) || !this.openedFrom(queued))) {
        this.handoff.delete(room);
        queued = undefined;
      }
    }
    if (live !== undefined && live.state !== 'exit' && (queued === undefined || live.updatedAt > queued.since)) {
      if (!this.closed(live)) return this.view(live, this.parked(live));
      const { couchReasons: _c, ...gone } = this.view(live);
      return { ...gone, state: 'exit' };
    }
    if (queued !== undefined) return queued;
    return live && this.view(live, this.parked(live));
  }

  // A floor is told before the room that opens it arrives, and after the room that empties it leaves.
  private emit(room: RoomState): void {
    this.shown.set(room.room, { state: room.state, json: JSON.stringify(room), floor: this.floorOf(room) });
    if (room.state === 'exit' && !this.rooms.has(room.room)) this.shown.delete(room.room);
    const leaving = room.state === 'exit';
    if (!leaving) this.floorsMoved();
    for (const fn of [...this.listeners]) {
      try {
        fn(room);
      } catch {
        // One broken subscriber must not starve the others.
      }
    }
    if (leaving) this.floorsMoved();
  }

  // The lounge's own rule, read off what it is sent: no kind yet, no floor (see view()).
  private floorOf(r: RoomState): string | undefined {
    if (r.state === 'exit' || r.kind === undefined) return undefined;
    return r.kind !== 'scratch' && typeof r.project === 'string' && r.project !== '' ? r.project : SCRATCH;
  }

  private openProjects(): string[] {
    const open = new Set<string>();
    for (const s of this.shown.values()) if (s.floor !== undefined) open.add(s.floor);
    return [...open];
  }

  private floorsMoved(): void {
    if (this.told !== undefined && this.openProjects().join('\0') !== this.told.open) this.refreshFloors();
  }

  // By floor, most rooms first, then who opened first: the lounge seats them in that order.
  private openers(): Map<string, Opener[]> {
    const floors = new Map<string, Map<string, Opener>>();
    for (const room of this.rooms.keys()) {
      const rec = this.record(room);
      const session: unknown = rec?.openedBy?.session;
      if (rec === undefined || rec.closedBy !== undefined || !isSessionId(session)) continue;
      const floor = rec.kind !== 'scratch' && typeof rec.project === 'string' && rec.project !== '' ? shownName(rec.project) : SCRATCH;
      const list = floors.get(floor) ?? new Map<string, Opener>();
      floors.set(floor, list);
      const o = list.get(session) ?? { session, rooms: 0, since: rec.createdAt };
      list.set(session, { session, rooms: o.rooms + 1, since: Math.min(o.since, rec.createdAt) });
    }
    return new Map([...floors].map(([floor, list]) => [floor, [...list.values()].sort((a, b) => b.rooms - a.rooms || a.since - b.since || a.session.localeCompare(b.session))]));
  }

  // Reads floors.json and config.json (each parsed again only when it changed) and tells a change.
  refreshFloors(): void {
    const open = this.openProjects();
    let floors: LiveFloor[];
    try {
      const openers = this.openers();
      floors = openFloors(open, this.env, this.warn).map((f) => {
        const list = openers.get(f.project);
        return list === undefined ? f : { ...f, openers: list };
      });
    } catch (err) {
      this.warn(`floors: ${(err as Error).message}`);
      return;
    }
    const json = JSON.stringify(floors);
    const same = json === this.told?.json;
    this.told = { json, floors, open: open.join('\0') };
    if (same) return;
    for (const fn of [...this.floorListeners]) {
      try {
        fn(floors);
      } catch {
        // as for rooms
      }
    }
  }

  floors(): LiveFloor[] {
    if (this.told === undefined) this.refreshFloors();
    return this.told?.floors ?? [];
  }

  onFloors(fn: (floors: LiveFloor[]) => void): () => void {
    const entry = (floors: LiveFloor[]) => fn(floors);
    this.floorListeners.add(entry);
    return () => {
      this.floorListeners.delete(entry);
    };
  }

  apply(line: HookLine): RoomState | undefined {
    let sessions = this.sessions.get(line.room);
    if (sessions === undefined) {
      sessions = new RoomSessions();
      this.sessions.set(line.room, sessions);
    }
    const prev = this.rooms.get(line.room);
    // A closed room's line after its close is a new opening, with or without an exit line (a hard kill, a reboot).
    const reopens = prev !== undefined && typeof line.ts === 'number' && this.closed(prev) && line.ts > (this.record(line.room)?.closedAt ?? Infinity);
    const before = new Set(sessions.others.keys());
    const other = sessions.add(line);
    if (other !== undefined) return this.applyGuest(line.room, sessions, other, before.has(other));
    if (typeof line.ts === 'number' && countsAsActivity(line) && !isStartingNote(line)) this.lastEvent.set(line.room, Math.max(this.lastEvent.get(line.room) ?? -Infinity, line.ts));
    this.promptSeen(line);
    const next = sessions.own;
    if (newRun(line)) this.guestsGone();
    if (next === undefined || next === prev) return next;
    this.rooms.set(line.room, next);
    if (prev === undefined || reopens || (prev.state === 'exit' && next.state !== 'exit')) this.firstSeen.set(line.room, typeof line.ts === 'number' ? line.ts : this.now());
    if (prev?.state === 'exit' && next.state === 'exit') return next;
    this.emit(this.present(line.room)!);
    if (next.state === 'exit') this.firstSeen.delete(line.room);
    this.guestsGone();
    return next;
  }

  // Guest figures no longer shown (their room's Claude left, or the room closed) walk out.
  private guestsGone(guests = this.guests()): void {
    const still = new Set(guests.map((g) => g.room));
    for (const [key, was] of [...this.shown]) {
      if (key.includes('~') && !key.startsWith('@') && !still.has(key) && was.state !== 'exit') this.emit({ ...(JSON.parse(was.json) as RoomState), state: 'exit' });
    }
  }

  private applyGuest(room: string, sessions: RoomSessions, session: string, known: boolean): RoomState | undefined {
    const key = guestKey(room, session);
    const state = sessions.others.get(session);
    if (state !== undefined && sessions.shown(session) && !this.guestGone(room, state)) this.emit(this.guestView(room, state));
    else if (known && this.shown.has(key)) this.emit({ ...(JSON.parse(this.shown.get(key)!.json) as RoomState), state: 'exit' });
    return state;
  }

  // Another Claude session under a room's marker: on the room's floor, never registered, so the lounge never
  // answers it, writes to it or opens a tab for it. Its key holds a `~`, which no room name can.
  private guestView(room: string, state: RoomState): RoomState {
    const block = state.block === undefined ? undefined : shownBlock(state.block);
    const out: RoomState = { ...state, room: guestKey(room, state.session), guestOf: room, ...(block !== undefined ? { block } : {}) };
    const rec = this.record(room);
    if (rec !== undefined) {
      if (typeof rec.project === 'string' && rec.project !== '') out.project = shownName(rec.project);
      if (typeof rec.branch === 'string' && rec.branch !== '') out.branch = shownName(rec.branch);
      out.kind = rec.kind === 'code' || rec.kind === 'scratch' ? rec.kind : out.project !== undefined ? 'code' : 'scratch';
    } else out.kind = 'scratch';
    return out;
  }

  // A guest whose process died never sends its SessionEnd: it goes when its room is closed or found not running,
  // unless it worked since, and a guest from before the room's current opening is never shown.
  private guestGone(room: string, state: RoomState): boolean {
    const rec = this.record(room);
    if (rec === undefined) return false;
    if (typeof rec.createdAt === 'number' && state.updatedAt < rec.createdAt) return true;
    if (typeof rec.closedAt === 'number') return state.updatedAt <= rec.closedAt;
    return rec.closedBy !== undefined;
  }

  private guests(): RoomState[] {
    const out: RoomState[] = [];
    for (const [room, sessions] of this.sessions) {
      for (const [session, state] of sessions.others) if (sessions.shown(session) && !this.guestGone(room, state)) out.push(this.guestView(room, state));
    }
    return out;
  }

  // Shows a source's sessions: its views are sent like any room's, and its states are in every snapshot. What it
  // already holds (the boot replay ran before this) is sent now, so its floors open.
  attach(source: SessionSource): () => void {
    this.sources.add(source);
    const held = new Set<string>();
    const send = (s: RoomState): void => {
      if (s.state === 'exit') held.delete(s.room);
      else held.add(s.room);
      this.emit(s);
    };
    const off = source.on(send);
    for (const s of source.states()) send(s);
    return () => {
      off();
      if (!this.sources.delete(source)) return;
      for (const key of held) {
        const was = this.shown.get(key);
        if (was !== undefined && was.state !== 'exit') this.emit({ ...(JSON.parse(was.json) as RoomState), state: 'exit' });
      }
      held.clear();
    };
  }

  // A room already folds this session, as its own or as a guest under its marker: the plugin's line for it is dropped.
  knowsSession(session: string): boolean {
    for (const s of this.sessions.values()) if (s.own?.session === session || s.others.has(session)) return true;
    return false;
  }

  // A run from another boot, or whose process is gone. A line that says neither is taken as alive.
  // shortcut: a pid reused within one boot reads as alive; compare process start times if that is ever seen.
  private runDead({ pid, boot_id }: HookLine): boolean {
    if (typeof boot_id === 'string' && boot_id !== '' && this.bootId !== '' && boot_id !== this.bootId) return true;
    // 0 and negatives would signal process groups.
    return typeof pid === 'number' && Number.isInteger(pid) && pid > 0 && !this.alive(pid);
  }

  // A wrapper killed with its Claude (kill -9, a reboot) wrote no exit line: it is applied here, never to the file.
  private endDeadRuns(): void {
    for (const [room, { start, own }] of this.sessions) {
      if (start === undefined || own === undefined || own.state === 'exit' || !this.runDead(start)) continue;
      this.apply({ v: 1, ts: own.updatedAt, room, session: '', event: 'MaitreExit', ...(start.run !== undefined ? { run: start.run } : {}) });
    }
  }

  private forgetRemoved(): void {
    for (const room of this.sessions.keys()) {
      let there: boolean;
      try {
        there = existsSync(roomDir(room, this.env));
      } catch {
        continue; // a line whose room is no room name has no directory
      }
      if (there) this.onDisk.add(room);
      else if (this.onDisk.delete(room)) this.forget(room);
    }
  }

  private forget(room: string): void {
    for (const map of [this.rooms, this.sessions, this.lastEvent, this.lastPrompt, this.firstSeen, this.registry, this.prs, this.handoff]) map.delete(room);
    // A room still queued is the queue's: refresh() shows it from there.
    const was = this.shown.get(room);
    if (was === undefined || this.queue.rooms.has(room)) return;
    if (was.state === 'exit') this.shown.delete(room);
    else this.emit({ ...(JSON.parse(was.json) as RoomState), state: 'exit' });
  }

  // What changed without a hook line: the queue, the registry (a couch set or cleared by the janitor), runs
  // that died and room directories removed.
  refresh(): void {
    this.endDeadRuns();
    this.forgetRemoved();
    const before = this.queue.rooms;
    const queued = this.readQueued();
    for (const room of new Set([...this.rooms.keys(), ...before.keys(), ...queued.keys(), ...this.handoff.keys()])) {
      const was = this.shown.get(room);
      const quiet = was === undefined || was.state === 'exit';
      const live = this.rooms.get(room);
      if (quiet && live?.state === 'exit' && !queued.has(room) && !this.handoff.has(room) && !this.parked(live)) continue;
      const left = before.get(room);
      const now = this.present(room) ?? (left && { ...withoutPosition(left), state: 'exit' as const });
      if (now === undefined || (now.state === 'exit' && quiet)) continue;
      if (JSON.stringify(now) !== was?.json) this.emit(now);
    }
    const guests = this.guests();
    for (const g of guests) if (JSON.stringify(g) !== this.shown.get(g.room)?.json) this.emit(g);
    this.guestsGone(guests);
    this.refreshFloors();
  }

  // Polls refresh(): queue.json is replaced by a rename, which a file watch would lose.
  watch(ms = WATCH_MS): () => void {
    const timer = setInterval(() => {
      try {
        this.refresh();
      } catch {
        // the next round tries again
      }
    }, ms);
    timer.unref();
    return () => clearInterval(timer);
  }

  // Refreshed first: the subscribers already connected hear of a change before a new snapshot holds it.
  snapshot(): RoomState[] {
    this.refresh();
    return [...new Set([...this.rooms.keys(), ...this.queue.rooms.keys(), ...this.handoff.keys()])]
      .sort()
      .map((room) => this.present(room)!)
      .filter((r) => r.state !== 'exit')
      .concat(this.guests().sort((a, b) => (a.room < b.room ? -1 : 1)))
      .concat([...this.sources].flatMap((src) => src.states()));
  }

  on(fn: (room: RoomState) => void): () => void {
    const entry = (room: RoomState) => fn(room);
    this.listeners.add(entry);
    return () => {
      this.listeners.delete(entry);
    };
  }

  listenerCount(): number {
    return this.listeners.size;
  }
}

export interface SessionSource {
  states(): RoomState[];
  on(fn: (s: RoomState) => void): () => void;
}

// The doorman counts rooms; a session is no room's.
export const forTicks = (r: RoomState): boolean => r.outside === undefined;

export const guestKey = (room: string, session: string): string => `${room}~${session.slice(0, 8)}`;

const withoutPosition = ({ queuePosition: _p, ...r }: RoomState): RoomState => r;

type Routes = (req: IncomingMessage, res: ServerResponse, url: URL, auth?: LoungeAuth) => boolean;

export function liveRoutes(rooms: LiveRooms, opts: { pingMs?: number; tickets?: TicketStore; reception?: Routes } = {}): Routes {
  const pingMs = opts.pingMs ?? PING_MS;
  const tickets = opts.tickets;
  const reception = opts.reception;
  return (req, res, url, auth) => {
    if (url.pathname === '/api/ticket' && tickets) {
      if (req.method !== 'POST') return notAllowed(req, res, 'POST');
      req.resume();
      if (auth !== 'header') {
        res.writeHead(403, { 'content-type': 'text/plain; charset=utf-8' });
        res.end('Forbidden');
        return true;
      }
      res.writeHead(200, {
        'content-type': 'application/json; charset=utf-8',
        'cache-control': 'no-store',
        'x-content-type-options': 'nosniff',
      });
      res.end(JSON.stringify({ ticket: tickets.issue() }));
      return true;
    }

    if (url.pathname === '/api/state') {
      if (req.method !== 'GET' && req.method !== 'HEAD') return notAllowed(req, res, 'GET, HEAD');
      const body = JSON.stringify({ rooms: rooms.snapshot() });
      res.writeHead(200, {
        'content-type': 'application/json; charset=utf-8',
        'content-length': Buffer.byteLength(body),
        'cache-control': 'no-store',
        'x-content-type-options': 'nosniff',
      });
      res.end(req.method === 'HEAD' ? undefined : body);
      return true;
    }

    if (url.pathname === '/api/events') {
      if (req.method !== 'GET') return notAllowed(req, res, 'GET');
      res.writeHead(200, {
        'content-type': 'text/event-stream',
        'cache-control': 'no-cache',
        connection: 'keep-alive',
        'x-content-type-options': 'nosniff',
      });
      const frame = (event: string, data: unknown) => `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
      let limit = SSE_BACKLOG;
      // Checked before writing, so one large frame alone never drops a client.
      const write = (chunk: string) => {
        if (res.destroyed) return;
        if (res.writableLength > limit) res.destroy();
        else res.write(chunk);
      };
      const send = (event: string, data: unknown) => write(frame(event, data));
      // Snapshot and subscription in one synchronous block, so no change can fall between them.
      const snapshot = frame('snapshot', { rooms: rooms.snapshot(), floors: rooms.floors() });
      // A snapshot over the cap must not count against it, or the client would reconnect forever.
      limit += Buffer.byteLength(snapshot);
      write(snapshot);
      const offRooms = rooms.on((room) => send('room', room));
      const offFloors = rooms.onFloors((floors) => send('floors', floors));
      const off = () => {
        offRooms();
        offFloors();
      };
      const ping = setInterval(() => write(': ping\n\n'), pingMs);
      ping.unref();
      const cleanup = () => {
        off();
        clearInterval(ping);
      };
      res.on('close', cleanup);
      if (res.destroyed) cleanup();
      return true;
    }

    return reception ? reception(req, res, url, auth) : false;
  };
}
