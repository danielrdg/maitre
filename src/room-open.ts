import { randomBytes } from 'node:crypto';
import { chmodSync, closeSync, existsSync, mkdirSync, openSync, readSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { isClosing, ownsClosing } from './closing.js';
import { countsAsActivity, type HookLine } from './events.js';
import { commandLine } from './backends/herdr.js';
import { defaultScanDeps, openerSession } from './outside.js';
import { maitreHome, roomDir, roomSlug, sleep, MAITRE_BIN } from './paths.js';
import { shownText } from './pending.js';
import { cells, plainOf } from './prompt-screen.js';
import { dropPrState, readsNotice, roomPr } from './pr-state.js';
import { readIndex, type Project } from './projects.js';
import {
  BackendError,
  backendFor,
  defaultBackend,
  foreign,
  handleField,
  handleOf,
  windowOf,
  windowsFor,
  type RoomBackend,
  type RoomHandle,
  type RoomLiveness,
  type Windows,
} from './room-backend.js';
import { BRIEF_HEADER, RoomSessions } from './room-state.js';
import { readFailed, readQueue } from './queue.js';
import { scopePrefix } from './scope.js';
import { couchHolds, listRooms, parked, patchRoom, readRoom, writeRoom, type RoomRecord } from './rooms.js';
import { appendRoomLine } from './status.js';
import { handleTrust, MAYBE_TRUST_TEXT, type TrustResult } from './trust.js';
import { offersWake, parkedState, stillStarting, stillStartingError, unfinishedClose, wakeSession } from './wake.js';
import { createScratch, createWorktree } from './worktree.js';

export { BRIEF_HEADER };
export const STARTING_TEXT = 'Room is still starting — check its tab';
export const TRUST_BLOCKED_TEXT = "Trust this folder? Answer in the lounge or in the room's tab";
export const TRUST_LINE = 'answer the folder-trust question in the lounge or its tab';

export type { RoomLiveness };

export const MODEL = /^[A-Za-z0-9][A-Za-z0-9._:[\]-]{0,63}$/;
// Linux caps a single argv string at 128 KiB, and the brief reaches claude as one.
export const MAX_BRIEF_BYTES = 100_000;
const CONFIRM_MS = 10_000;
const EXIT_MS = 5_000;
const POLL_MS = 100;
// The room hook stores at most 300 chars of a prompt, ending in '…' when it cut it.
const PREFIX = 40;
const ELLIPSIS = '…';
const LOUNGE_TAIL_BYTES = 256 * 1024;

// A room not offered for waking whose session is known may still be one whose Claude crashed before the
// upgrade stamped it: only the user can tell it from one closed by hand before M3a.
const crashedHint = (rec: RoomRecord, env: NodeJS.ProcessEnv): boolean => rec.closedBy === undefined && !offersWake(rec) && wakeSession(rec, env) !== undefined;

const notRunning = (rec: RoomRecord, env: NodeJS.ProcessEnv) =>
  new Error(
    `room ${rec.room} is not running — ${
      parkedState(rec, env) !== undefined
        ? `wake it with: maitre room wake ${rec.room}`
        : rec.closedBy === undefined && unfinishedClose(rec, env)
          ? `its last close did not finish: finish it with: maitre room close ${rec.room}`
          : `open it again with: maitre room open …${crashedHint(rec, env) ? ` (or, if its Claude crashed, wake it with: maitre room wake ${rec.room})` : ''}`
    }`,
  );
const waitingOnYou = (room: string) => new Error(`room ${room} is waiting on you — answer it in its tab`);
const noRoom = (room: string) => new Error(`no room named ${room} — open it with: maitre room open …`);

export function roomLabel(rec: Pick<RoomRecord, 'room' | 'project'>): string {
  return `${rec.project ?? 'scratch'} / ${rec.room}`;
}

// A running room's pane, in the backend its record names.
interface Pane {
  backend: RoomBackend;
  handle: RoomHandle;
}
const paneOf = (rec: RoomRecord): Pane => ({ backend: backendFor(rec), handle: handleOf(rec)! });

// herdr restores tabs after a restart as bare shells with new ids, and could in principle hand a stored
// pane id to another tab: a room runs only if its own tab is still there and holds a live agent.
export async function probeRoom(rec: RoomRecord, windows?: Windows, env: NodeJS.ProcessEnv = process.env): Promise<RoomLiveness> {
  const handle = handleOf(rec);
  if (handle === undefined || foreign(rec, env)) return 'not running';
  const backend = backendFor(rec);
  const live = await backend.alive(handle, { label: roomLabel(rec), windows: windows ?? (await backend.list()) });
  return live === 'gone' ? 'not running' : live;
}

// Only `closedAt`, on the record as it is on disk: the caller's copy may predate a close (closedBy, its
// minutes) or a reopen.
export function markNotRunning(rec: RoomRecord, env: NodeJS.ProcessEnv = process.env): RoomRecord {
  return patchRoom(rec, (r) => (r.closedAt !== undefined || r.closedBy !== undefined ? r : { ...r, closedAt: Date.now() }), env);
}

const withoutClosedAt = ({ closedAt: _c, ...r }: RoomRecord): RoomRecord => r;

// A room found running again: a closedAt stamped by a probe that missed it says nothing any more. Found
// running, it was not closed by hand: once its Claude is gone it may be woken (rooms open at the upgrade).
export function markRunning(rec: RoomRecord, env: NodeJS.ProcessEnv = process.env): RoomRecord {
  return patchRoom(rec, (r) => (r.closedBy !== undefined || (r.closedAt === undefined && r.resumable === true) ? r : { ...withoutClosedAt(r), resumable: true }), env);
}

// Every tab with this label except `keep`: herdr may have restored copies under new ids.
export async function closeLabeledTabs(backend: RoomBackend, label: string, windows: Windows, keep?: string, byUser?: boolean): Promise<void> {
  for (const w of windows) {
    if (w.label !== label || w.id === keep) continue;
    try {
      await backend.close(w.id, { byUser });
    } catch (e) {
      if (!(e instanceof BackendError && e.code === 'workspace_not_found')) throw e;
    }
  }
}

// The room's label, and its record's own tab under another label. herdr numbers tabs from w1 again after a
// restart with none, so the id alone proves nothing: every pane must also sit in the room's directory, and a
// tab that holds an agent is never closed this way.
export async function closeRoomTabs(rec: RoomRecord, windows: Windows, env: NodeJS.ProcessEnv = process.env, byUser?: boolean): Promise<void> {
  const backend = backendFor(rec);
  const label = roomLabel(rec);
  await closeLabeledTabs(backend, label, windows, undefined, byUser);
  if (handleOf(rec) === undefined || foreign(rec, env)) return;
  const own = windows.find((w) => w.id === windowOf(rec));
  if (own === undefined || own.label === label) return;
  try {
    for (const pane of await backend.panes(own.id)) if ((await backend.cwd(pane)) !== rec.dir) return;
    if (!(await backend.holdsAgent(own.id))) await backend.close(own.id);
  } catch (e) {
    if (!(e instanceof BackendError && (e.code === 'workspace_not_found' || e.code === 'pane_not_found'))) throw e;
  }
}

function findProject(name: string, env: NodeJS.ProcessEnv): Project {
  const p = readIndex(env).find((x) => x.name === name);
  if (p === undefined) throw new Error(`unknown project ${name}; list them with: maitre projects`);
  return p;
}

export function writeBrief(room: string, brief: string, env: NodeJS.ProcessEnv): string {
  const dir = roomDir(room, env);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const path = join(dir, 'brief.md');
  writeFileSync(path, `${BRIEF_HEADER}\n\n${brief}`, { mode: 0o600 });
  chmodSync(path, 0o600);
  return path;
}

// What a room's tab runs, for an open and for a wake alike: a wake adds only `--resume <session>`.
// `run`: an id `maitre room run` writes on its exit line, so a wake tells its own run's end from another's.
export function roomArgv(room: string, model: string, opts: { briefPath?: string; resume?: string; run?: string } = {}, env: NodeJS.ProcessEnv = process.env): string[] {
  const run = opts.run !== undefined ? ['--run', opts.run] : [];
  const brief = opts.briefPath !== undefined ? ['--brief-file', opts.briefPath] : [];
  const resume = opts.resume !== undefined ? ['--resume', opts.resume] : [];
  // One scope per room: out of memory, the heaviest room dies alone (its builds included), not all of them.
  const scope = scopePrefix(`maitre-room-${room}-${opts.run ?? randomBytes(8).toString('hex')}`, ['OOMPolicy=continue'], env) ?? [];
  const argv = [...scope, MAITRE_BIN, 'room', 'run', room, ...run, ...brief, '--', '--model', model, ...resume];
  // herdr types the command into a shell: a control character would split or alter it.
  if (argv.some((a) => /[\x00-\x1f\x7f]/.test(a))) throw new Error('the room command contains a control character');
  return argv;
}

// roomArgv as the line herdr types.
export const roomPaneCommand = (...args: Parameters<typeof roomArgv>): string => commandLine(roomArgv(...args));

// needsTrust: the room waits on Claude Code's folder-trust question, which only the user may answer.
export type OpenedRoom = RoomRecord & { warnings: string[]; needsTrust: boolean };

export const trustLine = (backend: RoomBackend): string => (backend.canRead ? TRUST_LINE : MAYBE_TRUST_TEXT);

export function describeOpen(r: OpenedRoom): string {
  const line = `opened ${r.room} in ${r.project ?? 'scratch'} on ${r.model}`;
  return r.needsTrust ? `${line} — ${trustLine(backendFor(r))}` : line;
}

export async function openRoom(
  opts: { name: string; project?: string; model: string; taskType: string; brief: string; fromQueue?: number; via?: 'route' | 'hand'; tableModel?: string | null; typeGuessed?: boolean; origin?: 'correct'; parent?: string },
  env: NodeJS.ProcessEnv = process.env,
  timing: { trustTimeoutMs?: number; pollMs?: number } = {},
): Promise<OpenedRoom> {
  const room = roomSlug(opts.name);
  // Only the doorman opens a queued name: its requests would otherwise reach no room.
  if (opts.fromQueue === undefined) {
    const queued = queuedPosition(room, env);
    if (queued !== undefined) throw new Error(`${room} is queued (position ${queued}); it opens when a seat frees, or remove it with: maitre room close ${room}`);
    // Its requests reached no room: the failed entry goes first, so a close by name means one thing.
    if (failedToOpen(room, env)) throw new Error(`${room} failed to open from the queue (see maitre room list); remove it with: maitre room close ${room}, then open it again`);
  }
  if (!MODEL.test(opts.model)) throw new Error(`invalid model ${JSON.stringify(opts.model)}`);
  if (Buffer.byteLength(opts.brief) > MAX_BRIEF_BYTES) throw new Error(`the brief is too long (at most ${MAX_BRIEF_BYTES} bytes)`);
  // It could never reach Claude as an argument, and the open would only fail after the trust wait.
  if (opts.brief.includes('\0')) throw new Error('the brief contains a NUL byte');
  const project = opts.project === undefined ? undefined : findProject(opts.project, env);

  if (isClosing(room, env)) throw new Error(`${room} is closing`);
  const backend = defaultBackend(env);
  await backend.ready(env);
  const prev = readRoom(room, env);
  const windows = await backend.list();
  if (prev !== undefined) {
    // The room may have run in another backend than the one new rooms open in.
    const was = backendFor(prev);
    if (was !== backend) await was.ready(env);
    const before = was === backend ? windows : await was.list();
    if ((await probeRoom(prev, before, env)) !== 'not running') throw new Error(`room ${room} is already open`);
    if (stillStarting(prev, before, env)) throw stillStartingError(room, 'room ');
    // A fresh open would drop the session the room parked with, and its pr.json.
    if (prev.seat !== undefined && prev.closedBy === undefined) {
      throw new Error(`room ${room} is parked — wake it with: maitre room wake ${room} (or close it first with: maitre room close ${room})`);
    }
    const lost = await lostClaude(prev, env, before);
    if (lost !== undefined) throw new Error(`room ${room} was not opened: ${lost} — check that tab (or exit it there), then open it again`);
  }
  // A tab under the room's label that its record does not name: an open that died before writing the record
  // (herdr's restored copies are bare shells). One whose Claude runs got the brief already: never closed,
  // never doubled.
  const labels = new Set([roomLabel({ room, project: project?.name }), ...(prev !== undefined ? [roomLabel(prev)] : [])]);
  for (const w of windows) {
    if (!labels.has(w.label) || (prev !== undefined && w.id === windowOf(prev))) continue;
    if (await backend.holdsAgent(w.id)) throw new Error(`an earlier open of ${room} left a tab with Claude running (its record was never written) — check that tab, close it in herdr, then open the room again`);
  }
  for (const label of labels) await closeLabeledTabs(backend, label, windows);

  let dir: string;
  let branch: string | undefined;
  let warnings: string[] = [];
  if (project !== undefined) ({ dir, branch, warnings } = createWorktree(project, room, env));
  else dir = createScratch(room, env);

  let handle: RoomHandle | undefined;
  try {
    const briefPath = writeBrief(room, opts.brief, env);
    const run = randomBytes(8).toString('hex');
    const offset = fileSize(roomEventsFile(room, env));
    handle = await openRoomTab(backend, { room, project: project?.name, dir }, roomArgv(room, opts.model, { briefPath, run }), env);
    const trust = await awaitStart(room, dir, { backend, handle, offset }, env, timing);
    // The doorman's own ancestors never asked for the room.
    const opener = opts.fromQueue === undefined ? openerSession(defaultScanDeps(env)) : undefined;
    const rec: RoomRecord = {
      room,
      ...(project !== undefined ? { project: project.name } : {}),
      kind: project !== undefined ? 'code' : 'scratch',
      dir,
      ...(branch !== undefined ? { branch } : {}),
      model: opts.model,
      taskType: opts.taskType,
      ...handleField(backend, handle),
      createdAt: Date.now(),
      ...(opener !== undefined ? { openedBy: { session: opener } } : {}),
      ...(opts.fromQueue !== undefined ? { fromQueue: opts.fromQueue } : {}),
      ...(opts.via !== undefined ? { via: opts.via } : {}),
      ...(opts.tableModel !== undefined ? { tableModel: opts.tableModel } : {}),
      ...(opts.typeGuessed === true ? { typeGuessed: true as const } : {}),
      ...(opts.origin !== undefined ? { origin: opts.origin } : {}),
      ...(opts.parent !== undefined ? { parent: opts.parent } : {}),
      resumable: true,
      run,
    };
    dropPrState(room, env);
    writeRoom(rec, env);
    return { ...rec, warnings, needsTrust: trust === 'needs-you' };
  } catch (err) {
    if (handle !== undefined) await backend.close(backend.windowOf(handle)).catch(() => {});
    throw err;
  }
}

export function openRoomTab(
  backend: RoomBackend,
  rec: { room: string; project?: string; dir: string },
  argv: string[],
  env: NodeJS.ProcessEnv,
  drop?: (handle: RoomHandle, failure: unknown) => Promise<void>,
): Promise<RoomHandle> {
  return backend.open({ label: roomLabel(rec), cwd: rec.dir, argv, env: { MAITRE_ROOM: rec.room, MAITRE_HOME: maitreHome(env), ...backend.sessionVar(env) } }, drop);
}

// Waits for the fresh Claude (one with a brief) of the room's new tab, like an open does. `offset`: the size
// of the room's events before the tab was opened.
export async function awaitStart(
  room: string,
  dir: string,
  tab: { backend: RoomBackend; handle: RoomHandle; offset: number },
  env: NodeJS.ProcessEnv,
  timing: { trustTimeoutMs?: number; pollMs?: number; resumes?: string; run?: string },
): Promise<TrustResult> {
  const events = roomEventsFile(room, env);
  const started = () => sessionStarted(events, tab.offset);
  const trust = await handleTrust(tab.handle, dir, {
    backend: tab.backend,
    timeoutMs: timing.trustTimeoutMs,
    pollMs: timing.pollMs,
    env,
    started,
  });
  if (trust === 'no-agent') throw new Error(`room ${room} did not start: no Claude appeared in its tab (is \`claude\` on PATH?)`);
  // SessionStart may land after the last poll: a note written after it would show the room blocked.
  if ((trust === 'needs-you' || trust === 'unresolved') && started()) return 'not-shown';
  // A folder makes it the note with buttons: only a screen maître can read gets them.
  const canRead = tab.backend.canRead;
  if (trust === 'needs-you') noteStarting(room, canRead ? TRUST_BLOCKED_TEXT : MAYBE_TRUST_TEXT, env, timing.resumes, timing.run, canRead ? dir : undefined);
  if (trust === 'unresolved') noteStarting(room, STARTING_TEXT, env, timing.resumes, timing.run);
  return trust;
}

// Shown in the lounge until the room's SessionStart clears it. `resumes`: the session of the room a wake
// starts again (its own --resume, or a fresh Claude in its place); a fresh open has none. `run`: the
// `--run` id of the command a wake typed, so only that run's exit line ends the start. `trustFolder`: the
// note is for Claude Code's folder-trust dialog on that folder, which the lounge offers to answer.
export function noteStarting(room: string, text: string, env: NodeJS.ProcessEnv, resumes?: string, run?: string, trustFolder?: string): void {
  const trust = trustFolder !== undefined ? { trust: true, folder: trustFolder } : {};
  appendRoomLine(room, 'MaitreStatus', { status: 'blocked', text, options: [], starting: true, ...trust, ...(resumes !== undefined ? { resumes } : {}), ...(run !== undefined ? { run } : {}) }, env);
}

export const roomEventsFile = (room: string, env: NodeJS.ProcessEnv = process.env): string => join(roomDir(room, env), 'events.jsonl');

function failedToOpen(room: string, env: NodeJS.ProcessEnv): boolean {
  try {
    return readFailed(env).some((e) => e.room === room);
  } catch {
    return false;
  }
}

// An unreadable queue holds no name that can be shown to be queued.
function queuedPosition(room: string, env: NodeJS.ProcessEnv): number | undefined {
  try {
    const i = readQueue(env).findIndex((e) => e.room === room);
    return i >= 0 ? i + 1 : undefined;
  } catch {
    return undefined;
  }
}

export function fileSize(path: string): number {
  try {
    return statSync(path).size;
  } catch {
    return 0;
  }
}

function readFrom(path: string, offset: number): string {
  let fd: number;
  try {
    fd = openSync(path, 'r');
  } catch {
    return '';
  }
  try {
    const chunks: Buffer[] = [];
    const buf = Buffer.alloc(64 * 1024);
    let pos = offset;
    for (;;) {
      const n = readSync(fd, buf, 0, buf.length, pos);
      if (n === 0) break;
      chunks.push(Buffer.from(buf.subarray(0, n)));
      pos += n;
    }
    return Buffer.concat(chunks).toString('utf8');
  } finally {
    closeSync(fd);
  }
}

function parseLines(text: string): HookLine[] {
  const out: HookLine[] = [];
  for (const l of text.split('\n')) {
    if (l.trim() === '') continue;
    try {
      out.push(JSON.parse(l) as HookLine);
    } catch {
      continue;
    }
  }
  return out;
}

export function linesSince(file: string, offset: number): HookLine[] {
  return parseLines(readFrom(file, offset));
}

function sessionStarted(file: string, offset: number): boolean {
  return parseLines(readFrom(file, offset)).some((l) => l.event === 'SessionStart' && l.agent_id === undefined && l.outside !== true);
}

// Claude Code wraps a pasted prompt in these tags. Mirrored in hooks/requests.mjs.
const PASTED = /<pasted_content id="[\w-]+">\n?|\n?<\/pasted_content id="[\w-]+">/g;

export function unwrapPasted(text: string): string {
  const out = text.replace(PASTED, '');
  return out === text ? text : out.replace(/^(?:[ \t]*\n)+/, '').replace(/(?:\n[ \t]*)+$/, '');
}

// The tmux backend types a tab as four spaces: both sides are compared that way.
const spaced = (s: string): string => s.replace(/\t/g, '    ');

export function promptMatches(stored: string, sent: string): boolean {
  stored = spaced(unwrapPasted(stored));
  sent = spaced(sent);
  const cut = stored.endsWith(ELLIPSIS) && !sent.trimEnd().endsWith(ELLIPSIS);
  const core = (cut ? stored.slice(0, -ELLIPSIS.length) : stored).trimStart();
  const want = sent.trimStart().slice(0, PREFIX);
  if (core === '' || want === '') return false;
  if (core.length >= want.length) return core.startsWith(want);
  return cut ? want.startsWith(core) : core === want.trimEnd();
}

async function confirmed(file: string, offset: number, text: string, ms: number): Promise<boolean> {
  const deadline = Date.now() + ms;
  for (;;) {
    const hit = parseLines(readFrom(file, offset)).some(
      (l) => l.event === 'UserPromptSubmit' && l.agent_id === undefined && l.synthetic !== true && typeof l.prompt === 'string' && promptMatches(l.prompt, text),
    );
    if (hit) return true;
    if (Date.now() >= deadline) return false;
    await sleep(POLL_MS);
  }
}

export function confirmOpts(env: NodeJS.ProcessEnv): { confirmMs?: number } {
  const ms = Number(env.MAITRE_SEND_CONFIRM_MS);
  return Number.isFinite(ms) && ms > 0 ? { confirmMs: ms } : {};
}

// herdr's prompt failed after it may have typed (a timeout, a bad answer): never "not sent".
export class MaybeTyped extends Error {
  constructor(room: string, cause: unknown) {
    super(`${room}: ${(cause instanceof Error ? cause.message : String(cause)).split('\n')[0]} — the request may not have been sent; check the room`);
    this.name = 'MaybeTyped';
  }
}

// Refused before anything was typed: the caller can say "not sent" for sure.
// reason: UNSENT_TEXT for a draft, else why the box could not be read.
export class DraftInBox extends Error {
  constructor(
    room: string,
    readonly reason: string,
  ) {
    super(`${room}: ${reason === UNSENT_TEXT ? DRAFT_LINE : reason}`);
    this.name = 'DraftInBox';
  }
}

export class DeliveryBusy extends Error {
  constructor(room: string) {
    super(`${room}: another message to it is on its way; try again in a moment`);
    this.name = 'DeliveryBusy';
  }
}

// The room runs in a backend that cannot type. lounge/js/panel.js matches this text to offer the copy button.
export const CANNOT_TYPE = 'needs you: type it in its window';
export class CannotType extends Error {
  constructor(room: string) {
    super(`${room}: ${CANNOT_TYPE}`);
    this.name = 'CannotType';
  }
}

// The caller's own last check before typing (beforeTyping) failed.
export class StaleDelivery extends Error {
  constructor(room: string) {
    super(`${room}: moved on before typing`);
    this.name = 'StaleDelivery';
  }
}

export const DRAFT_LINE = 'a draft sits in its input box; send or clear it in its tab';

// unsent: not confirmed, and the request may sit typed in the room's input box: the user has to look.
// unconfirmed: only for a busy room whose box no longer holds the text (its running turn took it).
export interface Delivered {
  result: 'delivered' | 'unconfirmed' | 'unsent';
  busy: boolean;
}

const RETYPE_MS = 500;
// How long the input box is watched after an unconfirmed delivery: under load the typed text shows up late.
const WATCH_MS = 15_000;
const BOX_POLL_MS = 1_000;
// After maître's own Enter emptied the box, how long more its hook line may take: under load the user's
// other UserPromptSubmit hooks run first (e2e run 5 saw it land 10.5-11 s after the Enter).
const LATE_HOOK_MS = 3_000;
// The longest a delivery waits on a room, herdr's own latency aside: the confirm window, the box watch,
// the second read, the confirm window after an Enter, and the late-hook grace.
export const WORST_DELIVERY_MS = CONFIRM_MS + WATCH_MS + RETYPE_MS + CONFIRM_MS + LATE_HOOK_MS;
const sameTyped = (a: string, b: string): boolean => a.replace(/\s+/g, '') === b.replace(/\s+/g, '');

// The input box on `screen` holds exactly `text` as maître typed it; Claude Code wraps a long one over lines.
export function holdsTyped(screen: string, text: string): boolean {
  const held = inputText(screen);
  return held !== undefined && held !== '' && sameTyped(held, text);
}

const readAnsi = ({ backend, handle }: Pane): Promise<string> => backend.read(handle, { ansi: true });

async function boxText(pane: Pane): Promise<string | undefined> {
  try {
    return inputText(await readAnsi(pane));
  } catch {
    return undefined;
  }
}

// How long a delivery waits for another one to the same room before it is refused as busy. The lounge's own
// message and answer wait at least one confirm window more, so a quick delivery ahead of them does not refuse them.
const LOCK_WAIT_MS = 5_000;
export const LOUNGE_LOCK_WAIT_MS = CONFIRM_MS + 2_000;
// A box not drawn yet (Claude Code still painting right after a wake) is read again for this long.
const BOX_WAIT_MS = 5_000;
// The longest the lounge's own message or answer can take, herdr's own latency aside: the lock wait, the box
// wait, then the delivery. The page waits longer than this before it calls a message unconfirmed.
export const LOUNGE_DELIVERY_WORST_MS = LOUNGE_LOCK_WAIT_MS + BOX_WAIT_MS + WORST_DELIVERY_MS;
const BOX_RETRY_MS = 250;
// Deliveries under way in this process, by room: one at a time, from typing through its confirmation.
const delivering = new Map<string, Promise<void>>();

async function holdRoom(slug: string, waitMs: number): Promise<() => void> {
  const until = Date.now() + waitMs;
  for (let busy = delivering.get(slug); busy !== undefined; busy = delivering.get(slug)) {
    const left = until - Date.now();
    if (left <= 0) throw new DeliveryBusy(slug);
    let timer: NodeJS.Timeout | undefined;
    await Promise.race([busy, new Promise((r) => (timer = setTimeout(r, left)))]);
    clearTimeout(timer);
  }
  let release!: () => void;
  delivering.set(slug, new Promise<void>((r) => (release = r)));
  return () => {
    delivering.delete(slug);
    release();
  };
}

type DeliverOpts = { confirmMs?: number; closing?: string; watchMs?: number; woken?: boolean; typed?: () => void; beforeTyping?: () => boolean; lockWaitMs?: number; boxWaitMs?: number };

// busy: the room was working; Claude Code injects the text into the running turn, between tool calls.
// closing: the token of the room's closing marker, when the caller holds it to keep closers off.
// woken: a wake came right before; a just-resumed Claude herdr calls working can show the typed text late.
// typed: called once the text may be in the room's box (herdr was asked to type and did not refuse).
// beforeTyping: the caller's own last check, right before typing; false stops it (StaleDelivery).
// Never over a draft (DraftInBox), and never alongside another delivery to the room (DeliveryBusy).
export async function deliverToRoom(room: string, text: string, env: NodeJS.ProcessEnv = process.env, opts: DeliverOpts = {}): Promise<Delivered> {
  const slug = roomSlug(room);
  const release = await holdRoom(slug, opts.lockWaitMs ?? LOCK_WAIT_MS);
  try {
    return await deliverHeld(slug, text, env, opts);
  } finally {
    release();
  }
}

async function deliverHeld(slug: string, text: string, env: NodeJS.ProcessEnv, opts: DeliverOpts): Promise<Delivered> {
  const rec = readRoom(slug, env);
  if (rec === undefined && !existsSync(join(roomDir(slug, env), 'room.json'))) throw noRoom(slug);
  if (rec === undefined || !isRecord(rec)) throw new Error(`room ${slug}: its record (room.json) is not valid`);
  const closing = () => {
    if (opts.closing !== undefined ? !ownsClosing(slug, opts.closing, env) : isClosing(slug, env)) throw new Error(`${slug} is closing`);
  };
  closing();
  if (text.trim() === '') throw new Error('nothing to send');
  if (Buffer.byteLength(text) > MAX_BRIEF_BYTES) throw new Error(`the message is too long (at most ${MAX_BRIEF_BYTES} bytes)`);
  const backend = backendFor(rec);
  await backend.ready(env);
  const windows = await backend.list();
  const live = await probeRoom(rec, windows, env);
  if (live === 'not running') {
    if (stillStarting(rec, windows, env)) throw stillStartingError(slug, 'room ');
    markNotRunning(rec, env);
    throw notRunning(rec, env);
  }
  if (!backend.canType) throw new CannotType(slug);
  if (live === 'blocked') throw waitingOnYou(slug);
  closing();
  // The last look before typing: whatever the box holds would be sent along with the text.
  const pane = paneOf(rec);
  const unsent = await boxEmpty(rec, opts.boxWaitMs ?? BOX_WAIT_MS);
  if (unsent !== undefined) throw new DraftInBox(slug, unsent);
  if (opts.beforeTyping !== undefined && !opts.beforeTyping()) throw new StaleDelivery(slug);
  // Again right before typing: a close that took the marker since would type /exit after the request.
  closing();
  const file = join(roomDir(slug, env), 'events.jsonl');
  const offset = fileSize(file);
  try {
    await backend.prompt(pane.handle, text);
  } catch (e) {
    if (e instanceof BackendError && e.code === 'agent_blocked') throw waitingOnYou(slug);
    opts.typed?.();
    throw new MaybeTyped(slug, e);
  }
  opts.typed?.();
  const ms = opts.confirmMs ?? CONFIRM_MS;
  const busy = live === 'working';
  if (await confirmed(file, offset, text, ms)) return { result: 'delivered', busy };
  // A busy room takes the text into its running turn: only a box that no longer holds it says so.
  if (busy && opts.woken !== true) {
    const held = await boxText(pane);
    if (held !== undefined && !sameTyped(held, text)) return { result: 'unconfirmed', busy: true };
  }
  const sent = await enterIfTyped(rec, pane, text, () => confirmed(file, offset, text, 0), opts.watchMs ?? opts.confirmMs ?? WATCH_MS, env);
  if (sent && (await confirmed(file, offset, text, ms))) return { result: 'delivered', busy };
  // The box no longer holds the text after maître's Enter: the hook line may just be late.
  if (sent && !holdsTyped(await readOr(pane), text) && (await confirmed(file, offset, text, LATE_HOOK_MS))) return { result: 'delivered', busy };
  if (confirmedNow(file, offset, text)) return { result: 'delivered', busy };
  // Under very high load the hook line came 16 s after maître's own Enter (a load of about 93): see whether
  // that Enter started a turn.
  if (sent && (await startedTurn(rec, pane, env))) return { result: 'delivered', busy };
  return { result: 'unsent', busy };
}

// undefined once the box shows empty. A draft is final at once; a box that is not there yet, or cannot be read,
// is read again until waitMs is over.
async function boxEmpty(rec: RoomRecord, waitMs: number): Promise<string | undefined> {
  const until = Date.now() + waitMs;
  for (;;) {
    const unsent = await unsentInput(rec);
    if (unsent === undefined || unsent === UNSENT_TEXT || Date.now() >= until) return unsent;
    await sleep(Math.min(BOX_RETRY_MS, Math.max(1, until - Date.now())));
  }
}

// Only after maître's own Enter, which it pressed over a box holding exactly its text: the box now empty,
// and Claude at work (its "esc to interrupt" line right above the box, or herdr saying working). A pane that
// cannot be read says nothing.
async function startedTurn(rec: RoomRecord, pane: Pane, env: NodeJS.ProcessEnv): Promise<boolean> {
  let screen: string;
  try {
    screen = await readAnsi(pane);
  } catch {
    return false;
  }
  if (inputText(screen) !== '') return false;
  if (workingShown(screen)) return true;
  try {
    return (await probeRoom(rec, undefined, env)) === 'working';
  } catch {
    return false;
  }
}

async function readOr(pane: Pane): Promise<string> {
  try {
    return await readAnsi(pane);
  } catch {
    return '';
  }
}

const confirmedNow = (file: string, offset: number, text: string): boolean =>
  parseLines(readFrom(file, offset)).some((l) => l.event === 'UserPromptSubmit' && l.agent_id === undefined && l.synthetic !== true && typeof l.prompt === 'string' && promptMatches(l.prompt, text));

// Watches the input box of an unconfirmed delivery (Claude Code still finishing its start can show the typed
// text late) and presses Enter once when it holds exactly maître's text, read twice and with the room
// still there. Never over anything else. true: Enter was pressed; false: confirmed meanwhile, or not pressed.
async function enterIfTyped(rec: RoomRecord, pane: Pane, text: string, done: () => Promise<boolean>, watchMs: number, env: NodeJS.ProcessEnv): Promise<boolean> {
  const until = Date.now() + watchMs;
  const every = Math.min(BOX_POLL_MS, Math.max(20, Math.floor(watchMs / 5)));
  for (;;) {
    if (await done()) return false;
    const held = await boxText(pane);
    if (held !== undefined && held !== '') {
      if (!sameTyped(held, text)) return false;
      await sleep(RETYPE_MS);
      // The probe first, so the last read is the step right before the Enter.
      let live: RoomLiveness;
      try {
        live = await probeRoom(rec, undefined, env);
      } catch {
        return false;
      }
      if (live !== 'idle' && live !== 'unknown') return false;
      const still = await boxText(pane);
      if (still === undefined || still === '') {
        if (await done()) return false;
      } else {
        if (!sameTyped(still, text)) return false;
        try {
          await pane.backend.keys(pane.handle, 'enter');
        } catch {
          return false;
        }
        return true;
      }
    }
    if (Date.now() >= until) return false;
    await sleep(Math.max(1, Math.min(every, until - Date.now())));
  }
}

export function describeDelivery(room: string, r: Delivered): string {
  if (r.result === 'delivered') return `sent to ${room}`;
  if (r.result === 'unsent') return `not confirmed: the request may be typed in ${room}'s input — check its tab and press Enter there`;
  return `sent to ${room} — it's busy and will see it during this turn`;
}

export interface RoomRow {
  room: string;
  project?: string;
  model: string;
  // 'queued': waiting for a seat; 'failed': left the queue after failing to open.
  herdr: RoomLiveness | 'queued' | 'failed';
  lounge: string;
  // A wake left it still starting in its tab: not running for herdr, yet not parked.
  starting?: true;
}

// The newest LOUNGE_TAIL_BYTES of a room's hook events: all the doorman, janitor and CLI read of a room.
export function readEventsTail(room: string, env: NodeJS.ProcessEnv): HookLine[] {
  const file = join(roomDir(room, env), 'events.jsonl');
  const size = fileSize(file);
  let text = readFrom(file, Math.max(0, size - LOUNGE_TAIL_BYTES));
  if (size > LOUNGE_TAIL_BYTES) text = text.slice(text.indexOf('\n') + 1);
  return parseLines(text);
}

// The lounge's view of a room: its live state, a couch that still holds, a dead room's pending reasons.
function loungeColumn(rec: RoomRecord, herdr: RoomLiveness, env: NodeJS.ProcessEnv): string {
  if (rec.closedBy !== undefined) return 'closed';
  const sessions = new RoomSessions();
  let last: number | undefined;
  let prompted = -Infinity;
  for (const l of readEventsTail(rec.room, env)) {
    sessions.add(l);
    if (l.outside === true) continue;
    if (countsAsActivity(l)) last = l.ts;
    if (readsNotice(l) && typeof l.ts === 'number') prompted = Math.max(prompted, l.ts);
  }
  const state = sessions.own;
  const parked = herdr === 'not running' && parkedState(rec, env) !== undefined;
  const column = loungeState(rec, herdr, parked ? 'parked' : (state?.state ?? '-'), last);
  const unfinished = herdr === 'not running' && unfinishedClose(rec, env);
  const hint = parked
    ? ` — wake: maitre room wake ${rec.room}`
    : unfinished
      ? ` — its close did not finish: maitre room close ${rec.room}`
      : herdr === 'not running' && crashedHint(rec, env)
        ? ` — if its Claude crashed, wake: maitre room wake ${rec.room}`
        : '';
  return withNotice(`${column}${hint}`, rec, prompted, env);
}

// A PR notice the room has not read yet (no real prompt since), as the lounge shows it.
function withNotice(column: string, rec: RoomRecord, prompted: number, env: NodeJS.ProcessEnv): string {
  const n = roomPr(rec, env)?.notice;
  if (n === undefined || prompted > n.since) return column;
  return `${column}; PR ${n.kind}: ${shownText(n.text, NOTICE_SHOWN)}`;
}

function loungeState(rec: RoomRecord, herdr: RoomLiveness, shown: string, last: number | undefined): string {
  const couch = parked(rec.couch);
  const up = herdr === 'idle' || herdr === 'unknown';
  if (couch !== undefined && up && couchHolds(couch, shown, last)) return `couch: ${couch.reasons.join('; ')}`;
  const pending = parked(rec.pending);
  if (pending !== undefined && herdr === 'not running' && (last ?? -Infinity) <= pending.since) return `${shown}, pending: ${pending.reasons.join('; ')}`;
  return shown;
}

const NOTICE_SHOWN = 80;

export function isRecord(rec: RoomRecord): boolean {
  if (typeof rec.room !== 'string') return false;
  try {
    return roomSlug(rec.room) === rec.room;
  } catch {
    return false;
  }
}

// Open rooms, then the queue and the rooms that failed to leave it (`queue: false` lists open rooms only).
// With `warn`, an unreadable queue file is reported there and the other rows are still listed.
export async function listRoomRows(env: NodeJS.ProcessEnv = process.env, opts: { queue?: boolean; warn?: (w: string) => void } = {}): Promise<RoomRow[]> {
  const recs = listRooms(env).filter(isRecord);
  const rows: RoomRow[] = [];
  if (recs.length > 0) {
    // Listing never starts herdr: with no server there are no tabs.
    const windows = await windowsFor(recs, (backend) =>
      backend.list(env).catch((e: unknown) => {
        if (e instanceof BackendError && e.code === 'server_not_running') return [];
        throw e;
      }),
    );
    for (const rec of recs) {
      const herdr = await probeRoom(rec, windows, env);
      const starting = herdr === 'not running' && stillStarting(rec, windows, env);
      if (herdr === 'not running' && !starting) markNotRunning(rec, env);
      rows.push({
        room: rec.room,
        ...(rec.project !== undefined ? { project: rec.project } : {}),
        model: typeof rec.model === 'string' ? rec.model : '-',
        herdr,
        lounge: starting ? 'starting — check its tab' : loungeColumn(rec, herdr, env),
        ...(starting ? { starting: true as const } : {}),
      });
    }
  }
  if (opts.queue === false) return rows;
  const waiting = (e: { room: string; route: { project?: unknown; model?: unknown } }) => ({
    room: e.room,
    ...(typeof e.route.project === 'string' ? { project: e.route.project } : {}),
    model: typeof e.route.model === 'string' ? e.route.model : '-',
  });
  const read = <T>(f: () => T[]): T[] => {
    if (opts.warn === undefined) return f();
    try {
      return f();
    } catch (err) {
      opts.warn((err as Error).message);
      return [];
    }
  };
  read(() => readQueue(env)).forEach((e, i) => {
    const why = e.waiting !== undefined ? `, waiting: ${e.waiting}` : '';
    const last = e.lastError !== undefined ? `, last try failed: ${e.lastError}` : '';
    rows.push({ ...waiting(e), herdr: 'queued', lounge: `position ${i + 1}${why}${last}` });
  });
  for (const e of read(() => readFailed(env))) {
    rows.push({ ...waiting(e), herdr: 'failed', lounge: `gave up: ${e.lastError ?? 'unknown error'} (requests ${e.requestIds.join(', ')})` });
  }
  return rows;
}

async function waitForExit({ backend, handle }: Pane, ms: number): Promise<void> {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    const live = await backend.alive(handle);
    if (live === 'not running' || live === 'gone') return;
    await sleep(POLL_MS);
  }
}

// Why a close stopped before touching the tab: the room is not idle (a janitor close never cuts a turn),
// or its input box may hold text the user has not sent, which `/exit` would be typed after.
export class CloseStopped extends Error {
  constructor(
    readonly room: string,
    readonly kind: 'active' | 'input',
    readonly reason: string,
  ) {
    const next = reason === UNSENT_TEXT ? 'send or clear it in its tab' : 'check the room in its tab (or exit it there)';
    super(kind === 'active' ? `room ${room} became active` : `${room} was not closed: ${reason} — ${next}, then close it again`);
    this.name = 'CloseStopped';
  }
}

export const UNSENT_TEXT = 'unsent text in its input';
export const LOST_TEXT = 'its tab shows a Claude herdr does not detect';
const NO_INPUT_LINE = 'could not find its input line';
const RULE = /^─{8,}$/;
const PROMPT_MARK = '❯';
// A chip ("[Pasted text #1 +3 lines]", "[Image #1]", any other bracketed token) is the user's content even
// when drawn dim: it would be sent along with `/exit`.
const CHIP = /\[[^\]]*\]/;

// What Claude Code's input box (the bottom pair of rules, starting with ❯) holds, exactly: ''
// for nothing after the ❯ and its one separating space (alone, or with one empty line under it, the way an idle
// box is drawn), or for dim text alone (the placeholder or a grey
// suggestion; typed text is never dim) without a chip. Spaces count. undefined when no such box is on screen.
export function inputText(screen: string): string | undefined {
  const lines = screen.split('\n').map(cells);
  const plain = lines.map(plainOf);
  const rules = plain.flatMap((l, i) => (RULE.test(l.trim()) ? [i] : []));
  // Only the bottom pair of rules: a rule typed inside a draft, or a mode without ❯ (bash `!`, memory `#`),
  // must never make an earlier, empty-looking pair the input box.
  if (rules.length < 2) return undefined;
  const top = rules[rules.length - 2]!;
  const bottom = rules[rules.length - 1]!;
  if (bottom - top < 2 || !plain[top + 1]!.trimStart().startsWith(PROMPT_MARK)) return undefined;
  const first = lines[top + 1]!;
  let rest = first.slice(first.findIndex((x) => x.c === PROMPT_MARK) + 1);
  if (rest[0]?.c === '\u00a0' || rest[0]?.c === ' ') rest = rest.slice(1);
  for (const l of lines.slice(top + 2, bottom)) rest = [...rest, { c: '\n', dim: false, inverse: false }, ...l];
  const text = plainOf(rest);
  const shown = rest.filter((x) => x.c !== '\n');
  // Claude Code 2.1.337 draws an idle box as the ❯ line and one empty line; that exact shape holds nothing.
  if (text === '\n') return '';
  if (text === '' || (shown.length > 0 && shown.every((x) => x.dim) && !CHIP.test(text))) return '';
  return text;
}

// Claude Code's line while it works ("✻ Thinking… (esc to interrupt)"), within the few lines right above
// its input box: the same words further up are only text on screen.
export function workingShown(screen: string): boolean {
  const plain = screen.split('\n').map((l) => plainOf(cells(l)));
  const rules = plain.flatMap((l, i) => (RULE.test(l.trim()) ? [i] : []));
  if (rules.length < 2) return false;
  const top = rules[rules.length - 2]!;
  return plain.slice(Math.max(0, top - 3), top).some((l) => /\besc to interrupt\b/.test(l));
}

// A reason not to /exit the room: what its input box holds, or that it could not be read (the safe side).
export async function unsentInput(rec: RoomRecord): Promise<string | undefined> {
  let screen: string;
  try {
    screen = await readAnsi(paneOf(rec));
  } catch (err) {
    return `could not read its input: ${(err as Error).message.split('\n')[0]}`;
  }
  const typed = inputText(screen);
  if (typed === undefined) return NO_INPUT_LINE;
  return typed === '' ? undefined : UNSENT_TEXT;
}

// herdr not detecting a room's Claude does not prove it gone. In the room's own tab, without the exit line of
// the run its record names, Claude's input box on screen says it may still be there (with a draft): a reason
// not to close that tab. undefined: the tab is gone, its run ended, or it shows no input box.
export async function lostClaude(rec: RoomRecord, env: NodeJS.ProcessEnv = process.env, windows?: Windows): Promise<string | undefined> {
  if (handleOf(rec) === undefined || foreign(rec, env)) return undefined;
  const backend = backendFor(rec);
  const list = windows ?? (await backend.list());
  if (!list.some((w) => w.id === windowOf(rec) && w.label === roomLabel(rec))) return undefined;
  if (typeof rec.run === 'string' && readEventsTail(rec.room, env).some((l) => l.event === 'MaitreExit' && l.run === rec.run)) return undefined;
  // No screen to look at: the process the window runs is all there is.
  if (!backend.canRead) return (await backend.holdsAgent(windowOf(rec)!)) ? 'its Claude still runs in its window' : undefined;
  let screen: string;
  try {
    screen = await readAnsi(paneOf(rec));
  } catch (err) {
    return `could not read its tab: ${(err as Error).message.split('\n')[0]}`;
  }
  const typed = inputText(screen);
  if (typed === undefined) return undefined;
  return typed === '' ? LOST_TEXT : UNSENT_TEXT;
}

// The herdr half of closing: /exit an idle room with an empty input, then close its tab and any restored
// copies. A janitor close never cuts a turn: only an idle room (or one already gone) is closed by it.
export async function closeRoomTab(
  rec: RoomRecord,
  env: NodeJS.ProcessEnv = process.env,
  opts: { exitTimeoutMs?: number; by?: 'janitor' | 'user' } = {},
): Promise<RoomLiveness> {
  const backend = backendFor(rec);
  await backend.ready(env);
  const windows = await backend.list();
  const live = await probeRoom(rec, windows, env);
  if (opts.by === 'janitor' && live !== 'idle' && live !== 'not running') throw new CloseStopped(rec.room, 'active', 'room became active');
  const byUser = opts.by !== 'janitor';
  // A window nothing can read: the user's close goes ahead (checkInput said so), the janitor's still stops.
  const blind = byUser && !backend.canRead;
  if (live === 'not running' && !blind) {
    const lost = await lostClaude(rec, env, windows);
    if (lost !== undefined) throw new CloseStopped(rec.room, 'input', lost);
  }
  if (live === 'idle' && !blind) {
    const unsent = await unsentInput(rec);
    if (unsent !== undefined) throw new CloseStopped(rec.room, 'input', unsent);
    try {
      const pane = paneOf(rec);
      await pane.backend.prompt(pane.handle, '/exit');
      await waitForExit(pane, opts.exitTimeoutMs ?? EXIT_MS);
    } catch {
      // Closing the tab ends the session anyway.
    }
  }
  await closeRoomTabs(rec, windows, env, byUser);
  return live;
}

// For a close by hand, before its minutes are written: the same input check closeRoomTab makes again.
export async function checkInput(rec: RoomRecord, env: NodeJS.ProcessEnv = process.env): Promise<void> {
  const backend = backendFor(rec);
  await backend.ready(env);
  if (!backend.canRead) {
    console.error(`maitre: warning: ${rec.room}: its input box could not be checked; anything typed and not sent is lost`);
    return;
  }
  const live = await probeRoom(rec, undefined, env);
  if (live === 'not running') {
    const lost = await lostClaude(rec, env);
    if (lost !== undefined) throw new CloseStopped(rec.room, 'input', lost);
  }
  if (live !== 'idle') return;
  const unsent = await unsentInput(rec);
  if (unsent !== undefined) throw new CloseStopped(rec.room, 'input', unsent);
}
