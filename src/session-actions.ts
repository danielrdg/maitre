import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { closeSync, constants, fstatSync, lstatSync, readSync } from 'node:fs';
import { basename, dirname, isAbsolute } from 'node:path';
import { cleanEnv } from './env.js';
import { PANE_ID, SESSION_NAME, agentInfo, focusPaneTab, HerdrError, paneEnter, paneProcess, readPane, sendText, sessionEnv } from './herdr.js';
import { warnOnce } from './floors.js';
import { NO_DISPLAY, NO_TERMINAL, displayEnv, spawnDetached, terminalCommand, terminalFor, type SpawnTerminal } from './lounge-reception.js';
import type { OutsideSession, OutsideStatus, ProcInfo, ProcReader } from './outside.js';
import { holdsTyped, inputText, unwrapPasted } from './room-open.js';
import type { OutsideInfo } from './room-state.js';
import { openRegular } from './jsonl-file.js';
import { ownTranscript } from './minutes.js';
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
export function actionsFor(f: OutsideSession, uid = myUid()): Pick<OutsideInfo, 'open' | 'message'> {
  const out: Pick<OutsideInfo, 'open' | 'message'> = {};
  if (f.pids !== 1) return out;
  const open = targetOf(f, uid)?.open;
  if (open !== undefined) {
    out.open = open;
    out.message = true;
  }
  return out;
}

// The pane a follow-up types into, as one key: two follow-ups never type into one pane at once.
export function followUpKey(f: OutsideSession, uid = myUid()): string | undefined {
  const t = targetOf(f, uid);
  return t === undefined ? undefined : t.open === 'herdr' ? `herdr:${t.session}:${t.pane}` : `tmux:${t.socket}:${t.pane}`;
}

type Opened = { ok: true } | { ok: false; status: number; message: string };

interface TmuxRan {
  ok: boolean;
  stdout: string;
  // Killed at TMUX_TIMEOUT_MS: the command may have done its work.
  timedOut: boolean;
}

// `input` goes to tmux's stdin: the one way a text reaches tmux without being parsed as its arguments.
function tmuxRun(socket: string, args: string[], env: NodeJS.ProcessEnv, input?: string): Promise<TmuxRan> {
  return new Promise((resolve) => {
    try {
      const child = execFile('tmux', ['-S', socket, ...args], { env, timeout: TMUX_TIMEOUT_MS, killSignal: 'SIGKILL', maxBuffer: 1024 * 1024 }, (err, stdout) => {
        // A pane that is gone exits 1: the caller's answer. tmux missing or hung is the machine's, and worth a line.
        if (err !== null && typeof err.code !== 'number') warnOnce(`tmux ${args[0]}: ${err.killed === true ? 'timed out' : String(err.code ?? err.signal ?? 'failed')}`);
        resolve({ ok: err === null, stdout, timedOut: err !== null && err.killed === true });
      });
      if (input !== undefined) {
        child.stdin?.on('error', () => {});
        child.stdin?.end(input);
      }
    } catch (err) {
      warnOnce(`tmux ${args[0]}: ${(err as NodeJS.ErrnoException).code ?? 'failed'}`);
      resolve({ ok: false, stdout: '', timedOut: false });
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
export const NOT_SUBMITTED_CHECK = "the text is in the session's input box but was not submitted; check the session";
export const MAYBE_TYPED = "the text may be in the session's input box; check it";
export const NO_TRANSCRIPT = "cannot find the session's transcript to confirm it; nothing was sent";
export const REFUSE_BUSY = 'the session is busy; send it when it is idle';
export const REFUSE_WAITING = 'the session is waiting for an answer; answer it first';
export const REFUSE_IN_MODE = 'the terminal pane is in scroll or copy mode; leave that mode first';
export const REFUSE_DRAFT = 'something is already typed at the session prompt; send or clear it first';
export const REFUSE_PROMPT_UNKNOWN = 'cannot tell whether the session prompt is empty; type it in the terminal';
export const REFUSE_PANE = 'cannot tell that the terminal pane belongs to this session; type it in the terminal';
export const REFUSE_FOREGROUND = 'the session does not hold its terminal right now (suspended, or another program in front); check the session';
export const REFUSE_BANG = 'a text that starts with ! runs a shell command; type it in the terminal';
export const REFUSE_SLASH = 'a text that starts with / is a command; type it in the terminal';
export const REFUSE_MODE_KEY = 'a text that starts with # or ? switches the session prompt to another mode; type it in the terminal';
export const REFUSE_DASH = 'a text that starts with - is not typed into a herdr pane yet; type it in the terminal';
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

// The registry's own entry, read now, and the process it names as /proc shows it now.
export interface RegistryNow {
  status: OutsideStatus | string;
  waitingFor?: string;
  // How many live processes hold the session id.
  pids: number;
  pid: number;
  procStart: string;
  env: OutsideSession['env'];
}

export interface FollowUpDeps {
  env?: NodeJS.ProcessEnv;
  uid?: number;
  registry(): RegistryNow | undefined;
  // /proc as the pane binding reads it: no default, so a test never reads a real process by accident.
  proc: ProcReader;
  // The store's view has a block.
  blocked(): boolean;
  transcript: TranscriptReader;
  now?(): number;
  sleep?(ms: number): Promise<void>;
  confirmMs?: number;
  pollMs?: number;
}

const CONFIRM_MS = 6_000;
const POLL_MS = 250;
const TRANSCRIPT_READ_MAX = 4 * 1024 * 1024;
const MAX_ANCESTORS = 64;
const TTY = /^\/dev\/(pts\/\d{1,9}|tty[A-Za-z0-9]{0,16})$/;

const refuse = (status: number, message: string): FollowUp => ({ kind: 'refused', status, message });

// The text itself. A leading ! runs a shell command with no prompt, a CR submits early, a trailing backslash turns
// Enter into a newline, a leading / is a command (not offered yet); # and ? switch Claude Code's prompt to another
// mode, and a leading - through herdr was not measured against a real Claude.
function textRefusal(text: string, host: Target['open']): string | undefined {
  if (text.includes('\r')) return REFUSE_CR;
  const head = text.trimStart();
  if (head.startsWith('!')) return REFUSE_BANG;
  if (head.startsWith('/')) return REFUSE_SLASH;
  if (head.startsWith('#') || head.startsWith('?')) return REFUSE_MODE_KEY;
  if (host === 'herdr' && head.startsWith('-')) return REFUSE_DASH;
  if (text.trimEnd().endsWith('\\')) return REFUSE_BACKSLASH;
  if (unsafeLine(text.replace(/\n/g, ''))) return REFUSE_HIDDEN;
  return undefined;
}

// The session's own transcript as the confirmation reads it: size, then what was appended past an offset (an
// unfinished last line is parsed on the next read, or never). Only the session's own file under Claude Code's
// projects folder, opened without following a link and never blocking on a FIFO.
export function fileTranscript(pathOf: () => string | undefined, session: string, env: NodeJS.ProcessEnv): TranscriptReader {
  const read = <T>(path: string, fallback: T, use: (fd: number, size: number) => T): T => {
    const own = ownTranscript(path, session, env);
    if (own === undefined) return fallback;
    let fd: number | undefined;
    try {
      fd = openRegular(own, constants.O_RDONLY);
      return use(fd, fstatSync(fd).size);
    } catch {
      return fallback;
    } finally {
      if (fd !== undefined) closeSync(fd);
    }
  };
  return {
    path: pathOf,
    size: (path) => read(path, -1, (_fd, size) => size),
    since: (path, from) =>
      read(path, [] as string[], (fd, size) => {
        const len = Math.min(Math.max(size - from, 0), TRANSCRIPT_READ_MAX);
        if (len === 0) return [];
        const buf = Buffer.alloc(len);
        const n = readSync(fd, buf, 0, len, from);
        return buf.toString('utf8', 0, n).split('\n');
      }),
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
  const want = text.trim();
  return held !== undefined && (held.trim() === want || unwrapPasted(held).trim() === want);
}

// Waits for the text to show up as the user's own line, within the window. Nothing here ever types again.
async function confirmed(text: string, deps: FollowUpDeps, begin: { path: string; size: number }): Promise<boolean> {
  const now = deps.now ?? Date.now;
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((ok) => setTimeout(ok, ms)));
  // From the end of the typing (herdr's own wait and a slow tmux are not the session's delay), not from its start.
  const deadline = now() + (deps.confirmMs ?? CONFIRM_MS);
  for (;;) {
    if (deps.transcript.since(begin.path, begin.size).some((l) => isTypedLine(l, text))) return true;
    if (now() >= deadline) return false;
    await sleep(deps.pollMs ?? POLL_MS);
  }
}

// The pane holds this very Claude: its terminal is the one Claude reads from, the pane's own process is Claude or
// one of its ancestors, and Claude is in front on that terminal, not stopped. `foreground` is the pane's foreground
// process group as the multiplexer reports it (herdr), when it does. undefined: bound; else the refusal.
function bindingRefusal(f: OutsideSession, pane: { tty: string | undefined; pid: number; foreground?: number }, proc: ProcReader): string | undefined {
  const claude = f.pid;
  const c = proc.read(claude);
  // The pid may have been taken by another process since the registry was read.
  if (c !== undefined && c.start !== f.procStart) return NOT_RUNNING;
  if (c?.stdin === undefined || pane.tty === undefined || !TTY.test(pane.tty) || c.stdin !== pane.tty) return REFUSE_PANE;
  let pid = claude;
  let info: ProcInfo | undefined = c;
  const seen = new Set<number>();
  for (let i = 0; pid !== pane.pid; i++) {
    if (info === undefined || i >= MAX_ANCESTORS || pid <= 1 || seen.has(pid)) return REFUSE_PANE;
    seen.add(pid);
    pid = info.ppid;
    info = proc.read(pid);
  }
  if (c.state === undefined || c.pgrp === undefined || c.tpgid === undefined) return REFUSE_PANE;
  if (c.state === 'T' || c.state === 't' || c.tpgid !== c.pgrp) return REFUSE_FOREGROUND;
  if (pane.foreground !== undefined && pane.foreground !== c.pgrp) return REFUSE_FOREGROUND;
  return undefined;
}

// What the registry says right now, for the process the target was built from: undefined when it holds.
function registryRefusal(reg: RegistryNow | undefined, f: OutsideSession, blocked: boolean): FollowUp | undefined {
  if (reg === undefined) return refuse(409, NOT_RUNNING);
  if (reg.pids !== 1) return refuse(409, CANNOT_MESSAGE);
  if (reg.pid !== f.pid || reg.procStart !== f.procStart) return refuse(409, NOT_RUNNING);
  if (reg.status === 'waiting' || (reg.waitingFor !== undefined && reg.waitingFor !== '') || blocked) return refuse(409, REFUSE_WAITING);
  if (reg.status !== 'idle') return refuse(409, REFUSE_BUSY);
  return undefined;
}

// The prompt as the pane shows it before typing: empty, or the refusal.
function promptRefusal(screen: string): FollowUp | undefined {
  const typed = inputText(screen);
  if (typed === undefined) return refuse(409, REFUSE_PROMPT_UNKNOWN);
  if (typed !== '') return refuse(409, REFUSE_DRAFT);
  return undefined;
}

// Right before Enter: the box holds exactly the text (whitespace aside: Claude Code wraps a long one), and the
// session is still idle with nothing to answer. A NORMAL-mode vim prompt shows no marker and eats the letters: this
// is what catches it.
function readyForEnter(screen: string, text: string, deps: FollowUpDeps, f: OutsideSession): boolean {
  return screen.includes('❯') && holdsTyped(screen, text) && registryRefusal(deps.registry(), f, deps.blocked()) === undefined;
}

// Types a follow-up into the session's own pane, so it reaches Claude Code as the user's own words (a message sent
// to the session's socket is labelled as another session's, and cannot count as consent). Only for the pane the open
// action would take, and only when every check passes right now: nothing is sent otherwise, and Enter is pressed
// once, never again. See docs/spikes/2026-12-03-follow-up-as-user.md for what each rule was measured against.
export async function typeFollowUp(f: OutsideSession, text: string, deps: FollowUpDeps): Promise<FollowUp> {
  const uid = deps.uid ?? myUid();
  const first = targetOf(f, uid);
  if (first === undefined) return refuse(409, CANNOT_MESSAGE);
  const bad = textRefusal(text, first.open);
  if (bad !== undefined) return refuse(400, bad);

  const reg = deps.registry();
  const stale = registryRefusal(reg, f, deps.blocked());
  if (stale !== undefined) return stale;
  // The target again, from the environment of the process the registry names now.
  const target = targetOf({ ...f, env: reg!.env }, uid);
  if (target === undefined) return refuse(409, CANNOT_MESSAGE);

  // Where the confirmation will look, and from where, before anything is typed: a line already there is not this one.
  const path = deps.transcript.path();
  const size = path === undefined ? -1 : deps.transcript.size(path);
  if (path === undefined || size < 0) return { kind: 'notSent', lines: [NO_TRANSCRIPT] };
  const begin = { path, size };
  const confirm = async (): Promise<FollowUp> => ({ kind: 'ok', lines: [(await confirmed(text, deps, begin)) ? TYPED : TYPED_UNCONFIRMED] });

  if (target.open === 'herdr') return herdrFollowUp(f, target, text, deps, confirm);

  const env = terminalEnv(deps.env ?? process.env);
  const { socket, pane } = target;
  // The pane's mode and binding, as tmux reports them now: undefined when it is this claude's, in front.
  const tmuxRefusal = async (): Promise<string | undefined> => {
    const facts = await tmuxRun(socket, ['display-message', '-p', '-t', pane, '#{pane_in_mode} #{pane_tty} #{pane_pid}'], env);
    if (!facts.ok) return NOT_RUNNING;
    const [mode, tty, panePid, ...more] = facts.stdout.trim().split(' ');
    if (more.length > 0 || panePid === undefined || !DIGITS.test(panePid)) return REFUSE_PANE;
    if (mode !== '0') return REFUSE_IN_MODE;
    return bindingRefusal(f, { tty, pid: Number(panePid) }, deps.proc);
  };

  // The buffer is loaded first, so the checks that matter sit right before the paste.
  const buffer = `maitre-${randomBytes(6).toString('hex')}`;
  if (!(await tmuxRun(socket, ['load-buffer', '-b', buffer, '-'], env, text)).ok) {
    await tmuxRun(socket, ['delete-buffer', '-b', buffer], env);
    return refuse(502, NOT_TYPED);
  }
  const notPasted = async (out: FollowUp): Promise<FollowUp> => {
    await tmuxRun(socket, ['delete-buffer', '-b', buffer], env);
    return out;
  };
  const screen = await tmuxRun(socket, ['capture-pane', '-p', '-e', '-t', pane], env);
  if (!screen.ok) return notPasted(refuse(409, NOT_RUNNING));
  const notEmpty = promptRefusal(screen.stdout) ?? registryRefusal(deps.registry(), f, deps.blocked());
  if (notEmpty !== undefined) return notPasted(notEmpty);
  // The binding is the last call before the paste: nothing else is awaited in between.
  const unbound = await tmuxRefusal();
  if (unbound !== undefined) return notPasted(refuse(409, unbound));
  const pasted = await tmuxRun(socket, ['paste-buffer', '-r', '-d', '-b', buffer, '-t', pane], env);
  if (!pasted.ok) {
    await tmuxRun(socket, ['delete-buffer', '-b', buffer], env);
    // A paste killed at the timeout may have reached the pane; one that failed did not.
    return pasted.timedOut ? { kind: 'notSent', lines: [MAYBE_TYPED] } : refuse(502, NOT_TYPED);
  }
  const after = await tmuxRun(socket, ['capture-pane', '-p', '-e', '-t', pane], env);
  if (!after.ok || !readyForEnter(after.stdout, text, deps, f) || (await tmuxRefusal()) !== undefined) return { kind: 'notSent', lines: [NOT_SUBMITTED_CHECK] };
  const enter = await tmuxRun(socket, ['send-keys', '-t', pane, 'Enter'], env);
  // Only an Enter killed at the timeout may have gone through.
  if (!enter.ok && !enter.timedOut) return { kind: 'notSent', lines: [NOT_SUBMITTED] };
  return confirm();
}

// The herdr pane's binding, as `pane process-info` reports it now (its tty read from the pane process's stdin).
async function herdrBinding(f: OutsideSession, pane: string, env: NodeJS.ProcessEnv, proc: ProcReader): Promise<string | undefined> {
  const p = await paneProcess(pane, env);
  return bindingRefusal(f, { tty: proc.read(p.shellPid)?.stdin, pid: p.shellPid, foreground: p.foreground }, proc);
}

// herdr: the same steps as tmux, through the session the pane lives in. `pane process-info` gives the pane's
// process and its foreground group; the terminal is read from that process's own stdin.
async function herdrFollowUp(f: OutsideSession, target: { pane: string; session: string }, text: string, deps: FollowUpDeps, confirm: () => Promise<FollowUp>): Promise<FollowUp> {
  const { pane, session } = target;
  let env: NodeJS.ProcessEnv;
  try {
    env = sessionEnv(session, pane, 'follow-up');
    const agent = await agentInfo(pane, env);
    if (agent.status === 'blocked') return refuse(409, REFUSE_WAITING);
    if (agent.status === 'working') return refuse(409, REFUSE_BUSY);
    if (agent.status !== 'idle') return refuse(409, NOT_RUNNING);
    const notEmpty = promptRefusal(await readPane(pane, undefined, { ansi: true, env })) ?? registryRefusal(deps.registry(), f, deps.blocked());
    if (notEmpty !== undefined) return notEmpty;
    // Right before send-text: the pane still runs this claude, in front.
    const unbound = await herdrBinding(f, pane, env, deps.proc);
    if (unbound !== undefined) return refuse(409, unbound);
  } catch (err) {
    if (!(err instanceof HerdrError)) throw err;
    return refuse(409, err.code === 'pane_not_found' || err.code === 'agent_not_found' ? NOT_RUNNING : REFUSE_PROMPT_UNKNOWN);
  }
  try {
    await sendText(pane, text, { env, newlines: true });
  } catch (err) {
    if (!(err instanceof HerdrError)) throw err;
    if (err.code === 'pane_not_found' || err.code === 'agent_not_found') return refuse(409, NOT_RUNNING);
    // herdr could not run, or refused the text before running: nothing reached the pane.
    if (err.code === 'bad_text' || (err.code === 'exec_failed' && !err.timedOut)) return { kind: 'notSent', lines: [NOT_TYPED] };
    // Anything else may have typed it: the read-back below decides.
  }
  let screen: string;
  try {
    screen = await readPane(pane, undefined, { ansi: true, env });
  } catch (err) {
    if (!(err instanceof HerdrError)) throw err;
    return { kind: 'notSent', lines: [NOT_SUBMITTED_CHECK] };
  }
  if (!readyForEnter(screen, text, deps, f)) return { kind: 'notSent', lines: [NOT_SUBMITTED_CHECK] };
  try {
    if ((await herdrBinding(f, pane, env, deps.proc)) !== undefined) return { kind: 'notSent', lines: [NOT_SUBMITTED_CHECK] };
  } catch (err) {
    if (!(err instanceof HerdrError)) throw err;
    return { kind: 'notSent', lines: [NOT_SUBMITTED_CHECK] };
  }
  try {
    await paneEnter(pane, env);
  } catch (err) {
    if (!(err instanceof HerdrError)) throw err;
    // Only an Enter killed at the timeout may have gone through.
    if (!err.timedOut) return { kind: 'notSent', lines: [NOT_SUBMITTED] };
  }
  return confirm();
}
