import { execFile, type ExecFileOptions } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { lstatSync } from 'node:fs';
import { join } from 'node:path';
import { cleanEnv } from '../env.js';
import { RoomBlockedError, SESSION_NAME } from '../herdr.js';
import { roomDir, sleep, userHome } from '../paths.js';
import type { RoomBackend, RoomLiveness, TmuxHandle } from '../room-backend.js';
import { runForeground } from '../room-run.js';
import { RoomSessions } from '../room-state.js';
import { scopePrefix } from '../scope.js';
import { unsafeBody, unsafeLine } from '../text.js';
import { BackendError } from './error.js';

// room-open.js, trust.js and outside.js load room-backend.js, which loads this file: they are imported when
// called, so that loading never goes round.

const SESSION = 'maitre';
const INSTALL = 'tmux was not found on PATH';
const CALL_TIMEOUT_MS = 10_000;
// An Enter that arrives together with the paste is read by Claude Code as part of it.
const SUBMIT_MS = 300;
// Claude Code 2.1.340 ignored keys sent as soon as its trust dialog was drawn (2 of 4); from 300 ms on, none of 8.
const SETTLE_MS = 1_000;
// How much of a room's events a probe reads.
const TAIL_BYTES = 256 * 1024;
const MAX_ANCESTORS = 32;
const PANE = /^%\d{1,9}$/;
const WINDOW = /^@\d{1,9}$/;
// What tmux says when there is no server on the socket.
const NO_SERVER = /^(no server running|error connecting to .*\((No such file or directory|Connection refused)\)|server exited unexpectedly|lost server)/;
// herdr's key names, as tmux names them. Digits go as they are; anything else tmux would type letter by letter.
const KEYS: Record<string, string> = { up: 'Up', down: 'Down', left: 'Left', right: 'Right', enter: 'Enter', escape: 'Escape', tab: 'Tab', space: 'Space' };
const FACTS = '#{pane_dead}\t#{pane_pid}\t#{@maitre_room}\t#{@maitre_run}\t#{@maitre_from}\t#{@maitre_home}';

// Claude Code in tmux draws its cursor as an inverse space; alone after the ❯ it would read as a draft. herdr's
// screen, which inputText was measured on, does not carry it.
const IDLE_CURSOR = /(❯(?:\x1b\[[0-9;]*m)*\u00a0)(?:\x1b\[[0-9;]*m)*\x1b\[7m(?:\x1b\[[0-9;]*m)* (?:\x1b\[[0-9;]*m)*$/gm;

export interface LiveClaude {
  sessionId: string;
  // Its own pid and its parents'.
  ancestors: number[];
  status?: string;
  waitingFor?: string;
}

export interface TmuxDeps {
  execFile: (
    cmd: string,
    args: string[],
    opts: ExecFileOptions,
    done: (err: (Error & { code?: unknown; killed?: boolean; signal?: unknown }) | null, stdout: string, stderr: string) => void,
  ) => { stdin?: { on(event: 'error', f: () => void): unknown; end(input: string): unknown } | null };
  lstat: (path: string) => { isSocket(): boolean; uid: number };
  uid: number;
  timeoutMs: number;
  submitMs: number;
  settleMs: number;
  // The Claude Code sessions running now; undefined where that cannot be told.
  claudes: (env: NodeJS.ProcessEnv) => Promise<LiveClaude[] | undefined>;
  // The command prefix that starts the server in a cgroup of its own.
  scope: (unit: string, env: NodeJS.ProcessEnv) => string[] | undefined;
}

// shortcut: the registry is checked against /proc, so only on Linux; elsewhere the pane and the run's exit line
// answer alone. Use it on macOS once its process facts are measured there.
async function liveClaudes(env: NodeJS.ProcessEnv): Promise<LiveClaude[] | undefined> {
  if (process.platform !== 'linux') return undefined;
  const { defaultScanDeps, readRegistry } = await import('../outside.js');
  const { sessionsDir, proc, uid } = defaultScanDeps(env);
  return readRegistry(sessionsDir).flatMap((e) => {
    let p = proc.read(e.pid);
    if (p === undefined || p.start !== e.procStart || p.uid !== uid) return [];
    const ancestors = [e.pid];
    while (p !== undefined && p.ppid > 1 && ancestors.length < MAX_ANCESTORS) {
      ancestors.push(p.ppid);
      p = proc.read(p.ppid);
    }
    return [{ sessionId: e.sessionId, ancestors, status: e.status, waitingFor: e.waitingFor }];
  });
}

const DEFAULTS: TmuxDeps = {
  execFile: execFile as unknown as TmuxDeps['execFile'],
  lstat: lstatSync,
  uid: process.getuid?.() ?? -1,
  timeoutMs: CALL_TIMEOUT_MS,
  submitMs: SUBMIT_MS,
  settleMs: SETTLE_MS,
  claudes: liveClaudes,
  scope: (unit, env) => scopePrefix(unit, ['ManagedOOMPreference=avoid', 'OOMPolicy=continue'], env),
};

const socketName = (env: NodeJS.ProcessEnv): string => env.MAITRE_TMUX_SOCKET || SESSION;

// reception.ts keeps its tabs as herdr's { session, workspaceId, paneId }: both spellings are read.
type AnyHandle = TmuxHandle & { session?: string; workspaceId?: string };
const socketOf = (h: AnyHandle): string => h.socket ?? h.session!;
const windowIdOf = (h: AnyHandle): string => h.windowId ?? h.workspaceId!;

function checked(value: string, rule: RegExp, what: string): string {
  if (!rule.test(value)) throw new BackendError('bad_target', `not a tmux ${what}`);
  return value;
}
const paneArg = (h: TmuxHandle): string => checked(h.paneId, PANE, 'pane id');

// tmux reads an argument that ends in ';' as the end of a command, and expands '#' in names and folders.
const arg = (s: string): string => (s.endsWith(';') ? `${s.slice(0, -1)}\\;` : s);
const literal = (s: string): string => arg(s.replace(/#/g, '##'));
// Several commands in one call: tmux runs them before it looks at anything else.
const chain = (...commands: string[][]): string[] => commands.flatMap((c, i) => (i === 0 ? c : [';', ...c]));

// The server lives past its first client: nothing of the caller's own session may reach it or its windows.
function clientEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const out = cleanEnv(env);
  for (const k of Object.keys(out)) if (k.startsWith('HERDR_') || k === 'TMUX' || k === 'TMUX_PANE' || k === 'MAITRE_ROOM' || k === 'MAITRE_RECEPTION') delete out[k];
  return out;
}

interface Facts {
  dead: boolean;
  pid: number;
  room: string;
  run: string;
  from: number;
  home: string;
}

function factsOf(line: string): Facts | undefined {
  const [dead, pid, room, run, from, ...home] = line.split('\t');
  if (dead !== '0' && dead !== '1') return undefined;
  return { dead: dead === '1', pid: Number(pid), room: room ?? '', run: run ?? '', from: Number(from) || 0, home: home.join('\t') };
}

export function createTmuxBackend(given: Partial<TmuxDeps> = {}): RoomBackend<TmuxHandle> {
  const deps: TmuxDeps = { ...DEFAULTS, ...given };

  // tmux -L on a socket somebody else bound would hand them every room. No socket yet: tmux makes its own.
  function ownSocket(socket: string, env: NodeJS.ProcessEnv): void {
    checked(socket, SESSION_NAME, 'socket name');
    const path = join(env.TMUX_TMPDIR || '/tmp', `tmux-${deps.uid}`, socket);
    let st: { isSocket(): boolean; uid: number };
    try {
      st = deps.lstat(path);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return;
      throw new BackendError('bad_socket', `cannot check the tmux socket ${path}`);
    }
    if (!st.isSocket() || st.uid !== deps.uid) throw new BackendError('bad_socket', `the tmux socket ${path} is not yours: refusing to use it`);
  }

  // The arguments may hold the user's text: an error names the subcommand and tmux's own words only.
  function run(cmd: string, argv: string[], what: string, env: NodeJS.ProcessEnv, input?: string): Promise<string> {
    return new Promise((resolve, reject) => {
      const failed = (code: string, why: string, timedOut = false) => reject(new BackendError(code, `tmux ${what}: ${why}`, [what], timedOut));
      try {
        const child = deps.execFile(cmd, argv, { env: clientEnv(env), timeout: deps.timeoutMs, killSignal: 'SIGKILL', maxBuffer: 16 * 1024 * 1024 }, (err, stdout, stderr) => {
          if (err === null) return resolve(stdout);
          if (err.code === 'ENOENT') return reject(new BackendError('exec_failed', INSTALL, [what]));
          if (err.killed === true) return failed('exec_failed', `timed out after ${deps.timeoutMs / 1000} s`, true);
          const said = stderr.trim().split('\n')[0] ?? '';
          if (NO_SERVER.test(said)) return failed('server_not_running', said);
          if (said.startsWith("can't find pane")) return failed('pane_not_found', said);
          if (said.startsWith("can't find window")) return failed('workspace_not_found', said);
          return failed('exec_failed', said || String(err.code ?? err.signal ?? 'failed'));
        });
        if (input !== undefined) {
          child.stdin?.on('error', () => {});
          child.stdin?.end(input);
        }
      } catch (err) {
        failed('exec_failed', (err as NodeJS.ErrnoException).code ?? 'failed');
      }
    });
  }

  // -u: without a UTF-8 locale (a service) tmux would print every ❯ and ─ as '_'.
  const tmuxArgs = (socket: string, args: string[]): string[] => ['-u', '-L', socket, ...args];

  async function tmux(socket: string, args: string[], env: NodeJS.ProcessEnv = process.env, input?: string): Promise<string> {
    ownSocket(socket, env);
    return run('tmux', tmuxArgs(socket, args), args[0]!, env, input);
  }

  // No server holds neither the pane nor the window asked for.
  const missing = (code: 'pane_not_found' | 'workspace_not_found') => (err: unknown): never => {
    if (err instanceof BackendError && err.code === 'server_not_running') throw new BackendError(code, err.message, err.argv);
    throw err;
  };
  const onPane = (h: TmuxHandle, args: string[], env?: NodeJS.ProcessEnv, input?: string): Promise<string> =>
    tmux(socketOf(h), args, env, input).catch(missing('pane_not_found'));

  // undefined: the pane is gone (display-message answers a missing one with empty fields).
  async function facts(h: TmuxHandle): Promise<Facts | undefined> {
    try {
      return factsOf((await tmux(socketOf(h), ['display-message', '-p', '-t', paneArg(h), FACTS])).replace(/\n$/, ''));
    } catch (err) {
      if (err instanceof BackendError && (err.code === 'server_not_running' || err.code === 'pane_not_found')) return undefined;
      throw err;
    }
  }

  // The room's lines since this pane was opened, newest TAIL_BYTES at most.
  async function paneLines(f: Facts) {
    const { fileSize, linesSince } = await import('../room-open.js');
    const file = join(roomDir(f.room, { MAITRE_HOME: f.home }), 'events.jsonl');
    return linesSince(file, Math.max(f.from, fileSize(file) - TAIL_BYTES));
  }

  // The room's run wrote its exit line.
  const ended = (f: Facts, lines: { event: string; run?: unknown }[]): boolean => f.run !== '' && lines.some((l) => l.event === 'MaitreExit' && l.run === f.run);

  async function onTrustDialog(h: TmuxHandle): Promise<boolean> {
    const { trustDialogShown } = await import('../trust.js');
    const shown = async () => trustDialogShown(await onPane(h, ['capture-pane', '-p', '-t', paneArg(h)]));
    if (!(await shown())) return false;
    // herdr takes this long to notice a prompt; here the dialog is seen before Claude Code takes keys.
    await sleep(deps.settleMs);
    return shown();
  }

  // The reception and any pane with no room of its own: only the registry says what runs there.
  async function unmarked(h: TmuxHandle, f: Facts): Promise<RoomLiveness> {
    const own = (await deps.claudes(process.env))?.find((c) => c.ancestors.includes(f.pid));
    if (own?.status === 'waiting' || own?.waitingFor) return 'blocked';
    if (own?.status === 'busy') return 'working';
    if (await onTrustDialog(h)) return 'blocked';
    return own?.status === 'idle' ? 'idle' : 'unknown';
  }

  // §6.15.1, "State without herdr".
  async function alive(h: TmuxHandle): Promise<RoomLiveness | 'gone'> {
    const f = await facts(h);
    if (f === undefined) return 'gone';
    if (f.dead) return 'not running';
    if (f.room === '') return unmarked(h, f);
    const lines = await paneLines(f);
    if (ended(f, lines)) return 'not running';
    // Without maître's own status lines: a declared block or wait is answered by typing, so it blocks nothing.
    const sessions = new RoomSessions();
    for (const l of lines) if (l.event !== 'MaitreStatus') sessions.add(l);
    const own = sessions.own;
    // No hook yet. Claude Code's folder-trust dialog fires none, and only the screen shows it.
    if (own === undefined || own.session === '') return (await onTrustDialog(h)) ? 'blocked' : 'unknown';
    // Between a SessionEnd and what follows it: the next session (/clear) or the exit line.
    if (own.state === 'exit') return 'unknown';
    const claudes = await deps.claudes(process.env);
    if (claudes !== undefined && !claudes.some((c) => c.sessionId === own.session)) return 'not running';
    if (own.state === 'blocked') return 'blocked';
    return own.state === 'work' || own.state === 'smoke' ? 'working' : 'idle';
  }

  async function list(env: NodeJS.ProcessEnv = process.env) {
    let out: string;
    try {
      out = await tmux(socketName(env), ['list-windows', '-a', '-F', '#{window_id} #{window_name}'], env);
    } catch (err) {
      // maître's server starts with its first room: until then it holds none.
      if (err instanceof BackendError && err.code === 'server_not_running') return [];
      throw err;
    }
    return out.split('\n').flatMap((l) => {
      const space = l.indexOf(' ');
      return space > 0 ? [{ id: l.slice(0, space), label: l.slice(space + 1) }] : [];
    });
  }

  async function holds(socket: string, id: string): Promise<boolean> {
    const out = await tmux(socket, ['list-panes', '-t', checked(id, WINDOW, 'window id'), '-F', FACTS]).catch(missing('workspace_not_found'));
    for (const line of out.split('\n')) {
      const f = factsOf(line);
      if (f === undefined || f.dead) continue;
      if (f.room !== '' && !ended(f, await paneLines(f))) return true;
      const claudes = await deps.claudes(process.env);
      // Where it cannot be told, a live pane counts: a window that may hold a Claude is never closed.
      if (claudes === undefined || claudes.some((c) => c.ancestors.includes(f.pid))) return true;
    }
    return false;
  }

  const close = async (socket: string, id: string): Promise<void> => {
    await tmux(socket, ['kill-window', '-t', checked(id, WINDOW, 'window id')]).catch(missing('workspace_not_found'));
  };

  async function ensureSession(socket: string, env: NodeJS.ProcessEnv): Promise<void> {
    const has = () => tmux(socket, ['has-session', '-t', `=${SESSION}`], env).then(() => true);
    try {
      await has();
      return;
    } catch (err) {
      if (!(err instanceof BackendError) || err.message.includes(INSTALL) || err.code === 'bad_socket' || err.code === 'bad_target' || err.timedOut) throw err;
    }
    // Its own scope, as herdr's server: a kill of the lounge's service must not take every room with it. The home
    // folder, since the caller's own may be a worktree removed while the server lives.
    const scope = deps.scope(`maitre-tmux-${socket}-${Date.now()}`, env) ?? [];
    const [cmd, ...args] = [...scope, 'tmux', ...tmuxArgs(socket, ['new-session', '-d', '-s', SESSION, '-x', '200', '-y', '50', '-c', literal(userHome(env))])];
    try {
      await run(cmd!, args, 'new-session', env);
    } catch (err) {
      // Another open made it first.
      await has().catch(() => {
        throw err;
      });
    }
  }

  async function foregroundGroup(pid: number, env: NodeJS.ProcessEnv): Promise<number> {
    const group = Number((await run('ps', ['-o', 'tpgid=', '-p', String(pid)], 'ps', env)).trim());
    if (!Number.isSafeInteger(group) || group <= 0) throw new BackendError('bad_response', 'ps reported no foreground process group');
    return group;
  }

  async function keys(h: TmuxHandle, ...names: string[]): Promise<void> {
    const pane = paneArg(h);
    const mapped = names.map((k) => {
      const name = /^\d$/.test(k) ? k : KEYS[k.toLowerCase()];
      if (name === undefined) throw new BackendError('bad_key', 'tmux send-keys: unknown key name');
      return name;
    });
    // A pane left in copy mode (the user scrolled) takes keys as its own commands: leave it first.
    await onPane(h, chain(['copy-mode', '-q', '-t', pane], ['send-keys', '-t', pane, ...mapped]));
  }

  async function paste(h: TmuxHandle, text: string): Promise<void> {
    const pane = paneArg(h);
    if (text === '') return;
    // stdin: the one way a text reaches tmux without being read as its arguments.
    const buffer = `maitre-${randomBytes(6).toString('hex')}`;
    try {
      await onPane(h, ['load-buffer', '-b', buffer, '-'], undefined, text);
      await onPane(h, ['paste-buffer', '-r', '-d', '-b', buffer, '-t', pane]);
    } catch (err) {
      await onPane(h, ['delete-buffer', '-b', buffer]).catch(() => {});
      throw err;
    }
  }

  const refuseHidden = (hidden: boolean): void => {
    if (hidden) throw new BackendError('bad_text', 'tmux paste-buffer: the text holds control or invisible characters');
  };

  return {
    kind: 'tmux',
    canRead: true,
    canType: true,
    canFocus: true,
    canStop: true,
    instance: socketName,
    instanceOf: socketOf,
    sessionVar: (env) => ({ MAITRE_TMUX_SOCKET: socketName(env) }),
    windowOf: windowIdOf,
    // The first open starts the server.
    ready: async () => {},
    async open({ label, cwd, argv, env }, drop) {
      const full = { ...process.env, ...env };
      const socket = socketName(full);
      await ensureSession(socket, full);
      const { MAITRE_ROOM: room, MAITRE_HOME: home } = env;
      // Where this window's own lines start in the room's events.
      let from = 0;
      if (room !== undefined && home !== undefined) {
        const { fileSize } = await import('../room-open.js');
        from = fileSize(join(roomDir(room, { MAITRE_HOME: home }), 'events.jsonl'));
      }
      // A single argument would be run through a shell; more are run as they are.
      const command = argv.length === 1 ? [`'${argv[0]!.replace(/'/g, `'\\''`)}'`] : argv;
      const create = chain(
        // The window stays when its command ends, as a herdr tab does: what it said can still be read.
        ['set-option', '-g', '-w', 'remain-on-exit', 'on'],
        ['set-option', '-g', '-w', 'allow-rename', 'off'],
        [
          'new-window', '-d', '-t', `=${SESSION}:`, '-n', literal(label), '-c', literal(cwd),
          ...Object.entries(env).flatMap(([k, v]) => ['-e', arg(`${k}=${v}`)]),
          '-P', '-F', '#{window_id} #{pane_id}', '--', ...command.map(arg),
        ],
      );
      let out: string;
      try {
        out = await tmux(socket, create, full);
      } catch (err) {
        // A create killed at its timeout may have made the window, whose id never came back: found by its label,
        // and closed only where it is known to hold no Claude.
        if (err instanceof BackendError && err.timedOut) {
          try {
            const claudes = await deps.claudes(full);
            for (const w of await list(full)) {
              if (w.label !== label || claudes === undefined) continue;
              const pids = (await tmux(socket, ['list-panes', '-t', w.id, '-F', '#{pane_pid}'], full)).split('\n').map(Number);
              if (!claudes.some((c) => c.ancestors.some((p) => pids.includes(p)))) await close(socket, w.id);
            }
          } catch {
            // the create's error says more
          }
        }
        throw err;
      }
      const [windowId = '', paneId = ''] = out.trim().split(' ');
      if (!WINDOW.test(windowId) || !PANE.test(paneId)) throw new BackendError('bad_response', 'tmux new-window returned no window and pane ids');
      const handle = { socket, windowId, paneId };
      if (room !== undefined && home !== undefined) {
        const at = argv.indexOf('--run');
        const marks = { '@maitre_room': room, '@maitre_home': home, '@maitre_run': at < 0 ? '' : argv[at + 1]!, '@maitre_from': String(from) };
        try {
          await tmux(socket, chain(...Object.entries(marks).map(([k, v]) => ['set-option', '-p', '-t', paneId, k, arg(v)])), full);
        } catch (err) {
          if (drop !== undefined) await drop(handle, err);
          else await close(socket, windowId).catch(() => {});
          throw err;
        }
      }
      return handle;
    },
    list,
    async alive(h, at) {
      if (at !== undefined && !at.windows.some((w) => w.id === windowIdOf(h) && w.label === at.label)) return 'not running';
      return alive(h);
    },
    holdsAgent: (id) => holds(socketName(process.env), id),
    async panes(id) {
      const socket = socketName(process.env);
      const out = await tmux(socket, ['list-panes', '-t', checked(id, WINDOW, 'window id'), '-F', '#{pane_id}']).catch(missing('workspace_not_found'));
      return out.split('\n').flatMap((paneId) => (PANE.test(paneId) ? [{ socket, windowId: id, paneId }] : []));
    },
    async cwd(h) {
      const [current, start] = (await onPane(h, ['display-message', '-p', '-t', paneArg(h), '#{pane_current_path}\t#{pane_start_path}'])).replace(/\n$/, '').split('\t');
      return current || start || undefined;
    },
    async foreground(h, env) {
      const f = await facts(h);
      if (f === undefined || f.dead) throw new BackendError('pane_not_found', 'tmux: no process runs in that pane');
      return foregroundGroup(f.pid, env);
    },
    async read(h, opts) {
      const screen = await onPane(h, ['capture-pane', '-p', ...(opts?.ansi === true ? ['-e'] : []), '-t', paneArg(h)]);
      return opts?.ansi === true ? screen.replace(IDLE_CURSOR, '$1') : screen;
    },
    keys,
    async text(h, text, opts) {
      // A newline may reach Claude Code as Enter and submit half the text; bidi and invisible characters hide it.
      refuseHidden(unsafeLine(opts?.newlines === true ? text.replace(/\n/g, '') : text));
      await paste(h, text);
    },
    async prompt(h, text) {
      refuseHidden(unsafeBody(text));
      const live = await alive(h);
      if (live === 'blocked') throw new RoomBlockedError(['paste-buffer']);
      if (live === 'gone' || live === 'not running') throw new BackendError('agent_not_found', 'tmux: no Claude runs in that pane');
      // Claude Code drops a tab that arrives unbracketed: spaces keep the indentation.
      await paste(h, text.replace(/\t/g, '    '));
      await sleep(deps.submitMs);
      await keys(h, 'enter');
    },
    async focus(h, env = process.env) {
      const socket = socketOf(h);
      await tmux(socket, ['select-window', '-t', checked(windowIdOf(h), WINDOW, 'window id')], env).catch(missing('workspace_not_found'));
      await onPane(h, ['select-pane', '-t', paneArg(h)], env);
      return { attach: ['tmux', '-L', socket, 'attach-session', '-t', SESSION] };
    },
    close: (id) => close(socketName(process.env), id),
    async attach(env) {
      const socket = socketName(env);
      // tmux refuses to attach from inside a tmux.
      if (env.TMUX) {
        console.log(`already inside tmux, not attaching; from outside it run: tmux -L ${socket} attach -t ${SESSION}`);
        return 0;
      }
      ownSocket(socket, env);
      return runForeground('tmux', ['-u', '-L', socket, 'attach', '-t', SESSION], { env: cleanEnv(env), notFound: INSTALL });
    },
  };
}

export const tmuxBackend = createTmuxBackend();
