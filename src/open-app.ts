import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { accessSync, chmodSync, closeSync, constants, existsSync, mkdirSync, openSync, statSync } from 'node:fs';
import { request } from 'node:http';
import { delimiter, join } from 'node:path';
import { asUiLang, loadConfig, type UiLang } from './config.js';
import { warnOnce } from './floors.js';
import { cleanEnv } from './env.js';
import { liveLounge, probeLounge, type LoungeInfo } from './lounge-file.js';
import { maitreHome, sleep, MAITRE_BIN, userHome } from './paths.js';

// Chromium is never tried: on Ubuntu its apt packages exec the snap, which cannot use a profile under a hidden directory.
const CHROMES = ['google-chrome', 'google-chrome-stable'];
const PROMPT_W = 560;
const PROMPT_H = 180;
const START_MS = 10_000;
const POLL_MS = 100;
const TICKET_MS = 5_000;
const TOOL_MS = 2_000;
const MAX_TICKET_BYTES = 4096;
// macOS `open` and Windows `start` exit once the app is launched; a cold start is slower than a tool.
const OPENER_MS = 10_000;
const BY_HAND = 'watch the lounge (maitre open) for rooms that need you';

export type WindowKind = 'lounge' | 'prompt';

export interface Screen {
  w: number;
  h: number;
  x: number;
  y: number;
}

export function findBinary(name: string, env: NodeJS.ProcessEnv, platform: NodeJS.Platform = process.platform): string | undefined {
  // Windows commands are files with one of PATHEXT's extensions.
  const names = platform === 'win32' ? [...(env.PATHEXT || '.COM;.EXE;.BAT;.CMD').split(';').filter(Boolean).map((e) => name + e), name] : [name];
  for (const dir of (env.PATH ?? '').split(delimiter)) {
    if (dir === '') continue;
    for (const file of names) {
      const path = join(dir, file);
      try {
        if (!statSync(path).isFile()) continue;
        accessSync(path, constants.X_OK);
        return path;
      } catch {
        // Not here.
      }
    }
  }
  return undefined;
}

// macOS and Windows have no DISPLAY: a desktop is taken for granted there.
export function hasDisplay(env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform): boolean {
  return platform === 'darwin' || platform === 'win32' || Boolean(env.DISPLAY || env.WAYLAND_DISPLAY);
}

export function noWindowReason(env: NodeJS.ProcessEnv, platform: NodeJS.Platform = process.platform): string {
  if (platform === 'darwin') return 'no browser found (Google Chrome or open)';
  if (platform === 'win32') return 'no browser found (chrome.exe or start)';
  return hasDisplay(env, platform) ? 'no browser found (google-chrome or xdg-open)' : 'no display for a window';
}

// MAITRE_TOOL_TIMEOUT_MS is for tests on a loaded machine; spawnSync throws on a negative or fractional timeout.
function toolTimeout(env: NodeJS.ProcessEnv): number {
  const ms = Math.floor(Number(env.MAITRE_TOOL_TIMEOUT_MS));
  return Number.isFinite(ms) && ms > 0 ? ms : TOOL_MS;
}

// The primary output's current mode, else the first output's; x and y place it on the whole desktop.
export function screenSize(env: NodeJS.ProcessEnv = process.env): Screen | undefined {
  const xrandr = findBinary('xrandr', env);
  if (xrandr === undefined) return undefined;
  const r = spawnSync(xrandr, ['--current'], { env, encoding: 'utf8', timeout: toolTimeout(env), stdio: ['ignore', 'pipe', 'ignore'] });
  if (r.status !== 0 || typeof r.stdout !== 'string') return undefined;
  let first: Screen | undefined;
  let output: { primary: boolean; x: number; y: number; done: boolean } | undefined;
  for (const line of r.stdout.split('\n')) {
    const head = /^\S+ connected( primary)?(?: \d+x\d+\+(\d+)\+(\d+))?/.exec(line);
    if (head) {
      output = { primary: head[1] !== undefined, x: Number(head[2] ?? 0), y: Number(head[3] ?? 0), done: false };
      continue;
    }
    if (!/^\s/.test(line)) {
      output = undefined;
      continue;
    }
    const mode = /^\s+(\d+)x(\d+)\S*\s.*\*/.exec(line);
    if (mode === null || output === undefined || output.done) continue;
    output.done = true;
    const screen = { w: Number(mode[1]), h: Number(mode[2]), x: output.x, y: output.y };
    if (output.primary) return screen;
    first ??= screen;
  }
  return first;
}

// Waits only for the spawn: a cold Chrome launcher lives as long as the browser, so its exit is never waited for.
function launch(bin: string, args: string[], env: NodeJS.ProcessEnv): Promise<boolean> {
  return new Promise((resolve) => {
    const child = spawn(bin, args, { stdio: 'ignore', detached: true, env });
    child.once('error', () => resolve(false));
    child.once('spawn', () => {
      child.unref();
      resolve(true);
    });
  });
}

// True only on exit 0, for an opener that reports a missing app that way.
function succeeds(bin: string, args: string[], env: NodeJS.ProcessEnv, verbatim = false): Promise<boolean> {
  return new Promise((resolve) => {
    const child = spawn(bin, args, { stdio: 'ignore', env, timeout: OPENER_MS, windowsHide: true, windowsVerbatimArguments: verbatim });
    child.once('error', () => resolve(false));
    child.once('exit', (code) => resolve(code === 0));
  });
}

function windowsChrome(env: NodeJS.ProcessEnv): string | undefined {
  return [env.ProgramFiles, env['ProgramFiles(x86)'], env.LOCALAPPDATA]
    .flatMap((dir) => (dir ? [join(dir, 'Google', 'Chrome', 'Application', 'chrome.exe')] : []))
    .find((p) => existsSync(p));
}

// cmd reads & as a command separator, so the URL is quoted and passed verbatim; quotes cannot hold " or %VAR%.
function windowsStart(url: string, env: NodeJS.ProcessEnv): Promise<boolean> {
  if (/["%\r\n]/.test(url)) return Promise.resolve(false);
  return succeeds(env.ComSpec || 'cmd.exe', ['/d', '/c', 'start', '""', `"${url}"`], env, true);
}

export async function openWindow(kind: WindowKind, url: string, env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform): Promise<boolean> {
  if (!hasDisplay(env, platform)) return false;
  const childEnv = cleanEnv(env);
  const mac = platform === 'darwin';
  const win = platform === 'win32';
  // On macOS this is `open`, which finds Chrome itself.
  const chrome = mac ? findBinary('open', env) : win ? windowsChrome(env) : CHROMES.map((b) => findBinary(b, env)).find((p) => p !== undefined);
  if (chrome === undefined) {
    if (mac) return false;
    if (win) return windowsStart(url, childEnv);
    const xdg = findBinary('xdg-open', env);
    return xdg !== undefined && launch(xdg, [url], childEnv);
  }
  const profile = join(maitreHome(env), 'chrome');
  mkdirSync(profile, { recursive: true, mode: 0o700 });
  // --class names the X11 window; it means nothing elsewhere.
  const args = [`--user-data-dir=${profile}`, ...(mac || win ? [] : ['--class=maitre']), '--no-first-run', '--no-default-browser-check', `--app=${url}`];
  // Chrome honours size and position only on a cold profile start; the prompt page also places itself.
  if (kind === 'prompt') {
    args.push(`--window-size=${PROMPT_W},${PROMPT_H}`);
    // No xrandr off Linux: Chrome picks the position.
    const s = mac || win ? undefined : screenSize(env);
    if (s !== undefined) {
      const x = s.x + Math.max(0, Math.floor((s.w - PROMPT_W) / 2));
      const y = s.y + Math.max(0, Math.floor((s.h - PROMPT_H) / 2));
      args.push(`--window-position=${x},${y}`);
    }
  }
  if (mac) return (await succeeds(chrome, ['-na', 'Google Chrome', '--args', ...args], childEnv)) || succeeds(chrome, [url], childEnv);
  return launch(chrome, args, childEnv);
}

function requestTicket(info: LoungeInfo): Promise<string> {
  return new Promise((resolve, reject) => {
    const req = request(
      {
        host: '127.0.0.1',
        port: info.port,
        path: '/api/ticket',
        method: 'POST',
        agent: false,
        timeout: TICKET_MS,
        headers: { 'x-maitre-token': info.token, 'content-length': 0 },
      },
      (res) => {
        let body = '';
        res.setEncoding('utf8');
        res.on('data', (c: string) => {
          body += c;
          if (body.length > MAX_TICKET_BYTES) req.destroy(new Error('the lounge sent an oversized ticket'));
        });
        res.on('end', () => {
          let ticket: unknown;
          try {
            ticket = (JSON.parse(body) as { ticket?: unknown } | null)?.ticket;
          } catch {
            ticket = undefined;
          }
          if (res.statusCode === 200 && typeof ticket === 'string' && /^[0-9a-f]{64}$/.test(ticket)) resolve(ticket);
          else reject(new Error(`the lounge refused a ticket (HTTP ${res.statusCode})`));
        });
        res.on('error', reject);
      },
    );
    req.on('timeout', () => req.destroy(new Error('the lounge did not answer the ticket request')));
    req.on('error', reject);
    req.end();
  });
}

export async function ticketUrl(info: LoungeInfo, path: '/' | '/prompt.html', lang: UiLang = 'en'): Promise<string> {
  if (!(await probeLounge(info))) throw new Error('the lounge is not running');
  const url = `http://127.0.0.1:${info.port}${path}?ticket=${await requestTicket(info)}`;
  return lang === 'en' ? url : `${url}&lang=${lang}`;
}

export function uiLang(env: NodeJS.ProcessEnv = process.env): UiLang {
  let configured: unknown;
  try {
    configured = loadConfig(env).lang;
  } catch {
    configured = undefined;
  }
  const lang = asUiLang(configured);
  if (lang !== undefined) return lang;
  const locale = env.LC_ALL || env.LC_MESSAGES || env.LANG || '';
  const fallback = /^pt([_.@-]|$)/i.test(locale) ? 'pt-BR' : 'en';
  if (configured !== undefined) warnOnce(`config: lang must be en or pt-BR; using ${fallback}`);
  return fallback;
}

export function unitFile(env: NodeJS.ProcessEnv): string {
  const config = env.XDG_CONFIG_HOME || join(userHome(env), '.config');
  return join(config, 'systemd', 'user', 'maitre.service');
}

function startServe(env: NodeJS.ProcessEnv, log: string): ChildProcess {
  const home = maitreHome(env);
  mkdirSync(home, { recursive: true, mode: 0o700 });
  const fd = openSync(log, 'a', 0o600);
  try {
    chmodSync(log, 0o600);
    const child = spawn(process.execPath, [MAITRE_BIN, 'serve'], { cwd: home, detached: true, stdio: ['ignore', fd, fd], env: { ...cleanEnv(env), MAITRE_HOME: home }, windowsHide: true });
    child.on('error', () => {});
    child.unref();
    return child;
  } finally {
    closeSync(fd);
  }
}

export async function ensureLounge(env: NodeJS.ProcessEnv = process.env, opts: { timeoutMs?: number; pollMs?: number; platform?: NodeJS.Platform } = {}): Promise<LoungeInfo> {
  // One budget for the first probe, systemctl and the poll; only the probe running when it ends may overrun it.
  const deadline = Date.now() + (opts.timeoutMs ?? START_MS);
  const running = await liveLounge(env);
  if (running !== undefined) return running;
  let hint: string;
  let exited = false;
  const platform = opts.platform ?? process.platform;
  if (platform !== 'darwin' && platform !== 'win32' && existsSync(unitFile(env))) {
    hint = 'see journalctl --user -u maitre';
    const systemctl = findBinary('systemctl', env);
    const r = systemctl === undefined ? undefined : spawnSync(systemctl, ['--user', 'start', 'maitre'], { env, stdio: 'ignore', timeout: Math.max(1, deadline - Date.now()) });
    if (r?.status !== 0) throw new Error(`the lounge did not start; ${hint}`);
  } else {
    const log = join(maitreHome(env), 'serve.log');
    hint = `see ${log}`;
    // Exit 0 means another lounge owns the file: keep polling for it.
    startServe(env, log).on('exit', (code) => (exited = code !== 0));
  }
  for (;;) {
    await sleep(opts.pollMs ?? POLL_MS);
    const stop = exited || Date.now() >= deadline;
    const info = await liveLounge(env);
    if (info !== undefined) return info;
    if (stop || Date.now() >= deadline) throw new Error(`the lounge did not start; ${hint}`);
  }
}

// osascript's arguments. The text goes inside AppleScript string literals: control characters become spaces.
export function osascriptArgs(title: string, body: string): string[] {
  const quoted = (s: string) => `"${s.replace(/[\x00-\x1f\x7f]+/g, ' ').replace(/[\\"]/g, '\\$&')}"`;
  return ['-e', `display notification ${quoted(body)} with title ${quoted(title)}`];
}

export const OSASCRIPT_FAILED = `osascript did not show a notification; ${BY_HAND}`;
// shortcut: no Windows toast, since a PowerShell WinRT one is untried on a real machine; add it once it can be.
export const NO_WINDOWS_NOTICES = `no desktop notifications on Windows; ${BY_HAND}`;

export function notifyDesktop(message: string, env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform): void {
  if (platform === 'win32') return warnOnce(NO_WINDOWS_NOTICES);
  if (platform === 'darwin') {
    const osascript = findBinary('osascript', env);
    if (osascript === undefined) return warnOnce(OSASCRIPT_FAILED);
    // Not waited for: the lounge calls this from its own event loop.
    const child = spawn(osascript, osascriptArgs('maître', message), { env: cleanEnv(env), stdio: 'ignore', timeout: OPENER_MS });
    child.on('error', () => warnOnce(OSASCRIPT_FAILED));
    child.on('exit', (code) => code !== 0 && warnOnce(OSASCRIPT_FAILED));
    return;
  }
  const bin = findBinary('notify-send', env);
  if (bin === undefined) return;
  try {
    spawnSync(bin, ['maître', message], { env: cleanEnv(env), stdio: 'ignore', timeout: TOOL_MS });
  } catch {
    // A notification is best effort.
  }
}
