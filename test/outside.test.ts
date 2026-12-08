import { testOn } from './win32.js';
import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync, readdirSync, renameSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  defaultScanDeps,
  ENV_NAMES,
  findTranscript,
  projectFolder,
  hostOf,
  isClaudeExe,
  launchFlags,
  liveFor,
  openerSession,
  procReader,
  readRegistry,
  scanOutside,
  tailLines,
  transcriptFacts,
  type ProcInfo,
  type RegistryEntry,
  type ScanDeps,
} from '../src/outside.js';
import { roomActivity } from '../src/activity.js';
import { roomDir } from '../src/paths.js';
import { writeRoom, type RoomRecord } from '../src/rooms.js';
import { CLAUDE_EXE, fakeProc, fixtureEnv, onlyPids, writeEntry } from './outside-fixtures.js';

const test = testOn(import.meta.url);

const FAKE_SESSION = fileURLToPath(new URL('../../test/fixtures/fake-claude-session.mjs', import.meta.url));
const UID = 1000;

interface World {
  root: string;
  home: string;
  env: NodeJS.ProcessEnv;
  sessionsDir: string;
  projectsDir: string;
  work: string;
}

function withWorld(fn: (w: World) => void | Promise<void>): () => Promise<void> {
  return async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'maitre-outside-')));
    const home = join(root, 'home');
    const work = join(home, 'work');
    mkdirSync(work, { recursive: true });
    const w: World = { root, home, work, env: { HOME: home, MAITRE_HOME: join(root, 'maitre'), XDG_CONFIG_HOME: join(root, 'xdg'), CLAUDE_CONFIG_DIR: join(root, 'cfg') }, sessionsDir: join(root, 'sessions'), projectsDir: join(root, 'projects') };
    mkdirSync(w.sessionsDir);
    mkdirSync(w.projectsDir);
    try {
      await fn(w);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  };
}

const info = (over: Partial<ProcInfo> = {}): ProcInfo => ({
  start: '100',
  ppid: 1,
  uid: UID,
  exe: CLAUDE_EXE,
  cmdline: ['claude', '--model', 'claude-x-1'],
  env: {},
  tty: true,
  ...over,
});

const deps = (w: World, procs: Record<number, ProcInfo>, over: Partial<ScanDeps> = {}): ScanDeps => ({
  sessionsDir: w.sessionsDir,
  projectsDir: w.projectsDir,
  proc: fakeProc(procs),
  uid: UID,
  home: w.home,
  ...over,
});

const entry = (over: Partial<RegistryEntry> & { pid: number }): RegistryEntry => ({
  file: `${over.pid}.json`,
  procStart: '100',
  sessionId: `s-${over.pid}`,
  cwd: '/x',
  ...over,
});

function transcript(w: World, session: string, lines: object[]): void {
  const dir = join(w.projectsDir, '-some-folder');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, `${session}.jsonl`), lines.map((l) => JSON.stringify(l)).join('\n') + '\n');
}

const assistant = (model: string, extra: object = {}) => ({ type: 'assistant', message: { model }, timestamp: '2026-12-01T10:00:00.000Z', ...extra });

const rec = (room: string, extra: Partial<RoomRecord> = {}): RoomRecord => ({ room, kind: 'scratch', dir: '/x', model: 'opus', taskType: 'other', createdAt: 1, ...extra });

test('readRegistry: a valid file parses; every bad file is skipped alone, never thrown', withWorld((w) => {
  const d = w.sessionsDir;
  writeEntry(d, { pid: 11, sessionId: 'good-1', cwd: '/a', name: 'n', waitingFor: 'input needed', statusUpdatedAt: 5 });
  writeFileSync(join(d, '12.json'), '{"pid": 12, "procStart": "1');
  writeFileSync(join(d, `11.${'ab'.repeat(32)}.key`), 'secret');
  writeEntry(d, { pid: 13, sessionId: 'good-13', cwd: '/a' });
  writeFileSync(join(d, '14.json'), JSON.stringify({ pid: 15, procStart: '1', sessionId: 'x', cwd: '/a' }));
  writeFileSync(join(d, '16.json'), JSON.stringify({ pid: 16, procStart: 123, sessionId: 'x', cwd: '/a' }));
  writeEntry(d, { pid: 17, sessionId: '-x', cwd: '/a' });
  writeEntry(d, { pid: 18, sessionId: 'x', cwd: 'rel/dir' });
  writeFileSync(join(d, '19.json'), JSON.stringify({ pid: 19, procStart: '1', sessionId: 'x', cwd: '/a', status: 7 }));
  writeFileSync(join(d, 'notes.json'), JSON.stringify({ pid: 1, procStart: '1', sessionId: 'x', cwd: '/a' }));
  writeEntry(d, { pid: 20, sessionId: 'sock-ok', cwd: '/a', messagingSocketPath: '/tmp/s/20.sock' });
  writeEntry(d, { pid: 21, sessionId: 'sock-rel', cwd: '/a', messagingSocketPath: 'rel.sock' });
  writeEntry(d, { pid: 22, sessionId: 'sock-ctl', cwd: '/a', messagingSocketPath: '/tmp/s/\n.sock' });
  writeFileSync(join(d, '23.json'), JSON.stringify({ pid: 23, procStart: '1', sessionId: 'x', cwd: '/a', messagingSocketPath: 7 }));
  const bad: number[] = [];
  const got = readRegistry(d, { unreadable: (pid) => bad.push(pid) });
  assert.deepEqual(got.map((e) => e.pid), [11, 13, 20]);
  assert.equal(got[2]?.messagingSocketPath, '/tmp/s/20.sock');
  assert.deepEqual(bad, [12, 14, 16, 17, 18, 19, 21, 22, 23], 'every file that was read and refused is reported by its pid');
  assert.deepEqual(got[0], { file: join(d, '11.json'), pid: 11, procStart: '100', sessionId: 'good-1', cwd: '/a', entrypoint: 'cli', kind: 'interactive', status: 'idle', waitingFor: 'input needed', name: 'n', statusUpdatedAt: 5 });
  assert.deepEqual(readRegistry(join(w.root, 'missing')), []);
}));

test('liveness: the same start and uid; pid reuse, a SIGKILL leftover and another uid are not live; a non-Claude binary is never listed', withWorld((w) => {
  for (const pid of [21, 22, 23, 24]) writeEntry(w.sessionsDir, { pid, sessionId: 'same', cwd: w.work });
  writeEntry(w.sessionsDir, { pid: 25, sessionId: 'not-claude', cwd: w.work });
  const procs = { 21: info(), 22: info({ start: '999' }), 24: info({ uid: UID + 1 }), 25: info({ exe: '/usr/bin/python3' }) };
  assert.deepEqual(liveFor('same', deps(w, procs)).map((x) => x.e.pid), [21]);
  assert.deepEqual(liveFor('other', deps(w, procs)), []);
  assert.deepEqual(liveFor('not-claude', deps(w, procs)).map((x) => x.e.pid), [25], 'live, whatever its binary');
  assert.deepEqual(scanOutside(w.env, deps(w, procs)).sessions.map((s) => s.pid), [21], 'only a Claude binary is listed');
}));

test('hostOf: desktop, herdr, tmux, terminal; anything else is other', () => {
  const e = (over: Partial<RegistryEntry>) => entry({ pid: 1, kind: 'interactive', ...over });
  assert.equal(hostOf(e({ entrypoint: 'claude-desktop' }), info({ tty: false })), 'desktop');
  assert.equal(hostOf(e({ entrypoint: 'cli' }), info({ env: { HERDR_PANE_ID: 'p', TMUX: 't' } })), 'herdr');
  assert.equal(hostOf(e({ entrypoint: 'cli' }), info({ env: { TMUX: 't' } })), 'tmux');
  assert.equal(hostOf(e({ entrypoint: 'cli' }), info({ tty: true })), 'terminal');
  assert.equal(hostOf(e({ entrypoint: 'cli' }), info({ tty: false })), 'other');
  assert.equal(hostOf(e({ entrypoint: 'sdk-cli' }), info()), 'other');
  assert.equal(hostOf(e({ entrypoint: 'claude-vscode' }), info()), 'other');
  assert.equal(hostOf(e({ entrypoint: undefined }), info()), 'other');
  assert.equal(hostOf(e({ entrypoint: 'cli', kind: 'print' }), info()), 'other');
  assert.equal(hostOf(e({ entrypoint: 'claude-desktop', kind: undefined }), info()), 'other');
});

test('isClaudeExe: the CLI install, a self-updated (deleted) one, a claude binary, the npm cli.js', () => {
  assert.ok(isClaudeExe('/x/claude/versions/2.1.333', []));
  assert.ok(isClaudeExe('/x/claude/versions/2.1.333 (deleted)', []));
  assert.ok(isClaudeExe('/x/claude-code/2.1.330/abc/claude', []));
  assert.ok(isClaudeExe('/x/claude-code/2.1.330/abc/claude (deleted)', []));
  assert.ok(isClaudeExe('/usr/bin/node', ['node', '/usr/lib/node_modules/@anthropic-ai/claude-code/cli.js', '--model', 'x']));
  assert.ok(!isClaudeExe('/usr/bin/node', ['node', '/srv/app.js']));
  assert.ok(!isClaudeExe('/bin/sh', ['sh', '-c', 'claude']));
});

test('launchFlags: --model, --effort and every --add-dir, nothing else', withWorld((w) => {
  const [a, b, c] = ['a', 'b', 'c'].map((n) => {
    mkdirSync(join(w.root, n));
    return join(w.root, n);
  });
  const got = launchFlags(['claude', '--model=claude-x-1', '--effort', 'high', '--add-dir=' + a, '--add-dir', b, c, '-p', 'CANARY prompt']);
  assert.deepEqual(got, { model: 'claude-x-1', effort: 'high', addDirs: [a, b, c] });
  assert.ok(!JSON.stringify(got).includes('CANARY'));
  assert.deepEqual(launchFlags(['claude', '--add-dir', join(w.root, 'gone'), a, '--add-dir=' + a]).addDirs, [a]);
  assert.deepEqual(launchFlags(['claude', '--effort', 'high; rm']), { addDirs: [] });
  assert.deepEqual(launchFlags(['claude', '--effort=high; rm', '--model', '-x']), { addDirs: [] });
  assert.deepEqual(launchFlags(['claude', '--add-dir', 'rel', '--add-dir', `${a}\n`]).addDirs, []);
}));

test("not maître's: the three markers, a cwd under MAITRE_HOME, an open room's session; another session under a room's marker is listed", withWorld((w) => {
  const maitreHome = w.env.MAITRE_HOME!;
  mkdirSync(join(maitreHome, 'reception'), { recursive: true });
  const procs: Record<number, ProcInfo> = {};
  const add = (pid: number, e: Partial<RegistryEntry>, p: Partial<ProcInfo> = {}) => {
    writeEntry(w.sessionsDir, { pid, sessionId: `s-${pid}`, cwd: w.work, ...e });
    procs[pid] = info(p);
  };
  add(31, {}, { env: { MAITRE_ROOM: 'r' } });
  add(32, {}, { env: { MAITRE_RECEPTION: '1' } });
  add(33, {}, { env: { MAITRE_ROUTER: '1' } });
  add(34, { cwd: join(maitreHome, 'reception') });
  add(35, { sessionId: 'room-events-session' });
  add(37, { sessionId: 'parked-session' });
  add(38, {}, { env: { MAITRE_HOME: '/elsewhere' } as ProcInfo['env'] });
  add(39, { cwd: `${maitreHome}-sibling` });
  add(40, { sessionId: 'leaked-session' });
  mkdirSync(`${maitreHome}-sibling`);
  writeRoom(rec('evroom'), w.env);
  mkdirSync(roomDir('evroom', w.env), { recursive: true });
  const line = (o: object) => JSON.stringify({ v: 1, ts: 1, room: 'evroom', event: 'SessionStart', model: 'opus', ...o }) + '\n';
  appendFileSync(join(roomDir('evroom', w.env), 'events.jsonl'), line({ session: 'room-events-session' }) + line({ ts: 2, session: 'leaked-session', outside: true }));
  writeRoom(rec('parkroom', { seat: { releasedAt: 1, session: 'parked-session' } }), w.env);
  assert.equal(roomActivity('evroom', w.env).session, 'room-events-session', "the room's own session, not the leaked one");
  const listed = scanOutside(w.env, deps(w, procs)).sessions.map((s) => s.pid).sort();
  assert.deepEqual(listed, [38, 39, 40]);
  writeRoom(rec('parkroom', { seat: { releasedAt: 1, session: 'parked-session' }, closedBy: 'user', closedAt: 2 }), w.env);
  assert.deepEqual(scanOutside(w.env, deps(w, procs)).sessions.map((s) => s.pid).sort(), [37, 38, 39, 40]);
}));

test('scanOutside: one entry per session id, pids counts the live ones', withWorld((w) => {
  writeEntry(w.sessionsDir, { pid: 101, sessionId: 'dup-1', cwd: w.work, statusUpdatedAt: 10 });
  writeEntry(w.sessionsDir, { pid: 102, sessionId: 'dup-1', cwd: w.work, statusUpdatedAt: 20 });
  const both = { 101: info(), 102: info() };
  const scan = scanOutside(w.env, deps(w, both));
  assert.equal(scan.sessions.length, 1);
  assert.equal(scan.sessions[0]?.pid, 102, "the newer entry's");
  assert.equal(scan.sessions[0]?.pids, 2);
  const only101 = scanOutside(w.env, deps(w, { 101: info() })).sessions;
  assert.deepEqual(only101.map((s) => [s.pid, s.pids]), [[101, 1]]);
  const only102 = scanOutside(w.env, deps(w, { 102: info() })).sessions;
  assert.deepEqual(only102.map((s) => [s.pid, s.pids]), [[102, 1]]);

  writeEntry(w.sessionsDir, { pid: 105, sessionId: 'mix-1', cwd: w.work, statusUpdatedAt: 5 });
  writeEntry(w.sessionsDir, { pid: 106, sessionId: 'mix-1', cwd: w.work, entrypoint: 'sdk-cli', statusUpdatedAt: 50 });
  const mixed = scanOutside(w.env, deps(w, { 105: info(), 106: info() })).sessions.filter((s) => s.session === 'mix-1');
  assert.deepEqual(mixed.map((s) => [s.pid, s.pids]), [[105, 2]], 'a live headless copy of the session counts, though it is never the one shown');
}));

test('onlyFiles skips every other registry file unread', withWorld((w) => {
  writeEntry(w.sessionsDir, { pid: 101, sessionId: 'only-1', cwd: w.work });
  writeEntry(w.sessionsDir, { pid: 102, sessionId: 'only-1', cwd: w.work });
  writeEntry(w.sessionsDir, { pid: 104, sessionId: 'only-4', cwd: w.work });
  writeFileSync(join(w.sessionsDir, '103.json'), '{"sessionId":');
  const procs = { 101: info(), 102: info(), 104: info() };
  const only = (n: string) => n === '101.json';
  const unread: number[] = [];
  assert.deepEqual(readRegistry(w.sessionsDir, { only, unreadable: (pid) => unread.push(pid) }).map((e) => e.pid), [101]);
  assert.deepEqual(unread, [], '103.json is half-written, yet never opened');
  const scan = scanOutside(w.env, deps(w, procs, { onlyFiles: only }));
  assert.deepEqual(scan.sessions.map((s) => [s.pid, s.pids]), [[101, 1]]);
  assert.deepEqual(scan.unreadable, []);
  assert.deepEqual(liveFor('only-1', deps(w, procs, { onlyFiles: only })).map((x) => x.e.pid), [101]);
  assert.deepEqual(liveFor('only-1', deps(w, procs)).map((x) => x.e.pid), [101, 102]);
  assert.deepEqual(liveFor('only-4', deps(w, procs, { onlyFiles: only })), []);
  assert.deepEqual(scanOutside(w.env, deps(w, procs)).unreadable, [103]);
}));

test('a half-written registry file is reported unreadable, not dropped silently', withWorld((w) => {
  writeEntry(w.sessionsDir, { pid: 201, sessionId: 'whole-1', cwd: w.work });
  writeFileSync(join(w.sessionsDir, '202.json'), '{"sessionId":');
  const scan = scanOutside(w.env, deps(w, { 201: info(), 202: info() }));
  assert.deepEqual(scan.unreadable, [202]);
  assert.deepEqual(scan.sessions.map((s) => s.pid), [201]);
}));

test('a registry file that vanishes between the listing and the read is a session ending, not an unreadable file', withWorld((w) => {
  writeEntry(w.sessionsDir, { pid: 301, sessionId: 'vanish-1', cwd: w.work });
  writeEntry(w.sessionsDir, { pid: 302, sessionId: 'stay-1', cwd: w.work });
  writeFileSync(join(w.sessionsDir, '303.json'), '{"sessionId":');
  const bad: number[] = [];
  const got = readRegistry(w.sessionsDir, {
    only: (n) => {
      if (n === '301.json') rmSync(join(w.sessionsDir, n));
      return true;
    },
    unreadable: (pid) => bad.push(pid),
  });
  assert.deepEqual(got.map((e) => e.pid), [302]);
  assert.deepEqual(bad, [303], 'only a file that exists and cannot be read is reported');
}));

test('findTranscript only answers for a session id, never a path', withWorld((w) => {
  transcript(w, 'ft-1', [{ type: 'user' }]);
  writeFileSync(join(w.projectsDir, 'escape.jsonl'), '{}\n');
  assert.equal(findTranscript(w.projectsDir, 'ft-1'), join(w.projectsDir, '-some-folder', 'ft-1.jsonl'));
  assert.equal(findTranscript(w.projectsDir, '../escape'), undefined);
  assert.equal(findTranscript(w.projectsDir, '-ft-1'), undefined);
  assert.equal(findTranscript(w.projectsDir, ''), undefined);
  assert.equal(findTranscript(w.projectsDir, 'no-such'), undefined);
}));

test('findTranscript: the cwd’s own folder first, and one copy only', withWorld((w) => {
  assert.equal(projectFolder('/run/user/1000/maitre-fu.x/work'), '-run-user-1000-maitre-fu-x-work', 'as Claude Code names it: every non-alphanumeric is -');
  const id = 'ft-2';
  const own = join(w.projectsDir, projectFolder('/w/api.v2'));
  mkdirSync(own, { recursive: true });
  writeFileSync(join(own, `${id}.jsonl`), '{}\n');
  assert.equal(findTranscript(w.projectsDir, id, '/w/api.v2'), join(own, `${id}.jsonl`));
  assert.equal(findTranscript(w.projectsDir, id), join(own, `${id}.jsonl`), 'without a cwd, the one copy');
  assert.equal(findTranscript(w.projectsDir, id, '/elsewhere'), join(own, `${id}.jsonl`), 'a folder named otherwise (a long cwd is hashed): the one copy');
  mkdirSync(join(w.projectsDir, '-other'));
  writeFileSync(join(w.projectsDir, '-other', `${id}.jsonl`), '{}\n');
  assert.equal(findTranscript(w.projectsDir, id, '/w/api.v2'), undefined, 'a second copy elsewhere makes it ambiguous');
  assert.equal(findTranscript(w.projectsDir, id), undefined);
  const linked = 'ft-3';
  mkdirSync(join(w.projectsDir, '-w-link'));
  symlinkSync(join(own, `${id}.jsonl`), join(w.projectsDir, '-w-link', `${linked}.jsonl`));
  assert.equal(findTranscript(w.projectsDir, linked, '/w/link'), undefined, 'a link is no transcript');
}));

test('tailLines reads only the tail and drops the partial first line', withWorld((w) => {
  const file = join(w.root, 'big.jsonl');
  const row = (i: number) => `${String(i).padStart(6, '0')}${'x'.repeat(93)}`;
  const n = 6_144;
  writeFileSync(file, Array.from({ length: n }, (_, i) => row(i)).join('\n') + '\n');
  assert.equal(statSync(file).size, 600 * 1024);
  const got = tailLines(file);
  const start = 600 * 1024 - 256 * 1024;
  const first = Math.ceil(start / 100);
  assert.equal(got[0], row(first), 'the first complete line of the last 256 KiB');
  assert.equal(got.at(-1), row(n - 1));
  assert.equal(got.length, n - first);
  assert.ok(got.every((l) => l.length === 99), 'every line whole');

  const small = join(w.root, 'small.jsonl');
  writeFileSync(small, 'a\nb\nc\n');
  assert.deepEqual(tailLines(small), ['a', 'b', 'c']);
  writeFileSync(small, 'a\nb\nc');
  assert.deepEqual(tailLines(small), ['a', 'b', 'c'], 'a last line with no newline is still a line');
  const even = join(w.root, 'even.jsonl');
  writeFileSync(even, Array.from({ length: 10 }, (_, i) => `${String(i).padStart(2, '0')}${'y'.repeat(17)}`).join('\n') + '\n');
  const ids = (max: number) => tailLines(even, max).map((l) => l.slice(0, 2));
  assert.deepEqual(ids(100), ['05', '06', '07', '08', '09'], 'a window that starts on a line keeps it');
  assert.deepEqual(ids(120), ['04', '05', '06', '07', '08', '09']);
  assert.deepEqual(ids(125), ['04', '05', '06', '07', '08', '09'], 'a window that starts mid-line drops that line');
  assert.deepEqual(ids(139), ['04', '05', '06', '07', '08', '09']);
  assert.deepEqual(ids(140), ['03', '04', '05', '06', '07', '08', '09']);
  assert.deepEqual(ids(20), ['09']);
  assert.deepEqual(ids(19), [], 'no complete line fits');
  assert.throws(() => tailLines(join(w.root, 'missing')));
}));

test('scanOutside: headless and non-interactive entries are never listed', withWorld((w) => {
  const procs: Record<number, ProcInfo> = {};
  const add = (pid: number, e: Partial<RegistryEntry>, p: Partial<ProcInfo> = {}) => {
    writeEntry(w.sessionsDir, { pid, sessionId: `h-${pid}`, cwd: w.work, ...e });
    procs[pid] = info(p);
  };
  add(91, { entrypoint: 'sdk-cli' });
  add(92, { kind: 'background' });
  add(93, {}, { tty: false });
  add(94, {});
  assert.deepEqual(scanOutside(w.env, deps(w, procs)).sessions.map((s) => s.pid), [94]);
  assert.deepEqual(scanOutside(w.env, deps(w, procs)).other, ['h-91', 'h-92', 'h-93'], 'the ids a plugin line must never be shown for');
}));

test('scanOutside: messagingSocketPath, waitingFor and the host env are passed through', withWorld((w) => {
  writeEntry(w.sessionsDir, { pid: 111, sessionId: 'pass-1', cwd: w.work, entrypoint: 'cli', status: 'waiting', waitingFor: 'permission prompt', messagingSocketPath: '/tmp/s/1.sock', name: 'Foo‮', statusUpdatedAt: 7, startedAt: 3 });
  writeEntry(w.sessionsDir, { pid: 112, sessionId: 'pass-2', cwd: w.work, messagingSocketPath: 'rel/2.sock' });
  writeEntry(w.sessionsDir, { pid: 113, sessionId: 'pass-3', cwd: w.work, entrypoint: 'claude-desktop' });
  const hostEnv = { HERDR_PANE_ID: 'p1', HERDR_SOCKET_PATH: '/x/sessions/main/herdr.sock', TMUX_PANE: '%3' };
  const dir = join(w.root, 'extra');
  mkdirSync(dir);
  const procs = { 111: info({ env: hostEnv, cmdline: ['claude', '--model', 'claude-x-1', '--add-dir', dir] }), 112: info(), 113: info({ tty: false }) };
  const scan = scanOutside(w.env, deps(w, procs));
  assert.deepEqual(scan.sessions.map((s) => s.pid).sort(), [111, 113], 'a relative socket path skips the entry');
  const s = scan.sessions.find((x) => x.pid === 111)!;
  assert.equal('messagingSocket' in s, false, 'the socket is checked, not carried: nothing writes to it');
  assert.equal(s.waitingFor, 'permission prompt');
  assert.equal(s.status, 'waiting');
  assert.equal(s.env.HERDR_PANE_ID, 'p1');
  assert.equal(s.env.HERDR_SOCKET_PATH, '/x/sessions/main/herdr.sock');
  assert.equal(s.env.TMUX_PANE, '%3');
  assert.deepEqual(
    [s.host, s.entrypoint, s.cwd, s.addDirs, s.name, s.since, s.startedAt, s.model, s.pids],
    ['herdr', 'cli', w.work, [dir], 'Foo?', 7, 3, 'claude-x-1', 1],
  );
  const d = scan.sessions.find((x) => x.pid === 113)!;
  assert.deepEqual([d.host, d.entrypoint, d.waitingFor], ['desktop', 'claude-desktop', undefined]);
}));

test('scanOutside: newest statusUpdatedAt first, those without last', withWorld((w) => {
  for (const [pid, at] of [[81, 10], [82, 30], [83, undefined]] as const) writeEntry(w.sessionsDir, { pid, sessionId: `o-${pid}`, cwd: w.work, ...(at !== undefined ? { statusUpdatedAt: at } : {}) });
  assert.deepEqual(scanOutside(w.env, deps(w, { 81: info(), 82: info(), 83: info() })).sessions.map((s) => s.pid), [82, 81, 83]);
}));

test('model from the transcript: the most frequent main-chain model', withWorld((w) => {
  writeEntry(w.sessionsDir, { pid: 61, sessionId: 'tx-freq-61', cwd: w.work });
  const procs = { 61: info({ cmdline: ['claude'] }) };
  transcript(w, 'tx-freq-61', [
    { type: 'user', timestamp: 'nope' },
    assistant('claude-x-1'),
    assistant('claude-x-1'),
    assistant('claude-y-1'),
    assistant('claude-x-1'),
    assistant('<synthetic>'),
    assistant('<synthetic>'),
    assistant('<synthetic>'),
    assistant('<synthetic>'),
    ...Array.from({ length: 5 }, () => assistant('claude-y-1', { isSidechain: true })),
  ]);
  assert.equal(scanOutside(w.env, deps(w, procs)).sessions[0]?.model, 'claude-x-1');
  assert.deepEqual(transcriptFacts(w.projectsDir, 'tx-freq-61'), { model: 'claude-x-1' });
  assert.deepEqual(transcriptFacts(w.projectsDir, 'no-such-session'), {});
  assert.deepEqual(transcriptFacts(w.projectsDir, '-bad'), {});
  const withFlag = scanOutside(w.env, deps(w, { 61: info({ cmdline: ['claude', '--model', 'claude-flag-1'] }) }));
  assert.equal(withFlag.sessions[0]?.model, 'claude-flag-1', 'the launch flag wins over the transcript');
}));

test('model from the transcript is read again only when the transcript changes (M2)', withWorld((w) => {
  writeEntry(w.sessionsDir, { pid: 62, sessionId: 'm2-62', cwd: w.work });
  const procs = { 62: info({ cmdline: ['claude'] }) };
  const file = join(w.projectsDir, '-some-folder', 'm2-62.jsonl');
  transcript(w, 'm2-62', [{ type: 'user' }]);
  let reads = 0;
  const readTranscript = (path: string): Iterable<string> => {
    reads++;
    return tailLines(path);
  };
  const modelNow = () => scanOutside(w.env, deps(w, procs, { readTranscript })).sessions[0]?.model;

  assert.equal(modelNow(), undefined);
  assert.equal(reads, 1, 'a transcript with no assistant line is read once');
  assert.equal(modelNow(), undefined);
  assert.equal(reads, 1, 'same size and mtime: not read again, a miss is cached too');

  appendFileSync(file, JSON.stringify(assistant('claude-x-1')) + '\n');
  assert.equal(modelNow(), 'claude-x-1');
  assert.equal(reads, 2);
  assert.equal(modelNow(), 'claude-x-1');
  assert.equal(reads, 2, 'a hit is cached');

  const before = statSync(file);
  writeFileSync(file, readFileSync(file, 'utf8').replace('claude-x-1', 'claude-y-1'));
  const pinned = Math.floor(before.mtimeMs) + 10_000;
  utimesSync(file, new Date(), new Date(pinned));
  const pinnedMtime = statSync(file).mtimeMs;
  assert.equal(statSync(file).size, before.size);
  assert.equal(modelNow(), 'claude-y-1', 'the mtime alone changed');
  assert.equal(reads, 3);

  appendFileSync(file, JSON.stringify(assistant('claude-z-1')) + '\n' + JSON.stringify(assistant('claude-z-1')) + '\n');
  utimesSync(file, new Date(), new Date(pinned));
  assert.equal(statSync(file).mtimeMs, pinnedMtime);
  assert.equal(modelNow(), 'claude-z-1', 'the size alone changed');
  assert.equal(reads, 4);
}));

test('the scan lists the projects folder again only once it changed or the transcript is gone', withWorld((w) => {
  writeEntry(w.sessionsDir, { pid: 63, sessionId: 'ls-63', cwd: w.work });
  const procs = { 63: info({ cmdline: ['claude'] }) };
  let lists = 0;
  const listDir = (dir: string) => {
    lists++;
    return readdirSync(dir, { withFileTypes: true });
  };
  const modelNow = () => scanOutside(w.env, deps(w, procs, { listDir })).sessions[0]?.model;
  // Set by hand: two changes within the filesystem's timestamp step would leave the same mtime.
  let mtime = 1_000_000;
  const touch = () => utimesSync(w.projectsDir, mtime, ++mtime);

  mkdirSync(join(w.projectsDir, '-some-folder'), { recursive: true });
  touch();
  assert.equal(modelNow(), undefined);
  transcript(w, 'ls-63', [assistant('claude-x-1')]);
  assert.equal(modelNow(), 'claude-x-1', 'a miss is not cached: the projects folder did not change');
  assert.equal(lists, 2);
  assert.equal(modelNow(), 'claude-x-1');
  assert.equal(lists, 2, 'nothing changed: not listed again');

  const second = join(w.projectsDir, '-second');
  mkdirSync(second);
  writeFileSync(join(second, 'ls-63.jsonl'), '{}\n');
  touch();
  assert.equal(modelNow(), undefined, 'the new copy is seen: ambiguous');
  assert.equal(lists, 3);

  rmSync(second, { recursive: true });
  touch();
  assert.equal(modelNow(), 'claude-x-1');
  assert.equal(lists, 4);

  renameSync(join(w.projectsDir, '-some-folder', 'ls-63.jsonl'), join(w.projectsDir, '-some-folder', 'gone'));
  assert.equal(modelNow(), undefined, 'the file is missing: looked for again');
  assert.equal(lists, 5);
}));

test('the transcript cache holds 256 entries and drops the oldest', withWorld((w) => {
  const procs: Record<number, ProcInfo> = {};
  let reads = 0;
  const readTranscript = (path: string): Iterable<string> => {
    reads++;
    return tailLines(path);
  };
  const first = 5_000;
  const add = (pid: number) => {
    writeEntry(w.sessionsDir, { pid, sessionId: `m2cap-${pid}`, cwd: w.work });
    procs[pid] = info({ cmdline: ['claude'] });
    transcript(w, `m2cap-${pid}`, [assistant('claude-x-1')]);
  };
  for (let pid = first; pid <= first + 256; pid++) add(pid);
  const mine = (n: string) => n === `${first}.json`;
  const others = (n: string) => !mine(n);
  scanOutside(w.env, deps(w, procs, { readTranscript, onlyFiles: mine }));
  scanOutside(w.env, deps(w, procs, { readTranscript, onlyFiles: mine }));
  assert.equal(reads, 1);
  scanOutside(w.env, deps(w, procs, { readTranscript, onlyFiles: others }));
  assert.equal(reads, 257);
  scanOutside(w.env, deps(w, procs, { readTranscript, onlyFiles: mine }));
  assert.equal(reads, 258, 'the oldest of 257 was dropped');
}));

test('real /proc, isolated: a spawned fake session is read through onlyPids and listed as terminal', { skip: process.platform !== 'linux' && 'reads the real /proc' }, withWorld(async (w) => {
  const cwd = w.work;
  let child: ChildProcess | undefined;
  try {
    child = spawn(process.execPath, [FAKE_SESSION, w.sessionsDir, 'real-proc-s', cwd, 'cli'], { cwd, env: fixtureEnv(w.env), stdio: 'ignore' });
    const pid = child.pid!;
    const file = join(w.sessionsDir, `${pid}.json`);
    for (let i = 0; i < 200 && !existsSync(file); i++) await new Promise((r) => setTimeout(r, 25));
    assert.ok(existsSync(file), 'the fake wrote its registry file');
    const environ = readFileSync(`/proc/${pid}/environ`, 'utf8').split('\0').map((kv) => kv.slice(0, kv.indexOf('=')));
    for (const k of ENV_NAMES) assert.ok(!environ.includes(k), k);
    const proc = onlyPids(procReader(), new Set([pid]), { exe: CLAUDE_EXE, tty: true });
    assert.equal(proc.read(process.pid), undefined);
    const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
    const start = stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19];
    const scan = scanOutside(w.env, deps(w, {}, { proc, uid: process.getuid!() }));
    assert.equal(scan.sessions.length, 1);
    const [s] = scan.sessions;
    assert.equal(s?.pid, pid);
    assert.equal(s?.host, 'terminal');
    assert.equal(s?.cwd, cwd);
    assert.equal(s?.cwd, realpathSync(`/proc/${pid}/cwd`));
    assert.equal(s?.procStart, start);
    assert.equal(s?.entrypoint, 'cli');
    assert.equal(s?.model, undefined);
    assert.equal(s?.pids, 1);
  } finally {
    if (child?.pid !== undefined && child.exitCode === null) {
      const exited = new Promise((r) => child!.once('exit', r));
      process.kill(child.pid, 'SIGTERM');
      await exited;
    }
  }
}));

test('defaultScanDeps: the registry and /proc roots come from the env; unset, the Claude config dir', withWorld((w) => {
  const procRoot = join(w.root, 'proc');
  const p = join(procRoot, '4242');
  mkdirSync(join(p, 'fd'), { recursive: true });
  const fields = ['S', '77', '88', '0', '0', '99', ...Array.from({ length: 13 }, () => '0'), '555', '0', '0'];
  writeFileSync(join(p, 'stat'), `4242 (we) ird) ${fields.join(' ')}\n`);
  writeFileSync(join(p, 'status'), 'Name:\tclaude\nUid:\t1234\t1234\t1234\t1234\nGid:\t1\n');
  writeFileSync(join(p, 'cmdline'), 'claude\0--model\0claude-x-1\0');
  writeFileSync(join(p, 'environ'), 'MAITRE_HOME=/h\0MAITRE_ROOM=r\0HERDR_PANE_ID=p\0HERDR_SOCKET_PATH=/x/h.sock\0TMUX_PANE=%3\0PATH=/bin\0');
  symlinkSync(CLAUDE_EXE, join(p, 'exe'));
  symlinkSync('/dev/pts/9', join(p, 'fd', '0'));
  const env = { ...w.env, MAITRE_CLAUDE_SESSIONS_DIR: w.sessionsDir, MAITRE_PROC_DIR: procRoot };
  const d = defaultScanDeps(env);
  assert.equal(d.sessionsDir, w.sessionsDir);
  assert.deepEqual([...ENV_NAMES], ['MAITRE_ROOM', 'MAITRE_RECEPTION', 'MAITRE_ROUTER', 'HERDR_PANE_ID', 'HERDR_SOCKET_PATH', 'TMUX', 'TMUX_PANE']);
  assert.equal(d.onlyFiles, undefined, 'every registry file is read by default');
  assert.equal(d.home, w.home);
  assert.equal(d.uid, process.getuid!());
  assert.deepEqual(d.proc.read(4242), { start: '555', ppid: 77, uid: 1234, exe: CLAUDE_EXE, cmdline: ['claude', '--model', 'claude-x-1'], env: { MAITRE_ROOM: 'r', HERDR_PANE_ID: 'p', HERDR_SOCKET_PATH: '/x/h.sock', TMUX_PANE: '%3' }, tty: true, stdin: '/dev/pts/9', state: 'S', pgrp: 88, tpgid: 99 });
  assert.equal(d.proc.read(4243), undefined);
  rmSync(join(p, 'fd', '0'));
  symlinkSync('pipe:[123]', join(p, 'fd', '0'));
  assert.equal(d.proc.read(4242)?.tty, false);
  rmSync(join(p, 'environ'));
  assert.equal(d.proc.read(4242), undefined, 'any unreadable file is undefined');

  assert.equal(defaultScanDeps({ HOME: w.home }).sessionsDir, join(w.home, '.claude', 'sessions'));
  assert.equal(defaultScanDeps(w.env).sessionsDir, join(w.root, 'cfg', 'sessions'));
}));

// --- the session that ran a command

// 400 (the CLI) → 300 (its shell) → 200 (claude) → 1
function openerFixture(over: Record<number, ProcInfo | undefined> = {}, entry: Partial<RegistryEntry> = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'maitre-opener-'));
  const info = (ppid: number): ProcInfo => ({ start: '100', ppid, uid: 1000, exe: '/bin/x', cmdline: [], env: {}, tty: false });
  const procs = { 400: info(300), 300: info(200), 200: info(1), ...over } as Record<number, ProcInfo>;
  writeEntry(dir, { pid: 200, sessionId: 'sess-opener', cwd: '/p', ...entry });
  return { dir, deps: { sessionsDir: dir, proc: fakeProc(procs), uid: 1000 } };
}

test('openerSession: the first ancestor the registry lists', () => {
  const { dir, deps } = openerFixture();
  try {
    assert.equal(openerSession(deps, 400), 'sess-opener');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('openerSession: nothing on any failure', () => {
  const info = (ppid: number): ProcInfo => ({ start: '100', ppid, uid: 1000, exe: '/bin/x', cmdline: [], env: {}, tty: false });
  const chain = Object.fromEntries(Array.from({ length: 40 }, (_, i) => [1000 + i, info(i === 39 ? 200 : 1001 + i)]));
  const cases: [string, ReturnType<typeof openerFixture>, number, Partial<Pick<ScanDeps, 'sessionsDir' | 'proc'>>?][] = [
    ['no registry', openerFixture(), 400, { sessionsDir: '/nonexistent/sessions' }],
    ['no claude ancestor', openerFixture({ 300: info(1) }), 400],
    ['an unreadable ancestor', openerFixture({ 300: undefined }), 400],
    ['a /proc that throws', openerFixture(), 400, { proc: { read: () => { throw new Error('EACCES'); } } }],
    ['a reused pid', openerFixture({}, { procStart: '999' }), 400],
    ['more than 32 steps', openerFixture(chain), 1000],
    ['a ppid cycle', openerFixture({ 300: info(400) }), 400],
  ];
  for (const [name, { dir, deps }, pid, patch] of cases) {
    try {
      assert.equal(openerSession({ ...deps, ...patch }, pid), undefined, name);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});
