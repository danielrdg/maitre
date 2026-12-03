import { execFile, spawn } from 'node:child_process';
import { accessSync, constants, statSync } from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { delimiter, isAbsolute, join } from 'node:path';
import { cleanEnv } from './env.js';
import { FloorError, setTheme } from './floors.js';
import { HerdrError, focusWorkspace, herdrSession, listWorkspaces } from './herdr.js';
import type { LoungeAuth } from './lounge-server.js';
import { roomSlug } from './paths.js';
import { HIDDEN_QUESTION, NO_MATCH, answerRoom, type Answer, type AnswerResult } from './answer.js';
import { isClosing } from './closing.js';
import { ANSWERED_EVENT } from './events.js';
import { roomActivity } from './activity.js';
import { transcriptStamp, transcriptTurns, type Turn } from './minutes.js';
import { LOUNGE_LOCK_WAIT_MS, StaleDelivery, deliverToRoom, describeDelivery, isRecord, probeRoom, readEventsTail, roomEventsFile, roomLabel, type Delivered } from './room-open.js';
import { DECLARED_TOOL, blockHidden, ownState, startingOnly, type Block, type RoomState } from './room-state.js';
import { readRoom, type RoomRecord } from './rooms.js';
import { dispatchRouteDetailed, isRequestId, readRequests, routeRequests, storedRequestIds } from './router.js';
import { storeRequest } from './requests.js';
import { appendRoomLine } from './status.js';
import { safeBody, unsafeLine } from './text.js';
import { answerTrust, type TrustAnswerResult, type TrustChoice } from './trust-answer.js';
import { wakeRoom } from './wake.js';

export type WakeFn = (room: string, env: NodeJS.ProcessEnv) => Promise<{ resumed: boolean; lines: string[]; needsYou: boolean }>;
export type AnswerFn = (room: string, answer: Answer, env: NodeJS.ProcessEnv) => Promise<AnswerResult>;
export type DeliverFn = (
  room: string,
  text: string,
  env: NodeJS.ProcessEnv,
  opts: { confirmMs?: number; typed?: () => void; beforeTyping?: () => boolean; lockWaitMs?: number },
) => Promise<Delivered>;

export type ReceptionReply =
  | { kind: 'question'; id: string; text: string }
  | { kind: 'dispatched'; id: string; room: string; lines: string[]; needsYou: boolean; queued?: true }
  | { kind: 'error'; message: string };

export interface ReceptionDeps {
  store?: typeof storeRequest;
  route?: typeof routeRequests;
  dispatch?: typeof dispatchRouteDetailed;
}

export type TerminalCommand = { cmd: string; args: string[] };
export type SpawnTerminal = (c: TerminalCommand, env: NodeJS.ProcessEnv) => void | Promise<void>;

const MAX_BODY_BYTES = 16 * 1024;
const MAX_WAITING = 3;
// A follow-up to a parked room runs the router, a wake and a delivery in one job: their worst cases add up
// to about 190 s under load (188 s measured at worst). 240 s covers that with margin, so the reply (and its needsYou) still arrives.
// It counts from when the job starts, never from when it joined the queue.
export const RECEPTION_TIMEOUT_MS = 240_000;
// The longest a request waits behind the running one before it gets "busy, try again" (429). One that waited
// longer is behind a follow-up that wakes a room, which can hold the slot for minutes; the prompt window is
// better told at once. With the ceiling, a reply comes within 300 s, as the terminal reception's Bash
// timeout waits for a dispatch.
export const RECEPTION_WAIT_MS = 60_000;
const SHOW_ENV_TIMEOUT_MS = 5_000;
const BUSY = 'the maître is busy, try again';
const TOO_SLOW = 'the maître took too long to answer; check the lounge before sending it again';
export const NO_DISPLAY = 'no display; run maitre in a terminal';
export const NO_TERMINAL = 'no terminal found; install x-terminal-emulator or gnome-terminal';
// What a terminal needs from the graphical session; only filled in when the service env lacks them.
const SESSION_VARS = ['DISPLAY', 'WAYLAND_DISPLAY', 'XAUTHORITY', 'DBUS_SESSION_BUS_ADDRESS', 'XDG_RUNTIME_DIR'];

export class BusyError extends Error {
  constructor() {
    super(BUSY);
    this.name = 'BusyError';
  }
}

export class TimeoutError extends Error {
  constructor() {
    super(TOO_SLOW);
    this.name = 'TimeoutError';
  }
}

// One job runs at a time. A job waits at most waitMs for the slot, then is dropped as busy without running.
// The ceiling counts from when it starts: a job past it rejects its caller, yet keeps the slot until it
// really ends, so jobs never overlap.
export class ReceptionQueue {
  private readonly maxWaiting: number;
  private readonly timeoutMs: number;
  private readonly waitMs: number;
  private running = false;
  private readonly waiting: (() => void)[] = [];

  constructor(opts: { maxWaiting?: number; timeoutMs?: number; waitMs?: number } = {}) {
    this.maxWaiting = opts.maxWaiting ?? MAX_WAITING;
    this.timeoutMs = opts.timeoutMs ?? RECEPTION_TIMEOUT_MS;
    this.waitMs = opts.waitMs ?? RECEPTION_WAIT_MS;
  }

  get waitingCount(): number {
    return this.waiting.length;
  }

  run<T>(job: () => Promise<T>): Promise<T> {
    if (this.running && this.waiting.length >= this.maxWaiting) return Promise.reject(new BusyError());
    return new Promise<T>((resolve, reject) => {
      let waited: NodeJS.Timeout | undefined;
      const start = () => {
        clearTimeout(waited);
        this.running = true;
        const ceiling = setTimeout(() => reject(new TimeoutError()), this.timeoutMs);
        new Promise<T>((r) => r(job()))
          .then(resolve, reject)
          .finally(() => {
            clearTimeout(ceiling);
            this.running = false;
            this.waiting.shift()?.();
          });
      };
      if (!this.running) return start();
      this.waiting.push(start);
      waited = setTimeout(() => {
        const i = this.waiting.indexOf(start);
        // Started meanwhile: its answer is the job's, never "busy".
        if (i < 0) return;
        this.waiting.splice(i, 1);
        reject(new BusyError());
      }, this.waitMs);
    });
  }
}

type Checked = { text: string; answers?: string } | { error: string };

function checkReception(body: unknown, env: NodeJS.ProcessEnv): Checked {
  if (typeof body !== 'object' || body === null || Array.isArray(body)) return { error: 'the request must be a JSON object with a text string' };
  const { text, answers } = body as Record<string, unknown>;
  if (typeof text !== 'string') return { error: 'the request must be a JSON object with a text string' };
  if (text.trim() === '') return { error: 'the request text is empty' };
  if (text.includes('\0')) return { error: 'the request text contains a NUL character' };
  if (answers === undefined) return { text };
  if (typeof answers !== 'string' || !isRequestId(answers)) return { error: `invalid request id ${JSON.stringify(answers)}` };
  try {
    readRequests([answers], env);
  } catch (err) {
    return { error: (err as Error).message };
  }
  return { text, answers };
}

function confirmOpts(env: NodeJS.ProcessEnv): { confirmMs?: number } {
  const ms = Number(env.MAITRE_SEND_CONFIRM_MS);
  return Number.isFinite(ms) && ms > 0 ? { confirmMs: ms } : {};
}

export async function handleReception(body: unknown, env: NodeJS.ProcessEnv, deps: ReceptionDeps = {}): Promise<{ status: number; json: ReceptionReply }> {
  const checked = checkReception(body, env);
  if ('error' in checked) return { status: 400, json: { kind: 'error', message: checked.error } };
  const store = deps.store ?? storeRequest;
  const route = deps.route ?? routeRequests;
  const dispatch = deps.dispatch ?? dispatchRouteDetailed;
  try {
    const id = await store(checked.text, env);
    // An answer extends the conversation the question came from, so a second question keeps the first request.
    const before = checked.answers === undefined ? [] : (storedRequestIds(checked.answers, env) ?? [checked.answers]);
    const { route: found } = await route([...before, id], env);
    if (found.question !== undefined) return { status: 200, json: { kind: 'question', id, text: found.question } };
    const d = await dispatch(id, env, confirmOpts(env));
    return { status: 200, json: { kind: 'dispatched', id, room: d.room, lines: d.lines, needsYou: d.needsYou, ...(d.queued === true ? { queued: true as const } : {}) } };
  } catch (err) {
    return { status: 500, json: { kind: 'error', message: (err as Error).message } };
  }
}

// Absolute PATH entries only: a relative one would resolve against the service's working directory.
function which(name: string, env: NodeJS.ProcessEnv): string | undefined {
  for (const dir of (env.PATH ?? '').split(delimiter)) {
    if (!isAbsolute(dir)) continue;
    const file = join(dir, name);
    try {
      accessSync(file, constants.X_OK);
      if (statSync(file).isFile()) return file;
    } catch {
      continue;
    }
  }
  return undefined;
}

// A terminal emulator that runs `attach`; undefined when none is installed.
export function terminalFor(env: NodeJS.ProcessEnv, attach: string[]): TerminalCommand | undefined {
  const x = which('x-terminal-emulator', env);
  if (x !== undefined) return { cmd: x, args: ['-e', ...attach] };
  const gnome = which('gnome-terminal', env);
  if (gnome !== undefined) return { cmd: gnome, args: ['--', ...attach] };
  return undefined;
}

export function terminalCommand(env: NodeJS.ProcessEnv, session = herdrSession(env)): TerminalCommand | undefined {
  return terminalFor(env, [which('herdr', env) ?? 'herdr', '--session', session]);
}

const hasDisplay = (env: NodeJS.ProcessEnv) => Boolean(env.DISPLAY) || Boolean(env.WAYLAND_DISPLAY);

function userManagerEnv(env: NodeJS.ProcessEnv): Promise<Record<string, string>> {
  return new Promise((resolve) => {
    try {
      execFile('systemctl', ['--user', 'show-environment'], { env: cleanEnv(env), timeout: SHOW_ENV_TIMEOUT_MS, encoding: 'utf8' }, (err, stdout) => {
        const out: Record<string, string> = {};
        if (err !== null) return resolve(out);
        for (const line of stdout.split('\n')) {
          const eq = line.indexOf('=');
          if (eq <= 0) continue;
          const value = line.slice(eq + 1);
          // systemd prints values with special characters as $'…' escapes; none of the session vars needs one.
          if (value.startsWith("$'")) continue;
          out[line.slice(0, eq)] = value;
        }
        resolve(out);
      });
    } catch {
      resolve({});
    }
  });
}

export async function displayEnv(env: NodeJS.ProcessEnv): Promise<NodeJS.ProcessEnv | undefined> {
  if (hasDisplay(env)) return { ...env };
  const found = await userManagerEnv(env);
  if (!hasDisplay(found)) return undefined;
  const out: NodeJS.ProcessEnv = { ...env };
  for (const k of SESSION_VARS) if (!out[k] && found[k]) out[k] = found[k];
  return out;
}

export function spawnDetached(c: TerminalCommand, env: NodeJS.ProcessEnv): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn(c.cmd, c.args, { detached: true, stdio: 'ignore', env });
    child.once('error', reject);
    child.once('spawn', () => {
      child.unref();
      resolve();
    });
  });
}

function send(res: ServerResponse, status: number, json: unknown, extra: Record<string, string> = {}): void {
  if (res.headersSent) return;
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
    ...extra,
  });
  res.end(JSON.stringify(json));
}

const fail = (res: ServerResponse, status: number, message: string, extra: Record<string, string> = {}) =>
  send(res, status, { kind: 'error', message }, extra);

function notAllowed(req: IncomingMessage, res: ServerResponse, allow = 'POST'): true {
  req.resume();
  res.writeHead(405, { 'content-type': 'text/plain; charset=utf-8', allow });
  res.end('Method not allowed');
  return true;
}

function isJson(req: IncomingMessage): boolean {
  const type = (req.headers['content-type'] ?? '').split(';')[0].trim().toLowerCase();
  return type === 'application/json';
}

// undefined: the body passed MAX_BODY_BYTES; reading stops there.
function readBody(req: IncomingMessage): Promise<Buffer | undefined> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    const onData = (c: Buffer) => {
      size += c.length;
      if (size > MAX_BODY_BYTES) {
        req.off('data', onData);
        req.off('end', onEnd);
        resolve(undefined);
        return;
      }
      chunks.push(c);
    };
    const onEnd = () => resolve(Buffer.concat(chunks));
    req.on('data', onData);
    req.on('end', onEnd);
    req.once('error', reject);
  });
}

function tooLarge(res: ServerResponse): void {
  fail(res, 413, 'the request is too long (at most 16 KiB)', { connection: 'close' });
}

async function reception(req: IncomingMessage, res: ServerResponse, queue: ReceptionQueue, env: NodeJS.ProcessEnv, deps: ReceptionDeps): Promise<void> {
  if (!isJson(req)) {
    req.resume();
    return fail(res, 400, 'the body must be JSON (content-type: application/json)');
  }
  if (Number(req.headers['content-length'] ?? 0) > MAX_BODY_BYTES) return tooLarge(res);
  const raw = await readBody(req);
  if (raw === undefined) return tooLarge(res);
  let body: unknown;
  try {
    body = JSON.parse(raw.toString('utf8'));
  } catch {
    return fail(res, 400, 'the body is not valid JSON');
  }
  // Checked again in the job; refusing here keeps bad input out of the queue.
  const checked = checkReception(body, env);
  if ('error' in checked) return fail(res, 400, checked.error);
  try {
    const r = await queue.run(() => handleReception(body, env, deps));
    send(res, r.status, r.json);
  } catch (err) {
    if (err instanceof BusyError) return fail(res, 429, err.message);
    if (err instanceof TimeoutError) return fail(res, 504, err.message);
    fail(res, 500, (err as Error).message);
  }
}

function validRoom(name: string): boolean {
  if (!/^[a-z0-9-]+$/.test(name)) return false;
  try {
    return roomSlug(name) === name;
  } catch {
    return false;
  }
}

function registered(room: string, env: NodeJS.ProcessEnv): RoomRecord | undefined {
  try {
    const rec = readRoom(room, env);
    return typeof rec === 'object' && rec !== null && isRecord(rec) ? rec : undefined;
  } catch {
    return undefined;
  }
}

async function terminal(res: ServerResponse, room: string, env: NodeJS.ProcessEnv, spawnTerminal: SpawnTerminal): Promise<void> {
  const notRunning = () => fail(res, 409, `${room} is not running`);
  const rec = registered(room, env);
  if (rec?.herdr === undefined) return notRunning();
  let workspaces: { id: string; label: string }[];
  try {
    workspaces = await listWorkspaces();
    if ((await probeRoom(rec, workspaces, env)) === 'not running') return notRunning();
  } catch (err) {
    // No herdr server (after a reboot, say) means no room runs.
    if (err instanceof HerdrError) return notRunning();
    throw err;
  }
  const ws = workspaces.find((w) => w.id === rec.herdr!.workspaceId && w.label === roomLabel(rec));
  if (ws === undefined) return notRunning();
  const denv = await displayEnv(env);
  if (denv === undefined) return fail(res, 503, NO_DISPLAY);
  const cmd = terminalCommand(denv);
  if (cmd === undefined) return fail(res, 503, NO_TERMINAL);
  await focusWorkspace(ws.id);
  await spawnTerminal(cmd, cleanEnv(denv));
  send(res, 200, { kind: 'ok' });
}

// The panel's Wake button: a parked room (or one whose Claude is gone) comes back with its session.
async function wake(res: ServerResponse, room: string, env: NodeJS.ProcessEnv, wakeFn: WakeFn): Promise<void> {
  if (registered(room, env) === undefined) return fail(res, 404, `no room named ${room}`);
  let woken: Awaited<ReturnType<WakeFn>>;
  try {
    woken = await wakeFn(room, env);
  } catch (err) {
    return fail(res, 409, (err as Error).message);
  }
  send(res, 200, { kind: 'woken', room, lines: woken.lines, needsYou: woken.needsYou });
}

// The floor view's theme button. Only floors.json is written; the name is looked up there, never put in a path.
async function floorTheme(req: IncomingMessage, res: ServerResponse, project: string, env: NodeJS.ProcessEnv, changed: () => void): Promise<void> {
  if (!isJson(req)) {
    req.resume();
    return fail(res, 400, 'the body must be JSON (content-type: application/json)');
  }
  if (Number(req.headers['content-length'] ?? 0) > MAX_BODY_BYTES) return tooLarge(res);
  const raw = await readBody(req);
  if (raw === undefined) return tooLarge(res);
  let body: unknown;
  try {
    body = JSON.parse(raw.toString('utf8'));
  } catch {
    return fail(res, 400, 'the body is not valid JSON');
  }
  const theme: unknown = typeof body === 'object' && body !== null && !Array.isArray(body) ? (body as Record<string, unknown>).theme : undefined;
  if (typeof theme !== 'string') return fail(res, 400, 'the request must be a JSON object with a theme string');
  let floor: ReturnType<typeof setTheme>;
  try {
    floor = setTheme(project, theme, env);
  } catch (err) {
    if (err instanceof FloorError) return fail(res, err.code === 'locked' ? 409 : 400, err.message);
    throw err;
  }
  changed();
  send(res, 200, { kind: 'ok', floor });
}

const MAX_ANSWER_TEXT = 2_000;
const MAX_CHOICE = 200;
const MAX_TOOL_USE_ID = 200;
const ANSWER_KEYS = new Set(['toolUseId', 'blockSince', 'choice', 'text', 'declared', 'trust']);
const MOVED_ON = 'the room moved on; look again';
const OWN_NOTE = "that is maître's own note; check the room's tab";
const ALREADY_SENT = 'already sent';
const COMMAND = 'this option would run as a command; answer in the tab';
const HIDDEN_OPTION = 'this option holds hidden or control characters; answer in the tab';
const HIDDEN_TEXT = 'the text holds hidden or control characters, or a newline; answer in the tab';
// Claude Code reads these at the start of a prompt as a slash command, bash mode, memory or a file mention.
const COMMAND_START = /^[/!#@]/;

// Rooms with a declared-block answer or a message on its way, and which; answerRoom keeps its own for hook blocks.
const delivering = new Map<string, 'an answer' | 'a message'>();
const onItsWay = (room: string): string => `${delivering.get(room)} to this room is already on its way`;
// The declared block (by its since) whose answer may have gone out, per room events file: a fast path in
// front of the MaitreAnswered line that also tells a restarted lounge or another process.
const answeredDeclared = new Map<string, number>();

type AnswerBody = { toolUseId?: string; blockSince?: number } & ({ choice: string } | { text: string } | { trust: TrustChoice });

// Never puts the client's values in its message: free text must not come back or reach a log.
function checkAnswer(body: unknown): AnswerBody | string {
  if (typeof body !== 'object' || body === null || Array.isArray(body)) return 'the request must be a JSON object with a choice or a text';
  const b = body as Record<string, unknown>;
  if (Object.keys(b).some((k) => !ANSWER_KEYS.has(k))) return 'the request holds an unknown field';
  if (b.declared !== undefined && b.declared !== true) return 'declared can only be true';
  const { toolUseId, choice, text } = b;
  if (toolUseId !== undefined && (typeof toolUseId !== 'string' || toolUseId.length > MAX_TOOL_USE_ID)) return 'the toolUseId is not valid';
  if (b.blockSince !== undefined && (typeof b.blockSince !== 'number' || !Number.isFinite(b.blockSince))) return 'the blockSince is not valid';
  const id = { ...(toolUseId === undefined ? {} : { toolUseId }), ...(b.blockSince === undefined ? {} : { blockSince: b.blockSince as number }) };
  if (b.trust !== undefined) {
    if (b.trust !== 'yes' && b.trust !== 'no') return 'trust can only be "yes" or "no"';
    if (choice !== undefined || text !== undefined) return 'answer with one choice, text or trust';
    return { ...id, trust: b.trust };
  }
  if ((choice === undefined) === (text === undefined)) return 'answer with one choice or with text';
  if (choice !== undefined) {
    if (typeof choice !== 'string' || choice === '' || choice.length > MAX_CHOICE) return `the choice must be a string of 1 to ${MAX_CHOICE} characters`;
    if (choice.includes('\0')) return 'the choice contains a NUL character';
    return { ...id, choice };
  }
  if (typeof text !== 'string' || text.trim() === '') return 'the text must be a non-empty string';
  if (text.length > MAX_ANSWER_TEXT) return `the text is too long (at most ${MAX_ANSWER_TEXT} characters)`;
  if (text.includes('\0')) return 'the text contains a NUL character';
  return { ...id, text };
}

// The room's state as the lounge's reducer gives it, read fresh from its events.
function roomState(room: string, env: NodeJS.ProcessEnv): RoomState | undefined {
  const s = ownState(readEventsTail(room, env));
  return s;
}

export type TrustFn = (room: string, choice: TrustChoice, since: number, env: NodeJS.ProcessEnv) => Promise<TrustAnswerResult>;

export interface AnswerFns {
  answer: AnswerFn;
  deliver: DeliverFn;
  trust?: TrustFn;
}

type Outcome = { ok: boolean; lines: string[]; needsYou?: true } | { moved: true };

// The room's declared block, still unanswered, with this identity.
function declaredNow(room: string, since: number, env: NodeJS.ProcessEnv): boolean {
  const s = roomState(room, env);
  const b = s?.state === 'blocked' ? s.block : undefined;
  return b?.tool === DECLARED_TOOL && b.since === since && b.answered !== true && !startingOnly(s!);
}

// The parsed body, or undefined once the refusal was sent.
async function jsonBody(req: IncomingMessage, res: ServerResponse): Promise<{ body: unknown } | undefined> {
  if (!isJson(req)) {
    req.resume();
    fail(res, 400, 'the body must be JSON (content-type: application/json)');
    return undefined;
  }
  if (Number(req.headers['content-length'] ?? 0) > MAX_BODY_BYTES) return void tooLarge(res);
  const raw = await readBody(req);
  if (raw === undefined) return void tooLarge(res);
  try {
    return { body: JSON.parse(raw.toString('utf8')) as unknown };
  } catch {
    fail(res, 400, 'the body is not valid JSON');
    return undefined;
  }
}

// What an answer comes to: a refusal with its HTTP status, or what was told.
export type AnswerReply = { status: number; error: string } | { ok: boolean; lines: string[]; needsYou?: true };

// A declared option the room's Claude wrote is typed only when plain and not read as a command. The user's
// own text may start like one, but `herdr agent prompt` has no guard of its own against the rest.
function declaredRefusal(choice: string): string | undefined {
  if (unsafeLine(choice)) return HIDDEN_OPTION;
  if (COMMAND_START.test(choice.trim())) return COMMAND;
  return undefined;
}

// Whether answerBlock would take this option label as a choice (it may still refuse it for the room's sake).
export function offersChoice(label: string, declared: boolean): boolean {
  return typeof checkAnswer({ choice: label }) !== 'string' && !(declared && declaredRefusal(label) !== undefined);
}

const DEFAULT_FNS: AnswerFns = {
  answer: (room, a, e) => answerRoom(room, a, e),
  deliver: (room, text, e, o) => deliverToRoom(room, text, e, o),
  trust: (room, choice, since, e) => answerTrust(room, choice, since, e),
};

// The server, never the client, says which kind of block is answered: a hook block goes to answerRoom with its
// toolUseId, a declared one (`maitre status blocked`) gets its option label or the text as a message.
// The answer route and a desktop notification's button both come here, so both get the same checks.
export async function answerBlock(room: string, body: unknown, env: NodeJS.ProcessEnv, fns: AnswerFns = DEFAULT_FNS): Promise<AnswerReply> {
  if (!validRoom(room)) return { status: 400, error: `invalid room name ${JSON.stringify(room)}` };
  const a = checkAnswer(body);
  if (typeof a === 'string') return { status: 400, error: a };
  const rec = registered(room, env);
  if (rec === undefined) return { status: 404, error: `no room named ${room}` };
  const s = roomState(room, env);
  const block = s?.state === 'blocked' ? s.block : undefined;
  const moved = { status: 409, error: MOVED_ON };
  if (block === undefined) return moved;
  let out: Outcome;
  if (block.tool === DECLARED_TOOL) {
    if (startingOnly(s!)) {
      // Of maître's own notes, only the folder-trust dialog's is answered here, and only with its two buttons.
      if (!('trust' in a) || block.trust !== true) return { status: 409, error: OWN_NOTE };
      if (a.toolUseId !== undefined || block.since === undefined || a.blockSince !== block.since) return moved;
      const r = await (fns.trust ?? DEFAULT_FNS.trust!)(room, a.trust, block.since, env);
      if (r.ok) return { ok: true, lines: r.lines };
      return r.moved === true ? moved : { ok: false, lines: [r.reason] };
    }
    if ('trust' in a) return moved;
    if (a.toolUseId !== undefined || block.since === undefined || a.blockSince !== block.since) return moved;
    if ('choice' in a && !(block.questions?.[0]?.options ?? []).some((o) => o.label === a.choice)) return moved;
    // As plan() refuses a hook question: its labels could look like each other, whichever is picked.
    const refused = ('choice' in a ? declaredRefusal(a.choice) : unsafeLine(a.text) ? HIDDEN_TEXT : undefined) ?? (blockHidden(block) ? HIDDEN_QUESTION : undefined);
    if (refused !== undefined) out = { ok: false, lines: [refused] };
    else out = await declaredAnswer(room, rec, block, 'choice' in a ? { choice: 'option', text: a.choice } : { choice: 'text', text: a.text }, env, fns);
  } else if (a.blockSince !== undefined || 'trust' in a) {
    return moved;
  } else if (block.toolUseId === undefined) {
    out = { ok: false, lines: [NO_MATCH] };
  } else {
    if (a.toolUseId !== block.toolUseId) return moved;
    const r = await fns.answer(room, 'choice' in a ? { toolUseId: block.toolUseId, choice: a.choice } : { toolUseId: block.toolUseId, text: a.text }, env);
    out = r.ok ? { ok: true, lines: r.lines } : { ok: false, lines: [r.reason] };
  }
  return 'moved' in out ? moved : out;
}

async function answer(req: IncomingMessage, res: ServerResponse, room: string, env: NodeJS.ProcessEnv, fns: AnswerFns): Promise<void> {
  const parsed = await jsonBody(req, res);
  if (parsed === undefined) return;
  const out = await answerBlock(room, parsed.body, env, fns);
  if ('error' in out) return fail(res, out.status, out.error);
  told(res, room, env, out);
}

function told(res: ServerResponse, room: string, env: NodeJS.ProcessEnv, out: { ok: boolean; lines: string[]; needsYou?: true }): void {
  // The room's tab is worth opening while it has one and is not closing.
  const now = registered(room, env);
  const hint = now?.herdr !== undefined && !isClosing(room, env) ? { open: true as const } : {};
  if (!out.ok) return send(res, 200, { kind: 'notSent', lines: out.lines, needsYou: true, ...hint });
  send(res, 200, { kind: 'ok', lines: out.lines, ...(out.needsYou ? { needsYou: true, ...hint } : {}) });
}

// The checks and the lock are taken in the same tick as the block was read: a second click cannot slip between.
// deliverToRoom checks the box for a draft, then the block again (beforeTyping), right before typing.
// Once the text may have been typed, the block is recorded as answered whatever the outcome; the text never is.
async function declaredAnswer(
  room: string,
  rec: RoomRecord,
  block: Block,
  answer: { choice: 'option' | 'text'; text: string },
  env: NodeJS.ProcessEnv,
  fns: AnswerFns,
): Promise<Outcome> {
  const since = block.since!;
  const key = roomEventsFile(room, env);
  if (block.answered === true || answeredDeclared.get(key) === since) return { ok: false, lines: [ALREADY_SENT] };
  if (delivering.has(room)) return { ok: false, lines: [onItsWay(room)] };
  delivering.set(room, 'an answer');
  let typed = false;
  const record = (): string[] => {
    answeredDeclared.set(key, since);
    try {
      appendRoomLine(room, ANSWERED_EVENT, { declared_since: since, kind: 'declared', choice: answer.choice }, env);
      return [];
    } catch (err) {
      return [`could not record the answer: ${(err as Error).message.split('\n')[0]}`];
    }
  };
  try {
    if (rec.herdr === undefined) return { ok: false, lines: [`${room} is not running`] };
    // The room may have posted another block, or been answered elsewhere, while deliverToRoom looked.
    const still = () => declaredNow(room, since, env) && answeredDeclared.get(key) !== since;
    let sent: Delivered;
    try {
      sent = await fns.deliver(room, answer.text, env, { ...confirmOpts(env), typed: () => (typed = true), beforeTyping: still, lockWaitMs: LOUNGE_LOCK_WAIT_MS });
    } catch (err) {
      if (err instanceof StaleDelivery) return { moved: true };
      const line = (err as Error).message.split('\n')[0]!;
      return { ok: false, lines: [line, ...(typed ? record() : [])] };
    }
    const lines = [describeDelivery(room, sent), ...record()];
    if (sent.result === 'unsent') return { ok: false, lines };
    return sent.result === 'delivered' ? { ok: true, lines } : { ok: true, lines, needsYou: true };
  } finally {
    delivering.delete(room);
  }
}

const MAX_MESSAGE = 2_000;
const PLAIN_MESSAGE = 'the text holds hidden or control characters; type it in the tab';
const ON_A_PROMPT = 'is waiting on a prompt: answer it in the panel or its tab';

// Never puts the client's text in its message. Newlines are fine: `herdr agent prompt` pastes the text whole.
export function checkMessage(body: unknown): { text: string } | string {
  if (typeof body !== 'object' || body === null || Array.isArray(body)) return 'the request must be a JSON object with a text';
  const b = body as Record<string, unknown>;
  if (Object.keys(b).some((k) => k !== 'text')) return 'the request holds an unknown field';
  const { text } = b;
  if (typeof text !== 'string' || text.trim() === '') return 'the text must be a non-empty string';
  if (text.length > MAX_MESSAGE) return `the text is too long (at most ${MAX_MESSAGE} characters)`;
  if (unsafeLine(text.replace(/\n/g, ''))) return PLAIN_MESSAGE;
  return { text };
}

// The message field: the user's text for the room, delivered like `maitre room send` (never over a draft).
async function message(req: IncomingMessage, res: ServerResponse, room: string, env: NodeJS.ProcessEnv, deliver: DeliverFn): Promise<void> {
  const parsed = await jsonBody(req, res);
  if (parsed === undefined) return;
  const m = checkMessage(parsed.body);
  if (typeof m === 'string') return fail(res, 400, m);
  const rec = registered(room, env);
  if (rec === undefined) return fail(res, 404, `no room named ${room}`);
  if (rec.herdr === undefined) return told(res, room, env, { ok: false, lines: [`${room} is not running`] });
  const s = roomState(room, env);
  // Answers go through /answer; a declared block (only a message the room asked for) can take one.
  if (s?.state === 'blocked' && s.block?.tool !== DECLARED_TOOL) return told(res, room, env, { ok: false, lines: [`${room} ${ON_A_PROMPT}`] });
  // A page that gave up waiting may send the same text again: it is refused, never queued behind the first.
  if (delivering.has(room)) return told(res, room, env, { ok: false, lines: [onItsWay(room)] });
  delivering.set(room, 'a message');
  let sent: Delivered;
  try {
    sent = await deliver(room, m.text, env, { ...confirmOpts(env), lockWaitMs: LOUNGE_LOCK_WAIT_MS });
  } catch (err) {
    return told(res, room, env, { ok: false, lines: [(err as Error).message.split('\n')[0]!] });
  } finally {
    delivering.delete(room);
  }
  const lines = [describeDelivery(room, sent)];
  if (sent.result === 'unsent') return told(res, room, env, { ok: false, lines });
  told(res, room, env, sent.result === 'delivered' ? { ok: true, lines } : { ok: true, lines, needsYou: true });
}

const CONVERSATION_BYTES = 8 * 1024;
const TURN_BYTES = 2 * 1024;
// A tail of the transcript, not all of it: tool results make it long, and the panel asks every few seconds.
const CONVERSATION_TAIL = 2 * 1024 * 1024;
const ELLIPSIS = '…';

// The newest part of s within `bytes`, never half a character.
function clipTail(s: string, bytes: number): string {
  if (Buffer.byteLength(s) <= bytes) return s;
  const chars = Array.from(s);
  let used = Buffer.byteLength(ELLIPSIS);
  let i = chars.length;
  while (i > 0 && used + Buffer.byteLength(chars[i - 1]!) <= bytes) used += Buffer.byteLength(chars[--i]!);
  return ELLIPSIS + chars.slice(i).join('');
}

// Each open tab asks every few seconds: a transcript tail is parsed again only once its file changed.
const MAX_CACHED = 64;
const turnsCache = new Map<string, { stamp: string; turns: Turn[] }>();

function turnsOf(room: string, path: string, session: string | undefined, env: NodeJS.ProcessEnv): Turn[] {
  const stamp = transcriptStamp(path, session, env);
  if (stamp === undefined) {
    turnsCache.delete(room);
    return [];
  }
  const hit = turnsCache.get(room);
  if (hit?.stamp === stamp) return hit.turns;
  const turns = transcriptTurns(path, session, env, CONVERSATION_TAIL);
  turnsCache.delete(room);
  turnsCache.set(room, { stamp, turns });
  if (turnsCache.size > MAX_CACHED) turnsCache.delete(turnsCache.keys().next().value!);
  return turns;
}

// The room's last turns, newest last: the session's own words as text, filtered like other outside text.
function conversation(res: ServerResponse, room: string, env: NodeJS.ProcessEnv): void {
  if (registered(room, env) === undefined) return fail(res, 404, `no room named ${room}`);
  const activity = roomActivity(room, env);
  const all = activity.transcript !== undefined ? turnsOf(room, activity.transcript, activity.session, env) : [];
  const turns: { who: 'user' | 'assistant'; text: string }[] = [];
  let left = CONVERSATION_BYTES;
  for (let i = all.length - 1; i >= 0; i--) {
    const text = clipTail(safeBody(all[i]!.text), TURN_BYTES);
    const size = Buffer.byteLength(text);
    if (size > left) break;
    left -= size;
    turns.unshift({ who: all[i]!.who, text });
  }
  send(res, 200, { turns });
}

const ODD_NAME = /[\u0000-\u001f\u007f/\\]/;
const MAX_NAME = 200;

const ROOM_PATH = /^\/api\/rooms\/(.+)\/(terminal|wake|answer|message|conversation)$/;
const FLOOR_PATH = /^\/api\/floors\/([^/]+)\/theme$/;

export function receptionRoutes(opts: {
  queue: ReceptionQueue;
  env: NodeJS.ProcessEnv;
  spawnTerminal?: SpawnTerminal;
  deps?: ReceptionDeps;
  wake?: WakeFn;
  answer?: AnswerFn;
  deliver?: DeliverFn;
  trust?: TrustFn;
  floorsChanged?: () => void;
}): (req: IncomingMessage, res: ServerResponse, url: URL, auth?: LoungeAuth) => boolean {
  const { queue, env } = opts;
  const spawnTerminal = opts.spawnTerminal ?? spawnDetached;
  const wakeFn: WakeFn = opts.wake ?? ((room, e) => wakeRoom(room, e));
  const deps = opts.deps ?? {};
  const floorsChanged = opts.floorsChanged ?? (() => {});
  const fns: AnswerFns = { answer: opts.answer ?? DEFAULT_FNS.answer, deliver: opts.deliver ?? DEFAULT_FNS.deliver, trust: opts.trust ?? DEFAULT_FNS.trust };
  // The server answers a throw with a text 404; these handlers answer every error themselves.
  const guard = (res: ServerResponse, work: Promise<void>) => {
    work.catch((err: unknown) => {
      if (res.headersSent) res.destroy();
      else fail(res, 500, (err as Error).message);
    });
  };

  return (req, res, url, auth) => {
    if (url.pathname === '/api/reception') {
      if (req.method !== 'POST') return notAllowed(req, res);
      guard(res, reception(req, res, queue, env, deps));
      return true;
    }
    const f = FLOOR_PATH.exec(url.pathname);
    if (f !== null) {
      if (req.method !== 'POST') return notAllowed(req, res);
      let project: string;
      try {
        project = decodeURIComponent(f[1]);
      } catch {
        req.resume();
        fail(res, 400, 'invalid project name');
        return true;
      }
      if (project === '' || project.length > MAX_NAME || ODD_NAME.test(project)) {
        req.resume();
        fail(res, 400, `invalid project name ${JSON.stringify(project)}`);
        return true;
      }
      guard(res, floorTheme(req, res, project, env, floorsChanged));
      return true;
    }
    const m = ROOM_PATH.exec(url.pathname);
    if (m !== null) {
      const read = m[2] === 'conversation';
      if (read && req.method !== 'GET') return notAllowed(req, res, 'GET');
      if (!read && req.method !== 'POST') return notAllowed(req, res);
      // A room's own words: a page of the lounge asks for them, never a link or an image tag.
      if (read && auth !== 'header' && req.headers['x-maitre-request'] !== '1') {
        req.resume();
        fail(res, 403, 'forbidden');
        return true;
      }
      // Only the answer and the message read their body.
      if (m[2] !== 'answer' && m[2] !== 'message') req.resume();
      let room: string;
      try {
        room = decodeURIComponent(m[1]);
      } catch {
        req.resume();
        fail(res, 400, 'invalid room name');
        return true;
      }
      if (!validRoom(room)) {
        req.resume();
        fail(res, 400, `invalid room name ${JSON.stringify(room)}`);
        return true;
      }
      // Never in the reception queue: a long router job must not hold up an answer.
      if (m[2] === 'answer') guard(res, answer(req, res, room, env, fns));
      else if (m[2] === 'message') guard(res, message(req, res, room, env, fns.deliver));
      else if (read) guard(res, Promise.resolve().then(() => conversation(res, room, env)));
      else guard(res, m[2] === 'wake' ? wake(res, room, env, wakeFn) : terminal(res, room, env, spawnTerminal));
      return true;
    }
    return false;
  };
}
