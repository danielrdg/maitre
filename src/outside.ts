import { closeSync, constants, fstatSync, lstatSync, readdirSync, readFileSync, readlinkSync, readSync, realpathSync, statSync, type Dirent } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, resolve, sep } from 'node:path';
import { roomActivity } from './activity.js';
import { openRegular } from './jsonl-file.js';
import { maitreHome } from './paths.js';
import { shownText } from './pending.js';
import { MODEL } from './room-open.js';
import { listRooms } from './rooms.js';
import { isSessionId } from './text.js';
import { claudeProjectsDir } from './transcripts.js';

export type Host = 'desktop' | 'herdr' | 'tmux' | 'terminal' | 'other';
export type OutsideStatus = 'idle' | 'busy' | 'waiting' | 'shell' | 'unknown';

export interface RegistryEntry {
  file: string;
  pid: number;
  procStart: string;
  sessionId: string;
  cwd: string;
  entrypoint?: string;
  kind?: string;
  status?: string;
  waitingFor?: string;
  name?: string;
  messagingSocketPath?: string;
  statusUpdatedAt?: number;
  startedAt?: number;
}

export const ENV_NAMES = ['MAITRE_ROOM', 'MAITRE_RECEPTION', 'MAITRE_ROUTER', 'HERDR_PANE_ID', 'HERDR_SOCKET_PATH', 'TMUX', 'TMUX_PANE'] as const;
export type EnvName = (typeof ENV_NAMES)[number];

export interface ProcInfo {
  start: string;
  ppid: number;
  uid: number;
  exe: string;
  cmdline: string[];
  env: Partial<Record<EnvName, string>>;
  tty: boolean;
  // From stat and fd/0, for the follow-up's pane binding; undefined means that check refuses.
  state?: string;
  pgrp?: number;
  tpgid?: number;
  stdin?: string;
}

export interface ProcReader {
  read(pid: number): ProcInfo | undefined;
}

export interface LaunchFlags {
  model?: string;
  effort?: string;
  addDirs: string[];
}

export interface OutsideSession {
  session: string;
  pid: number;
  procStart: string;
  host: Exclude<Host, 'other'>;
  entrypoint: 'cli' | 'claude-desktop';
  cwd: string;
  addDirs: string[];
  status: OutsideStatus;
  waitingFor?: string;
  name?: string;
  model?: string;
  since?: number;
  startedAt?: number;
  env: Partial<Record<EnvName, string>>;
  // How many live registry entries share this session id, whether or not each would be listed.
  pids: number;
}

export interface ScanDeps {
  sessionsDir: string;
  projectsDir: string;
  proc: ProcReader;
  uid: number;
  home: string;
  // Which registry files are read at all; the others are skipped unread.
  onlyFiles?: (name: string) => boolean;
  readTranscript?: (path: string) => Iterable<string>;
  listDir?: ListDir;
}

type ListDir = (dir: string) => Dirent[];
const listEntries: ListDir = (dir) => readdirSync(dir, { withFileTypes: true });

export interface OutsideScan {
  sessions: OutsideSession[];
  // The pids of registry files that were read and refused (a half-written one, a field of another type).
  unreadable: number[];
  // Session ids with a live registry entry that is not interactive (headless, print, background, an IDE).
  other?: string[];
}

const ENTRY_FILE = /^\d+\.json$/;
const DIGITS = /^\d+$/;
const CONTROL = /[\x00-\x1f\x7f-\x9f]/;
const EFFORT = /^[a-z]{1,16}$/;
const MAX_ENTRY_BYTES = 64 * 1024;
const STATUSES: readonly string[] = ['idle', 'busy', 'waiting', 'shell'];
const ENTRY_STRINGS = ['entrypoint', 'kind', 'status', 'waitingFor', 'name'] as const;
const MODEL_CACHE = 256;
const TAIL_BYTES = 256 * 1024;

function parseEntry(file: string, raw: unknown): RegistryEntry | undefined {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return undefined;
  const o = raw as Record<string, unknown>;
  const { pid, procStart, sessionId, cwd, statusUpdatedAt, startedAt, messagingSocketPath } = o;
  if (typeof pid !== 'number' || !Number.isSafeInteger(pid) || pid <= 0 || `${pid}.json` !== basename(file)) return undefined;
  if (typeof procStart !== 'string' || !DIGITS.test(procStart)) return undefined;
  if (!isSessionId(sessionId)) return undefined;
  if (typeof cwd !== 'string' || !isAbsolute(cwd) || CONTROL.test(cwd)) return undefined;
  const e: RegistryEntry = { file, pid, procStart, sessionId, cwd };
  for (const k of ENTRY_STRINGS) {
    const v = o[k];
    if (v === undefined || v === null) continue;
    if (typeof v !== 'string') return undefined;
    e[k] = v;
  }
  if (messagingSocketPath !== undefined && messagingSocketPath !== null) {
    if (typeof messagingSocketPath !== 'string' || !isAbsolute(messagingSocketPath) || CONTROL.test(messagingSocketPath)) return undefined;
    e.messagingSocketPath = messagingSocketPath;
  }
  if (statusUpdatedAt !== undefined && statusUpdatedAt !== null) {
    if (typeof statusUpdatedAt !== 'number' || !Number.isFinite(statusUpdatedAt)) return undefined;
    e.statusUpdatedAt = statusUpdatedAt;
  }
  // Only shown to the person: a bad value is dropped, not a reason to hide the session.
  if (typeof startedAt === 'number' && Number.isFinite(startedAt)) e.startedAt = startedAt;
  return e;
}

// Claude Code writes these files while it runs: a half-written one, or a field of another type, is skipped and reported.
export function readRegistry(dir: string, opts: { only?: (name: string) => boolean; unreadable?: (pid: number) => void } = {}): RegistryEntry[] {
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return [];
  }
  const out: RegistryEntry[] = [];
  for (const name of names.filter((n) => ENTRY_FILE.test(n) && (opts.only?.(n) ?? true)).sort((a, b) => parseInt(a, 10) - parseInt(b, 10))) {
    const file = join(dir, name);
    let e: RegistryEntry | undefined;
    try {
      const st = statSync(file);
      if (st.isFile() && st.size <= MAX_ENTRY_BYTES) e = parseEntry(file, JSON.parse(readFileSync(file, 'utf8')));
    } catch (err) {
      // A file that vanished is a session ending; only one that exists and cannot be read is unknown.
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') continue;
    }
    const pid = parseInt(name, 10);
    if (e !== undefined) out.push(e);
    else if (Number.isSafeInteger(pid)) opts.unreadable?.(pid);
  }
  return out;
}

export function procReader(root = '/proc'): ProcReader {
  return {
    read(pid) {
      if (!Number.isSafeInteger(pid) || pid <= 0) return undefined;
      const dir = join(root, String(pid));
      try {
        const stat = readFileSync(join(dir, 'stat'), 'utf8');
        // The command name (field 2) may hold spaces and parentheses: count from the last ')'.
        const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
        const start = fields[19];
        const ppid = Number(fields[1]);
        const pgrp = Number(fields[2]);
        const tpgid = Number(fields[5]);
        const uid = /^Uid:\s+(\d+)/m.exec(readFileSync(join(dir, 'status'), 'utf8'))?.[1];
        if (start === undefined || !DIGITS.test(start) || !Number.isSafeInteger(ppid) || uid === undefined) return undefined;
        const exe = readlinkSync(join(dir, 'exe'));
        const cmdline = readFileSync(join(dir, 'cmdline'), 'utf8').split('\0');
        if (cmdline.at(-1) === '') cmdline.pop();
        const env: Partial<Record<EnvName, string>> = {};
        for (const kv of readFileSync(join(dir, 'environ'), 'utf8').split('\0')) {
          const eq = kv.indexOf('=');
          const k = kv.slice(0, eq);
          if (eq > 0 && (ENV_NAMES as readonly string[]).includes(k)) env[k as EnvName] = kv.slice(eq + 1);
        }
        const stdin = readlinkSync(join(dir, 'fd', '0'));
        return {
          start, ppid, uid: Number(uid), exe, cmdline, env, tty: stdin.startsWith('/dev/pts/') || stdin.startsWith('/dev/tty'), stdin,
          ...(fields[0] !== undefined && fields[0] !== '' ? { state: fields[0] } : {}),
          ...(Number.isSafeInteger(pgrp) ? { pgrp } : {}),
          ...(Number.isSafeInteger(tpgid) ? { tpgid } : {}),
        };
      } catch {
        return undefined;
      }
    },
  };
}

// Claude Code updates itself under a running session: its exe then reads `<path> (deleted)`.
export function isClaudeExe(exe: string, cmdline: string[]): boolean {
  const path = exe.replace(/ \(deleted\)$/, '');
  const name = basename(path);
  if (name === 'claude' || /\/claude\/versions\/[^/]+$/.test(path)) return true;
  return name === 'node' && cmdline.some((a) => a.endsWith('/@anthropic-ai/claude-code/cli.js'));
}

export function hostOf(e: RegistryEntry, p: ProcInfo): Host {
  if (e.kind !== 'interactive') return 'other';
  if (e.entrypoint === 'claude-desktop') return 'desktop';
  if (e.entrypoint !== 'cli') return 'other';
  if (p.env.HERDR_PANE_ID !== undefined) return 'herdr';
  if (p.env.TMUX !== undefined) return 'tmux';
  return p.tty ? 'terminal' : 'other';
}

function usableDir(d: string): string | undefined {
  if (!isAbsolute(d) || CONTROL.test(d)) return undefined;
  try {
    return statSync(d).isDirectory() ? realpathSync(d) : undefined;
  } catch {
    return undefined;
  }
}

export function launchFlags(cmdline: string[]): LaunchFlags {
  const out: LaunchFlags = { addDirs: [] };
  const addDir = (d: string) => {
    const real = usableDir(d);
    if (real !== undefined && !out.addDirs.includes(real)) out.addDirs.push(real);
  };
  const value = (i: number): string | undefined => {
    const v = cmdline[i + 1];
    return v !== undefined && !v.startsWith('-') ? v : undefined;
  };
  for (let i = 0; i < cmdline.length; i++) {
    const a = cmdline[i]!;
    const eq = a.indexOf('=');
    const flag = a.startsWith('--') && eq > 0 ? a.slice(0, eq) : a;
    const inline = flag === a ? undefined : a.slice(eq + 1);
    if (flag === '--model' || flag === '--effort') {
      const v = inline ?? value(i);
      if (inline === undefined && v !== undefined) i++;
      if (v === undefined) continue;
      if (flag === '--model' && MODEL.test(v)) out.model = v;
      if (flag === '--effort' && EFFORT.test(v)) out.effort = v;
    } else if (flag === '--add-dir') {
      if (inline !== undefined) {
        addDir(inline);
        continue;
      }
      // Variadic in `claude --help`: every value up to the next flag.
      while (value(i) !== undefined) addDir(cmdline[++i]!);
    }
  }
  return out;
}

// Claude Code's folder for a working directory: every character but a letter or a digit becomes '-'.
export function projectFolder(cwd: string): string {
  return cwd.replace(/[^A-Za-z0-9]/g, '-');
}

const isFileAt = (path: string): boolean => {
  try {
    return lstatSync(path).isFile();
  } catch {
    return false;
  }
};

// The session's transcript: in the folder its cwd names when given, and the only one of that name. A second
// <session>.jsonl in another folder makes it ambiguous: undefined.
export function findTranscript(projectsDir: string, session: string, cwd?: string, listDir: ListDir = listEntries): string | undefined {
  if (!isSessionId(session)) return undefined;
  const name = `${session}.jsonl`;
  const own = cwd !== undefined && isAbsolute(cwd) ? join(projectsDir, projectFolder(cwd), name) : undefined;
  let folders;
  try {
    folders = listDir(projectsDir);
  } catch {
    return undefined;
  }
  const others = folders.filter((f) => f.isDirectory()).map((f) => join(projectsDir, f.name, name)).filter((p) => p !== own && isFileAt(p));
  // A long cwd gets a hashed folder name: then the one file found anywhere is the session's.
  if (own !== undefined && isFileAt(own)) return others.length === 0 ? own : undefined;
  return others.length === 1 ? others[0] : undefined;
}

// The complete lines of the file's last maxBytes; a transcript grows every turn, so the rest is never read.
export function tailLines(path: string, maxBytes = TAIL_BYTES): string[] {
  const fd = openRegular(path, constants.O_RDONLY);
  try {
    const size = fstatSync(fd).size;
    const start = Math.max(0, size - maxBytes);
    // One byte before the window says whether it starts on a line.
    const from = Math.max(0, start - 1);
    const buf = Buffer.alloc(size - from);
    let got = 0;
    while (got < buf.length) {
      const n = readSync(fd, buf, got, buf.length - got, from + got);
      if (n === 0) break;
      got += n;
    }
    const nl = start > 0 ? buf.indexOf(0x0a) : -1;
    const begin = start === 0 ? 0 : nl === -1 || nl >= got ? got : nl + 1;
    return buf.toString('utf8', begin, got).split('\n').filter((l) => l !== '');
  } finally {
    closeSync(fd);
  }
}

function modelOf(path: string, read: (path: string) => Iterable<string>): string | undefined {
  const counts = new Map<string, number>();
  try {
    for (const line of read(path)) {
      let l: unknown;
      try {
        l = JSON.parse(line);
      } catch {
        continue;
      }
      if (typeof l !== 'object' || l === null) continue;
      const o = l as { type?: unknown; isSidechain?: unknown; message?: { model?: unknown } };
      const model = typeof o.message === 'object' && o.message !== null ? o.message.model : undefined;
      if (o.type !== 'assistant' || o.isSidechain === true || typeof model !== 'string' || model === '<synthetic>' || !MODEL.test(model)) continue;
      counts.set(model, (counts.get(model) ?? 0) + 1);
    }
  } catch {
    return undefined;
  }
  let model: string | undefined;
  let best = 0;
  for (const [m, n] of counts) {
    if (n > best) {
      model = m;
      best = n;
    }
  }
  return model;
}

export function transcriptFacts(projectsDir: string, session: string, read: (path: string) => Iterable<string> = tailLines): { model?: string } {
  if (!isSessionId(session)) return {};
  const path = findTranscript(projectsDir, session);
  const model = path === undefined ? undefined : modelOf(path, read);
  return model !== undefined ? { model } : {};
}

// A plain `claude` has no --model and its transcript grows every turn: read it again only when its size or mtime moved.
// A transcript with no model yet is remembered too.
const modelCache = new Map<string, string | undefined>();

const pathCache = new Map<string, { path: string; mtime: number }>();

// The scan asks every few seconds. A miss is not cached: a transcript first written into an existing folder leaves
// the projects folder's mtime as it was.
// shortcut: a second copy written into an existing folder is not seen until the projects folder changes; stat every
// folder if the model shown for such a session ever matters.
function cachedTranscript(projectsDir: string, session: string, cwd: string, listDir?: ListDir): string | undefined {
  let mtime: number;
  try {
    mtime = statSync(projectsDir).mtimeMs;
  } catch {
    return undefined;
  }
  const key = JSON.stringify([projectsDir, session, cwd]);
  const hit = pathCache.get(key);
  if (hit !== undefined && hit.mtime === mtime && isFileAt(hit.path)) return hit.path;
  pathCache.delete(key);
  const path = findTranscript(projectsDir, session, cwd, listDir);
  if (path === undefined) return undefined;
  if (pathCache.size >= MODEL_CACHE) pathCache.delete(pathCache.keys().next().value!);
  pathCache.set(key, { path, mtime });
  return path;
}

function cachedModel(path: string | undefined, session: string, read: (path: string) => Iterable<string>): string | undefined {
  if (path === undefined) return undefined;
  let key: string;
  try {
    const st = statSync(path);
    key = `${session}:${st.size}:${st.mtimeMs}`;
  } catch {
    return undefined;
  }
  if (modelCache.has(key)) return modelCache.get(key);
  const model = modelOf(path, read);
  if (modelCache.size >= MODEL_CACHE) modelCache.delete(modelCache.keys().next().value!);
  modelCache.set(key, model);
  return model;
}

type Live = { e: RegistryEntry; p: ProcInfo };

function liveInfo(e: RegistryEntry, deps: Pick<ScanDeps, 'proc' | 'uid'>): ProcInfo | undefined {
  const p = deps.proc.read(e.pid);
  return p !== undefined && p.start === e.procStart && p.uid === deps.uid ? p : undefined;
}

function liveEntries(deps: Pick<ScanDeps, 'sessionsDir' | 'proc' | 'uid' | 'onlyFiles'>, unreadable?: (pid: number) => void): Live[] {
  const out: Live[] = [];
  for (const e of readRegistry(deps.sessionsDir, { ...(deps.onlyFiles !== undefined ? { only: deps.onlyFiles } : {}), ...(unreadable !== undefined ? { unreadable } : {}) })) {
    const p = liveInfo(e, deps);
    if (p !== undefined) out.push({ e, p });
  }
  return out;
}

export function liveFor(session: string, deps: Pick<ScanDeps, 'sessionsDir' | 'proc' | 'uid' | 'onlyFiles'>): Live[] {
  return liveEntries(deps).filter((x) => x.e.sessionId === session);
}

const MAX_ANCESTORS = 32;

// The Claude Code session a command runs under: its first ancestor (or itself) the registry lists. Any failure is no session.
export function openerSession(deps: Pick<ScanDeps, 'sessionsDir' | 'proc' | 'uid'>, pid: number = process.pid): string | undefined {
  try {
    const entries = new Map(readRegistry(deps.sessionsDir).map((e) => [e.pid, e]));
    for (let i = 0; i < MAX_ANCESTORS && entries.size > 0 && pid > 1; i++) {
      const p = deps.proc.read(pid);
      if (p === undefined) return undefined;
      const e = entries.get(pid);
      if (e !== undefined && e.procStart === p.start && p.uid === deps.uid) return e.sessionId;
      pid = p.ppid;
    }
  } catch {
    // the open goes on without it
  }
  return undefined;
}

export function defaultScanDeps(env: NodeJS.ProcessEnv): ScanDeps {
  return {
    sessionsDir: env.MAITRE_CLAUDE_SESSIONS_DIR || join(dirname(claudeProjectsDir(env)), 'sessions'),
    projectsDir: claudeProjectsDir(env),
    proc: procReader(env.MAITRE_PROC_DIR || undefined),
    uid: process.getuid?.() ?? -1,
    home: env.HOME || homedir(),
  };
}

export function under(path: string, roots: string[]): boolean {
  const p = resolve(path);
  return roots.some((r) => p === r || p.startsWith(r.endsWith(sep) ? r : r + sep));
}

export function roots(dir: string): string[] {
  const out = [resolve(dir)];
  try {
    const real = realpathSync(dir);
    if (!out.includes(real)) out.push(real);
  } catch {
    // Not there yet: its resolved path is the only one.
  }
  return out;
}

const newest = (a: RegistryEntry, b: RegistryEntry): number => (b.statusUpdatedAt ?? -Infinity) - (a.statusUpdatedAt ?? -Infinity) || b.pid - a.pid;

export function scanOutside(env: NodeJS.ProcessEnv, deps: ScanDeps): OutsideScan {
  const unreadable: number[] = [];
  const live = liveEntries(deps, (pid) => unreadable.push(pid));

  // A room's own session is the one its unmarked hook lines name; another session under its marker is not its own.
  const ours = new Set<string>();
  for (const rec of listRooms(env)) {
    if (rec.closedBy !== undefined) continue;
    try {
      const s = roomActivity(rec.room, env).session;
      if (s !== undefined) ours.add(s);
    } catch {
      // A hand-edited record whose name is no room: it has no events to read.
    }
    const seat: unknown = rec.seat;
    const seatSession = typeof seat === 'object' && seat !== null ? (seat as { session?: unknown }).session : undefined;
    if (typeof seatSession === 'string') ours.add(seatSession);
  }

  const home = roots(maitreHome(env));
  const maitres = (e: RegistryEntry, p: ProcInfo): boolean =>
    p.env.MAITRE_ROOM !== undefined || p.env.MAITRE_RECEPTION !== undefined || p.env.MAITRE_ROUTER !== undefined || under(e.cwd, home) || ours.has(e.sessionId);

  const groups = new Map<string, (Live & { host: Exclude<Host, 'other'> })[]>();
  const other = new Set<string>();
  for (const { e, p } of live) {
    if (maitres(e, p) || !isClaudeExe(p.exe, p.cmdline)) continue;
    const host = hostOf(e, p);
    if (host === 'other') {
      other.add(e.sessionId);
      continue;
    }
    groups.set(e.sessionId, [...(groups.get(e.sessionId) ?? []), { e, p, host }]);
  }

  const copies = new Map<string, number>();
  for (const { e } of live) copies.set(e.sessionId, (copies.get(e.sessionId) ?? 0) + 1);

  const read = deps.readTranscript ?? tailLines;
  const sessions: OutsideSession[] = [];
  for (const group of groups.values()) {
    const { e, p, host } = [...group].sort((a, b) => newest(a.e, b.e))[0]!;
    const status: OutsideStatus = e.status !== undefined && STATUSES.includes(e.status) ? (e.status as OutsideStatus) : 'unknown';
    const flags = launchFlags(p.cmdline);
    const model = flags.model ?? cachedModel(cachedTranscript(deps.projectsDir, e.sessionId, e.cwd, deps.listDir), e.sessionId, read);
    sessions.push({
      session: e.sessionId,
      pid: e.pid,
      procStart: e.procStart,
      host,
      entrypoint: e.entrypoint === 'claude-desktop' ? 'claude-desktop' : 'cli',
      cwd: e.cwd,
      addDirs: flags.addDirs,
      status,
      ...(e.waitingFor !== undefined && e.waitingFor !== '' ? { waitingFor: shownText(e.waitingFor, 80) } : {}),
      ...(e.name !== undefined && e.name !== '' ? { name: shownText(e.name, 60) } : {}),
      ...(model !== undefined ? { model } : {}),
      ...(e.statusUpdatedAt !== undefined ? { since: e.statusUpdatedAt } : {}),
      ...(e.startedAt !== undefined ? { startedAt: e.startedAt } : {}),
      env: p.env,
      pids: copies.get(e.sessionId)!,
    });
  }
  sessions.sort((a, b) => (b.since ?? -Infinity) - (a.since ?? -Infinity) || b.pid - a.pid);
  return { sessions, unreadable, other: [...other].sort() };
}
