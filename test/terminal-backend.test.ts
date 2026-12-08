import assert from 'node:assert/strict';
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createTerminalBackend, type TerminalDeps, type TerminalRoom } from '../src/backends/terminal.js';
import { parseArgs } from '../src/cli.js';
import { procReader } from '../src/outside.js';
import { roomDir } from '../src/paths.js';
import { CannotType, checkInput, closeRoomTab, CloseStopped, deliverToRoom } from '../src/room-open.js';
import { writeRoom } from '../src/rooms.js';
import { appendRoomLine } from '../src/status.js';

// Real processes, shell scripts and PATH lookups of POSIX.
const posix = { skip: process.platform === 'win32' };

const SESSION = '11111111-2222-3333-4444-555555555555';
const OTHER = '99999999-2222-3333-4444-555555555555';
const LABEL = 'my "app" / fix-it';

function sandbox(t: TestContext, ...tools: string[]) {
  const dir = mkdtempSync(join(tmpdir(), 'maitre-term-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const home = join(dir, 'home');
  const bin = join(dir, 'bin');
  const sessions = join(dir, 'sessions');
  for (const d of [home, bin, sessions]) mkdirSync(d);
  for (const tool of tools) writeFileSync(join(bin, tool), '', { mode: 0o755 });
  const env: NodeJS.ProcessEnv = { HOME: dir, MAITRE_HOME: home, MAITRE_CLAUDE_SESSIONS_DIR: sessions, PATH: bin, PATHEXT: '', DISPLAY: ':99' };
  const spawned: { cmd: string; args: string[]; cwd?: string }[] = [];
  const ran: [string, string[]][] = [];
  const backend = (platform: NodeJS.Platform, deps: TerminalDeps = {}) =>
    createTerminalBackend({
      env,
      platform,
      spawn: async (cmd, args, o) => void spawned.push({ cmd, args, cwd: o.cwd }),
      run: async (cmd, args) => {
        ran.push([cmd, args]);
        return 'tab 1 of window id 4711\n';
      },
      ...deps,
    });
  return { dir, home, bin, sessions, env, spawned, ran, backend };
}

const spec = (env: NodeJS.ProcessEnv) => ({
  label: LABEL,
  cwd: "/tmp/a dir/o'brien;x",
  argv: ['/opt/maitre/bin/maitre', 'room', 'run', 'fix-it', '--run', 'r1', '--brief-file', '/b f.md', '--', '--model', 'haiku'],
  env: { MAITRE_ROOM: 'fix-it', MAITRE_HOME: env.MAITRE_HOME! },
});
const withHome = (home: string) => ['/opt/maitre/bin/maitre', 'room', 'run', 'fix-it', '--home', home, '--run', 'r1', '--brief-file', '/b f.md', '--', '--model', 'haiku'];

test('open on Linux: x-terminal-emulator, else gnome-terminal, else an error', posix, async (t) => {
  const both = sandbox(t, 'x-terminal-emulator', 'gnome-terminal');
  const h = await both.backend('linux').open(spec(both.env));
  assert.deepEqual(both.spawned, [{ cmd: join(both.bin, 'x-terminal-emulator'), args: ['-e', ...withHome(both.home)], cwd: spec(both.env).cwd }]);
  assert.deepEqual(h, { platform: 'linux', run: 'r1', room: 'fix-it', home: both.home, label: LABEL });

  const gnome = sandbox(t, 'gnome-terminal');
  await gnome.backend('linux').open(spec(gnome.env));
  assert.deepEqual(gnome.spawned[0]!.args, ['--', ...withHome(gnome.home)]);

  const none = sandbox(t);
  await assert.rejects(none.backend('linux').open(spec(none.env)), /no terminal/);
});

test('open on macOS: Terminal.app runs a quoted command line and the window id is kept', posix, async (t) => {
  const s = sandbox(t);
  const h = await s.backend('darwin').open(spec(s.env));
  assert.equal(h.window, '4711');
  const [cmd, args] = s.ran[0]!;
  assert.equal(cmd, 'osascript');
  assert.equal(args[0], '-e');
  const script = args[1]!;
  assert.match(script, /^tell application "Terminal" to do script ".*"$/);
  // Undo AppleScript's escaping, then let a real shell split what Terminal would be typed.
  const line = script.slice(script.indexOf('do script "') + 'do script "'.length, -1).replace(/\\(["\\])/g, '$1');
  const cd = line.slice(0, line.indexOf(' && exec '));
  const words = line.slice(cd.length + ' && exec '.length);
  const split = spawnSync('/bin/sh', ['-c', `printf '%s\\n' ${cd.slice(3)} ${words}`], { encoding: 'utf8' });
  assert.deepEqual(split.stdout.trimEnd().split('\n'), [spec(s.env).cwd, ...withHome(s.home)]);
});

test('open on Windows: wt.exe with ; escaped, else conhost.exe; node runs the maitre script', posix, async (t) => {
  const wt = sandbox(t, 'wt', 'conhost');
  await wt.backend('win32').open(spec(wt.env));
  assert.deepEqual(wt.spawned[0]!.args, [
    '-w', 'new', 'new-tab', '-d', "/tmp/a dir/o'brien\\;x", '--title', LABEL, process.execPath, ...withHome(wt.home),
  ]);
  assert.equal(wt.spawned[0]!.cmd, join(wt.bin, 'wt'));

  const conhost = sandbox(t, 'conhost');
  await conhost.backend('win32').open(spec(conhost.env));
  assert.deepEqual(conhost.spawned[0], { cmd: join(conhost.bin, 'conhost'), args: [process.execPath, ...withHome(conhost.home)], cwd: spec(conhost.env).cwd });

  const none = sandbox(t);
  await assert.rejects(none.backend('win32').open(spec(none.env)), /no terminal/);
});

test('what a window cannot do', async (t) => {
  const s = sandbox(t);
  const b = s.backend('linux');
  assert.deepEqual([b.canRead, b.canType, b.canFocus, b.canStop], [false, false, false, true]);
  assert.equal(s.backend('darwin').canFocus, true);
  const h: TerminalRoom = { platform: 'linux', run: 'r1', room: 'fix-it', home: s.home, label: LABEL };
  for (const call of [() => b.read(h), () => b.keys(h, 'enter'), () => b.text(h, 'x'), () => b.prompt(h, 'x')]) await assert.rejects(call(), /cannot/);
  assert.deepEqual(await b.focus(h), { note: `look for the window titled "${LABEL}"` });
  assert.deepEqual(await s.backend('darwin').focus({ ...h, window: '4711' }), {});
  assert.ok(s.ran.at(-1)![1].some((a) => a.includes('window id 4711')));
  assert.equal(b.instanceOf(h), b.instance(s.env));
});

// A live process standing in for the room's claude, a child of this one, which stands in for the wrapper.
function room(t: TestContext) {
  const s = sandbox(t);
  const claude: ChildProcess = spawn('/bin/sleep', ['30']);
  t.after(() => void claude.kill('SIGKILL'));
  const h: TerminalRoom = { platform: 'linux', run: 'r1', room: 'fix-it', home: s.home, label: LABEL };
  const dir = roomDir('fix-it', s.env);
  mkdirSync(dir, { recursive: true });
  const runFile = (over: object = {}) => writeFileSync(join(dir, 'run.json'), JSON.stringify({ run: 'r1', pid: process.pid, claudePid: claude.pid, ...over }));
  const line = (event: string, extra: object = {}) => appendRoomLine('fix-it', event, extra, s.env);
  const hook = (event: string, session = SESSION) => {
    writeFileSync(join(dir, 'events.jsonl'), JSON.stringify({ v: 1, ts: Date.now(), room: 'fix-it', session, event }) + '\n', { flag: 'a' });
  };
  const registry = (sessionId: string) => {
    const procStart = procReader().read(claude.pid!)?.start ?? '1';
    writeFileSync(join(s.sessions, `${claude.pid}.json`), JSON.stringify({ pid: claude.pid, procStart, sessionId, cwd: s.dir }));
  };
  return { ...s, claude, h, runFile, line, hook, registry };
}

test('alive: unknown before SessionStart, then the hooks say what it does, only with its own registry entry', posix, async (t) => {
  const r = room(t);
  const b = r.backend(process.platform);
  // Nothing written yet, then an earlier run's lines: neither is this run.
  assert.equal(await b.alive(r.h), 'not running');
  r.hook('SessionStart', OTHER);
  r.line('MaitreStart', { run: 'r1' });
  r.runFile();
  assert.equal(await b.alive(r.h), 'unknown');
  r.hook('SessionStart');
  assert.equal(await b.alive(r.h), 'not running', 'no registry entry');
  // The pid is live, but it is another session's: a reused pid.
  r.registry(OTHER);
  assert.equal(await b.alive(r.h), 'not running');
  r.registry(SESSION);
  assert.equal(await b.alive(r.h), 'idle');
  r.hook('UserPromptSubmit');
  assert.equal(await b.alive(r.h), 'working');
  r.hook('PermissionRequest');
  assert.equal(await b.alive(r.h), 'blocked');
  r.hook('Stop');
  assert.equal(await b.alive(r.h), 'idle');
  assert.equal(await b.alive(r.h, { label: LABEL, windows: [] }), 'not running');
  assert.equal(await b.alive(r.h, { label: LABEL, windows: [{ id: 'r1', label: LABEL }] }), 'idle');
  r.line('MaitreExit', { run: 'r1' });
  assert.equal(await b.alive(r.h), 'not running');
});

test('alive before SessionStart: a pid that is not the wrapper’s child does not count', posix, async (t) => {
  const r = room(t);
  r.line('MaitreStart', { run: 'r1' });
  r.runFile({ pid: 1 });
  assert.equal(await r.backend(process.platform).alive(r.h), 'not running');
});

test('list: the records whose run has no exit line', posix, async (t) => {
  const r = room(t);
  writeRoom({ room: 'fix-it', project: 'app', kind: 'code', dir: r.dir, model: 'haiku', taskType: 'bug', createdAt: 1, terminal: r.h }, r.env);
  const b = r.backend(process.platform);
  assert.deepEqual(await b.list(r.env), [{ id: 'r1', label: 'app / fix-it' }]);
  r.line('MaitreExit', { run: 'r1' });
  assert.deepEqual(await b.list(r.env), []);
});

test('close: refused without the user flag; with it, claude gets SIGTERM', posix, async (t) => {
  const r = room(t);
  r.runFile();
  const b = r.backend(process.platform);
  assert.equal(await b.holdsAgent('r1'), true);
  await assert.rejects(b.close('r1'), /only on your own close/);
  assert.equal(r.claude.exitCode, null);
  assert.equal(r.claude.signalCode, null);
  const gone = new Promise((done) => r.claude.once('exit', done));
  await b.close('r1', { byUser: true });
  await gone;
  assert.equal(r.claude.signalCode, 'SIGTERM');
  assert.equal(await b.holdsAgent('r1'), false);
  // Nothing left to stop: no flag needed, and an unknown window is nothing either.
  await b.close('r1');
  await b.close('nope');
});

test('maitre room close stops a live terminal room; the janitor does not', posix, async (t) => {
  const r = room(t);
  // The backend the record names is the process's own, so it reads this environment.
  const was = process.env;
  process.env = r.env;
  t.after(() => void (process.env = was));
  const rec = { room: 'fix-it', kind: 'scratch' as const, dir: r.dir, model: 'haiku', taskType: 'bug', createdAt: 1, run: 'r1', terminal: r.h };
  writeRoom(rec, r.env);
  r.line('MaitreStart', { run: 'r1' });
  r.runFile();
  r.hook('SessionStart');
  r.registry(SESSION);
  await assert.rejects(closeRoomTab(rec, r.env, { by: 'janitor' }), CloseStopped);
  assert.equal(r.claude.signalCode, null);
  const warned = t.mock.method(console, 'error', () => {});
  await checkInput(rec, r.env);
  assert.match(String(warned.mock.calls[0]?.arguments[0]), /input box could not be checked/);
  const gone = new Promise((done) => r.claude.once('exit', done));
  await closeRoomTab(rec, r.env, { by: 'user' });
  await gone;
  assert.equal(r.claude.signalCode, 'SIGTERM');
});

test('a follow-up to a live terminal room is CannotType', posix, async (t) => {
  const r = room(t);
  const was = process.env;
  process.env = r.env;
  t.after(() => void (process.env = was));
  writeRoom({ room: 'fix-it', kind: 'scratch', dir: r.dir, model: 'haiku', taskType: 'bug', createdAt: 1, run: 'r1', terminal: r.h }, r.env);
  r.line('MaitreStart', { run: 'r1' });
  r.runFile();
  r.hook('SessionStart');
  r.registry(SESSION);
  await assert.rejects(deliverToRoom('fix-it', 'hello', r.env), CannotType);
});

const ROOT = fileURLToPath(new URL('../../', import.meta.url));

test('maitre room run --home: run.json, the window title and the room’s variables for claude', posix, (t) => {
  const s = sandbox(t);
  const out = join(s.dir, 'out');
  const claude = join(s.bin, 'claude');
  writeFileSync(claude, `#!/bin/sh\n/bin/sleep 1\n/bin/cat "$MAITRE_HOME/state/rooms/$MAITRE_ROOM/run.json" > "${out}"\necho "$MAITRE_ROOM|$MAITRE_HOME|$CLAUDE_CODE_DISABLE_TERMINAL_TITLE|$$" >> "${out}"\n`);
  chmodSync(claude, 0o755);
  const cwd = join(s.home, 'worktrees', 'app', 'fix-it');
  mkdirSync(cwd, { recursive: true });
  // The window's own environment: no MAITRE_HOME.
  const env = { HOME: s.dir, PATH: [s.bin, join(process.execPath, '..')].join(delimiter) };
  const res = spawnSync(process.execPath, [join(ROOT, 'bin', 'maitre'), 'room', 'run', 'fix-it', '--home', s.home, '--run', 'r1'], { cwd, env, encoding: 'utf8' });
  assert.equal(res.status, 0, res.stderr);
  assert.ok(res.stdout.includes('\x1b]0;app / fix-it\x07'), JSON.stringify(res.stdout));
  const said = readFileSync(out, 'utf8').trimEnd().split('\n');
  const [name, home, noTitle, pid] = said.pop()!.split('|');
  assert.deepEqual([name, home, noTitle], ['fix-it', s.home, '1']);
  const run = JSON.parse(said.join('\n'));
  assert.equal(run.run, 'r1');
  assert.equal(run.claudePid, Number(pid));
  assert.ok(Number.isInteger(run.pid) && run.pid !== run.claudePid);
});

test('parseArgs: room run takes --home <dir>, absolute', () => {
  assert.deepEqual(parseArgs(['room', 'run', 'a', '--home', '/h x', '--run', 'r1']), { cmd: 'room-run', room: 'a', extra: [], home: '/h x', run: 'r1' });
  assert.equal(parseArgs(['room', 'run', 'a', '--home', 'rel']).cmd, 'usage');
  assert.equal(parseArgs(['room', 'run', 'a', '--home']).cmd, 'usage');
});
