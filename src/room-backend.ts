import { BackendError } from './backends/error.js';
import { herdrBackend } from './backends/herdr.js';
import { terminalBackend } from './backends/terminal.js';
import { tmuxBackend } from './backends/tmux.js';
import { loadConfig } from './config.js';
import { findBinary } from './open-app.js';
import type { RoomRecord } from './rooms.js';

export { BackendError };

export type BackendKind = 'herdr' | 'tmux' | 'terminal';
// 'unknown': the room's agent is detected but its state cannot be told.
export type RoomLiveness = 'working' | 'blocked' | 'idle' | 'unknown' | 'not running';

export interface HerdrHandle {
  session: string;
  workspaceId: string;
  paneId: string;
}
export interface TmuxHandle {
  socket: string;
  windowId: string;
  paneId: string;
}
export interface TerminalHandle {
  platform: string;
  run: string;
}
export type RoomHandle = HerdrHandle | TmuxHandle | TerminalHandle;

// The tabs or windows a backend holds, taken once to probe many rooms.
export type Windows = { id: string; label: string }[];

export interface RoomSpec {
  label: string;
  cwd: string;
  // Never a shell string: the backend quotes it for its own shell.
  argv: string[];
  env: Record<string, string>;
}

// docs/design.md §6.15.1. `id` is a window's id as list() gives it.
export interface RoomBackend<H extends RoomHandle = RoomHandle> {
  readonly kind: BackendKind;
  readonly canRead: boolean;
  readonly canType: boolean;
  readonly canFocus: boolean;
  readonly canStop: boolean;
  // The running maître's own instance (herdr: its session), and the one a handle belongs to.
  instance(env: NodeJS.ProcessEnv): string;
  instanceOf(handle: H): string;
  // What a room's environment carries so that its own maître commands reach this instance.
  sessionVar(env: NodeJS.ProcessEnv): Record<string, string>;
  windowOf(handle: H): string;
  ready(env: NodeJS.ProcessEnv): Promise<void>;
  // A command that cannot start takes its window with it: through `drop` when given.
  open(spec: RoomSpec, drop?: (handle: H, failure: unknown) => Promise<void>): Promise<H>;
  list(env?: NodeJS.ProcessEnv): Promise<Windows>;
  // 'gone': the handle's pane is not there. With `at`, a window not listed under that label is not running.
  alive(handle: H, at?: { label: string; windows: Windows }): Promise<RoomLiveness | 'gone'>;
  holdsAgent(id: string): Promise<boolean>;
  panes(id: string): Promise<H[]>;
  cwd(handle: H): Promise<string | undefined>;
  // The process group that holds the pane's terminal.
  foreground(handle: H, env: NodeJS.ProcessEnv): Promise<number>;
  read(handle: H, opts?: { ansi?: boolean }): Promise<string>;
  keys(handle: H, ...keys: string[]): Promise<void>;
  text(handle: H, text: string, opts?: { newlines?: boolean }): Promise<void>;
  prompt(handle: H, text: string): Promise<void>;
  focus(handle: H, env?: NodeJS.ProcessEnv): Promise<{ attach?: string[]; note?: string }>;
  // byUser: the user asked for this close, which a backend that has to stop a process requires.
  close(id: string, opts?: { byUser?: boolean }): Promise<void>;
  attach(env: NodeJS.ProcessEnv): Promise<number>;
}

const BACKENDS: Record<BackendKind, RoomBackend> = { herdr: herdrBackend, tmux: tmuxBackend, terminal: terminalBackend };
const KINDS = Object.keys(BACKENDS) as BackendKind[];

type Handles = Pick<RoomRecord, 'herdr' | 'tmux' | 'terminal'> & { room?: string };

export const handleOf = (rec: Handles): RoomHandle | undefined => rec.herdr ?? rec.tmux ?? rec.terminal;

// A record that names no backend is a herdr room: every record written before there were others.
export function backendFor(rec: Handles): RoomBackend {
  const named = KINDS.filter((k) => rec[k] !== undefined);
  if (named.length > 1) throw new BackendError('bad_record', `room ${rec.room ?? '?'}: its record names more than one backend (${named.join(', ')})`);
  return BACKENDS[named[0] ?? 'herdr'];
}

export const handleField = (backend: RoomBackend, handle: RoomHandle): Handles => ({ [backend.kind]: handle });

export function windowOf(rec: Handles): string | undefined {
  const handle = handleOf(rec);
  return handle === undefined ? undefined : backendFor(rec).windowOf(handle);
}

// The room's handle belongs to another instance of its backend, whose windows cannot be seen from here.
export function foreign(rec: Handles, env: NodeJS.ProcessEnv): boolean {
  const handle = handleOf(rec);
  if (handle === undefined) return false;
  const backend = backendFor(rec);
  return backend.instanceOf(handle) !== backend.instance(env);
}

// One list for each backend the records name. A rejected record is left to fail at its own probe.
export async function windowsFor(recs: Handles[], list: (backend: RoomBackend) => Promise<Windows>): Promise<Windows> {
  const backends = new Set<RoomBackend>();
  for (const rec of recs) {
    try {
      backends.add(backendFor(rec));
    } catch {
      continue;
    }
  }
  const out: Windows = [];
  for (const backend of backends) out.push(...(await list(backend)));
  return out;
}

const warn = (text: string): void => void process.stderr.write(`maitre: warning: ${text}\n`);

function configured(env: NodeJS.ProcessEnv): BackendKind | undefined {
  let rooms: unknown;
  try {
    rooms = loadConfig(env).rooms;
  } catch (err) {
    warn(`${(err as Error).message}; choosing the room backend from PATH`);
    return undefined;
  }
  const value = typeof rooms === 'object' && rooms !== null ? (rooms as { backend?: unknown }).backend : undefined;
  if (value === undefined) return undefined;
  const known = KINDS.find((k) => k === value);
  if (known === undefined) warn(`config: rooms.backend must be ${KINDS.join(', ')}; ignoring it`);
  return known;
}

// Where new rooms open; an open room stays in the backend its record names.
export function defaultBackend(env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform): RoomBackend {
  const onPath = (name: string) => findBinary(name, env, platform) !== undefined;
  return BACKENDS[configured(env) ?? (onPath('herdr') ? 'herdr' : platform !== 'win32' && onPath('tmux') ? 'tmux' : 'terminal')];
}
