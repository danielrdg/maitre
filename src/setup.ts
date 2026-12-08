import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, mkdirSync, readFileSync, readlinkSync, renameSync, rmdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { createInterface } from 'node:readline/promises';
import { basename, delimiter, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { configPath, loadConfig, saveConfig, writeJsonAtomic } from './config.js';
import { HERDR_INSTALL } from './herdr.js';
import { importHistory } from './history-import.js';
import { HISTORY, summarizeSession } from './history.js';
import { findBinary, unitFile } from './open-app.js';
import type { BackendKind } from './room-backend.js';
import { maitreHome, MAITRE_BIN, REPO_ROOT, userHome } from './paths.js';
import { scanProjects } from './projects.js';
import { runtimeContent, runtimeFile } from './runtime-pointer.js';
import { claudeProjectsDir, findTranscripts, TranscriptSkip, transcriptLines } from './transcripts.js';

export const MARKER = '# Managed by maitre setup';
export const PLUGIN_ID = 'maitre@maitre';
export const MARKETPLACE = 'danielrdg/maitre';
export const KEYBINDING_PATH = '/org/gnome/settings-daemon/plugins/media-keys/custom-keybindings/maitre/';
export const LAUNCH_LABEL = 'io.github.danielrdg.maitre';

const MISSING = 'Node.js or the maître folder is missing; run ./setup again from the maître folder';
const ICON_SIZES = [192, 512];
const MEDIA_KEYS = 'org.gnome.settings-daemon.plugins.media-keys';
const CUSTOM = `${MEDIA_KEYS}.custom-keybinding`;
const TRAY_SCHEMA = 'org.gnome.shell.keybindings';
const TRAY_KEY = 'toggle-message-tray';
const RELEASABLE = '<super>m';
const BINDING_SCHEMAS = ['org.gnome.desktop.wm.keybindings', TRAY_SCHEMA, 'org.gnome.mutter.keybindings', 'org.gnome.mutter.wayland.keybindings', MEDIA_KEYS];
const ACCEL = /^(<[A-Za-z0-9_]+>)*[A-Za-z0-9_]+$/;
const TOOL_MS = 10_000;
const RUN_MS = 120_000;
const PLUGIN_LISTED = new RegExp(`(^|[^\\w@.-])${PLUGIN_ID}(?![\\w@.-])`, 'm');
const PLUGIN_LATER = `install it later with: claude plugin marketplace add ${MARKETPLACE} && claude plugin install ${PLUGIN_ID} --scope user`;
// What maître cannot run without, each with the line that installs it.
const NEEDED: [string, string][] = [
  ['claude', 'claude was not found on PATH; install it with: curl -fsSL https://claude.ai/install.sh | bash'],
  ['git', 'git was not found on PATH; install it with your package manager (on Ubuntu: sudo apt install git)'],
];
// Where repos usually live, under HOME: the default roots are the ones that exist.
const DEV_DIRS = ['code', 'src', 'projects', 'dev', 'git'];
const SETUP_USAGE = 'usage: maitre setup [--roots <a,b>] [--shortcut <accel>] [--no-shortcut] [--no-service] [--plugin | --no-plugin] [--yes] [--dry-run] [--uninstall]';

export interface SetupOptions {
  roots?: string[];
  shortcut: string;
  noShortcut: boolean;
  noService: boolean;
  yes: boolean;
  dryRun: boolean;
  uninstall: boolean;
  plugin: 'ask' | 'yes' | 'no';
}

export type Action =
  | { kind: 'write'; path: string; mode: number; content: string; hash?: true }
  | { kind: 'copy'; from: string; to: string }
  | { kind: 'run'; argv: string[]; optional?: string }
  | { kind: 'gset'; schema: string; path?: string; key: string; value: string; previous?: string; forget?: true }
  | { kind: 'remove'; path: string }
  | { kind: 'rmdir'; path: string }
  // Merged into config.json when applied: the index run before it writes the same file.
  | { kind: 'backend'; backend: BackendKind; path: string }
  | { kind: 'note'; text: string };

export interface Probe {
  read(path: string): string | undefined;
  sha256(path: string): string | undefined;
  which(name: string): string | undefined;
  gsettings(args: string[]): string | undefined;
  claudePlugins(): string | undefined;
  // Owner and mode, following links as the hook does; undefined when there is no file.
  stat?(path: string): { uid: number; mode: number } | undefined;
  // Target of a symlink; undefined for anything else.
  link?(path: string): string | undefined;
  platform?: NodeJS.Platform;
}

interface FileEntry {
  path: string;
  sha256?: string;
}

interface SettingEntry {
  schema: string;
  path?: string;
  key: string;
  previous?: string;
}

export interface Manifest {
  files: FileEntry[];
  settings: SettingEntry[];
}

interface Paths {
  mh: string;
  wrapper: string;
  local: string;
  unit: string;
  desktop: string;
  data: string;
  manifest: string;
  pointer: string;
}

// What starts the lounge at login: a systemd user unit, a LaunchAgent, or a script in the Startup folder (no elevation).
export function serviceFile(env: NodeJS.ProcessEnv, platform: NodeJS.Platform = process.platform): string {
  if (platform === 'darwin') return join(userHome(env), 'Library', 'LaunchAgents', `${LAUNCH_LABEL}.plist`);
  if (platform !== 'win32') return unitFile(env);
  const appData = env.APPDATA || join(userHome(env), 'AppData', 'Roaming');
  return join(appData, 'Microsoft', 'Windows', 'Start Menu', 'Programs', 'Startup', 'maitre-lounge.cmd');
}

function setupPaths(env: NodeJS.ProcessEnv, platform: NodeJS.Platform = process.platform): Paths {
  const ext = platform === 'win32' ? '.cmd' : '';
  const home = env.HOME || homedir();
  const mh = maitreHome(env);
  const data = env.XDG_DATA_HOME || join(home, '.local', 'share');
  const paths = {
    mh,
    wrapper: join(mh, 'bin', `maitre${ext}`),
    local: join(home, '.local', 'bin', `maitre${ext}`),
    unit: serviceFile(env, platform),
    desktop: join(data, 'applications', 'maitre.desktop'),
    data,
    manifest: join(mh, 'installed.json'),
    pointer: runtimeFile(env),
  };
  for (const p of [...Object.values(paths), process.execPath, REPO_ROOT]) {
    if (/[\n\r]/.test(p)) throw new Error(`cannot set up with a line break in a path: ${JSON.stringify(p)}`);
  }
  return paths;
}

const splitRoots = (s: string): string[] => s.split(',').map((r) => r.trim()).filter((r) => r !== '');

export function parseSetupArgs(argv: string[]): SetupOptions | { error: string } {
  const out: SetupOptions = { shortcut: '<Super>m', noShortcut: false, noService: false, yes: false, dryRun: false, uninstall: false, plugin: 'ask' };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--roots') {
      const roots = splitRoots(argv[++i] ?? '');
      if (roots.length === 0) return { error: SETUP_USAGE };
      out.roots = roots;
    } else if (a === '--shortcut') {
      const accel = argv[++i];
      if (accel === undefined || !ACCEL.test(accel)) return { error: 'the shortcut must be a GNOME accelerator such as <Super>m' };
      out.shortcut = accel;
    } else if (a === '--no-shortcut') out.noShortcut = true;
    else if (a === '--no-service') out.noService = true;
    else if (a === '--yes') out.yes = true;
    else if (a === '--dry-run') out.dryRun = true;
    else if (a === '--uninstall') out.uninstall = true;
    else if (a === '--plugin') out.plugin = 'yes';
    else if (a === '--no-plugin') out.plugin = 'no';
    else return { error: SETUP_USAGE };
  }
  return out;
}

// A batch file can only carry the marker as a comment, and its lines end in CRLF.
const hasMarker = (text: string): boolean => text.split(/\r?\n/).some((l) => l === MARKER || l === `@rem ${MARKER}`);
const shQuote = (s: string): string => `'${s.replace(/'/g, `'\\''`)}'`;
const PLAIN = /^[A-Za-z0-9_/.,:@+=-]+$/;
const shellWord = (s: string): string => (PLAIN.test(s) ? s : shQuote(s));

// systemd expands % specifiers everywhere and $ in ExecStart; quotes are only needed around blanks.
function unitWord(s: string): string {
  return PLAIN.test(s) ? s : `"${s.replace(/[\\"]/g, (c) => `\\${c}`).replace(/%/g, '%%').replace(/\$/g, () => '$$')}"`;
}

function unitEnv(name: string, value: string): string {
  const v = `${name}=${value.replace(/%/g, '%%')}`;
  return /[\s"'\\]/.test(v) ? `Environment="${v.replace(/[\\"]/g, (c) => `\\${c}`)}"` : `Environment=${v}`;
}

// Desktop Exec values are unescaped as strings first (\\ → \), then split with shell-like double quotes.
function desktopExec(words: string[]): string {
  const quoted = words.map((w) => (PLAIN.test(w) ? w : `"${w.replace(/[\\"`$]/g, (c) => `\\${c}`)}"`));
  return quoted.join(' ').replace(/\\/g, '\\\\').replace(/%/g, '%%');
}

function parseQuoted(t: string, start: number): [string, number] | undefined {
  const q = t[start];
  if (q !== "'" && q !== '"') return undefined;
  let s = '';
  let i = start + 1;
  while (i < t.length && t[i] !== q) {
    if (t[i] === '\\' && i + 1 < t.length) {
      const c = t[i + 1];
      s += c === 'n' ? '\n' : c === 't' ? '\t' : c;
      i += 2;
    } else {
      s += t[i++];
    }
  }
  return i < t.length ? [s, i + 1] : undefined;
}

// Reads the GVariant text gsettings prints for a string ('a') or a string array (['a', 'b'], @as []).
export function parseStrings(text: string): string[] | undefined {
  const t = text.trim().replace(/^@as\s+/, '');
  if (!t.startsWith('[')) {
    const one = parseQuoted(t, 0);
    return one !== undefined && one[1] === t.length ? [one[0]] : undefined;
  }
  const out: string[] = [];
  let i = 1;
  for (;;) {
    while (t[i] === ' ') i++;
    if (t[i] === ']' && out.length === 0) return i === t.length - 1 ? out : undefined;
    const item = parseQuoted(t, i);
    if (item === undefined) return undefined;
    out.push(item[0]);
    i = item[1];
    while (t[i] === ' ') i++;
    if (t[i] === ']') return i === t.length - 1 ? out : undefined;
    if (t[i] !== ',') return undefined;
    i++;
  }
}

const gvString = (s: string): string => `'${s.replace(/\\/g, '\\\\').replace(/'/g, "\\'")}'`;
const gvList = (a: string[]): string => (a.length === 0 ? '@as []' : `[${a.map(gvString).join(', ')}]`);
const sameAccel = (a: string, b: string): boolean => a.toLowerCase() === b.toLowerCase();

export function parseManifest(text: string | undefined): Manifest {
  if (text === undefined) return { files: [], settings: [] };
  let raw: Partial<Manifest>;
  try {
    raw = JSON.parse(text) as Partial<Manifest>;
  } catch (err) {
    throw new Error(`cannot read installed.json: ${(err as Error).message}`);
  }
  return {
    files: Array.isArray(raw.files) ? raw.files.filter((f) => typeof f?.path === 'string') : [],
    settings: Array.isArray(raw.settings) ? raw.settings.filter((s) => typeof s?.schema === 'string' && typeof s?.key === 'string') : [],
  };
}

export function onPath(dir: string, path: string | undefined): boolean {
  return (path ?? '').split(delimiter).some((d) => d !== '' && resolve(d) === dir);
}

interface Holders {
  others: string[];
  tray?: string;
}

function accelHolders(accel: string, customList: string[], probe: Probe): Holders {
  const out: Holders = { others: [] };
  for (const path of customList) {
    if (path === KEYBINDING_PATH) continue;
    const binding = parseStrings(probe.gsettings(['get', `${CUSTOM}:${path}`, 'binding']) ?? '')?.[0];
    if (binding === undefined || !sameAccel(binding, accel)) continue;
    const name = parseStrings(probe.gsettings(['get', `${CUSTOM}:${path}`, 'name']) ?? '')?.[0];
    out.others.push(`the custom shortcut "${name || path}"`);
  }
  for (const schema of BINDING_SCHEMAS) {
    for (const line of (probe.gsettings(['list-recursively', schema]) ?? '').split('\n')) {
      const m = /^(\S+) (\S+) (.*)$/.exec(line);
      if (m === null || !(parseStrings(m[3]) ?? []).some((v) => sameAccel(v, accel))) continue;
      if (m[1] === TRAY_SCHEMA && m[2] === TRAY_KEY && sameAccel(accel, RELEASABLE)) out.tray = m[3];
      else out.others.push(`${m[1]} ${m[2]}`);
    }
  }
  return out;
}

const isTray = (s: SettingEntry): boolean => s.schema === TRAY_SCHEMA && s.key === TRAY_KEY && s.previous !== undefined;

// Added to the list as it is now: writing the old value would undo what the user changed since setup.
function withReleased(current: string[], previous: string): string[] {
  if (current.some((v) => sameAccel(v, RELEASABLE))) return current;
  return [...current, parseStrings(previous)?.find((v) => sameAccel(v, RELEASABLE)) ?? '<Super>m'];
}

// A run that moves the shortcut off <Super>m gives it back to the tray and forgets the entry.
function planTrayReturn(opts: SetupOptions, probe: Probe, manifest: Manifest): Action[] {
  const previous = manifest.settings.find(isTray)?.previous;
  if (previous === undefined || sameAccel(opts.shortcut, RELEASABLE) || !parseStrings(previous)?.some((v) => sameAccel(v, RELEASABLE))) return [];
  const current = parseStrings(probe.gsettings(['get', TRAY_SCHEMA, TRAY_KEY]) ?? '');
  if (current === undefined) return [{ kind: 'note', text: `cannot read ${TRAY_KEY}, so <Super>m is not back in it yet; --uninstall gives it back` }];
  return [{ kind: 'gset', schema: TRAY_SCHEMA, key: TRAY_KEY, value: gvList(withReleased(current, previous)), forget: true }];
}

function planShortcut(opts: SetupOptions, env: NodeJS.ProcessEnv, probe: Probe, p: Paths, manifest: Manifest): Action[] {
  const platform = probe.platform ?? process.platform;
  const command = `${commandWord(p.wrapper, platform)} prompt`;
  if (platform === 'darwin' || platform === 'win32' || !(env.XDG_CURRENT_DESKTOP ?? '').includes('GNOME') || probe.which('gsettings') === undefined) {
    return [{ kind: 'note', text: `to open the prompt with a shortcut, bind this command in your desktop's keyboard settings: ${command}` }];
  }
  const listText = probe.gsettings(['get', MEDIA_KEYS, 'custom-keybindings']);
  const list = parseStrings(listText ?? '');
  if (listText === undefined || list === undefined) return [{ kind: 'note', text: 'skipping the shortcut: cannot read the GNOME custom shortcuts' }];
  const holders = accelHolders(opts.shortcut, list, probe);
  if (holders.others.length > 0) {
    return [{ kind: 'note', text: `skipping the shortcut: ${opts.shortcut} is held by ${holders.others.join(', ')}; pick another with --shortcut <accel>` }];
  }
  const actions: Action[] = [];
  if (holders.tray !== undefined) {
    const freed = (parseStrings(holders.tray) ?? []).filter((v) => !sameAccel(v, RELEASABLE));
    actions.push({ kind: 'gset', schema: TRAY_SCHEMA, key: TRAY_KEY, value: gvList(freed), previous: holders.tray });
    actions.push({ kind: 'note', text: `freed ${opts.shortcut} from GNOME's message tray (${TRAY_KEY}); --uninstall gives it back` });
  }
  if (!list.includes(KEYBINDING_PATH)) {
    actions.push({ kind: 'gset', schema: MEDIA_KEYS, key: 'custom-keybindings', value: gvList([...list, KEYBINDING_PATH]), previous: listText });
  }
  for (const [key, value] of [
    ['name', 'maître'],
    ['command', command],
    ['binding', opts.shortcut],
  ]) {
    actions.push({ kind: 'gset', schema: CUSTOM, path: KEYBINDING_PATH, key, value: gvString(value) });
  }
  // After the binding has moved, so the tray and maître never both hold <Super>m.
  actions.push(...planTrayReturn(opts, probe, manifest));
  return actions;
}

function unitContent(env: NodeJS.ProcessEnv, p: Paths): string {
  const lines = [
    MARKER,
    '[Unit]',
    'Description=maître lounge',
    // Started with the session's display, so a herdr server the lounge starts gives rooms DISPLAY too.
    'After=graphical-session.target',
    '',
    '[Service]',
    `ExecStart=${unitWord(p.wrapper)} serve`,
    'Restart=on-failure',
    'RestartSec=2',
    // Rooms and the herdr server the lounge starts must outlive a restart or stop of the service.
    'KillMode=process',
    // The kernel's OOM killer taking one child (a verifier's build) must not stop the lounge.
    'OOMPolicy=continue',
  ];
  if (env.PATH) lines.push(unitEnv('PATH', env.PATH));
  if (env.MAITRE_HOME) lines.push(unitEnv('MAITRE_HOME', p.mh));
  lines.push('', '[Install]', 'WantedBy=graphical-session.target', '');
  return lines.join('\n');
}

const commandWord = (s: string, platform: NodeJS.Platform): string => (platform === 'win32' ? (PLAIN.test(s) ? s : `"${s}"`) : shellWord(s));

const xmlText = (s: string): string => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

function plistContent(env: NodeJS.ProcessEnv, p: Paths): string {
  const str = (s: string): string => `<string>${xmlText(s)}</string>`;
  const vars = [...(env.PATH ? [['PATH', env.PATH]] : []), ...(env.MAITRE_HOME ? [['MAITRE_HOME', p.mh]] : [])];
  const log = str(join(p.mh, 'serve.log'));
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<!--',
    MARKER,
    '-->',
    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
    '<plist version="1.0">',
    '<dict>',
    `  <key>Label</key>${str(LAUNCH_LABEL)}`,
    `  <key>ProgramArguments</key><array>${str(p.wrapper)}${str('serve')}</array>`,
    '  <key>RunAtLoad</key><true/>',
    // Only after a failure: a second serve exits 0 and must not be started again.
    '  <key>KeepAlive</key><dict><key>SuccessfulExit</key><false/></dict>',
    // Rooms and the herdr server the lounge starts must outlive a restart or stop of the service.
    '  <key>AbandonProcessGroup</key><true/>',
    `  <key>StandardOutPath</key>${log}`,
    `  <key>StandardErrorPath</key>${log}`,
    ...(vars.length > 0 ? [`  <key>EnvironmentVariables</key><dict>${vars.map(([k, v]) => `<key>${k}</key>${str(v)}`).join('')}</dict>`] : []),
    '</dict>',
    '</plist>',
    '',
  ].join('\n');
}

const batchText = (s: string): string => s.replace(/%/g, '%%');

function batchFile(lines: string[]): string {
  // cmd reads a batch file in the OEM code page; a path with accents needs UTF-8.
  const utf8 = lines.some((l) => /[^\x00-\x7f]/.test(l)) ? ['chcp 65001 >nul'] : [];
  return ['@echo off', `@rem ${MARKER}`, ...utf8, ...lines, ''].join('\r\n');
}

function batchWrapper(env: NodeJS.ProcessEnv, p: Paths): string {
  const missing = 'echo maitre: Node.js or the maitre folder is missing; run setup.cmd again from the maitre folder 1>&2 & exit /b 1';
  const node = `"${batchText(process.execPath)}"`, bin = `"${batchText(MAITRE_BIN)}"`;
  return batchFile([
    'setlocal',
    ...(env.MAITRE_HOME ? [`if not defined MAITRE_HOME set "MAITRE_HOME=${batchText(p.mh)}"`] : []),
    `if not exist ${node} ${missing}`,
    `if not exist ${bin} ${missing}`,
    `${node} ${bin} %*`,
  ]);
}

// PowerShell starts node with no window left open; the relative script path keeps double quotes out of the command.
function startupContent(env: NodeJS.ProcessEnv, p: Paths): string {
  const ps = (s: string): string => `'${batchText(s).replace(/'/g, "''")}'`;
  const home = env.MAITRE_HOME ? `$env:MAITRE_HOME=${ps(p.mh)}; ` : '';
  const start = `Start-Process -WindowStyle Hidden -FilePath ${ps(process.execPath)} -ArgumentList 'bin/maitre','serve' -WorkingDirectory ${ps(REPO_ROOT)}`;
  const logs = `-RedirectStandardOutput ${ps(join(p.mh, 'serve.log'))} -RedirectStandardError ${ps(join(p.mh, 'serve.err.log'))}`;
  return batchFile([`powershell -NoProfile -WindowStyle Hidden -Command "${home}${start} ${logs}"`]);
}

function planService(env: NodeJS.ProcessEnv, probe: Probe, p: Paths, platform: NodeJS.Platform): Action[] {
  const existed = probe.read(p.unit) !== undefined;
  if (platform === 'win32') {
    return [
      { kind: 'write', path: p.unit, mode: 0o644, content: startupContent(env, p) },
      { kind: 'note', text: 'the lounge service starts at your next sign-in; maitre open starts the lounge now' },
    ];
  }
  if (platform === 'darwin') {
    const write: Action = { kind: 'write', path: p.unit, mode: 0o644, content: plistContent(env, p) };
    if (probe.which('launchctl') === undefined) return [write, { kind: 'note', text: 'launchctl not found: the service is written but not started; maitre open starts the lounge when needed' }];
    const domain = `gui/${process.getuid?.()}`;
    const later = `load it later with: launchctl bootstrap ${domain} ${shellWord(p.unit)}`;
    const actions: Action[] = [write];
    // bootstrap refuses a loaded job, and a loaded one keeps the old plist.
    if (existed) actions.push({ kind: 'run', argv: ['launchctl', 'bootout', `${domain}/${LAUNCH_LABEL}`], optional: 'it was probably not loaded' });
    actions.push({ kind: 'run', argv: ['launchctl', 'enable', `${domain}/${LAUNCH_LABEL}`], optional: later });
    actions.push({ kind: 'run', argv: ['launchctl', 'bootstrap', domain, p.unit], optional: later });
    return actions;
  }
  const write: Action = { kind: 'write', path: p.unit, mode: 0o644, content: unitContent(env, p) };
  if (probe.which('systemctl') === undefined) return [write, { kind: 'note', text: 'systemctl not found: the service is written but not started; maitre open starts the lounge when needed' }];
  const actions: Action[] = [write, { kind: 'run', argv: ['systemctl', '--user', 'daemon-reload'] }, { kind: 'run', argv: ['systemctl', '--user', 'reenable', 'maitre'] }, { kind: 'run', argv: ['systemctl', '--user', 'start', 'maitre'] }];
  // reenable also drops links an older [Install] section left; start leaves a running unit alone; KillMode=process keeps the rooms through the restart.
  if (existed) actions.push({ kind: 'run', argv: ['systemctl', '--user', 'try-restart', 'maitre'] });
  return actions;
}

function desktopContent(p: Paths): string {
  return [
    MARKER,
    '[Desktop Entry]',
    'Type=Application',
    'Name=maître',
    'Comment=Watch your Claude Code rooms and send the maître a request',
    `Exec=${desktopExec([p.wrapper, 'open'])}`,
    'Icon=maitre',
    'Terminal=false',
    'Categories=Development;',
    'StartupWMClass=maitre',
    'Actions=terminal;',
    '',
    '[Desktop Action terminal]',
    'Name=Open in terminal',
    `Exec=${desktopExec(['x-terminal-emulator', '-e', p.wrapper])}`,
    '',
  ].join('\n');
}

// What a terminal window is opened with on each platform (backends/terminal.ts).
export function terminalNames(platform: NodeJS.Platform): string[] {
  if (platform === 'darwin') return ['osascript'];
  return platform === 'win32' ? ['wt', 'conhost'] : ['x-terminal-emulator', 'gnome-terminal'];
}

export interface RoomBackends {
  // In the order that picks the default.
  runnable: BackendKind[];
  // rooms.backend in config.json, when it names a backend.
  configured?: BackendKind;
}

export function roomBackends(env: NodeJS.ProcessEnv, probe: Probe): RoomBackends {
  const platform = probe.platform ?? process.platform;
  const can: [BackendKind, boolean][] = [
    ['herdr', probe.which('herdr') !== undefined],
    ['tmux', platform !== 'win32' && probe.which('tmux') !== undefined],
    ['terminal', terminalNames(platform).some((n) => probe.which(n) !== undefined)],
  ];
  let value: unknown;
  try {
    value = (JSON.parse(probe.read(configPath(env)) ?? 'null') as { rooms?: { backend?: unknown } } | null)?.rooms?.backend;
  } catch {
    // loadConfig reports an unreadable config.json, by name, before anything is written.
  }
  const configured = can.find(([k]) => k === value)?.[0];
  return { runnable: can.filter(([, ok]) => ok).map(([k]) => k), ...(configured !== undefined ? { configured } : {}) };
}

// The backend still to be chosen: none when the configured one can run.
const backendToSave = ({ runnable, configured }: RoomBackends): BackendKind | undefined => (configured !== undefined && runnable.includes(configured) ? undefined : runnable[0]);

function planBackend(opts: SetupOptions, env: NodeJS.ProcessEnv, probe: Probe, answer: boolean | undefined): Action[] {
  const rooms = roomBackends(env, probe);
  const backend = backendToSave(rooms);
  if (backend !== undefined && (opts.yes || answer === true)) return [{ kind: 'backend', backend, path: configPath(env) }];
  if (rooms.configured !== undefined) return [{ kind: 'note', text: `rooms.backend stays "${rooms.configured}"${backend === undefined ? '' : ', which cannot run here'}; change it in ${configPath(env)}` }];
  return backend === undefined ? [] : [{ kind: 'note', text: `rooms.backend is not saved; to keep "${backend}", set it in ${configPath(env)} or run maitre setup --yes` }];
}

export function planSetup(opts: SetupOptions, env: NodeJS.ProcessEnv, probe: Probe, answer?: boolean, backendAnswer?: boolean): Action[] {
  const platform = probe.platform ?? process.platform;
  const p = setupPaths(env, platform);
  const manifest = parseManifest(probe.read(p.manifest));
  const ours = (path: string): boolean => {
    const text = probe.read(path);
    return text === undefined || hasMarker(text);
  };
  const left = (path: string, why: string): Action => ({ kind: 'note', text: `left ${path}: it was not written by maitre setup; ${why}` });
  if (!ours(p.wrapper)) throw new Error(`${p.wrapper} was not written by maitre setup; move it away and run setup again`);

  const actions: Action[] = [];
  if (opts.roots !== undefined && opts.roots.length > 0) {
    actions.push({ kind: 'run', argv: [process.execPath, MAITRE_BIN, 'index', ...opts.roots.flatMap((r) => ['--root', r])] });
  }
  actions.push(...planBackend(opts, env, probe, backendAnswer));
  // A home chosen at setup reaches the app entry and the shortcut too, which run without the caller's env.
  const home = env.MAITRE_HOME ? [`[ -n "\${MAITRE_HOME:-}" ] || MAITRE_HOME=${shQuote(p.mh)}; export MAITRE_HOME`] : [];
  const node = shQuote(process.execPath), bin = shQuote(MAITRE_BIN);
  // Under systemd, Restart=on-failure would repeat a desktop notification every RestartSec.
  const wrapper = platform === 'win32' ? batchWrapper(env, p) : [
    '#!/bin/sh',
    MARKER,
    ...home,
    `if [ ! -x ${node} ] || [ ! -f ${bin} ]; then`,
    `  echo ${shQuote(`maitre: ${MISSING}`)} >&2`,
    `  [ "$1" = serve ] || notify-send ${shQuote('maître')} ${shQuote(MISSING)} 2>/dev/null`,
    '  exit 1',
    'fi',
    `exec ${node} ${bin} "$@"`,
    '',
  ].join('\n');
  actions.push({ kind: 'write', path: p.wrapper, mode: 0o755, content: wrapper });
  // A link to the wrapper already does the job; writing would replace it with a copy.
  const target = probe.link?.(p.local);
  const linked = target !== undefined && resolve(dirname(p.local), target) === p.wrapper;
  if (!linked && !ours(p.local)) actions.push(left(p.local, `the app and the service use ${p.wrapper}`));
  else {
    if (!linked) actions.push({ kind: 'write', path: p.local, mode: 0o755, content: wrapper });
    if (!onPath(dirname(p.local), env.PATH)) actions.push({ kind: 'note', text: `${dirname(p.local)} is not on your PATH; add it to run maitre from a terminal` });
  }

  if (!opts.noService) actions.push(...(ours(p.unit) ? planService(env, probe, p, platform) : [left(p.unit, 'the service is not installed')]));

  // The app entry and its icons are XDG files, which macOS and Windows do not read.
  if (platform === 'darwin' || platform === 'win32') actions.push({ kind: 'note', text: `no app icon on this system; open the lounge with: ${commandWord(p.wrapper, platform)} open` });
  else {
    for (const size of ICON_SIZES) {
      const from = join(REPO_ROOT, 'docs', 'assets', `icon-${size}.png`);
      const to = join(p.data, 'icons', 'hicolor', `${size}x${size}`, 'apps', 'maitre.png');
      const current = probe.sha256(to);
      const mine = current === undefined || current === probe.sha256(from) || manifest.files.some((f) => f.path === to && f.sha256 === current);
      actions.push(mine ? { kind: 'copy', from, to } : left(to, 'the app uses the icon found there'));
    }
    actions.push(ours(p.desktop) ? { kind: 'write', path: p.desktop, mode: 0o644, content: desktopContent(p) } : left(p.desktop, 'the app entry is not installed'));
  }

  if (!opts.noShortcut) actions.push(...planShortcut(opts, env, probe, p, manifest));

  actions.push(...planPointer(probe, p, manifest, left));
  actions.push(...planPlugin(opts, probe, answer));
  return actions;
}

// The runtime pointer, or a note when it cannot be written: the rest of setup does not depend on it.
function planPointer(probe: Probe, p: Paths, manifest: Manifest, left: (path: string, why: string) => Action): Action[] {
  let pointer: string;
  try {
    pointer = runtimeContent(process.execPath, p.mh);
  } catch {
    return [{ kind: 'note', text: `left ${p.pointer}: it cannot hold ${JSON.stringify(p.mh)} or ${JSON.stringify(process.execPath)} (a quote, backslash or control character), so the plugin cannot find the lounge; use plain paths and run setup again` }];
  }
  const current = probe.sha256(p.pointer);
  const mine = current === undefined || current === sha256Of(pointer) || manifest.files.some((f) => f.path === p.pointer && f.sha256 === current);
  const st = probe.stat?.(p.pointer);
  const uid = process.getuid?.();
  // A pointer of setup's own that group or others may write is rewritten at 0600; any other unsafe one is left.
  if (st !== undefined && uid !== undefined && (st.uid !== uid || (!mine && (st.mode & 0o022) !== 0))) {
    return [{ kind: 'note', text: `left ${p.pointer}: another user owns it or may write it, so the plugin's hook refuses it; remove it and run setup again` }];
  }
  return [mine ? { kind: 'write', path: p.pointer, mode: 0o600, content: pointer, hash: true } : left(p.pointer, 'remove it and run setup again to refresh it')];
}

const sha256Of = (s: string): string => createHash('sha256').update(s).digest('hex');

export function pluginInstalled(probe: Probe): boolean {
  return probe.which('claude') !== undefined && PLUGIN_LISTED.test(probe.claudePlugins() ?? '');
}

// The plugin is installed only on a yes (--plugin or the answer); an installed one is kept current. --no-plugin runs no claude command.
function planPlugin(opts: SetupOptions, probe: Probe, answer: boolean | undefined): Action[] {
  if (opts.plugin === 'no') return [];
  if (probe.which('claude') === undefined) {
    return [{ kind: 'note', text: `claude was not found on PATH, so the Claude Code plugin is not installed; ${PLUGIN_LATER}` }];
  }
  if (pluginInstalled(probe)) {
    return [{ kind: 'run', argv: ['claude', 'plugin', 'update', PLUGIN_ID], optional: `update it later with: claude plugin update ${PLUGIN_ID}` }];
  }
  if (opts.plugin === 'yes' || (opts.plugin === 'ask' && answer === true)) {
    return [
      { kind: 'run', argv: ['claude', 'plugin', 'marketplace', 'add', MARKETPLACE], optional: PLUGIN_LATER },
      { kind: 'run', argv: ['claude', 'plugin', 'install', PLUGIN_ID, '--scope', 'user'], optional: PLUGIN_LATER },
    ];
  }
  if (opts.plugin === 'ask' && answer === undefined) {
    return [{ kind: 'note', text: "maître's Claude Code plugin is not installed; run maitre setup --plugin to show every Claude Code session in the lounge" }];
  }
  return [];
}

export function planUninstall(manifest: Manifest, env: NodeJS.ProcessEnv, probe: Probe, plugin: SetupOptions['plugin'] = 'ask'): Action[] {
  const platform = probe.platform ?? process.platform;
  const p = setupPaths(env, platform);
  const actions: Action[] = [];
  const manager = platform === 'darwin' ? 'launchctl' : 'systemctl';
  const managed = platform !== 'win32' && probe.which(manager) !== undefined;
  // By name: XDG_CONFIG_HOME or HOME may differ from what they were at install.
  const isUnit = (path: string): boolean => basename(path) === basename(p.unit);
  const files = [...manifest.files].sort((a, b) => Number(isUnit(b.path)) - Number(isUnit(a.path)));
  for (const f of files) {
    let state: 'gone' | 'ours' | 'changed';
    if (f.sha256 !== undefined) {
      const h = probe.sha256(f.path);
      state = h === undefined ? 'gone' : h === f.sha256 ? 'ours' : 'changed';
    } else {
      const text = probe.read(f.path);
      state = text === undefined ? 'gone' : hasMarker(text) ? 'ours' : 'changed';
    }
    if (state === 'gone') continue;
    if (state === 'changed') {
      actions.push({ kind: 'note', text: `left ${f.path}: it changed since setup` });
      continue;
    }
    const unit = isUnit(f.path);
    if (unit && platform === 'win32') actions.push({ kind: 'note', text: 'a lounge already running keeps running until you sign out; end its node.exe in Task Manager to stop it now' });
    else if (unit && !managed) actions.push({ kind: 'note', text: `${manager} not found: stop the lounge service by hand` });
    else if (unit && platform === 'darwin') actions.push({ kind: 'run', argv: ['launchctl', 'bootout', `gui/${process.getuid?.()}/${LAUNCH_LABEL}`], optional: 'it was probably not loaded' });
    else if (unit) actions.push({ kind: 'run', argv: ['systemctl', '--user', 'disable', '--now', 'maitre'] });
    actions.push({ kind: 'remove', path: f.path });
    if (unit && managed && platform !== 'darwin') actions.push({ kind: 'run', argv: ['systemctl', '--user', 'daemon-reload'] });
  }
  // Only the directories that are maître's alone or per icon size; rmdir leaves any that still holds something.
  const icons = manifest.files.filter((f) => basename(f.path) === 'maitre.png');
  for (const path of [...icons.flatMap((f) => [dirname(f.path), dirname(dirname(f.path))]), dirname(p.wrapper)]) actions.push({ kind: 'rmdir', path });

  const isKeybinding = (s: SettingEntry) => (s.schema === MEDIA_KEYS && s.key === 'custom-keybindings') || (s.schema === CUSTOM && s.path === KEYBINDING_PATH);
  const keybinding = manifest.settings.some(isKeybinding);
  const tray = manifest.settings.find(isTray);
  // Settings that could not be undone stay in installed.json, so a later --uninstall can finish the job.
  const pending: string[] = [];
  let keepKeybinding = false;
  let keepTray = false;
  const gsettings = probe.which('gsettings') !== undefined;
  if (keybinding) {
    const list = gsettings ? parseStrings(probe.gsettings(['get', MEDIA_KEYS, 'custom-keybindings']) ?? '') : undefined;
    if (list === undefined) {
      keepKeybinding = true;
      pending.push(`the maître shortcut (${gsettings ? 'cannot read custom-keybindings' : 'gsettings not found'})`);
    } else {
      if (list.includes(KEYBINDING_PATH)) {
        actions.push({ kind: 'gset', schema: MEDIA_KEYS, key: 'custom-keybindings', value: gvList(list.filter((x) => x !== KEYBINDING_PATH)) });
      }
      for (const key of ['name', 'command', 'binding']) actions.push({ kind: 'run', argv: ['gsettings', 'reset', `${CUSTOM}:${KEYBINDING_PATH}`, key] });
    }
  }
  if (tray?.previous !== undefined) {
    const current = gsettings ? parseStrings(probe.gsettings(['get', TRAY_SCHEMA, TRAY_KEY]) ?? '') : undefined;
    if (current === undefined) {
      keepTray = true;
      pending.push(`${TRAY_KEY} (${gsettings ? 'cannot read it' : 'gsettings not found'}; it was ${tray.previous})`);
    } else if (!current.some((v) => sameAccel(v, RELEASABLE))) {
      actions.push({ kind: 'gset', schema: TRAY_SCHEMA, key: TRAY_KEY, value: gvList(withReleased(current, tray.previous)) });
    } else actions.push({ kind: 'note', text: `left ${TRAY_KEY} as it is: <Super>m is already back in it` });
  }
  if (plugin !== 'no' && pluginInstalled(probe)) actions.push({ kind: 'note', text: `kept maître's Claude Code plugin; remove it with: claude plugin uninstall ${PLUGIN_ID}` });
  actions.push({ kind: 'note', text: `kept ${p.mh} (config, project index, rooms and requests); delete it by hand if you want it gone` });
  if (pending.length === 0) actions.push({ kind: 'remove', path: p.manifest });
  else {
    const left: Manifest = {
      files: [],
      settings: manifest.settings.filter((s) => (keepKeybinding && isKeybinding(s)) || (keepTray && isTray(s))),
    };
    actions.push({ kind: 'write', path: p.manifest, mode: 0o600, content: JSON.stringify(left, null, 2) + '\n' });
    actions.push({ kind: 'note', text: `kept ${p.manifest}: could not undo ${pending.join('; ')}; run maitre setup --uninstall again once that works` });
  }
  return actions;
}

export function describe(a: Action): string {
  if (a.kind === 'write') return `write ${a.path} (0${a.mode.toString(8)})`;
  if (a.kind === 'copy') return `copy ${a.from} -> ${a.to}`;
  if (a.kind === 'run') return `run ${a.argv.join(' ')}`;
  if (a.kind === 'gset') return `gset ${a.schema}${a.path !== undefined ? `:${a.path}` : ''} ${a.key} ${a.value}`;
  if (a.kind === 'remove') return `remove ${a.path}`;
  if (a.kind === 'rmdir') return `remove ${a.path} if empty`;
  if (a.kind === 'backend') return `set rooms.backend to "${a.backend}" in ${a.path}`;
  return a.text;
}

const errCode = (err: unknown): string | undefined => (err as NodeJS.ErrnoException).code;

export function systemProbe(env: NodeJS.ProcessEnv): Probe {
  // claude plugin list is slow and the same for the question and the plan, so it runs once.
  let listed: { out: string | undefined } | undefined;
  const bytes = (path: string): Buffer | undefined => {
    try {
      return readFileSync(path);
    } catch (err) {
      if (errCode(err) === 'ENOENT' || errCode(err) === 'ENOTDIR') return undefined;
      throw err;
    }
  };
  return {
    read: (path) => bytes(path)?.toString('utf8'),
    sha256: (path) => {
      const b = bytes(path);
      return b === undefined ? undefined : createHash('sha256').update(b).digest('hex');
    },
    which: (name) => findBinary(name, env),
    stat: (path) => {
      try {
        const st = statSync(path);
        return { uid: st.uid, mode: st.mode };
      } catch (err) {
        if (errCode(err) === 'ENOENT' || errCode(err) === 'ENOTDIR') return undefined;
        throw err;
      }
    },
    link: (path) => {
      try {
        return readlinkSync(path);
      } catch (err) {
        if (['EINVAL', 'ENOENT', 'ENOTDIR'].includes(errCode(err) ?? '')) return undefined;
        throw err;
      }
    },
    claudePlugins: () => {
      if (listed === undefined) {
        const bin = findBinary('claude', env);
        const r = bin === undefined ? undefined : spawnSync(bin, ['plugin', 'list'], { env, encoding: 'utf8', timeout: TOOL_MS, stdio: ['ignore', 'pipe', 'ignore'] });
        listed = { out: r?.status === 0 ? r.stdout : undefined };
      }
      return listed.out;
    },
    gsettings: (args) => {
      const bin = findBinary('gsettings', env);
      if (bin === undefined) return undefined;
      const r = spawnSync(bin, args, { env, encoding: 'utf8', timeout: TOOL_MS, stdio: ['ignore', 'pipe', 'ignore'] });
      return r.status === 0 ? r.stdout.trim() : undefined;
    },
  };
}

// Commands are resolved on env.PATH and spawned by absolute path: a bare name could reach the real desktop tools.
function runArgv(argv: string[], env: NodeJS.ProcessEnv): void {
  const [cmd, ...rest] = argv;
  const bin = isAbsolute(cmd) ? cmd : findBinary(cmd, env);
  if (bin === undefined) throw new Error(`${cmd} not found on PATH`);
  const r = spawnSync(bin, rest, { env, stdio: ['ignore', 'inherit', 'inherit'], timeout: RUN_MS });
  if (r.status !== 0) throw new Error(`${argv.join(' ')} failed${r.error ? `: ${r.error.message}` : ''}`);
}

function writeFile(path: string, content: string | Buffer, mode: number, mh: string): void {
  mkdirSync(dirname(path), { recursive: true, mode: path.startsWith(mh + sep) ? 0o700 : 0o755 });
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, content, { mode });
  chmodSync(tmp, mode);
  renameSync(tmp, path);
}

function apply(actions: Action[], env: NodeJS.ProcessEnv, record: boolean, log: (line: string) => void): void {
  const p = setupPaths(env);
  const manifest = parseManifest(systemProbe(env).read(p.manifest));
  const same = (a: SettingEntry, b: SettingEntry): boolean => a.schema === b.schema && a.path === b.path && a.key === b.key;
  const keep = (file?: FileEntry, setting?: SettingEntry): void => {
    if (!record) return;
    if (file !== undefined) manifest.files = [...manifest.files.filter((f) => f.path !== file.path), file];
    if (setting !== undefined) {
      const old = manifest.settings.find((s) => same(s, setting));
      // The first recorded value is the user's own; a re-run must not replace it with maître's.
      if (old === undefined) manifest.settings.push(setting);
      else if (old.previous === undefined && setting.previous !== undefined) old.previous = setting.previous;
    }
    writeJsonAtomic(p.manifest, manifest);
  };
  for (const a of actions) {
    log(describe(a));
    if (a.kind === 'write') {
      keep(a.hash ? { path: a.path, sha256: sha256Of(a.content) } : { path: a.path });
      writeFile(a.path, a.content, a.mode, p.mh);
    } else if (a.kind === 'copy') {
      const content = readFileSync(a.from);
      keep({ path: a.to, sha256: createHash('sha256').update(content).digest('hex') });
      writeFile(a.to, content, 0o644, p.mh);
    } else if (a.kind === 'gset') {
      const setting: SettingEntry = { schema: a.schema, key: a.key };
      if (a.path !== undefined) setting.path = a.path;
      if (a.previous !== undefined) setting.previous = a.previous;
      if (!a.forget) keep(undefined, setting);
      runArgv(['gsettings', 'set', a.path !== undefined ? `${a.schema}:${a.path}` : a.schema, a.key, a.value], env);
      // Forgotten only once the set worked, so a failure leaves it for --uninstall.
      if (a.forget) {
        manifest.settings = manifest.settings.filter((s) => !same(s, setting));
        writeJsonAtomic(p.manifest, manifest);
      }
    } else if (a.kind === 'run') {
      try {
        runArgv(a.argv, env);
      } catch (err) {
        if (a.optional === undefined) throw err;
        log(`maitre: ${a.argv.join(' ')} failed; ${a.optional}`);
      }
    } else if (a.kind === 'backend') {
      const cfg = loadConfig(env);
      const kept = typeof cfg.rooms === 'object' && !Array.isArray(cfg.rooms) ? cfg.rooms : {};
      const rooms = { ...kept, backend: a.backend };
      // rooms first, where a later load and save puts it: a second setup leaves the file byte for byte.
      saveConfig(Object.assign({ rooms }, cfg, { rooms }), env);
    } else if (a.kind === 'remove') {
      rmSync(a.path, { force: true });
    } else if (a.kind === 'rmdir') {
      try {
        rmdirSync(a.path);
      } catch (err) {
        if (!['ENOTEMPTY', 'ENOENT', 'ENOTDIR'].includes(errCode(err) ?? '')) throw err;
      }
    }
  }
}

export function applySetup(actions: Action[], env: NodeJS.ProcessEnv, log: (line: string) => void = console.log): void {
  apply(actions, env, true, log);
}

export function applyUninstall(actions: Action[], env: NodeJS.ProcessEnv, log: (line: string) => void = console.log): void {
  apply(actions, env, false, log);
}

const isDir = (p: string): boolean => {
  try {
    return statSync(p).isDirectory();
  } catch {
    return false;
  }
};

interface PastSessions {
  count: number;
  // The repos those sessions ran in.
  repos: string[];
}

function repoOf(cwd: string): string | undefined {
  if (!isAbsolute(cwd)) return undefined;
  for (let dir = resolve(cwd); dir !== dirname(dir); dir = dirname(dir)) {
    const dotGit = join(dir, '.git');
    if (isDir(dotGit)) return dir;
    try {
      // A worktree's .git is a file naming <repo>/.git/worktrees/<name>; the index lists the repo, not the worktree.
      const main = /^gitdir: (.+)\/\.git\/worktrees\/[^/]+\s*$/.exec(readFileSync(dotGit, 'utf8'))?.[1];
      return main === undefined ? dir : resolve(dir, main);
    } catch {
      continue;
    }
  }
  return undefined;
}

// The sessions the user ran themself, counted as the history import reads them.
// shortcut: each transcript is read whole, as the import's dry run does again; stop at the first prompt if setup gets slow.
function pastSessions(env: NodeJS.ProcessEnv): PastSessions {
  const ctx = { maitreHome: maitreHome(env), tmp: tmpdir(), projects: [] };
  const seen = new Set<string>();
  const repos = new Set<string>();
  for (const file of findTranscripts(claudeProjectsDir(env), { now: Date.now(), days: HISTORY.days })) {
    let got;
    try {
      got = summarizeSession(transcriptLines(file.path), ctx);
    } catch (err) {
      if (err instanceof TranscriptSkip) continue;
      throw err;
    }
    if (!('session' in got)) continue;
    seen.add(got.session.uuid ?? file.id);
    const repo = got.session.cwd === null ? undefined : repoOf(got.session.cwd);
    if (repo !== undefined) repos.add(repo);
  }
  return { count: seen.size, repos: [...repos].sort() };
}

const plural = (n: number, word: string): string => `${n} ${word}${n === 1 ? '' : 's'}`;

// The folders that hold those repos: a root's children are scanned, not the root. Never HOME or above it.
function rootsOf(repos: string[], home: string): string[] {
  // The path comes from a transcript and is printed in a question, so control characters are refused.
  return [...new Set(repos.map((r) => dirname(r)))].filter((d) => isDir(d) && relative(d, home).startsWith('..') && !/\p{Cc}/u.test(d));
}

async function chooseRoots(opts: SetupOptions, env: NodeJS.ProcessEnv, repos: string[]): Promise<string[]> {
  const home = env.HOME || homedir();
  const configured = loadConfig(env).roots;
  const fallback = configured.length > 0 ? configured : [...new Set([...rootsOf(repos, home), ...DEV_DIRS.map((d) => join(home, d)).filter(isDir)])];
  let roots = opts.roots;
  if (roots === undefined && !opts.yes && process.stdin.isTTY && process.stdout.isTTY) {
    const rl = createInterface({ input: process.stdin, output: process.stdout });
    try {
      const answer = splitRoots(await rl.question(`Where do your repos live? Comma-separated ${fallback.length > 0 ? `[${fallback.join(', ')}]` : '(Enter to skip)'}: `));
      if (answer.length > 0) roots = answer;
    } finally {
      rl.close();
    }
  }
  const chosen = (roots ?? fallback).map((r) => resolve(r === '~' ? home : r.startsWith('~/') ? join(home, r.slice(2)) : r));
  const missing = chosen.filter((r) => !isDir(r));
  // A root the user just gave is a typo worth stopping for; a configured one that is gone is not.
  if (roots !== undefined && missing.length > 0) throw new Error(`root not found: ${missing[0]}`);
  for (const r of missing) console.error(`maitre: skipping a configured root that does not exist: ${r}`);
  return chosen.filter((r) => !missing.includes(r));
}

// Printed ahead of the plan, so the folders and the count are seen before anything is written.
function showIndex(roots: string[], env: NodeJS.ProcessEnv): void {
  if (roots.length === 0) {
    console.log('maitre: no repo folder to index; add one with: maitre index --root <dir>');
    return;
  }
  // `maitre index` adds the chosen roots to the configured ones and scans them all.
  const cfg = loadConfig(env);
  const all = [...new Set([...cfg.roots, ...roots])].filter(isDir);
  console.log(`maitre: would index ${scanProjects(all, cfg, env).length} project(s) under ${all.join(', ')}`);
}

function nextSteps(env: NodeJS.ProcessEnv, probe: Probe): string[] {
  const platform = probe.platform ?? process.platform;
  const p = setupPaths(env, platform);
  // A file at ~/.local/bin/maitre that setup left alone is not maître: point at the wrapper instead.
  const text = probe.read(p.local);
  if (text === undefined || !hasMarker(text)) return [commandWord(p.wrapper, platform)];
  const addPath = platform === 'win32' ? `add ${dirname(p.local)} to your user PATH, then open a new terminal` : 'export PATH="$HOME/.local/bin:$PATH"  # add it to your shell profile too';
  return [...(onPath(dirname(p.local), env.PATH) ? [] : [addPath]), 'maitre'];
}

async function askYes(question: string): Promise<boolean> {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    return /^\s*y(es)?\s*$/i.test(await rl.question(question));
  } finally {
    rl.close();
  }
}

function pluginQuestion(sessions: number): string {
  const ran = sessions > 0 ? `You ran ${plural(sessions, 'Claude Code session')} in the last ${HISTORY.days} days. ` : '';
  return `${ran}With the maître plugin, every new session shows in the lounge and can be answered there.\nWithout it, the lounge only lists the live ones, read-only. Install it? [y/N] `;
}

async function askPlugin(opts: SetupOptions, probe: Probe, past: PastSessions | undefined): Promise<boolean | undefined> {
  // No past sessions were read means setup is not asking anything: --yes, --dry-run or no terminal.
  if (opts.plugin !== 'ask' || past === undefined) return undefined;
  if (probe.which('claude') === undefined || pluginInstalled(probe)) return undefined;
  return askYes(pluginQuestion(past.count));
}

function noBackend(platform: NodeJS.Platform): string[] {
  return [
    HERDR_INSTALL,
    ...(platform === 'win32' ? [] : ['tmux was not found on PATH; install it with your package manager']),
    `no terminal was found (${terminalNames(platform).join(', ')})`,
  ];
}

// Printed ahead of the plan, like the index; asks only when there is a choice to save.
async function askBackend(env: NodeJS.ProcessEnv, probe: Probe, interactive: boolean): Promise<boolean | undefined> {
  const rooms = roomBackends(env, probe);
  if (rooms.runnable.length === 0) return undefined;
  const mark = (k: BackendKind): string => (k === rooms.configured ? ' (configured)' : k === rooms.runnable[0] ? ' (default)' : '');
  console.log(['maitre: room backends this machine can run:', ...rooms.runnable.map((k) => `  ${k}${mark(k)}`)].join('\n'));
  const backend = backendToSave(rooms);
  if (backend === undefined || !interactive) return undefined;
  return askYes(`Open rooms with ${backend}? A yes saves rooms.backend in config.json. [y/N] `);
}

// Runs after the plan is applied: the import names each session's project from the index. A failure leaves setup done.
async function offerImport(env: NodeJS.ProcessEnv): Promise<void> {
  const opts = { days: HISTORY.days, yes: true };
  try {
    if ((await importHistory({ ...opts, dryRun: true }, env)).toClassify === 0) return;
    if (await askYes('Import them? [y/N] ')) await importHistory({ ...opts, dryRun: false }, env);
    else console.log('maitre: not imported; do it later with: maitre history import');
  } catch (err) {
    console.error(`maitre: history not imported: ${(err as Error).message}; try later with: maitre history import`);
  }
}

export async function runSetup(opts: SetupOptions, env: NodeJS.ProcessEnv = process.env): Promise<number> {
  try {
    const probe = systemProbe(env);
    const interactive = !opts.yes && !opts.dryRun && process.stdin.isTTY === true && process.stdout.isTTY === true;
    let past: PastSessions | undefined;
    let actions: Action[];
    if (opts.uninstall) {
      const manifest = setupPaths(env).manifest;
      const text = probe.read(manifest);
      if (text === undefined) {
        console.log(`maitre: nothing to uninstall (${manifest} not found)`);
        return 0;
      }
      actions = planUninstall(parseManifest(text), env, probe, opts.plugin);
    } else {
      const missing = [
        ...(roomBackends(env, probe).runnable.length === 0 ? noBackend(probe.platform ?? process.platform) : []),
        ...NEEDED.filter(([name]) => probe.which(name) === undefined).map(([, line]) => line),
      ];
      for (const line of missing) console.error(`maitre: ${line}`);
      if (missing.length > 0 && !opts.yes && !opts.dryRun) {
        console.error('maitre: nothing was set up; install the above and run setup again, or pass --yes to go on without it');
        return 1;
      }
      if (interactive) past = pastSessions(env);
      if (past !== undefined && past.count > 0) {
        console.log(`maitre: found ${plural(past.count, 'Claude Code session')} from the last ${HISTORY.days} days, in ${plural(past.repos.length, 'project')}`);
      }
      const roots = await chooseRoots(opts, env, past?.repos ?? []);
      showIndex(roots, env);
      const backendYes = await askBackend(env, probe, interactive);
      actions = planSetup({ ...opts, roots }, env, probe, await askPlugin(opts, probe, past), backendYes);
    }
    if (opts.dryRun) {
      console.log('maitre setup --dry-run: nothing is changed; this is what setup would do');
      for (const a of actions) console.log(describe(a));
    } else if (opts.uninstall) {
      applyUninstall(actions, env);
    } else {
      applySetup(actions, env);
      if (past !== undefined && past.count > 0) await offerImport(env);
      console.log(['maitre: set up', '', 'Next:', ...nextSteps(env, probe).map((l) => `  ${l}`)].join('\n'));
    }
    return 0;
  } catch (err) {
    console.error(`maitre: ${(err as Error).message}`);
    return 1;
  }
}
