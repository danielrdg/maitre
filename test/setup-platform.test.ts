import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { findBinary } from '../src/open-app.js';
import { LAUNCH_LABEL, MARKER, describe, parseSetupArgs, planSetup, planUninstall, roomBackends, serviceFile, type Action, type Manifest, type Probe, type SetupOptions } from '../src/setup.js';

const HOME_WITH_QUOTE = resolve("/h/it's 100%");
const ENV = { HOME: '/h', MAITRE_HOME: '/h/.maitre', PATH: '/usr/bin', XDG_CURRENT_DESKTOP: 'GNOME' };
const OPTS = { ...(parseSetupArgs(['--yes', '--no-plugin']) as SetupOptions) };
const DOMAIN = `gui/${process.getuid?.()}`;

// gsettings answers, so a platform that skips the shortcut does so on its own and not for lack of the tool.
const probe = (platform: NodeJS.Platform, files: Record<string, string> = {}, which: Probe['which'] = (n) => `/fake/${n}`): Probe => ({
  platform,
  read: (path) => files[path],
  sha256: () => undefined,
  which,
  gsettings: () => '@as []',
  claudePlugins: () => undefined,
});

const written = (actions: Action[], path: string): string => {
  const a = actions.find((x) => x.kind === 'write' && x.path === path);
  assert.ok(a?.kind === 'write', path);
  return a.content;
};
const runs = (actions: Action[]): string[] => actions.flatMap((a) => (a.kind === 'run' ? [a.argv.join(' ')] : []));
const notes = (actions: Action[]): string => actions.flatMap((a) => (a.kind === 'note' ? [a.text] : [])).join('\n');
const linuxOnly = (actions: Action[]): void => {
  assert.ok(!actions.some((a) => a.kind === 'gset' || a.kind === 'copy'), 'no GNOME setting, no icon');
  assert.ok(!actions.some((a) => a.kind === 'write' && /\.(desktop|service)$/.test(a.path)), 'no XDG entry, no unit');
  assert.ok(!runs(actions).some((r) => /^(systemctl|gsettings) /.test(r)), runs(actions).join('; '));
};

test('darwin: setup writes a LaunchAgent and loads it with launchctl bootstrap', { skip: process.platform === 'win32' && "a macOS plan made on Windows gets Windows' paths" }, () => {
  const path = serviceFile(ENV, 'darwin');
  assert.equal(path, join('/h', 'Library', 'LaunchAgents', `${LAUNCH_LABEL}.plist`));
  const actions = planSetup(OPTS, { ...ENV, PATH: '/a&b:/usr/bin' }, probe('darwin'));
  linuxOnly(actions);
  const plist = written(actions, path);
  assert.ok(plist.split('\n').includes(MARKER));
  for (const part of [
    '<key>ProgramArguments</key><array><string>/h/.maitre/bin/maitre</string><string>serve</string></array>',
    '<key>RunAtLoad</key><true/>',
    '<key>KeepAlive</key><dict><key>SuccessfulExit</key><false/></dict>',
    '<key>AbandonProcessGroup</key><true/>',
    '<key>StandardOutPath</key><string>/h/.maitre/serve.log</string>',
    '<key>StandardErrorPath</key><string>/h/.maitre/serve.log</string>',
    '<key>PATH</key><string>/a&amp;b:/usr/bin</string><key>MAITRE_HOME</key><string>/h/.maitre</string>',
  ]) assert.ok(plist.includes(part), part);
  assert.deepEqual(runs(actions), [`launchctl enable ${DOMAIN}/${LAUNCH_LABEL}`, `launchctl bootstrap ${DOMAIN} ${path}`]);
  assert.ok(actions.every((a) => a.kind !== 'run' || a.optional !== undefined), 'a launchctl failure leaves setup going');
  assert.match(notes(actions), /bind this command.*\/h\/\.maitre\/bin\/maitre prompt/);

  // A second run unloads the old job first.
  const again = planSetup(OPTS, ENV, probe('darwin', { [path]: plist }));
  assert.equal(runs(again)[0], `launchctl bootout ${DOMAIN}/${LAUNCH_LABEL}`);
  assert.deepEqual(runs(planSetup({ ...OPTS, noService: true }, ENV, probe('darwin'))), []);
});

test('darwin: --uninstall boots the agent out and removes the plist', () => {
  const path = serviceFile(ENV, 'darwin');
  const manifest: Manifest = { files: [{ path }], settings: [] };
  const actions = planUninstall(manifest, ENV, probe('darwin', { [path]: `<!--\n${MARKER}\n-->\n` }), 'no');
  assert.deepEqual(runs(actions), [`launchctl bootout ${DOMAIN}/${LAUNCH_LABEL}`]);
  assert.ok(actions.some((a) => a.kind === 'remove' && a.path === path));
});

test('win32: setup writes a command wrapper and a Startup entry that needs no elevation', () => {
  const env = { ...ENV, APPDATA: '/h/Roaming', MAITRE_HOME: HOME_WITH_QUOTE };
  const path = serviceFile(env, 'win32');
  assert.equal(path, join('/h/Roaming', 'Microsoft', 'Windows', 'Start Menu', 'Programs', 'Startup', 'maitre-lounge.cmd'));
  const actions = planSetup(OPTS, env, probe('win32'));
  linuxOnly(actions);
  assert.deepEqual(runs(actions), []);
  const startup = written(actions, path);
  assert.ok(startup.split('\r\n').includes(`@rem ${MARKER}`));
  assert.match(startup, /powershell .*Start-Process -WindowStyle Hidden .*'bin\/maitre','serve'/);
  assert.ok(startup.includes(`$env:MAITRE_HOME='${HOME_WITH_QUOTE.replaceAll("'", "''").replaceAll('%', '%%')}'; `), startup);
  const wrapper = written(actions, join(HOME_WITH_QUOTE, 'bin', 'maitre.cmd'));
  assert.ok(wrapper.startsWith(`@echo off\r\n@rem ${MARKER}\r\n`), wrapper);
  assert.ok(wrapper.endsWith(' %*\r\n') && !wrapper.includes('#!/bin/sh'), wrapper);
  assert.equal(written(actions, join('/h', '.local', 'bin', 'maitre.cmd')), wrapper);
  assert.match(notes(actions), /bind this command.*maitre\.cmd" prompt/);

  // Its own files are recognised through CRLF, so a second run rewrites them.
  const again = planSetup(OPTS, env, probe('win32', { [path]: startup, [join(HOME_WITH_QUOTE, 'bin', 'maitre.cmd')]: wrapper }));
  assert.equal(written(again, path), startup);
  const foreign = planSetup(OPTS, env, probe('win32', { [path]: 'mine\r\n' }));
  assert.ok(!foreign.some((a) => a.kind === 'write' && a.path === path));
});

test('win32: --uninstall removes the Startup entry and says a running lounge stays', () => {
  const path = serviceFile(ENV, 'win32');
  const actions = planUninstall({ files: [{ path }], settings: [] }, ENV, probe('win32', { [path]: `@echo off\r\n@rem ${MARKER}\r\n` }), 'no');
  assert.deepEqual(runs(actions), []);
  assert.ok(actions.some((a) => a.kind === 'remove' && a.path === path));
  assert.match(notes(actions), /keeps running until you sign out/);
});

test('win32: a command is found by one of the PATHEXT extensions', () => {
  const dir = mkdtempSync(join(tmpdir(), 'maitre-pathext-'));
  try {
    writeFileSync(join(dir, 'git.EXE'), '', { mode: 0o755 });
    const env = { PATH: dir, PATHEXT: '.COM;.EXE' };
    assert.equal(findBinary('git', env, 'win32'), join(dir, 'git.EXE'));
    assert.equal(findBinary('git', { PATH: dir }, 'win32'), join(dir, 'git.EXE'));
    assert.equal(findBinary('git', env, 'linux'), undefined);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

const only = (...names: string[]): Probe['which'] => (n) => (names.includes(n) ? `/fake/${n}` : undefined);
const CONFIG = join(resolve('/h/.maitre'), 'config.json');
const chosen = (actions: Action[]): string[] => actions.flatMap((a) => (a.kind === 'backend' ? [a.backend] : []));

test('room backends: what each machine can run, in the order that picks the default', () => {
  const cases: [NodeJS.Platform, string[], string[]][] = [
    ['linux', ['herdr', 'tmux', 'gnome-terminal'], ['herdr', 'tmux', 'terminal']],
    ['linux', ['tmux', 'x-terminal-emulator'], ['tmux', 'terminal']],
    ['linux', ['x-terminal-emulator'], ['terminal']],
    ['linux', ['herdr'], ['herdr']],
    ['linux', ['osascript', 'wt'], []],
    ['darwin', ['tmux', 'osascript'], ['tmux', 'terminal']],
    ['darwin', ['herdr'], ['herdr']],
    ['darwin', ['gnome-terminal'], []],
    ['win32', ['herdr', 'tmux', 'wt'], ['herdr', 'terminal']],
    ['win32', ['tmux', 'conhost'], ['terminal']],
    ['win32', ['tmux'], []],
  ];
  for (const [platform, found, want] of cases) {
    assert.deepEqual(roomBackends(ENV, probe(platform, {}, only(...found))).runnable, want, `${platform} ${found}`);
  }
});

test('room backends: the default is written only on a yes, and --yes is one', () => {
  const p = probe('linux', {}, only('tmux', 'gnome-terminal'));
  const ask = { ...OPTS, yes: false };
  assert.deepEqual(chosen(planSetup(OPTS, ENV, p)), ['tmux']);
  assert.deepEqual(chosen(planSetup(ask, ENV, p, undefined, true)), ['tmux']);
  for (const answer of [false, undefined]) {
    const actions = planSetup(ask, ENV, p, undefined, answer);
    assert.deepEqual(chosen(actions), [], String(answer));
    assert.match(notes(actions), /rooms\.backend/);
  }
  const action = planSetup(OPTS, ENV, p).find((a) => a.kind === 'backend')!;
  assert.equal(describe(action), `set rooms.backend to "tmux" in ${CONFIG}`);
  assert.deepEqual(chosen(planSetup(OPTS, ENV, probe('linux', {}, only()))), []);
});

test('room backends: a configured one that can run is kept; one that cannot is offered the default', () => {
  const config = (backend: string) => ({ [CONFIG]: JSON.stringify({ rooms: { backend } }) });
  const p = probe('linux', config('terminal'), only('herdr', 'gnome-terminal'));
  assert.equal(roomBackends(ENV, p).configured, 'terminal');
  assert.deepEqual(chosen(planSetup(OPTS, ENV, p)), []);
  assert.match(notes(planSetup(OPTS, ENV, p)), /rooms\.backend stays "terminal"/);
  assert.deepEqual(chosen(planSetup(OPTS, ENV, probe('linux', config('herdr'), only('tmux')))), ['tmux']);
  assert.equal(roomBackends(ENV, probe('linux', config('screen'), only('tmux'))).configured, undefined);
});
