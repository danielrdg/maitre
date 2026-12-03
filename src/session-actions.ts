import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { closeSync, lstatSync, openSync, readSync, statSync } from 'node:fs';
import { basename, dirname, isAbsolute } from 'node:path';
import { cleanEnv } from './env.js';
import { PANE_ID, SESSION_NAME, focusPaneTab, prompt, HerdrError } from './herdr.js';
import { warnOnce } from './floors.js';
import { NO_DISPLAY, NO_TERMINAL, displayEnv, spawnDetached, terminalCommand, terminalFor, type SpawnTerminal } from './lounge-reception.js';
import type { OutsideSession, OutsideStatus } from './outside.js';
import { inputText, unwrapPasted } from './room-open.js';
import type { OutsideInfo } from './room-state.js';
import { unsafeLine } from './text.js';

export const NOT_RUNNING = 'not running';
export const CANNOT_OPEN = 'cannot open this session from the lounge';
export const CANNOT_MESSAGE = 'cannot message this session from the lounge';

const CONTROL = /[\x00-\x1f\x7f-\x9f]/;
const TMUX_PANE = /^%\d{1,9}$/;
const DIGITS = /^\d{1,12}$/;
const TMUX_TIMEOUT_MS = 5_000;

// herdr names a pane's session only through the socket it exports: <config>/sessions/<name>/herdr.sock. The default
// session's socket sits outside sessions/ and was not measured, so it gives no target.
export function herdrTarget(f: OutsideSession): { pane: string; session: string } | undefined {
  const pane = f.env.HERDR_PANE_ID;
  const sock = f.env.HERDR_SOCKET_PATH;
  if (pane === undefined || sock === undefined || !PANE_ID.test(pane)) return undefined;
  if (!isAbsolute(sock) || CONTROL.test(sock) || basename(sock) !== 'herdr.sock') return undefined;
  const dir = dirname(sock);
  if (basename(dirname(dir)) !== 'sessions') return undefined;
  const session = basename(dir);
  return SESSION_NAME.test(session) ? { pane, session } : undefined;
}

// TMUX is "<socket>,<server pid>,<session index>"; the socket path may hold commas, so it is read from the right.
export function tmuxTarget(f: OutsideSession): { pane: string; socket: string } | undefined {
  const pane = f.env.TMUX_PANE;
  const tmux = f.env.TMUX;
  if (pane === undefined || tmux === undefined || !TMUX_PANE.test(pane)) return undefined;
  const last = tmux.lastIndexOf(',');
  const before = last < 0 ? -1 : tmux.lastIndexOf(',', last - 1);
  if (before < 0 || !DIGITS.test(tmux.slice(last + 1)) || !DIGITS.test(tmux.slice(before + 1, last))) return undefined;
  const socket = tmux.slice(0, before);
  return isAbsolute(socket) && !CONTROL.test(socket) ? { pane, socket } : undefined;
}

const myUid = (): number => process.getuid?.() ?? -1;

// tmux -S on a path somebody else bound would attach the new terminal to their server. The folder's mode is tmux's
// own business (a custom -S may sit in /tmp), but the socket must be the user's own.
function tmuxSocketOk(socket: string, uid: number): boolean {
  try {
    const st = lstatSync(socket);
    return st.isSocket() && st.uid === uid;
  } catch {
    return false;
  }
}

type Target = { open: 'herdr'; pane: string; session: string } | { open: 'tmux'; pane: string; socket: string };

// The one place that turns facts into a target: the host the registry names, one live process, a target whose
// pieces passed their rules, and for tmux a socket of the user's own.
function targetOf(f: OutsideSession, uid: number): Target | undefined {
  if (f.pids !== 1) return undefined;
  if (f.host === 'herdr') {
    const t = herdrTarget(f);
    return t === undefined ? undefined : { open: 'herdr', ...t };
  }
  if (f.host === 'tmux') {
    const t = tmuxTarget(f);
    return t !== undefined && tmuxSocketOk(t.socket, uid) ? { open: 'tmux', ...t } : undefined;
  }
  return undefined;
}

// What the facts support, and only what was measured: herdr by `tab focus`, tmux by select-window and select-pane
// (the host the registry names decides; a tmux inside a herdr pane is a herdr session). Two live processes under one
// session id make the target ambiguous, so nothing is offered. A follow-up is typed into that same pane: `message` is
// set exactly where `open` is. `uid` is injectable for tests.
export function actionsFor(f: OutsideSession, _env: NodeJS.ProcessEnv, uid = myUid()): Pick<OutsideInfo, 'open' | 'message'> {
  const out: Pick<OutsideInfo, 'open' | 'message'> = {};
  if (f.pids !== 1) return out;
  const open = targetOf(f, uid)?.open;
  if (open !== undefined) {
    out.open = open;
    out.message = true;
  }
  return out;
}

type Opened = { ok: true } | { ok: false; status: number; message: string };

interface TmuxRan {
  ok: boolean;
  stdout: string;
}

// `input` goes to tmux's stdin: the one way a text reaches tmux without being parsed as its arguments.
function tmuxRun(socket: string, args: string[], env: NodeJS.ProcessEnv, input?: string): Promise<TmuxRan> {
  return new Promise((resolve) => {
    try {
      const child = execFile('tmux', ['-S', socket, ...args], { env, timeout: TMUX_TIMEOUT_MS, killSignal: 'SIGKILL', maxBuffer: 1024 * 1024 }, (err, stdout) => {
        // A pane that is gone exits 1: the caller's answer. tmux missing or hung is the machine's, and worth a line.
        if (err !== null && typeof err.code !== 'number') warnOnce(`tmux ${args[0]}: ${err.killed === true ? 'timed out' : String(err.code ?? err.signal ?? 'failed')}`);
        resolve({ ok: err === null, stdout });
      });
      if (input !== undefined) {
        child.stdin?.on('error', () => {});
        child.stdin?.end(input);
      }
    } catch (err) {
      warnOnce(`tmux ${args[0]}: ${(err as NodeJS.ErrnoException).code ?? 'failed'}`);
      resolve({ ok: false, stdout: '' });
    }
  });
}

const tmuxCall = async (socket: string, args: string[], env: NodeJS.ProcessEnv): Promise<boolean> => (await tmuxRun(socket, args, env)).ok;

// The new terminal does not inherit the session maître itself runs in: another herdr session's variables would
// reach the herdr client (whether --session beats them was not measured).
function terminalEnv(denv: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const env = cleanEnv(denv);
  for (const k of Object.keys(env)) if (k.startsWith('HERDR_') || k === 'TMUX' || k === 'TMUX_PANE') delete env[k];
  return env;
}

// Brings the session's own pane forward and opens a terminal on it. Never takes a path or a pane from a client.
export async function openOutside(f: OutsideSession, env: NodeJS.ProcessEnv, deps: { spawnTerminal?: SpawnTerminal; uid?: number } = {}): Promise<Opened> {
  const spawnTerminal = deps.spawnTerminal ?? spawnDetached;
  const target = targetOf(f, deps.uid ?? myUid());
  if (target === undefined) return { ok: false, status: 409, message: CANNOT_OPEN };
  const denv = await displayEnv(env);
  if (denv === undefined) return { ok: false, status: 503, message: NO_DISPLAY };
  const cmd = target.open === 'herdr' ? terminalCommand(denv, target.session) : terminalFor(denv, ['tmux', '-S', target.socket, 'attach-session', '-t', target.pane]);
  if (cmd === undefined) return { ok: false, status: 503, message: NO_TERMINAL };
  try {
    if (target.open === 'herdr') {
      await focusPaneTab(target.pane, target.session);
    } else {
      const tenv = terminalEnv(denv);
      if (!(await tmuxCall(target.socket, ['select-window', '-t', target.pane], tenv)) || !(await tmuxCall(target.socket, ['select-pane', '-t', target.pane], tenv))) {
        return { ok: false, status: 409, message: NOT_RUNNING };
      }
    }
  } catch (err) {
    // No herdr server (after a reboot, say) means nothing runs there.
    if (err instanceof HerdrError) return { ok: false, status: 409, message: NOT_RUNNING };
    throw err;
  }
  try {
    await spawnTerminal(cmd, terminalEnv(denv));
  } catch {
    return { ok: false, status: 502, message: 'could not start a terminal' };
  }
  return { ok: true };
}

export const TYPED = 'typed into the terminal as you; the session received it';
export const TYPED_UNCONFIRMED = 'typed into the terminal, but the session has not shown it yet; check the session';
export const NOT_TYPED = 'could not type into the terminal';
export const NOT_SUBMITTED = 'the text is in the terminal but Enter failed; check the session';
export const REFUSE_BUSY = 'the session is busy; send it when it is idle';
export const REFUSE_WAITING = 'the session is waiting for an answer; answer it first';
export const REFUSE_IN_MODE = 'the terminal pane is in scroll or copy mode; leave that mode first';
export const REFUSE_DRAFT = 'something is already typed at the session prompt; send or clear it first';
export const REFUSE_PROMPT_UNKNOWN = 'cannot tell whether the session prompt is empty; type it in the terminal';
export const REFUSE_BANG = 'a text that starts with ! runs a shell command; type it in the terminal';
export const REFUSE_SLASH = 'a text that starts with / is a command; type it in the terminal';
export const REFUSE_CR = 'the text holds a carriage return; remove it';
export const REFUSE_BACKSLASH = 'a text that ends with a backslash would not be sent; remove it';
export const REFUSE_HIDDEN = 'the text holds hidden or control characters; type it in the terminal';
export const TWO_AT_ONCE = 'a message is already on its way to this session';

export type FollowUp = { kind: 'ok' | 'notSent'; lines: string[] } | { kind: 'refused'; status: number; message: string };

// A session's transcript as the confirmation reads it: the file, its size, and the lines past an offset.
export interface TranscriptReader {
  path(): string | undefined;
  size(path: string): number;
  since(path: string, from: number): string[];
}

export interface FollowUpDeps {
  env?: NodeJS.ProcessEnv;
  uid?: number;
  // The registry's own entry, read now: status and what it waits for, and how many live processes hold the id.
  registry(): { status: OutsideStatus | string; waitingFor?: string; pids: number } | undefined;
  // The store's view has a block.
  blocked(): boolean;
  transcript: TranscriptReader;
  // A UserPromptSubmit with this text arrived at or after `since`.
  hookSeen?(text: string, since: number): boolean;
  now?(): number;
  sleep?(ms: number): Promise<void>;
  confirmMs?: number;
  pollMs?: number;
}

const CONFIRM_MS = 6_000;
const POLL_MS = 250;
const TRANSCRIPT_READ_MAX = 4 * 1024 * 1024;
const VIM_MODE = /-- (INSERT|NORMAL|VISUAL)/;
// herdr errors that come before anything is sent. Any other (its --timeout fires on a long turn, and its code was
// not measured) may come after the typing: the text is looked for in the transcript, never called "not typed".
const NOTHING_SENT = new Set(['bad_target']);

const refuse = (status: number, message: string): FollowUp => ({ kind: 'refused', status, message });

// The text itself: every rule is one the spike measured. A leading ! runs a shell command with no prompt, a CR
// submits early, a trailing backslash turns Enter into a newline, a leading / is a command (not offered yet).
function textRefusal(text: string): string | undefined {
  if (text.includes('\r')) return REFUSE_CR;
  const head = text.trimStart();
  if (head.startsWith('!')) return REFUSE_BANG;
  if (head.startsWith('/')) return REFUSE_SLASH;
  if (text.trimEnd().endsWith('\\')) return REFUSE_BACKSLASH;
  if (unsafeLine(text.replace(/\n/g, ''))) return REFUSE_HIDDEN;
  return undefined;
}

// The file as the confirmation reads it: size, then what was appended past an offset (an unfinished last line is
// parsed on the next read, or never).
export function fileTranscript(pathOf: () => string | undefined): TranscriptReader {
  return {
    path: pathOf,
    size: (path) => {
      try {
        return statSync(path).size;
      } catch {
        return 0;
      }
    },
    since(path, from) {
      let fd: number | undefined;
      try {
        fd = openSync(path, 'r');
        const len = Math.min(Math.max(statSync(path).size - from, 0), TRANSCRIPT_READ_MAX);
        if (len === 0) return [];
        const buf = Buffer.alloc(len);
        const n = readSync(fd, buf, 0, len, from);
        return buf.toString('utf8', 0, n).split('\n');
      } catch {
        return [];
      } finally {
        if (fd !== undefined) closeSync(fd);
      }
    },
  };
}

// A user line of the session's transcript that holds exactly `text`, typed by a person: a peer's message, a meta
// line and a tool result are not that.
function isTypedLine(line: string, text: string): boolean {
  let o: unknown;
  try {
    o = JSON.parse(line);
  } catch {
    return false;
  }
  if (typeof o !== 'object' || o === null) return false;
  const l = o as { type?: unknown; isMeta?: unknown; isSidechain?: unknown; origin?: { kind?: unknown }; message?: { content?: unknown } };
  if (l.type !== 'user' || l.isMeta === true || l.isSidechain === true) return false;
  if (l.origin !== undefined && l.origin?.kind !== 'human') return false;
  const c = l.message?.content;
  const held = typeof c === 'string' ? c : Array.isArray(c) ? c.flatMap((b: { type?: unknown; text?: unknown }) => (b?.type === 'text' && typeof b.text === 'string' ? [b.text] : [])).join('\n') : undefined;
  return held !== undefined && (held === text || unwrapPasted(held) === text);
}

// Waits for the text to show up as the user's own line, within the window. Nothing here ever types again.
async function confirmed(text: string, deps: FollowUpDeps, begin: { path: string | undefined; size: number; at: number }): Promise<boolean> {
  const now = deps.now ?? Date.now;
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((ok) => setTimeout(ok, ms)));
  // From the end of the typing (herdr's own wait and a slow tmux are not the session's delay), not from its start.
  const deadline = now() + (deps.confirmMs ?? CONFIRM_MS);
  for (;;) {
    if (deps.hookSeen?.(text, begin.at) === true) return true;
    const path = deps.transcript.path();
    if (path !== undefined && deps.transcript.since(path, path === begin.path ? begin.size : 0).some((l) => isTypedLine(l, text))) return true;
    if (now() >= deadline) return false;
    await sleep(deps.pollMs ?? POLL_MS);
  }
}

// Types a follow-up into the session's own pane, so it reaches Claude Code as the user's own words (a message sent
// to the session's socket is labelled as another session's, and cannot count as consent). Only for the pane the open
// action would take, and only when every check passes right now: nothing is sent otherwise, and Enter is pressed
// once, never again. See docs/spikes/2026-12-03-follow-up-as-user.md for what each rule was measured against.
export async function typeFollowUp(f: OutsideSession, text: string, deps: FollowUpDeps): Promise<FollowUp> {
  const target = targetOf(f, deps.uid ?? myUid());
  if (target === undefined) return refuse(409, CANNOT_MESSAGE);
  const bad = textRefusal(text);
  if (bad !== undefined) return refuse(400, bad);

  const reg = deps.registry();
  if (reg === undefined) return refuse(409, NOT_RUNNING);
  if (reg.pids !== 1) return refuse(409, CANNOT_MESSAGE);
  if (reg.status === 'waiting' || (reg.waitingFor !== undefined && reg.waitingFor !== '') || deps.blocked()) return refuse(409, REFUSE_WAITING);
  if (reg.status !== 'idle') return refuse(409, REFUSE_BUSY);

  const path = deps.transcript.path();
  const begin = { path, size: path !== undefined ? deps.transcript.size(path) : 0, at: (deps.now ?? Date.now)() };

  if (target.open === 'herdr') {
    // herdr itself refuses an agent that is blocked, before it sends anything.
    try {
      await prompt(target.pane, text, { wait: true, timeoutMs: deps.confirmMs ?? CONFIRM_MS, session: target.session });
    } catch (err) {
      if (!(err instanceof HerdrError)) throw err;
      if (err.code === 'agent_blocked') return refuse(409, REFUSE_WAITING);
      if (err.code === 'agent_not_found' || err.code === 'pane_not_found') return refuse(409, NOT_RUNNING);
      if (NOTHING_SENT.has(err.code) || err.message.endsWith('not found on PATH')) return refuse(502, NOT_TYPED);
    }
    return { kind: 'ok', lines: [(await confirmed(text, deps, begin)) ? TYPED : TYPED_UNCONFIRMED] };
  }

  const env = terminalEnv(deps.env ?? process.env);
  const { socket, pane } = target;
  const mode = await tmuxRun(socket, ['display-message', '-p', '-t', pane, '#{pane_in_mode}'], env);
  if (!mode.ok) return refuse(409, NOT_RUNNING);
  if (mode.stdout.trim() !== '0') return refuse(409, REFUSE_IN_MODE);
  const screen = await tmuxRun(socket, ['capture-pane', '-p', '-e', '-t', pane], env);
  if (!screen.ok) return refuse(409, NOT_RUNNING);
  const tail = screen.stdout.split('\n').filter((l) => l.trim() !== '').slice(-4);
  // Vim mode turns typed letters into motions, and none of it was measured.
  const typed = tail.some((l) => VIM_MODE.test(l)) ? undefined : inputText(screen.stdout);
  if (typed === undefined) return refuse(409, REFUSE_PROMPT_UNKNOWN);
  if (typed !== '') return refuse(409, REFUSE_DRAFT);

  const buffer = `maitre-${randomBytes(6).toString('hex')}`;
  if (!(await tmuxRun(socket, ['load-buffer', '-b', buffer, '-'], env, text)).ok || !(await tmuxRun(socket, ['paste-buffer', '-r', '-d', '-b', buffer, '-t', pane], env)).ok) {
    await tmuxRun(socket, ['delete-buffer', '-b', buffer], env);
    return refuse(502, NOT_TYPED);
  }
  if (!(await tmuxRun(socket, ['send-keys', '-t', pane, 'Enter'], env)).ok) return { kind: 'notSent', lines: [NOT_SUBMITTED] };
  return { kind: 'ok', lines: [(await confirmed(text, deps, begin)) ? TYPED : TYPED_UNCONFIRMED] };
}
