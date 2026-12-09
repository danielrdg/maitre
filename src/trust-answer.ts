import { isClosing } from './closing.js';
import { ANSWERED_EVENT } from './events.js';
import { backendFor, handleOf, type RoomBackend, type RoomHandle } from './room-backend.js';
import { roomSlug, sleep } from './paths.js';
import { cells, plainOf, promptShown } from './prompt-screen.js';
import { fileSize, isRecord, linesSince, probeRoom, readEventsTail, roomEventsFile } from './room-open.js';
import { ownState, startingOnly } from './room-state.js';
import { readRoom, type RoomRecord } from './rooms.js';
import { appendRoomLine } from './status.js';
import { trustDialogShown } from './trust.js';

export type TrustChoice = 'yes' | 'no';
export type TrustAnswerResult = { ok: true; lines: string[] } | { ok: false; reason: string; moved?: true };

export const TRUST_MOVED = 'the room moved on; look again';
export const TRUST_NO_MATCH = "could not match the folder-trust dialog on screen; answer it in the room's tab";
export const TRUST_MAYBE_NOT = 'may not have been delivered; check the room';
export const TRUST_SENT_ONCE = "its keys were already sent once; answer it in the room's tab";

const CONFIRM_MS = 10_000;
const POLL_MS = 200;

const answering = new Set<string>();
// Per room, the note whose keys may have gone out: never sent twice, even if the dialog is still drawn.
const sentFor = new Map<string, number>();
const moved = (): TrustAnswerResult => ({ ok: false, reason: TRUST_MOVED, moved: true });
const refuse = (reason: string): TrustAnswerResult => ({ ok: false, reason });

// The dialog's own option rows, as trust.ts matches them.
const ROW = (label: string) => new RegExp(`^[\\s│|]*(❯\\s*)?(?:\\d+\\.\\s*)?${label}[\\s│|]*$`);
const NO_ROW = ROW('No, exit');
const YES_ROW = ROW('Yes, I trust this folder');

const RULE = /^─{20,}$/;

// The keys proven from the dialog's default (the cursor on "No, exit", "Yes" right below it). Any other
// screen gets no key: an unproven `up` could land on another option. Cursors are counted below the dialog's
// top rule, so a shell prompt drawn with `❯` above it does not count.
function keysFor(plain: string, choice: TrustChoice): string[] | undefined {
  const all = plain.split('\n').map((l) => l.trimEnd()).filter((l) => l.trim() !== '');
  const top = all.reduce((at, r, i) => (RULE.test(r.trim()) ? i : at), -1);
  const rows = all.slice(top + 1);
  if (rows.filter((r) => r.includes('❯')).length !== 1) return undefined;
  const no = rows.findIndex((r) => NO_ROW.test(r));
  const cursor = no >= 0 ? NO_ROW.exec(rows[no]!)?.[1] : undefined;
  if (cursor === undefined || !YES_ROW.test(rows[no + 1] ?? '') || rows.findIndex((r) => YES_ROW.test(r)) !== no + 1) return undefined;
  return choice === 'yes' ? ['down', 'enter'] : ['enter'];
}

function noteNow(room: string, since: number, env: NodeJS.ProcessEnv): boolean {
  const s = ownState(readEventsTail(room, env));
  const b = s?.state === 'blocked' ? s.block : undefined;
  return b !== undefined && startingOnly(s!) && b.trust === true && b.since === since && b.answered !== true;
}

interface Pane {
  backend: RoomBackend;
  handle: RoomHandle;
}

async function screenNow({ backend, handle }: Pane): Promise<{ ansi: string; plain: string } | undefined> {
  try {
    const ansi = await backend.read(handle, { ansi: true });
    return { ansi, plain: ansi.split('\n').map((l) => plainOf(cells(l))).join('\n') };
  } catch {
    return undefined;
  }
}

// Answers Claude Code's folder-trust dialog in a room, for maître's trust note `since` and only on a click:
// only while herdr says blocked, the note is still that one, and the dialog is on screen as maître knows it.
// Never throws.
export async function answerTrust(room: string, choice: TrustChoice, since: number, env: NodeJS.ProcessEnv = process.env, deps: { confirmMs?: number; pollMs?: number } = {}): Promise<TrustAnswerResult> {
  let slug: string;
  try {
    slug = roomSlug(room);
  } catch {
    return refuse('not a room name');
  }
  if (slug !== room) return refuse('not a room name');
  if (answering.has(slug)) return refuse('an answer to this room is already on its way');
  answering.add(slug);
  try {
    return await answerLocked(slug, choice, since, env, deps);
  } catch {
    return refuse(TRUST_NO_MATCH);
  } finally {
    answering.delete(slug);
  }
}

async function answerLocked(room: string, choice: TrustChoice, since: number, env: NodeJS.ProcessEnv, deps: { confirmMs?: number; pollMs?: number }): Promise<TrustAnswerResult> {
  const raw: unknown = readRoom(room, env);
  if (typeof raw !== 'object' || raw === null || !isRecord(raw as RoomRecord) || handleOf(raw as RoomRecord) === undefined) return refuse(`no running room named ${room}`);
  const rec = raw as RoomRecord;
  const pane: Pane = { backend: backendFor(rec), handle: handleOf(rec)! };
  if (!pane.backend.canRead) return refuse(`${room}: answer it in its window`);
  if (isClosing(room, env)) return refuse(`${room} is closing`);
  if (!noteNow(room, since, env)) return moved();
  if ((await probeRoom(rec, undefined, env)) !== 'blocked') return moved();
  const shown = await screenNow(pane);
  if (shown === undefined) return refuse(TRUST_NO_MATCH);
  if (!trustDialogShown(shown.plain)) return moved();
  // A prompt box on screen means the dialog's phrase is only quoted somewhere.
  if (promptShown(shown.ansi)) return refuse(TRUST_NO_MATCH);
  const keys = keysFor(shown.plain, choice);
  if (keys === undefined) return refuse(TRUST_NO_MATCH);
  if (sentFor.get(room) === since) return refuse(`${room}: ${TRUST_SENT_ONCE}`);
  // Again right before the key: a hook line, a close or herdr leaving blocked since the reads above wins.
  if (!noteNow(room, since, env) || isClosing(room, env)) return moved();
  if ((await pane.backend.alive(pane.handle)) !== 'blocked') return moved();

  const file = roomEventsFile(room, env);
  const offset = fileSize(file);
  sentFor.set(room, since);
  try {
    await pane.backend.keys(pane.handle, ...keys);
  } catch {
    return refuse(TRUST_MAYBE_NOT);
  }
  if (!(await confirmed(pane, file, offset, choice, deps.confirmMs ?? CONFIRM_MS, deps.pollMs ?? POLL_MS))) return refuse(`${room}: ${TRUST_MAYBE_NOT}`);
  const lines = [choice === 'yes' ? `${room}: trusted its folder` : `${room}: did not trust its folder, so its Claude exits`];
  try {
    appendRoomLine(room, ANSWERED_EVENT, { declared_since: since, kind: 'trust', choice }, env);
  } catch (err) {
    lines.push(`could not record the answer: ${(err as Error).message.split('\n')[0]}`);
  }
  return { ok: true, lines };
}

// Yes: the dialog gone and this launch's session started, or herdr sees an idle or working Claude. No: the
// dialog gone and the room's command ended, or no Claude left in the tab.
async function confirmed(pane: Pane, file: string, offset: number, choice: TrustChoice, ms: number, every: number): Promise<boolean> {
  const deadline = Date.now() + ms;
  for (;;) {
    if (await settled(pane, file, offset, choice)) return true;
    if (Date.now() >= deadline) return false;
    await sleep(Math.max(1, Math.min(every, deadline - Date.now())));
  }
}

async function settled(pane: Pane, file: string, offset: number, choice: TrustChoice): Promise<boolean> {
  const since = linesSince(file, offset);
  const main = (event: string) => since.some((l) => l.event === event && l.agent_id === undefined && l.outside !== true);
  let live: string;
  try {
    live = await pane.backend.alive(pane.handle);
  } catch {
    return false;
  }
  if (choice === 'no' && (live === 'gone' || main('MaitreExit'))) return true;
  const s = await screenNow(pane);
  if (s === undefined || trustDialogShown(s.plain)) return false;
  if (choice === 'yes') return main('SessionStart') || live === 'idle' || live === 'working';
  return live === 'not running';
}
