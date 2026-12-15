import { existsSync, mkdirSync, renameSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { HOOK_EVENTS } from './events.js';
import { maitreHome, MAITRE_BIN, REPO_ROOT } from './paths.js';

const HOOKS_DIR = join(REPO_ROOT, 'hooks');
const HOOK_SCRIPT = join(HOOKS_DIR, 'maitre-hook.mjs');
const REQUEST_HOOK = join(HOOKS_DIR, 'reception-request.mjs');
const GUARD_HOOK = join(HOOKS_DIR, 'reception-guard.mjs');

function quote(raw: string, platform: NodeJS.Platform = process.platform): string {
  // Windows separates with backslashes; node and the shells there take forward slashes too.
  const path = platform === 'win32' ? raw.replaceAll('\\', '/') : raw;
  if (/["$`\\]/.test(path)) throw new Error(`unsafe path for a hook command: ${path}`);
  return `"${path}"`;
}

export function hookSettings(hookScriptPath: string, nodePath: string = process.execPath, platform: NodeJS.Platform = process.platform): object {
  const command = `${quote(nodePath, platform)} ${quote(resolve(hookScriptPath), platform)}`;
  const hooks: Record<string, unknown> = {};
  // A room that cannot be typed into is answered while its PermissionRequest hook waits (up to 590 s).
  for (const ev of HOOK_EVENTS) hooks[ev] = [{ hooks: [{ type: 'command', command, ...(ev === 'PermissionRequest' ? { timeout: 600 } : {}) }] }];
  return { hooks };
}

function writeSettings(env: NodeJS.ProcessEnv, name: string, value: object): string {
  const path = join(maitreHome(env), 'settings', name);
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(value, null, 2) + '\n');
  renameSync(tmp, path);
  return path;
}

export function writeHookSettings(env: NodeJS.ProcessEnv = process.env): string {
  // The status line shows the room, its crew and who needs you.
  // Outside auto mode, each `maitre status` the room prompt asks for would otherwise prompt for permission.
  // An empty attribution keeps the Co-Authored-By trailer and the "Generated with Claude Code" line out of room commits and PRs.
  return writeSettings(env, 'room-hooks.json', { ...hookSettings(HOOK_SCRIPT), statusLine: { type: 'command', command: `${quote(process.execPath)} ${quote(MAITRE_BIN)} crew statusline` }, permissions: { allow: ['Bash(maitre status:*)', 'Bash(maitre crew:*)'] }, attribution: { commit: '', pr: '' } });
}

// `--setting-sources ""` drops the user's hooks, herdr's state hook with them; it is registered
// again exactly as herdr installs it. The request hook also runs on SessionStart to leave the
// started marker. `|| exit 2` makes a guard that cannot run (no node, no script) block, not allow.
export function receptionSettings(opts: { requestHook: string; guardHook: string; herdrHook?: string; nodePath?: string }): object {
  const node = quote(opts.nodePath ?? process.execPath);
  const request = { type: 'command', command: `${node} ${quote(resolve(opts.requestHook))}` };
  const sessionStart: unknown[] = [{ hooks: [request] }];
  if (opts.herdrHook !== undefined) {
    sessionStart.push({ matcher: '*', hooks: [{ type: 'command', command: `bash ${quote(opts.herdrHook)} session`, timeout: 10 }] });
  }
  // A timed-out hook lets the tool run unless it says otherwise (onFailure, Claude Code 2.1.295 or newer).
  const guard = { type: 'command', command: `${node} ${quote(resolve(opts.guardHook))} || exit 2`, timeout: 30, onFailure: 'block' };
  const hooks = {
    UserPromptSubmit: [{ hooks: [request] }],
    PreToolUse: [{ hooks: [guard] }],
    SessionStart: sessionStart,
  };
  // `maitre dispatch` to a parked room wakes it and delivers: up to about two minutes under load, past the
  // Bash tool's default 120 s, which would cut the reply (and what it says about the room) short.
  return { permissions: { allow: ['Bash(maitre:*)'] }, env: { BASH_DEFAULT_TIMEOUT_MS: '300000' }, hooks };
}

export function writeReceptionSettings(env: NodeJS.ProcessEnv = process.env, userHome: string = homedir()): string {
  const herdrHook = join(userHome, '.claude', 'hooks', 'herdr-agent-state.sh');
  const settings = receptionSettings({ requestHook: REQUEST_HOOK, guardHook: GUARD_HOOK, ...(existsSync(herdrHook) ? { herdrHook } : {}) });
  return writeSettings(env, 'reception.json', settings);
}
