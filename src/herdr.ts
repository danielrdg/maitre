import { execFile, spawn } from 'node:child_process';
import { closeSync, existsSync, mkdirSync, openSync } from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, join } from 'node:path';
import { cleanEnv } from './env.js';
import { maitreHome } from './paths.js';
import { scopePrefix } from './scope.js';
import { unsafeLine } from './text.js';

export type PaneStatus = 'working' | 'blocked' | 'idle' | 'unknown' | 'gone';

export class HerdrError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly argv: string[],
    // Killed at maître's own timeout: the call may have done its work before it was killed.
    readonly timedOut = false,
  ) {
    super(message);
    this.name = 'HerdrError';
  }
}

export class RoomBlockedError extends HerdrError {
  constructor(argv: string[], message = 'agent is blocked on a prompt') {
    super('agent_blocked', message, argv);
    this.name = 'RoomBlockedError';
  }
}

export const HERDR_INSTALL = 'herdr was not found on PATH; install it from https://herdr.dev (maître is tested with 0.8.2)';

const SERVER_START_TIMEOUT_MS = 10_000;
// Every call answers within this; a hung herdr is killed so its caller (the lounge's ticks) moves on.
const CALL_TIMEOUT_MS = 30_000;

function callTimeout(env: NodeJS.ProcessEnv): number {
  const ms = Number(env.MAITRE_HERDR_TIMEOUT_MS);
  return Number.isFinite(ms) && ms > 0 ? ms : CALL_TIMEOUT_MS;
}
const SERVER_POLL_MS = 100;

export function herdrSession(env: NodeJS.ProcessEnv = process.env): string {
  return env.MAITRE_HERDR_SESSION || 'maitre';
}

export function shellQuote(s: string): string {
  return `'${s.replace(/'/g, `'\\''`)}'`;
}

interface Raw {
  argv: string[];
  code: number;
  stdout: string;
  stderr: string;
}

// The arguments may hold the user's text: an error names the subcommand and the errno or signal only.
function execFailed(args: string[], argv: string[], err: { code?: unknown; signal?: unknown; killed?: unknown }, timeoutMs?: number): HerdrError {
  if (err.code === 'ENOENT') return new HerdrError('exec_failed', HERDR_INSTALL, argv);
  const why =
    err.killed === true && timeoutMs !== undefined
        ? `timed out after ${timeoutMs / 1000} s`
        : String(err.code ?? err.signal ?? 'failed');
  return new HerdrError('exec_failed', `herdr ${args.slice(0, 2).join(' ')}: ${why}`, argv, err.killed === true && timeoutMs !== undefined);
}

// timeoutMs 0: no limit, for a call that waits on purpose.
function rawHerdr(args: string[], env: NodeJS.ProcessEnv = process.env, timeoutMs = callTimeout(env)): Promise<Raw> {
  const argv = ['--session', herdrSession(env), ...args];
  return new Promise((resolve, reject) => {
    try {
      execFile('herdr', argv, { env: cleanEnv(env), maxBuffer: 16 * 1024 * 1024, timeout: timeoutMs, killSignal: 'SIGKILL' }, (err, stdout, stderr) => {
        if (err && typeof err.code !== 'number') {
          reject(execFailed(args, argv, err, timeoutMs > 0 ? timeoutMs : undefined));
          return;
        }
        resolve({ argv, code: err ? (err.code as number) : 0, stdout, stderr });
      });
    } catch (err) {
      // E2BIG and similar spawn failures throw instead of reaching the callback.
      reject(execFailed(args, argv, err as NodeJS.ErrnoException));
    }
  });
}

function parseJson(stdout: string): any {
  try {
    return JSON.parse(stdout);
  } catch {
    return undefined;
  }
}

// herdr 0.8.2 prints its error JSON on stderr; stdout is checked too, in case that changes.
function toError(raw: Raw, json: any): HerdrError {
  if (!json?.error) json = parseJson(raw.stderr);
  if (json?.error?.code) {
    const code = String(json.error.code);
    const msg = String(json.error.message ?? code);
    return code === 'agent_blocked' ? new RoomBlockedError(raw.argv, msg) : new HerdrError(code, msg, raw.argv);
  }
  return new HerdrError('exec_failed', raw.stderr.trim() || `herdr exited with ${raw.code}`, raw.argv);
}

async function herdr(args: string[], env: NodeJS.ProcessEnv = process.env, timeoutMs?: number): Promise<any> {
  const raw = await rawHerdr(args, env, timeoutMs);
  const json = parseJson(raw.stdout);
  if (raw.code !== 0 || json?.error) throw toError(raw, json);
  if (json === undefined) throw new HerdrError('bad_response', `herdr ${args.slice(0, 2).join(' ')} returned an unexpected response (not JSON)`, raw.argv);
  return json;
}

// For calls whose reply is not read: herdr 0.8.2 prints nothing when `pane run`, `send-text` or `send-keys` work.
async function herdrAction(args: string[], env?: NodeJS.ProcessEnv): Promise<void> {
  const raw = await rawHerdr(args, env);
  const json = parseJson(raw.stdout);
  if (raw.code !== 0 || json?.error) throw toError(raw, json);
}

async function serverRunning(env: NodeJS.ProcessEnv): Promise<boolean> {
  try {
    const raw = await rawHerdr(['status', 'server', '--json'], env);
    return raw.code === 0 && parseJson(raw.stdout)?.running === true;
  } catch {
    return false;
  }
}

export async function ensureServer(env: NodeJS.ProcessEnv = process.env): Promise<void> {
  if (await serverRunning(env)) return;
  const argv = ['--session', herdrSession(env), 'server'];
  mkdirSync(maitreHome(env), { recursive: true, mode: 0o700 });
  const log = openSync(join(maitreHome(env), 'herdr-server.log'), 'a', 0o600);
  try {
    await new Promise<void>((resolve, reject) => {
      // Without herdr on PATH the plain spawn fails with ENOENT, which says how to install it.
      const found = (env.PATH ?? '').split(delimiter).some((d) => existsSync(join(d, 'herdr')));
      // Its own scope: a kill of the lounge's service must not take the server and every room with it.
      const scope = found ? scopePrefix(`maitre-herdr-${herdrSession(env)}-${Date.now()}`, ['ManagedOOMPreference=avoid', 'OOMPolicy=continue'], env) : undefined;
      if (found && scope === undefined && process.platform === 'linux' && env.XDG_RUNTIME_DIR && env.MAITRE_SCOPES !== '0') {
        process.stderr.write('maitre: warning: systemd-run could not make a scope; the herdr server stays in the cgroup of what started it\n');
      }
      const [cmd, ...args] = [...(scope ?? []), 'herdr', ...argv];
      // The home directory: the caller's own may be a worktree that is removed while the server lives.
      const child = spawn(cmd!, args, { cwd: env.HOME || homedir(), detached: true, stdio: ['ignore', 'ignore', log], env: cleanEnv(env) });
      child.once('error', (e: NodeJS.ErrnoException) => reject(e.code === 'ENOENT' ? execFailed(['server'], argv, e) : new HerdrError('exec_failed', `herdr server: ${e.message}`, argv)));
      child.once('spawn', () => {
        child.unref();
        resolve();
      });
    });
  } finally {
    closeSync(log);
  }
  const deadline = Date.now() + SERVER_START_TIMEOUT_MS;
  while (Date.now() < deadline) {
    if (await serverRunning(env)) return;
    await new Promise((r) => setTimeout(r, SERVER_POLL_MS));
  }
  throw new HerdrError('server_timeout', `herdr server did not start within ${SERVER_START_TIMEOUT_MS / 1000}s`, argv);
}

export interface AgentInfo {
  status: PaneStatus;
  agent?: string;
}

function mapStatus(s: unknown): PaneStatus {
  if (s === 'working' || s === 'blocked' || s === 'idle') return s;
  if (s === 'done') return 'idle';
  return 'unknown';
}

// `agent get` answers agent_not_found for both a bare shell and a missing pane; `pane get` tells them apart.
export async function agentInfo(paneId: string, env: NodeJS.ProcessEnv = process.env): Promise<AgentInfo> {
  try {
    const json = await herdr(['agent', 'get', paneId], env);
    const agent = json?.result?.agent;
    const info: AgentInfo = { status: mapStatus(agent?.agent_status) };
    if (typeof agent?.agent === 'string') info.agent = agent.agent;
    return info;
  } catch (e) {
    if (!(e instanceof HerdrError) || e.code !== 'agent_not_found') throw e;
  }
  try {
    await herdr(['pane', 'get', paneId], env);
    return { status: 'unknown' };
  } catch (e) {
    if (e instanceof HerdrError && e.code === 'pane_not_found') return { status: 'gone' };
    throw e;
  }
}

export async function createWorkspace(opts: {
  cwd: string;
  label: string;
  env: Record<string, string>;
}): Promise<{ workspaceId: string; paneId: string }> {
  const args = ['workspace', 'create', '--cwd', opts.cwd, '--label', opts.label];
  for (const [k, v] of Object.entries(opts.env)) args.push('--env', `${k}=${v}`);
  args.push('--no-focus');
  const json = await herdr(args);
  const workspaceId = json?.result?.workspace?.workspace_id;
  const paneId = json?.result?.root_pane?.pane_id;
  if (typeof workspaceId !== 'string' || typeof paneId !== 'string') {
    throw new HerdrError('bad_response', 'workspace create returned no workspace_id/pane_id', args);
  }
  return { workspaceId, paneId };
}

// A create killed after herdr made the tab (its timeout) leaves a tab whose id never came back. It is found
// by its label and closed, only while none of its panes holds an agent: a Claude's tab is never touched.
export async function createLabeledWorkspace(opts: { cwd: string; label: string; env: Record<string, string> }): Promise<{ workspaceId: string; paneId: string }> {
  try {
    return await createWorkspace(opts);
  } catch (err) {
    try {
      await closeBareTabs(opts.label);
    } catch {
      // the create's error says more
    }
    throw err;
  }
}

async function closeBareTabs(label: string): Promise<void> {
  for (const w of await listWorkspaces()) {
    if (w.label === label && !(await holdsAgent(w.id))) await closeWorkspace(w.id);
  }
}

// Whether any pane of a tab holds an agent (in any state herdr reports).
export async function holdsAgent(workspaceId: string): Promise<boolean> {
  for (const pane of await listPanes(workspaceId)) {
    const info = await agentInfo(pane);
    if (info.agent !== undefined || (info.status !== 'unknown' && info.status !== 'gone')) return true;
  }
  return false;
}

export async function runInPane(paneId: string, command: string): Promise<void> {
  await herdrAction(['pane', 'run', paneId, command]);
}

// ansi: keeps the escape codes, e.g. to tell Claude Code's dim placeholder from typed text.
export async function readPane(paneId: string, lines?: number, opts: { ansi?: boolean; env?: NodeJS.ProcessEnv } = {}): Promise<string> {
  const args = ['pane', 'read', paneId, '--source', 'visible'];
  if (lines !== undefined) args.push('--lines', String(lines));
  if (opts.ansi === true) args.push('--format', 'ansi');
  const raw = await rawHerdr(args, opts.env);
  if (raw.code !== 0) throw toError(raw, parseJson(raw.stdout));
  return raw.stdout;
}

// Needs an agent herdr detects in the pane: a bare shell answers agent_not_found.
export async function sendKeys(paneId: string, ...keys: string[]): Promise<void> {
  await herdrAction(['agent', 'send-keys', paneId, ...keys]);
}

// Types text into the pane without pressing Enter. The text is one argv item, right after the pane id.
// `newlines`: a LF goes through as a LF byte (measured), which Claude Code takes as a new line, not Enter.
export async function sendText(paneId: string, text: string, opts: { env?: NodeJS.ProcessEnv; newlines?: boolean } = {}): Promise<void> {
  const args = ['pane', 'send-text', paneId, text];
  // A newline may reach Claude Code as Enter and submit half the text; bidi and invisible characters hide it.
  if (unsafeLine(opts.newlines === true ? text.replace(/\n/g, '') : text)) throw new HerdrError('bad_text', 'pane send-text: the text holds control or invisible characters', args);
  await herdrAction(args, opts.env);
}

// `pane send-keys <pane> enter` writes a CR to the pane (measured), the key Claude Code submits on.
export async function paneEnter(paneId: string, env: NodeJS.ProcessEnv): Promise<void> {
  await herdrAction(['pane', 'send-keys', paneId, 'enter'], env);
}

// Which process a pane runs and which process group holds its terminal. Only the pids: `foreground_processes`
// named a running `od` "bash" when measured, so its names are not trusted.
export async function paneProcess(paneId: string, env: NodeJS.ProcessEnv): Promise<{ shellPid: number; foreground: number }> {
  const args = ['pane', 'process-info', '--pane', paneId];
  const info = (await herdr(args, env))?.result?.process_info;
  const shellPid = info?.shell_pid;
  const foreground = info?.foreground_process_group_id;
  if (!Number.isSafeInteger(shellPid) || shellPid <= 0 || !Number.isSafeInteger(foreground) || foreground <= 0) throw new HerdrError('bad_response', 'pane process-info returned no pids', args);
  return { shellPid, foreground };
}

export async function prompt(
  paneId: string,
  text: string,
  opts: { wait?: boolean; timeoutMs?: number; session?: string } = {},
): Promise<'idle' | 'blocked' | 'sent'> {
  const wait = opts.wait === true;
  const env = opts.session !== undefined ? sessionEnv(opts.session, paneId, 'agent prompt') : process.env;
  // herdr's parser takes the first two positionals as target and text, so a dash-leading text is safe
  // only before the options; `--` is rejected ("unknown option") by herdr 0.8.2.
  const args = ['agent', 'prompt', paneId, text];
  if (wait) args.push('--wait');
  if (opts.timeoutMs !== undefined) args.push('--timeout', String(opts.timeoutMs));
  // --wait answers when the turn ends: herdr's own --timeout, plus the usual margin, or no limit.
  const json = await herdr(args, env, wait ? (opts.timeoutMs !== undefined ? opts.timeoutMs + callTimeout(env) : 0) : undefined);
  if (json?.result?.type !== 'agent_prompted') {
    throw new HerdrError('bad_response', 'agent prompt returned an unexpected response', args);
  }
  if (!wait) return 'sent';
  const status = json?.result?.agent?.agent_status;
  if (status === 'blocked') return 'blocked';
  if (status === 'idle' || status === 'done') return 'idle';
  throw new HerdrError('bad_response', `agent prompt --wait settled in "${String(status)}"`, args);
}

export async function closeWorkspace(workspaceId: string): Promise<void> {
  await herdr(['workspace', 'close', workspaceId]);
}

export async function focusWorkspace(workspaceId: string, env: NodeJS.ProcessEnv = process.env): Promise<void> {
  await herdr(['workspace', 'focus', workspaceId], env);
}

// What herdr names a pane and a session; a leading dash would be read as an option.
export const PANE_ID = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,63}$/;
export const SESSION_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

// The environment for a herdr call into another session than maître's own: the pane and session names must pass
// their rules, and nothing of this process's own HERDR_* reaches the client.
export function sessionEnv(session: string, paneId: string, what: string): NodeJS.ProcessEnv {
  if (!PANE_ID.test(paneId) || !SESSION_NAME.test(session)) throw new HerdrError('bad_target', `${what}: not a herdr pane or session name`, what.split(' '));
  const env: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(process.env)) if (!k.startsWith('HERDR_')) env[k] = v;
  env.MAITRE_HERDR_SESSION = session;
  return env;
}

// Focuses the tab that holds a pane, in the herdr session that pane lives in (not maître's own). `tab focus` also
// brings its workspace forward; `workspace focus` alone leaves the workspace's other tab showing, and `tab focus`
// takes no pane id. A tab with several panes is shown as it was: herdr can only move focus between panes by direction.
// A herdr client started inside another session's pane would see that session's HERDR_* variables: they are dropped.
export async function focusPaneTab(paneId: string, session: string): Promise<void> {
  const env = sessionEnv(session, paneId, 'tab focus');
  const got = await herdr(['pane', 'get', paneId], env);
  const tab = got?.result?.pane?.tab_id;
  if (typeof tab !== 'string' || !PANE_ID.test(tab)) throw new HerdrError('bad_response', 'pane get returned no tab_id', ['pane', 'get', paneId]);
  await herdr(['tab', 'focus', tab], env);
}

export async function listPanes(workspaceId: string): Promise<string[]> {
  const json = await herdr(['pane', 'list', '--workspace', workspaceId]);
  const list: any[] = json?.result?.panes ?? [];
  return list.map((p) => String(p.pane_id));
}

export async function paneCwd(paneId: string): Promise<string | undefined> {
  const cwd = (await herdr(['pane', 'get', paneId]))?.result?.pane?.cwd;
  return typeof cwd === 'string' ? cwd : undefined;
}

export type Workspaces = { id: string; label: string }[];

export async function listWorkspaces(env: NodeJS.ProcessEnv = process.env): Promise<Workspaces> {
  const json = await herdr(['workspace', 'list'], env);
  const list: any[] = json?.result?.workspaces ?? [];
  return list.map((w) => ({ id: String(w.workspace_id), label: String(w.label ?? '') }));
}
