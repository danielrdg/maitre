import { execFile, spawn } from 'node:child_process';
import { readdirSync } from 'node:fs';
import { join } from 'node:path';
import { readJson } from '../config.js';
import { cleanEnv } from '../env.js';
import { findBinary } from '../open-app.js';
import { maitreHome, roomDir, roomsRoot, sleep } from '../paths.js';
import { procInfo } from '../platform.js';
import type { RoomBackend, RoomLiveness, RoomSpec, TerminalHandle } from '../room-backend.js';
import { listRooms } from '../rooms.js';
import { commandLine } from './herdr.js';
import { BackendError, HERDR_INSTALL } from './error.js';

// docs/design.md §6.15.2: a window maître can neither read nor type into, followed through the room's hook
// events, the session registry and the wrapper's run.json and MaitreExit line.
// activity.js, outside.js, room-open.js, lounge-reception.js and reception.js reach room-backend.js, which loads
// this file: they are imported when called.

// What the record keeps besides TerminalHandle: enough to find the room's files and name its window.
export interface TerminalRoom extends TerminalHandle {
  room: string;
  home: string;
  label: string;
  // Terminal.app's window id.
  window?: string;
}

export interface TerminalDeps {
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  // Starts a detached window.
  spawn?: (cmd: string, args: string[], opts: { cwd?: string; env: NodeJS.ProcessEnv }) => Promise<void>;
  // A short command's stdout.
  run?: (cmd: string, args: string[]) => Promise<string>;
}

interface RunFile {
  run: string;
  pid: number;
  claudePid: number;
}

const STOP_MS = 5_000;

const startDetached: NonNullable<TerminalDeps['spawn']> = (cmd, args, opts) =>
  new Promise((done, fail) => {
    const child = spawn(cmd, args, { ...opts, detached: true, stdio: 'ignore' });
    child.once('error', fail);
    child.once('spawn', () => {
      child.unref();
      done();
    });
  });

const output: NonNullable<TerminalDeps['run']> = (cmd, args) =>
  new Promise((done, fail) => {
    execFile(cmd, args, { timeout: 15_000, encoding: 'utf8' }, (err, stdout, stderr) => (err ? fail(new Error(stderr.trim() || err.message)) : done(stdout)));
  });

const appleString = (s: string): string => `"${s.replace(/["\\]/g, '\\$&')}"`;
// wt.exe splits its command line at every ';'. The rest of Windows' quoting is node's own for an argv.
const wtArg = (s: string): string => s.replaceAll(';', '\\;');

function readRun(room: string, env: NodeJS.ProcessEnv): RunFile | undefined {
  try {
    const f = readJson(join(roomDir(room, env), 'run.json')) as Partial<RunFile> | undefined;
    const pid = (n: unknown) => Number.isSafeInteger(n) && (n as number) > 1;
    return f !== undefined && typeof f.run === 'string' && pid(f.pid) && pid(f.claudePid) ? (f as RunFile) : undefined;
  } catch {
    return undefined;
  }
}

function findRun(run: string, env: NodeJS.ProcessEnv): { room: string; file: RunFile } | undefined {
  let rooms: string[];
  try {
    rooms = readdirSync(roomsRoot(env));
  } catch {
    return undefined;
  }
  for (const room of rooms) {
    try {
      const file = readRun(room, env);
      if (file?.run === run) return { room, file };
    } catch {
      // not a room's folder
    }
  }
  return undefined;
}

// The recorded claude is still the wrapper's child, so a reused pid never passes for it.
async function claudeAlive({ pid, claudePid }: RunFile, platform: NodeJS.Platform): Promise<boolean> {
  if (platform === 'linux') {
    const { procReader } = await import('../outside.js');
    const p = procReader().read(claudePid);
    return p !== undefined && p.ppid === pid && p.state !== 'Z';
  }
  const p = procInfo(claudePid);
  return p !== undefined && p.ppid === pid && !p.zombie;
}

async function exited(room: string, run: string, env: NodeJS.ProcessEnv): Promise<boolean> {
  const { readEventsTail } = await import('../room-open.js');
  return readEventsTail(room, env).some((l) => l.event === 'MaitreExit' && l.run === run);
}

// A live registry entry for this session: another session's entry under the same pid does not count.
async function registered(session: string, env: NodeJS.ProcessEnv, platform: NodeJS.Platform): Promise<boolean> {
  const { defaultScanDeps, liveFor, readRegistry } = await import('../outside.js');
  const deps = defaultScanDeps(env);
  if (platform === 'linux') return liveFor(session, deps).length > 0;
  // shortcut: no start-time check off Linux (what Claude Code writes as procStart there was not measured).
  return readRegistry(deps.sessionsDir).some((e) => e.sessionId === session && procInfo(e.pid) !== undefined);
}

export function createTerminalBackend(deps: TerminalDeps = {}): RoomBackend<TerminalRoom> {
  const env = () => deps.env ?? process.env;
  const platform = deps.platform ?? process.platform;
  const start = deps.spawn ?? startDetached;
  const run = deps.run ?? output;

  const cannot = async (what: string): Promise<never> => {
    throw new BackendError('not_supported', `the terminal backend cannot ${what} a room's window`);
  };
  const noTerminal = (tried: string) => new BackendError('exec_failed', `no terminal was found (${tried})`);

  // The window's environment is not ours on every platform, so MAITRE_HOME travels in the argv.
  function windowArgv({ argv, env: vars }: RoomSpec): string[] {
    const at = argv.findIndex((a, i) => a === 'room' && argv[i + 1] === 'run');
    if (at < 0 || vars.MAITRE_ROOM === undefined || vars.MAITRE_HOME === undefined) {
      const next = findBinary('herdr', env()) === undefined ? HERDR_INSTALL : 'set rooms.backend to "herdr" in config.json';
      throw new BackendError('not_built', `the terminal backend opens only rooms so far, not \`maitre\` itself; ${next}`);
    }
    return [...argv.slice(0, at + 3), '--home', vars.MAITRE_HOME, ...argv.slice(at + 3)];
  }

  async function openWindow(spec: RoomSpec, argv: string[]): Promise<{ window?: string }> {
    const { label, cwd } = spec;
    if (platform === 'darwin') {
      const line = `cd ${commandLine([cwd])} && exec ${commandLine(argv)}`;
      const said = await run('osascript', ['-e', `tell application "Terminal" to do script ${appleString(line)}`]);
      const window = /window id (\d+)/.exec(said)?.[1];
      return window !== undefined ? { window } : {};
    }
    const vars = { ...env(), ...spec.env };
    if (platform === 'win32') {
      // bin/maitre is a script with a shebang, which Windows does not run by itself.
      const at = argv.findIndex((a, i) => a === 'room' && argv[i + 1] === 'run');
      const command = [...argv.slice(0, at - 1), process.execPath, ...argv.slice(at - 1)];
      const wt = findBinary('wt', env(), platform);
      if (wt !== undefined) {
        await start(wt, ['-w', 'new', 'new-tab', '-d', wtArg(cwd), '--title', wtArg(label), ...command.map(wtArg)], { env: cleanEnv(vars) });
        return {};
      }
      const conhost = findBinary('conhost', env(), platform);
      if (conhost === undefined) throw noTerminal('wt.exe, conhost.exe');
      await start(conhost, command, { cwd, env: cleanEnv(vars) });
      return {};
    }
    const { displayEnv, terminalFor } = await import('../lounge-reception.js');
    // The lounge service may start without a display of its own.
    const display = await displayEnv(vars, platform);
    if (display === undefined) throw new BackendError('exec_failed', 'no display to open a terminal window on');
    const terminal = terminalFor(display, argv);
    if (terminal === undefined) throw noTerminal('x-terminal-emulator, gnome-terminal');
    await start(terminal.cmd, terminal.args, { cwd, env: cleanEnv(display) });
    return {};
  }

  return {
    kind: 'terminal',
    canRead: false,
    canType: false,
    canFocus: platform === 'darwin',
    canStop: true,
    instance: (e) => maitreHome(e),
    instanceOf: (h) => h.home,
    sessionVar: () => ({}),
    windowOf: (h) => h.run,
    ready: async () => {},
    async open(spec) {
      const argv = windowArgv(spec);
      const id = argv[argv.indexOf('--run') + 1];
      if (!argv.includes('--run') || id === undefined) throw new BackendError('exec_failed', 'a terminal room needs a --run id');
      const { window } = await openWindow(spec, argv);
      return { platform, run: id, room: spec.env.MAITRE_ROOM!, home: spec.env.MAITRE_HOME!, label: spec.label, ...(window !== undefined ? { window } : {}) };
    },
    async list(e = env()) {
      const { isRecord, roomLabel } = await import('../room-open.js');
      const out = [];
      for (const rec of listRooms(e).filter(isRecord)) {
        const h = rec.terminal;
        if (h !== undefined && !(await exited(rec.room, h.run, e))) out.push({ id: h.run, label: roomLabel(rec) });
      }
      return out;
    },
    async alive(h, at): Promise<RoomLiveness> {
      if (at !== undefined && !at.windows.some((w) => w.id === h.run && w.label === at.label)) return 'not running';
      const e = { ...env(), MAITRE_HOME: h.home };
      const { readEventsTail } = await import('../room-open.js');
      const lines = readEventsTail(h.room, e);
      if (lines.some((l) => l.event === 'MaitreExit' && l.run === h.run)) return 'not running';
      // Only this run's lines count. A MaitreStart older than the tail leaves the whole tail to this run.
      const from = lines.map((l) => l.event === 'MaitreStart' && l.run === h.run).lastIndexOf(true);
      const file = readRun(h.room, e);
      const started = lines.slice(from + 1).some((l) => l.event === 'SessionStart' && l.agent_id === undefined && l.outside !== true);
      // Before its SessionStart (the folder-trust dialog, say) only the process can tell.
      if (!started) return file?.run === h.run && (await claudeAlive(file, platform)) ? 'unknown' : 'not running';
      const { roomActivity } = await import('../activity.js');
      const a = roomActivity(h.room, e);
      if (a.session === undefined || !(await registered(a.session, e, platform))) return 'not running';
      if (a.starting === true || a.state === 'exit' || a.state === 'none') return 'unknown';
      if (a.state === 'blocked') return 'blocked';
      return a.state === 'work' || (a.state === 'smoke' && a.waitingAtPrompt !== true) ? 'working' : 'idle';
    },
    async holdsAgent(id) {
      const found = findRun(id, env());
      return found !== undefined && (await claudeAlive(found.file, platform));
    },
    // A window is never reused for another room.
    panes: async () => [],
    cwd: async () => undefined,
    foreground: () => cannot('look inside'),
    read: () => cannot('read'),
    keys: () => cannot('type into'),
    text: () => cannot('type into'),
    prompt: () => cannot('type into'),
    async focus(h) {
      if (platform === 'darwin' && h.window !== undefined && /^\d+$/.test(h.window)) {
        await run('osascript', ['-e', 'tell application "Terminal"', '-e', 'activate', '-e', `set index of window id ${h.window} to 1`, '-e', 'end tell']);
        return {};
      }
      return { note: `look for the window titled "${h.label}"` };
    },
    // Stops the room's claude, never the window.
    async close(id, opts = {}) {
      const found = findRun(id, env());
      if (found === undefined || !(await claudeAlive(found.file, platform))) return;
      if (opts.byUser !== true) throw new BackendError('refused', `${found.room}: its Claude is stopped only on your own close (maitre room close ${found.room})`);
      const { claudePid } = found.file;
      try {
        if (platform === 'win32') await run('taskkill', ['/PID', String(claudePid), '/T']);
        else process.kill(claudePid, 'SIGTERM');
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'ESRCH') throw new BackendError('exec_failed', `${found.room}: could not stop its Claude: ${(err as Error).message}`);
      }
      const until = Date.now() + STOP_MS;
      while (await claudeAlive(found.file, platform)) {
        if (Date.now() >= until) throw new BackendError('exec_failed', `${found.room}: its Claude did not stop; exit it in its window`);
        await sleep(100);
      }
    },
    async attach(e) {
      const { runReception } = await import('../reception.js');
      return runReception(e);
    },
  };
}

export const terminalBackend = createTerminalBackend();
