import { execFile } from 'node:child_process';
import { lstatSync, statSync } from 'node:fs';
import { connect } from 'node:net';
import { basename, dirname, isAbsolute } from 'node:path';
import { cleanEnv } from './env.js';
import { PANE_ID, SESSION_NAME, focusPaneTab, HerdrError } from './herdr.js';
import { warnOnce } from './floors.js';
import { NO_DISPLAY, NO_TERMINAL, displayEnv, spawnDetached, terminalCommand, terminalFor, type SpawnTerminal } from './lounge-reception.js';
import type { OutsideSession } from './outside.js';
import type { OutsideInfo } from './room-state.js';

export const PEER_SENT = 'sent as a message from another session';
export const PEER_MAY_HOLD = '; it may be held for approval';
export const NOT_DELIVERED = 'not delivered';
export const NOT_RUNNING = 'not running';
export const CANNOT_OPEN = 'cannot open this session from the lounge';
export const CANNOT_MESSAGE = 'cannot message this session from the lounge';

const CONTROL = /[\x00-\x1f\x7f-\x9f]/;
const TMUX_PANE = /^%\d{1,9}$/;
const DIGITS = /^\d{1,12}$/;
const TMUX_TIMEOUT_MS = 5_000;
const CONNECT_MS = 3_000;
const REPLY_MS = 1_000;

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

// A socket maître may write to: its own user's, in a folder nobody else can enter, and not a link to somewhere else.
export function socketOk(path: string, uid: number): boolean {
  if (!isAbsolute(path) || CONTROL.test(path)) return false;
  try {
    const st = lstatSync(path);
    if (!st.isSocket() || st.uid !== uid) return false;
    const dir = statSync(dirname(path));
    return dir.isDirectory() && dir.uid === uid && (dir.mode & 0o077) === 0;
  } catch {
    return false;
  }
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
// session id make the target ambiguous, so nothing is offered. `uid` is injectable for tests.
export function actionsFor(f: OutsideSession, _env: NodeJS.ProcessEnv, uid = myUid()): Pick<OutsideInfo, 'open' | 'message'> {
  const out: Pick<OutsideInfo, 'open' | 'message'> = {};
  if (f.pids !== 1) return out;
  const open = targetOf(f, uid)?.open;
  if (open !== undefined) out.open = open;
  if (f.messagingSocket !== undefined && socketOk(f.messagingSocket, uid)) out.message = true;
  return out;
}

type Opened = { ok: true } | { ok: false; status: number; message: string };

function tmuxCall(socket: string, args: string[], env: NodeJS.ProcessEnv): Promise<boolean> {
  return new Promise((resolve) => {
    try {
      execFile('tmux', ['-S', socket, ...args], { env, timeout: TMUX_TIMEOUT_MS, killSignal: 'SIGKILL' }, (err) => {
        // A pane that is gone exits 1: the caller's answer. tmux missing or hung is the machine's, and worth a line.
        if (err !== null && typeof err.code !== 'number') warnOnce(`tmux ${args[0]}: ${err.killed === true ? 'timed out' : String(err.code ?? err.signal ?? 'failed')}`);
        resolve(err === null);
      });
    } catch (err) {
      warnOnce(`tmux ${args[0]}: ${(err as NodeJS.ErrnoException).code ?? 'failed'}`);
      resolve(false);
    }
  });
}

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

const whyOf = (stage: string, err: NodeJS.ErrnoException): string => `${stage} (${typeof err.code === 'string' && /^E[A-Z0-9]{2,20}$/.test(err.code) ? err.code : 'error'})`;

// One JSON line, the way an earlier spike showed Claude Code takes a peer message. "Sent" is all this can say: it
// is the line written and the socket ending, or quiet for replyMs. Only a failed connect or write is "not sent".
// What the socket writes back is read and dropped. A `why` never holds the text or the path.
export function sendPeerMessage(path: string, text: string, opts: { replyMs?: number } = {}): Promise<{ sent: true } | { sent: false; why: string }> {
  const replyMs = opts.replyMs ?? REPLY_MS;
  if (!socketOk(path, myUid())) return Promise.resolve({ sent: false, why: 'its socket is not one maître can trust' });
  const line = `${JSON.stringify({ type: 'user', message: { role: 'user', content: text } })}\n`;
  return new Promise((resolve) => {
    let done = false;
    let written = false;
    let quiet: NodeJS.Timeout | undefined;
    const sock = connect(path);
    const finish = (r: { sent: true } | { sent: false; why: string }): void => {
      if (done) return;
      done = true;
      clearTimeout(guard);
      clearTimeout(quiet);
      // destroy() may still emit an error, and the once-listener below is spent by then.
      sock.on('error', () => {});
      sock.destroy();
      resolve(r);
    };
    const guard = setTimeout(() => finish({ sent: false, why: 'timed out' }), CONNECT_MS);
    sock.on('data', () => {});
    sock.once('connect', () => {
      sock.write(line, (err) => {
        if (err !== undefined && err !== null) return;
        written = true;
        clearTimeout(guard);
        quiet = setTimeout(() => finish({ sent: true }), replyMs);
      });
    });
    sock.once('error', (err: NodeJS.ErrnoException) => finish(written ? { sent: true } : { sent: false, why: whyOf('could not connect or write', err) }));
    sock.once('close', () => finish(written ? { sent: true } : { sent: false, why: 'closed before the line was written' }));
  });
}
