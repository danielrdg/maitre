import { countsAsActivity } from './events.js';
import type { PrState } from './pr-state.js';
import type { RoomLiveness } from './room-backend.js';
import { readEventsTail } from './room-open.js';
import { RoomSessions, atWork, othersBusy, startingOnly, waitingAtPrompt, type LiveState, type RoomState } from './room-state.js';
import type { RoomRecord } from './rooms.js';

export interface RoomActivity {
  state: LiveState | 'none';
  lastEventAt?: number;
  prUrl?: string;
  transcript?: string;
  // The room's own session (RoomSessions): not a session before /clear, nor another one under its marker.
  session?: string;
  // Another session under the marker works or waits on you (RoomSessions): the room is not idle.
  othersBusy?: true;
  // Blocked only by maître's own starting note: no question Claude asked through its hooks.
  starting?: true;
  // Smoking on a declared wait with its turn over: at rest once what it waited for has ended.
  waitingAtPrompt?: true;
  // `maitre status holding` the room declared and never took back (RoomState.hold).
  hold?: NonNullable<RoomState['hold']>;
}

// A hold keeps its room from the janitor until its time, and for this long after, so the lounge can tell the room
// it came due first. Past that, the room's other rules apply again.
export const HOLD_GRACE_MS = 60 * 60_000;

export function holds(a: Pick<RoomActivity, 'hold'>, now: number): boolean {
  return a.hold !== undefined && now < a.hold.until + HOLD_GRACE_MS;
}

// Disk only, so the CLI and the lounge decide alike: the same bounded tail the lounge listing reads.
export function roomActivity(room: string, env: NodeJS.ProcessEnv = process.env): RoomActivity {
  const lines = readEventsTail(room, env);
  if (lines.length === 0) return { state: 'none' };
  const sessions = new RoomSessions();
  // The newest transcript each session gave: a late line of the session before /clear names its old one.
  const transcripts = new Map<string, string>();
  let lastEventAt: number | undefined;
  for (const l of lines) {
    sessions.add(l);
    if (typeof l.transcript === 'string' && l.transcript !== '' && typeof l.session === 'string') transcripts.set(l.session, l.transcript);
    // Another session's too once it works: the room is not idle while one works in it (a spare starting is not).
    if (countsAsActivity(l) && atWork(l)) lastEventAt = l.ts;
  }
  const state = sessions.own;
  // A PR another session under the marker opened (the room's task moved to a background session, say) still
  // counts: pr-watch keeps only one on the room's branch.
  const prUrl = state?.prUrl ?? sessions.otherPr;
  const transcript = state === undefined ? undefined : transcripts.get(state.session);
  return {
    state: state?.state ?? 'none',
    ...(lastEventAt !== undefined ? { lastEventAt } : {}),
    ...(prUrl !== undefined ? { prUrl } : {}),
    ...(transcript !== undefined ? { transcript } : {}),
    ...(state !== undefined && state.session !== '' ? { session: state.session } : {}),
    ...(state !== undefined && startingOnly(state) ? { starting: true as const } : {}),
    ...(state !== undefined && waitingAtPrompt(state) ? { waitingAtPrompt: true as const } : {}),
    ...(othersBusy(sessions) ? { othersBusy: true as const } : {}),
    ...(state?.hold !== undefined ? { hold: state.hold } : {}),
  };
}

export function isIdle(a: RoomActivity, now: number, idleMs: number): boolean {
  return (a.state === 'ready' || a.state === 'coffee') && a.othersBusy !== true && a.lastEventAt !== undefined && now - a.lastEventAt > idleMs;
}

// The run the record names wrote its exit line: its Claude is over, whatever can or cannot be seen of its window.
export function runExited(rec: Pick<RoomRecord, 'room' | 'run'>, env: NodeJS.ProcessEnv = process.env): boolean {
  return typeof rec.run === 'string' && readEventsTail(rec.room, env).some((l) => l.event === 'MaitreExit' && l.run === rec.run);
}

// Quiet: parked-worthy silence (ready, coffee, whisky or couch with the backend's alive() idle and no countable
// event for `ms`).
export function isQuiet(a: RoomActivity, live: RoomLiveness, now: number, ms: number): boolean {
  const resting = a.state === 'ready' || a.state === 'coffee' || a.state === 'whisky' || a.state === 'couch';
  return resting && a.othersBusy !== true && live === 'idle' && a.lastEventAt !== undefined && now - a.lastEventAt > ms;
}

// `running` is the caller's liveness probe; a present couch counts as couched (staleness is the janitor's call).
// With `pr` (pr.json) the PR decides; without it, only a room resting on its delivered PR (whisky) is out:
// the reducer never forgets a prUrl, so a room that works again counts again.
export function isActive(rec: RoomRecord, a: RoomActivity, running: boolean, pr?: Pick<PrState, 'state'>): boolean {
  if (rec.closedBy !== undefined || !running || rec.couch !== undefined || rec.seat !== undefined) return false;
  if (pr !== undefined) return pr.state !== 'OPEN';
  return a.state !== 'whisky';
}
