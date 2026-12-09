import { testOn, mode, STOPPED } from './win32.js';
import assert from 'node:assert/strict';
import { spawn, spawnSync, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer, request, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { HookLine } from '../src/events.js';
import { HELP, parseArgs, pauseForWarnings, runHistoryImport } from '../src/cli.js';
import { liveLounge, loungeFile } from '../src/lounge-file.js';
import { roomDir } from '../src/paths.js';
import { holdUntil } from '../src/status.js';
import { openRoom } from '../src/room-open.js';
import { fakeBin, type FakeBin } from './fake-bin.js';
import { herdrSandbox } from './herdr-sandbox.js';
import { CLAUDE_EXE, writeEntry } from './outside-fixtures.js';

const test = testOn(import.meta.url);

const MAITRE = fileURLToPath(new URL('../../bin/maitre', import.meta.url));

// Linux's display check and its browser and notifier names; macOS and Windows are covered in open-app.test.
const NO_DISPLAY = process.platform !== 'linux' && 'needs a Linux display, google-chrome and notify-send';

test('parseArgs parses lounge flags', () => {
  assert.deepEqual(parseArgs(['lounge', '--demo', '--port', '9000', '--no-open', '--lang', 'pt-BR']), {
    cmd: 'lounge',
    demo: true,
    port: 9000,
    open: false,
    lang: 'pt-BR',
  });
});

test('parseArgs parses serve, which never opens a window', () => {
  assert.deepEqual(parseArgs(['serve']), { cmd: 'serve', demo: false, port: 8737, open: false });
  assert.deepEqual(parseArgs(['serve', '--port', '9000']), { cmd: 'serve', demo: false, port: 9000, open: false });
});

test('parseArgs: serve rejects --demo, --no-open and --lang', () => {
  for (const flags of [['--demo'], ['--no-open'], ['--lang', 'pt-BR']]) {
    assert.deepEqual(parseArgs(['serve', ...flags]), { cmd: 'usage', error: 'usage: maitre serve [--port <n>]' }, flags.join(' '));
  }
});

test('parseArgs: a missing or invalid port is a usage error, never a swallowed flag', () => {
  for (const rest of [['--port'], ['--port', '--demo'], ['--port', ''], ['--port', 'abc'], ['--port', '-1'], ['--port', '1.5'], ['--port', '0x10'], ['--port', '65536']]) {
    for (const cmd of ['lounge', 'serve']) {
      const r = parseArgs([cmd, ...rest]);
      assert.equal(r.cmd, 'usage', `${cmd} ${rest.join(' ')}`);
      assert.match((r as { error: string }).error, /^--port needs a number from 0 to 65535$/);
    }
  }
  assert.equal((parseArgs(['lounge', '--port', '65535']) as { port: number }).port, 65535);
});

test('maitre with an unknown command prints one line to stderr and exits 2; help still exits 0', () => {
  for (const argv of [['bogus'], ['--demo'], ['bogus', 'lounge']]) {
    const r = spawnSync(process.execPath, [MAITRE, ...argv], { encoding: 'utf8' });
    assert.equal(r.status, 2, argv.join(' '));
    assert.equal(r.stdout, '');
    assert.equal(r.stderr, `maitre: unknown command: ${argv[0]}; run maitre --help\n`);
  }
  for (const argv of [['help'], ['--help'], ['-h'], ['lounge', '--help']]) {
    const r = spawnSync(process.execPath, [MAITRE, ...argv], { encoding: 'utf8' });
    assert.equal(r.status, 0, argv.join(' '));
    assert.equal(r.stdout, `${HELP}\n`);
  }
});

// A copy of the built CLI with no lounge/ beside it.
test('maitre lounge and serve with lounge/ missing print one line and exit 1', () => {
  const root = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
  const dir = mkdtempSync(join(tmpdir(), 'maitre-noui-'));
  try {
    for (const sub of ['bin', 'dist/src', 'plugin/hooks']) cpSync(join(root, sub), join(dir, sub), { recursive: true });
    copyFileSync(join(root, 'package.json'), join(dir, 'package.json'));
    for (const argv of [['lounge', '--demo', '--no-open', '--port', '0'], ['serve', '--port', '0']]) {
      const r = spawnSync(process.execPath, [join(dir, 'bin', 'maitre'), ...argv], {
        env: { PATH: process.env.PATH ?? '', MAITRE_HOME: join(dir, 'home'), CLAUDE_CONFIG_DIR: join(dir, 'claude-config') },
        encoding: 'utf8',
        timeout: 15_000,
      });
      assert.equal(r.status, 1, r.stderr);
      assert.equal(r.stderr, `maitre: could not start the lounge: ${join(dir, 'lounge')} is missing\n`);
      assert.equal(r.stdout, '');
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// The port and the 20 after it: every one the lounge server tries.
async function busyPorts(): Promise<{ port: number; close: () => void }> {
  for (let port = 21_000; port < 30_000; port += 101) {
    const held: Server[] = [];
    const close = () => held.forEach((s) => s.close());
    try {
      for (let i = 0; i < 21; i++) {
        const s = createServer();
        await new Promise<void>((res, rej) => s.once('error', rej).listen(port + i, '127.0.0.1', res));
        held.push(s);
      }
      return { port, close };
    } catch {
      close();
    }
  }
  throw new Error('no 21 free ports in a row');
}

test('maitre lounge with every fallback port busy prints one line and exits 1', async () => {
  const home = mkdtempSync(join(tmpdir(), 'maitre-busy-'));
  const busy = await busyPorts();
  const p = run(home, ['lounge', '--no-open', '--port', String(busy.port)]);
  try {
    assert.equal(await p.exited, 1);
    assert.match(p.out(), /^maitre: could not start the lounge: [^\n]*EADDRINUSE[^\n]*\n$/);
  } finally {
    p.child.kill('SIGKILL');
    busy.close();
    rmSync(home, { recursive: true, force: true });
  }
});

test('maitre lounge that cannot open its window says which URL to open by hand, shell-quoted', { skip: NO_DISPLAY }, async () => {
  const home = mkdtempSync(join(tmpdir(), 'maitre-doors-'));
  const { fb, env } = doors(home);
  const live = run(home, ['lounge', '--port', '0', '--lang', 'pt-BR'], { ...env, DISPLAY: undefined });
  try {
    const m = await live.line(/maitre: no display for a window; open '(\S+)' by hand\n/);
    const printed = (await live.line(/maitre lounge: (\S+)\n/))[1];
    assert.equal(m[1], printed);
    assert.match(m[1]!, /&lang=pt-BR$/);
  } finally {
    live.child.kill('SIGTERM');
    await live.exited;
    fb.cleanup();
    rmSync(home, { recursive: true, force: true });
  }
});

test('maitre lounge takes its language from the config, else the locale, and --lang wins', async () => {
  const home = mkdtempSync(join(tmpdir(), 'maitre-lang-'));
  const printed = async (extra: string[] = []) => {
    const p = run(home, ['lounge', '--demo', '--no-open', '--port', '0', ...extra], { LANG: 'pt_BR.UTF-8' });
    try {
      return new URL((await p.line(/maitre lounge: (\S+)\n/))[1]!).searchParams.get('lang');
    } finally {
      p.child.kill('SIGTERM');
      await p.exited;
    }
  };
  try {
    assert.equal(await printed(), 'pt-BR');
    assert.equal(await printed(['--lang', 'en']), null);
    writeFileSync(join(home, 'config.json'), JSON.stringify({ lang: 'en' }));
    assert.equal(await printed(), null);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('parseArgs defaults', () => {
  assert.deepEqual(parseArgs(['lounge']), { cmd: 'lounge', demo: false, port: 8737, open: true });
  assert.equal(parseArgs([]).cmd, 'start');
  assert.equal(parseArgs(['--version']).cmd, 'version');
});

test('parseArgs parses open and prompt, and HELP lists the doors', () => {
  assert.deepEqual(parseArgs(['open']), { cmd: 'open' });
  assert.deepEqual(parseArgs(['prompt']), { cmd: 'prompt' });
  assert.equal(parseArgs(['open', 'x']).cmd, 'usage');
  assert.equal(parseArgs(['prompt', '--x']).cmd, 'usage');
  for (const cmd of ['serve', 'open', 'prompt']) assert.match(HELP, new RegExp(`^  maitre ${cmd}\\b`, 'm'), cmd);
  assert.match(HELP, /^  maitre serve \[--port <n>\]$/m);
});

test('bin/maitre asks for a build when dist/ is missing', () => {
  const root = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
  const dir = mkdtempSync(join(tmpdir(), 'maitre-bin-'));
  try {
    mkdirSync(join(dir, 'bin'));
    copyFileSync(join(root, 'bin', 'maitre'), join(dir, 'bin', 'maitre'));
    writeFileSync(join(dir, 'package.json'), '{"type":"module"}');
    const r = spawnSync(process.execPath, [join(dir, 'bin', 'maitre'), '--version'], { encoding: 'utf8' });
    assert.equal(r.status, 1);
    assert.match(r.stderr, /Run `npm run build` first/);
    assert.doesNotMatch(r.stderr, /ERR_MODULE_NOT_FOUND/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('parseArgs parses room run with extra claude args after --', () => {
  assert.deepEqual(parseArgs(['room', 'run', 'Nf Bug', '--', '--model', 'haiku', '--port', '1', '--help']), {
    cmd: 'room-run',
    room: 'Nf Bug',
    extra: ['--model', 'haiku', '--port', '1', '--help'],
  });
  assert.deepEqual(parseArgs(['room', 'run', 'x']), { cmd: 'room-run', room: 'x', extra: [] });
  assert.deepEqual(parseArgs(['room', 'run', 'x', '--run', 'r-1', '--brief-file', '/b.md', '--', '--model', 'm']), { cmd: 'room-run', room: 'x', extra: ['--model', 'm'], briefFile: '/b.md', run: 'r-1' });
  assert.equal(parseArgs(['room', 'run', 'x', '--run', 'bad id']).cmd, 'usage');
  assert.equal(parseArgs(['room', 'run', 'x', '--run']).cmd, 'usage');
  assert.deepEqual(parseArgs(['room', 'run', 'x', '--']), { cmd: 'room-run', room: 'x', extra: [] });
  assert.deepEqual(parseArgs(['room', 'run', 'x', '--brief-file', '/b.md', '--', '--model', 'm']), {
    cmd: 'room-run',
    room: 'x',
    extra: ['--model', 'm'],
    briefFile: '/b.md',
  });
  assert.deepEqual(parseArgs(['room', 'run', 'x', '--brief-file', '/b.md']), { cmd: 'room-run', room: 'x', extra: [], briefFile: '/b.md' });
});

test('parseArgs parses room open, send, list and close', () => {
  assert.deepEqual(parseArgs(['room', 'open', 'Nf Bug', '--project', 'api', '--model', 'opus', '--task', 'build', '--brief', '-x "y"']), {
    cmd: 'room-open',
    name: 'Nf Bug',
    project: 'api',
    model: 'opus',
    taskType: 'build',
    brief: '-x "y"',
  });
  assert.deepEqual(parseArgs(['room', 'open', 'x', '--brief-file', '/b', '--task', 'simple', '--model', 'haiku']), {
    cmd: 'room-open',
    name: 'x',
    model: 'haiku',
    taskType: 'simple',
    briefFile: '/b',
  });
  assert.deepEqual(parseArgs(['room', 'send', 'x', '--model opus']), { cmd: 'room-send', room: 'x', text: '--model opus' });
  assert.deepEqual(parseArgs(['room', 'list']), { cmd: 'room-list' });
  assert.deepEqual(parseArgs(['room', 'close', 'x']), { cmd: 'room-close', room: 'x' });
});

test('parseArgs parses janitor and janitor --dry-run, and HELP lists them', () => {
  assert.deepEqual(parseArgs(['janitor']), { cmd: 'janitor', dryRun: false });
  assert.deepEqual(parseArgs(['janitor', '--dry-run']), { cmd: 'janitor', dryRun: true });
  for (const argv of [['janitor', '--dryrun'], ['janitor', '--dry-run', 'x'], ['janitor', 'x']]) {
    assert.deepEqual(parseArgs(argv), { cmd: 'usage', error: 'usage: maitre janitor [--dry-run]' }, argv.join(' '));
  }
  assert.ok(HELP.includes('maitre janitor [--dry-run]'));
});

test('parseArgs rejects malformed room commands', () => {
  for (const argv of [
    ['room'],
    ['room', 'list', 'x'],
    ['room', 'close'],
    ['room', 'close', 'x', 'y'],
    ['room', 'send', 'x'],
    ['room', 'send', 'x', 'a', 'b'],
    ['room', 'send', '-x', 'a'],
    ['room', 'open', 'x', '--model', 'm', '--task', 't'],
    ['room', 'open', 'x', '--model', 'm', '--task', 't', '--brief', 'b', '--brief-file', 'f'],
    ['room', 'open', 'x', '--task', 't', '--brief', 'b'],
    ['room', 'open', 'x', '--model', 'm', '--brief', 'b'],
    ['room', 'open', 'x', '--model', 'm', '--task', 't', '--brief'],
    ['room', 'open', 'x', '--model', 'm', '--task', 't', '--brief', 'b', '--color', 'red'],
    ['room', 'open', 'x', '--model', 'm', '--model', 'n', '--task', 't', '--brief', 'b'],
    ['room', 'open', '--model', 'm', '--task', 't', '--brief', 'b'],
    ['room', 'run', 'x', '--brief-file'],
    ['room', 'run', 'x', '--brief-file', '--', '--model', 'm'],
    ['room', 'run', 'x', '--', '--agents', '{}'],
    ['room', 'run'],
    ['room', 'run', '--'],
    ['room', 'run', 'x', '--model', 'haiku'],
    ['room', 'run', 'x', '--', '--settings', 'other.json'],
    ['room', 'run', 'x', '--', '--append-system-prompt', 'p'],
    ['room', 'run', 'x', '--', '--append-system-prompt-file=p.md'],
  ]) {
    assert.equal(parseArgs(argv).cmd, 'usage', argv.join(' '));
  }
});

test('parseArgs parses status with options', () => {
  assert.deepEqual(parseArgs(['status', 'blocked', 'Pick one', '--option', 'A', '--option', 'B']), {
    cmd: 'status',
    status: 'blocked',
    text: 'Pick one',
    options: ['A', 'B'],
  });
  assert.deepEqual(parseArgs(['status', 'waiting', 'lounge']), { cmd: 'status', status: 'waiting', text: 'lounge', options: [] });
  assert.deepEqual(parseArgs(['status', 'working', '--demo']), { cmd: 'status', status: 'working', text: '--demo', options: [] });
});

test('maitre room run --help and status --help print their usage and exit 0', () => {
  for (const [argv, line] of [[['room', 'run'], /^usage: maitre room run <name>[^\n]+\n$/], [['status'], /^usage: maitre status <[^\n]+\n$/]] as const) {
    for (const flag of ['--help', '-h']) {
      const r = spawnSync(process.execPath, [MAITRE, ...argv, flag], { encoding: 'utf8' });
      assert.equal(r.status, 0, r.stderr);
      assert.match(r.stdout, line);
      assert.equal(r.stderr, '');
    }
  }
});

test('parseArgs rejects malformed status commands', () => {
  for (const argv of [['status'], ['status', 'sleeping', 'x'], ['status', 'waiting'], ['status', 'waiting', 'x', '--option'], ['status', 'waiting', 'x', 'y'], ['status', 'waiting', ''], ['status', 'blocked', '  '], ['status', 'working', 'x', '--option', 'A'], ['status', 'waiting', 'x', '--option', 'A']]) {
    assert.equal(parseArgs(argv).cmd, 'usage', argv.join(' '));
  }
});

test('a hold needs a reason and an end within 7 days: --until HH:MM or a date-time, or --for', () => {
  assert.deepEqual(parseArgs(['status', 'holding', 'merge after 18:00', '--until', '18:00']), { cmd: 'status', status: 'holding', text: 'merge after 18:00', options: [], limit: { flag: '--until', value: '18:00' } });
  assert.deepEqual(parseArgs(['status', 'holding', 'release PR', '--for', '2d']), { cmd: 'status', status: 'holding', text: 'release PR', options: [], limit: { flag: '--for', value: '2d' } });
  for (const argv of [
    ['status', 'holding', 'x'],
    ['status', 'holding', '', '--for', '1h'],
    ['status', 'holding', '  ', '--for', '1h'],
    ['status', 'holding', 'x', '--for', '8d'],
    ['status', 'holding', 'x', '--for', 'soon'],
    ['status', 'holding', 'x', '--until', '25:00'],
    ['status', 'holding', 'x', '--until', '2020-01-01T10:00'],
    ['status', 'holding', 'x', '--for', '1h', '--option', 'A'],
  ]) {
    assert.equal(parseArgs(argv).cmd, 'usage', argv.join(' '));
  }
  const now = new Date(2026, 11, 9, 19, 0).getTime();
  assert.equal(holdUntil({ flag: '--until', value: '18:00' }, now), new Date(2026, 11, 10, 18, 0).getTime(), 'a time that passed today is tomorrow');
  assert.equal(holdUntil({ flag: '--until', value: '20:30' }, now), new Date(2026, 11, 9, 20, 30).getTime());
  assert.equal(holdUntil({ flag: '--for', value: '30m' }, now), now + 30 * 60_000);
  assert.deepEqual(holdUntil({ flag: '--for', value: '0m' }, now), { error: 'the hold would end in the past' });
});

test('maitre status holding writes its end; without one it is refused and writes nothing', () => {
  const home = mkdtempSync(join(tmpdir(), 'maitre-status-'));
  try {
    const env = { ...process.env, MAITRE_HOME: home, MAITRE_ROOM: 'r1' };
    const before = Date.now();
    const ok = spawnSync(process.execPath, [MAITRE, 'status', 'holding', 'check prod', '--for', '2h'], { env, encoding: 'utf8' });
    assert.equal(ok.status, 0, ok.stderr);
    const lines = readFileSync(join(home, 'state', 'rooms', 'r1', 'events.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    assert.equal(lines.length, 1);
    assert.equal(lines[0].status, 'holding');
    assert.ok(lines[0].until >= before + 2 * 3_600_000 && lines[0].until <= Date.now() + 2 * 3_600_000);
    const bad = spawnSync(process.execPath, [MAITRE, 'status', 'holding', 'check prod'], { env, encoding: 'utf8' });
    assert.equal(bad.status, 2);
    assert.match(bad.stderr, /--until or --for/);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('maitre status appends a MaitreStatus line to the room', () => {
  const home = mkdtempSync(join(tmpdir(), 'maitre-status-'));
  try {
    const r = spawnSync(process.execPath, [MAITRE, 'status', 'waiting', 'CI'], {
      env: { PATH: process.env.PATH ?? '', MAITRE_ROOM: 't1', MAITRE_HOME: home },
      encoding: 'utf8',
    });
    assert.equal(r.status, 0, r.stderr);
    assert.equal(r.stdout, '');
    const dir = roomDir('t1', { MAITRE_HOME: home });
    const file = join(dir, 'events.jsonl');
    const lines = readFileSync(file, 'utf8').split('\n').filter((l) => l !== '');
    assert.equal(lines.length, 1);
    const l = JSON.parse(lines[0]) as HookLine;
    assert.equal(l.v, 1);
    assert.equal(l.room, 't1');
    assert.equal(l.session, '');
    assert.equal(l.event, 'MaitreStatus');
    assert.equal(l.status, 'waiting');
    assert.equal(l.text, 'CI');
    assert.deepEqual(l.options, []);
    assert.ok(Number.isFinite(l.ts));
    assert.equal(statSync(file).mode & 0o777, mode(0o600));
    assert.equal(statSync(dir).mode & 0o777, mode(0o700));
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('maitre status outside a room exits 1 with one line and writes nothing', () => {
  const home = mkdtempSync(join(tmpdir(), 'maitre-status-'));
  try {
    for (const room of [undefined, '', '!!!']) {
      const env: NodeJS.ProcessEnv = { PATH: process.env.PATH ?? '', MAITRE_HOME: home };
      if (room !== undefined) env.MAITRE_ROOM = room;
      const r = spawnSync(process.execPath, [MAITRE, 'status', 'waiting', 'CI'], { env, encoding: 'utf8' });
      assert.equal(r.status, 1);
      assert.match(r.stderr, /^maitre: [^\n]+\n$/);
    }
    assert.deepEqual(readdirSync(home), []);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('maitre prints one usage line and exits 2 on a malformed command', () => {
  const r = spawnSync(process.execPath, [MAITRE, 'status', 'sleeping', 'x'], { encoding: 'utf8' });
  assert.equal(r.status, 2);
  assert.match(r.stderr, /^maitre: [^\n]+\n$/);
});

test('maitre lounge serves the live state of real rooms', async () => {
  const home = mkdtempSync(join(tmpdir(), 'maitre-lounge-'));
  const dir = roomDir('t1', { MAITRE_HOME: home });
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'events.jsonl'), JSON.stringify({ v: 1, ts: 1, room: 't1', session: 's1', event: 'SessionStart', model: 'claude-haiku-4-5' }) + '\n');
  const child = spawn(process.execPath, [MAITRE, 'lounge', '--no-open', '--port', '0'], {
    env: { PATH: process.env.PATH ?? '', MAITRE_HOME: home, CLAUDE_CONFIG_DIR: join(home, 'claude-config') },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const exited = new Promise<number | null>((res) => child.on('exit', (c) => res(c)));
  try {
    let code: number | null;
    try {
      const url = await new Promise<string>((res, rej) => {
        let out = '';
        child.stdout.setEncoding('utf8');
        child.stdout.on('data', (c: string) => {
          out += c;
          const m = /maitre lounge: (\S+)/.exec(out);
          if (m) res(m[1]);
        });
        child.on('exit', () => rej(new Error(`lounge exited early: ${out}`)));
      });
      assert.doesNotMatch(url, /demo=1/);
      const key = new URL(url).searchParams.get('key');
      const info = JSON.parse(readFileSync(loungeFile({ MAITRE_HOME: home }), 'utf8')) as { port: number; token: string; pid: number };
      assert.deepEqual(info, { port: Number(new URL(url).port), token: key, pid: child.pid });
      const api = new URL(url);
      api.pathname = '/api/state';
      api.search = `?key=${key}`;
      const res = await fetch(api);
      assert.equal(res.status, 200);
      const body = (await res.json()) as { rooms: { room: string }[] };
      assert.deepEqual(body.rooms.map((r) => r.room), ['t1']);
    } finally {
      child.kill('SIGTERM');
      code = await exited;
    }
    assert.equal(code, 0);
    assert.equal(readInfo(home).pid, 0);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

interface Running {
  child: ChildProcessWithoutNullStreams;
  out: () => string;
  line: (re: RegExp) => Promise<RegExpExecArray>;
  exited: Promise<number | null>;
}

function run(home: string, args: string[], extra: NodeJS.ProcessEnv = {}): Running {
  const child = spawn(process.execPath, [MAITRE, ...args], {
    env: { PATH: process.env.PATH ?? '', MAITRE_HOME: home, CLAUDE_CONFIG_DIR: join(home, 'claude-config'), ...extra },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  let out = '';
  child.stdout.setEncoding('utf8');
  child.stderr.setEncoding('utf8');
  const waiters: (() => void)[] = [];
  const onData = (c: string) => {
    out += c;
    for (const w of [...waiters]) w();
  };
  child.stdout.on('data', onData);
  child.stderr.on('data', onData);
  const exited = new Promise<number | null>((res) => child.on('exit', (c) => res(c)));
  const line = (re: RegExp) =>
    new Promise<RegExpExecArray>((res, rej) => {
      const check = () => {
        const m = re.exec(out);
        if (m) res(m);
      };
      waiters.push(check);
      check();
      // A lounge never exits by itself: a line it will not print must fail the test, not hang the run.
      setTimeout(() => rej(new Error(`no ${re} in 60 s: ${out}`)), 60_000).unref();
      void exited.then(() => rej(new Error(`exited before ${re}: ${out}`)));
    });
  return { child, out: () => out, line, exited };
}

function readInfo(home: string): { port: number; token: string; pid: number } {
  return JSON.parse(readFileSync(loungeFile({ MAITRE_HOME: home }), 'utf8')) as { port: number; token: string; pid: number };
}

test('maitre serve owns lounge.json, prints no key, a second lounge refuses to start, and a restart on the same port keeps the token', async () => {
  const home = mkdtempSync(join(tmpdir(), 'maitre-serve-'));
  const first = run(home, ['serve', '--port', '0']);
  try {
    const m = await first.line(/maitre serve: \S+:(\d+)\S*\n/);
    const port = Number(m[1]);
    const info = readInfo(home);
    assert.deepEqual(info, { port, token: info.token, pid: first.child.pid });
    assert.match(info.token, /^[0-9a-f]{64}$/);
    assert.equal(statSync(loungeFile({ MAITRE_HOME: home })).mode & 0o777, mode(0o600));
    assert.doesNotMatch(first.out(), /key=/);
    assert.ok(!first.out().includes(info.token), 'the token is never printed');

    const api = await fetch(`http://127.0.0.1:${port}/api/state`, { headers: { 'x-maitre-token': info.token } });
    assert.equal(api.status, 200);

    for (const [args, code] of [[['serve', '--port', '0'], 0], [['lounge', '--no-open', '--port', '0'], 1]] as const) {
      const second = run(home, [...args]);
      assert.equal(await second.exited, code, args.join(' '));
      assert.equal(second.out(), `maitre: a lounge is already running on port ${port}\n`);
    }
    assert.deepEqual(readInfo(home), info);

    const demo = run(home, ['lounge', '--demo', '--no-open', '--port', '0']);
    await demo.line(/maitre lounge: \S+demo=1/);
    assert.deepEqual(readInfo(home), info);
    demo.child.kill('SIGTERM');
    assert.equal(await demo.exited, STOPPED);
    assert.deepEqual(readInfo(home), info);

    first.child.kill('SIGTERM');
    assert.equal(await first.exited, STOPPED);
    // Only a signal lets it release the file; Windows just ends the process.
    if (process.platform !== 'win32') assert.deepEqual(readInfo(home), { ...info, pid: 0 });
    const again = run(home, ['serve', '--port', String(port)]);
    try {
      const m2 = await again.line(/maitre serve: \S+:(\d+)\S*\n/);
      assert.deepEqual(readInfo(home), { port: Number(m2[1]), token: info.token, pid: again.child.pid });
      const reuse = await fetch(`http://127.0.0.1:${m2[1]}/api/state`, { headers: { cookie: `maitre_key_${m2[1]}=${info.token}` } });
      assert.equal(reuse.status, 200);
    } finally {
      again.child.kill('SIGTERM');
      assert.equal(await again.exited, STOPPED);
    }
  } finally {
    first.child.kill('SIGTERM');
    await first.exited;
    rmSync(home, { recursive: true, force: true });
  }
});

test('a serve that loses the claim to a lounge started alongside it reports that one and exits 0', async () => {
  const home = mkdtempSync(join(tmpdir(), 'maitre-serve-'));
  // The other lounge claims between this serve's liveness check and its own claim: at the bind.
  const winner = { port: 8737, token: 'cd'.repeat(32), pid: process.pid };
  const preload = join(home, 'winner.cjs');
  writeFileSync(preload, `const net = require('net');\nconst listen = net.Server.prototype.listen;\nnet.Server.prototype.listen = function (...a) {\n  require('fs').writeFileSync(${JSON.stringify(loungeFile({ MAITRE_HOME: home }))}, ${JSON.stringify(JSON.stringify(winner))});\n  return listen.apply(this, a);\n};\n`);
  const s = run(home, ['serve', '--port', '0'], { NODE_OPTIONS: `--require ${preload}` });
  try {
    // Windows reads process start times through PowerShell, which is slow to start on a busy runner.
    const deadline = setTimeout(() => s.child.kill('SIGKILL'), process.platform === 'win32' ? 60_000 : 10_000);
    assert.equal(await s.exited, 0);
    clearTimeout(deadline);
    assert.equal(s.out(), 'maitre: a lounge is already running on port 8737\n');
    assert.deepEqual(readInfo(home), winner);
  } finally {
    s.child.kill('SIGKILL');
    rmSync(home, { recursive: true, force: true });
  }
});

test('maitre serve still closes and exits 0 when lounge.json cannot be released', async () => {
  const home = mkdtempSync(join(tmpdir(), 'maitre-serve-'));
  const s = run(home, ['serve', '--port', '0']);
  try {
    await s.line(/maitre serve: \S+:(\d+)\S*\n/);
    // A directory where the atomic write puts its temp file: the write throws, even for root.
    mkdirSync(`${loungeFile({ MAITRE_HOME: home })}.${s.child.pid}.tmp`);
    s.child.kill('SIGTERM');
    assert.equal(await s.exited, STOPPED);
    assert.match(s.out(), /maitre: could not release lounge\.json/);
  } finally {
    s.child.kill('SIGKILL');
    rmSync(home, { recursive: true, force: true });
  }
});

test('maitre serve releases lounge.json on SIGHUP', async () => {
  const home = mkdtempSync(join(tmpdir(), 'maitre-serve-'));
  const s = run(home, ['serve', '--port', '0'], { HOME: home, XDG_CONFIG_HOME: join(home, 'cfg') });
  try {
    await s.line(/maitre serve: \S+:(\d+)\S*\n/);
    const info = readInfo(home);
    assert.equal(info.pid, s.child.pid);
    s.child.kill('SIGHUP');
    assert.equal(await s.exited, STOPPED);
    assert.deepEqual(readInfo(home), { ...info, pid: 0 });
  } finally {
    s.child.kill('SIGTERM');
    await s.exited;
    rmSync(home, { recursive: true, force: true });
  }
});

test('maitre serve takes over after a crashed owner, on another port with a new token', async () => {
  const home = mkdtempSync(join(tmpdir(), 'maitre-serve-'));
  const dead = Number(spawnSync(process.execPath, ['-e', 'process.stdout.write(String(process.pid))'], { encoding: 'utf8' }).stdout);
  const free = await new Promise<number>((res) => {
    const srv = createServer();
    srv.listen(0, '127.0.0.1', () => {
      const p = (srv.address() as AddressInfo).port;
      srv.close(() => res(p));
    });
  });
  const token = 'cd'.repeat(32);
  writeFileSync(loungeFile({ MAITRE_HOME: home }), JSON.stringify({ port: free, token, pid: dead }));
  const s = run(home, ['serve', '--port', '0']);
  try {
    const m = await s.line(/maitre serve: \S+:(\d+)\S*\n/);
    const info = readInfo(home);
    assert.deepEqual({ ...info, token }, { port: Number(m[1]), token, pid: s.child.pid });
    // --port 0 bound another port than the recorded one: the token rotated, and the server holds the new one.
    assert.notEqual(info.token, token);
    const api = await fetch(`http://127.0.0.1:${info.port}/api/state`, { headers: { 'x-maitre-token': info.token } });
    assert.equal(api.status, 200);
    assert.deepEqual(await liveLounge({ MAITRE_HOME: home }), info);
    assert.equal(statSync(loungeFile({ MAITRE_HOME: home })).mode & 0o777, mode(0o600));
    assert.doesNotMatch(s.out(), /key=/);
  } finally {
    s.child.kill('SIGTERM');
    assert.equal(await s.exited, STOPPED);
    rmSync(home, { recursive: true, force: true });
  }
});

test('maitre lounge --demo never touches lounge.json', async () => {
  const home = mkdtempSync(join(tmpdir(), 'maitre-demo-'));
  const s = run(home, ['lounge', '--demo', '--no-open', '--port', '0']);
  try {
    await s.line(/maitre lounge: \S+demo=1/);
    assert.equal(existsSync(loungeFile({ MAITRE_HOME: home })), false);
  } finally {
    s.child.kill('SIGTERM');
    assert.equal(await s.exited, STOPPED);
    assert.equal(existsSync(loungeFile({ MAITRE_HOME: home })), false);
    rmSync(home, { recursive: true, force: true });
  }
});

function postJson(port: number, path: string, headers: Record<string, string>, body: string): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const r = request({ host: '127.0.0.1', port, path, method: 'POST', headers: { 'content-type': 'application/json', ...headers } }, (res) => {
      let out = '';
      res.setEncoding('utf8');
      res.on('data', (c: string) => (out += c));
      res.on('end', () => resolve({ status: res.statusCode ?? 0, body: out }));
    });
    r.on('error', reject);
    r.end(body);
  });
}

test('the live lounge answers the reception and terminal endpoints; the demo lounge has neither', async () => {
  const home = mkdtempSync(join(tmpdir(), 'maitre-serve-'));
  const live = run(home, ['serve', '--port', '0']);
  const demo = run(home, ['lounge', '--demo', '--no-open', '--port', '0']);
  try {
    const port = Number((await live.line(/maitre serve: \S+:(\d+)\S*\n/))[1]);
    const auth = { 'x-maitre-token': readInfo(home).token };
    const empty = await postJson(port, '/api/reception', auth, JSON.stringify({ text: '  ' }));
    assert.equal(empty.status, 400);
    assert.deepEqual(JSON.parse(empty.body), { kind: 'error', message: 'the request text is empty' });
    const ghost = await postJson(port, '/api/rooms/ghost/terminal', auth, '');
    assert.equal(ghost.status, 409);
    assert.deepEqual(JSON.parse(ghost.body), { kind: 'error', message: 'ghost is not running' });

    const url = new URL((await demo.line(/maitre lounge: (\S+demo=1)/))[1]);
    const same = { origin: url.origin, 'x-maitre-request': '1' };
    for (const path of ['/api/reception', '/api/rooms/ghost/terminal']) {
      const res = await postJson(Number(url.port), `${path}?key=${url.searchParams.get('key')}`, same, JSON.stringify({ text: 'hi' }));
      assert.equal(res.status, 403, path);
    }
    assert.equal(existsSync(join(home, 'reception', 'requests')), false);
  } finally {
    live.child.kill('SIGTERM');
    demo.child.kill('SIGTERM');
    await live.exited;
    await demo.exited;
    rmSync(home, { recursive: true, force: true });
  }
});

// A display and a PATH holding only recording fakes: no real browser, systemctl or notify-send can run.
function doors(home: string): { fb: FakeBin; env: NodeJS.ProcessEnv } {
  const fb = fakeBin();
  for (const name of ['google-chrome', 'notify-send', 'systemctl']) fb.add(name);
  fb.add('xrandr', { stdout: 'DP-1 connected primary 1920x1080+0+0 (normal) 0mm x 0mm\n   1920x1080     60.00*+\n' });
  // MAITRE_TOOL_TIMEOUT_MS: a loaded machine must not cut the fake xrandr off, which would drop the window position.
  return { fb, env: { PATH: fb.bin, DISPLAY: ':99', HOME: home, XDG_CONFIG_HOME: join(home, 'config'), MAITRE_TOOL_TIMEOUT_MS: '30000' } };
}

function appUrl(argv: string[]): URL {
  const app = argv.find((a) => a.startsWith('--app='));
  assert.ok(app, JSON.stringify(argv));
  return new URL(app.slice('--app='.length));
}

async function assertTicketWorks(url: URL): Promise<void> {
  const res = await fetch(new URL(`/?ticket=${url.searchParams.get('ticket')}`, url));
  assert.equal(res.status, 200);
  assert.match(res.headers.get('set-cookie') ?? '', /HttpOnly; SameSite=Strict/);
}

test('maitre open and maitre prompt open app windows with a ticket, never the token', { skip: NO_DISPLAY }, async () => {
  const home = mkdtempSync(join(tmpdir(), 'maitre-doors-'));
  const { fb, env } = doors(home);
  const serve = run(home, ['serve', '--port', '0']);
  try {
    const port = Number((await serve.line(/maitre serve: \S+:(\d+)\S*\n/))[1]);
    const { token } = readInfo(home);
    const open = run(home, ['open'], env);
    assert.equal(await open.exited, 0, open.out());
    const prompt = run(home, ['prompt'], env);
    assert.equal(await prompt.exited, 0, prompt.out());

    const calls = await fb.waitCalls('google-chrome', 2);
    assert.equal(calls.length, 2);
    for (const argv of calls) {
      assert.ok(!argv.join(' ').includes(token), 'no token in argv');
      assert.ok(argv.includes(`--user-data-dir=${join(home, 'chrome')}`));
      assert.ok(argv.includes('--class=maitre'));
    }
    const lounge = calls.find((c) => appUrl(c).pathname === '/')!;
    const small = calls.find((c) => appUrl(c).pathname === '/prompt.html')!;
    assert.equal(appUrl(lounge).origin, `http://127.0.0.1:${port}`);
    assert.match(appUrl(small).search, /^\?ticket=[0-9a-f]{64}$/);
    assert.ok(!lounge.some((a) => a.startsWith('--window-')), 'the lounge window keeps its own size');
    assert.ok(small.includes('--window-size=560,180'));
    assert.ok(small.includes('--window-position=680,450'));
    await assertTicketWorks(appUrl(lounge));
    await assertTicketWorks(appUrl(small));
    assert.deepEqual(fb.calls('systemctl'), []);
    assert.deepEqual(fb.calls('notify-send'), []);
  } finally {
    serve.child.kill('SIGTERM');
    await serve.exited;
    fb.cleanup();
    rmSync(home, { recursive: true, force: true });
  }
});

test('maitre open without a display prints a one-time URL and exits 1', { skip: NO_DISPLAY }, async () => {
  const home = mkdtempSync(join(tmpdir(), 'maitre-doors-'));
  const { fb, env } = doors(home);
  const serve = run(home, ['serve', '--port', '0']);
  try {
    const port = Number((await serve.line(/maitre serve: \S+:(\d+)\S*\n/))[1]);
    const open = run(home, ['open'], { ...env, DISPLAY: undefined, LC_ALL: 'pt_BR.UTF-8' });
    assert.equal(await open.exited, 1);
    // Quoted: pasted bare, the & before lang= would background the command.
    const m = /no display for a window; open '(http:\/\/127\.0\.0\.1:(\d+)\/\?ticket=[0-9a-f]{64}&lang=pt-BR)' within a minute/.exec(open.out());
    assert.ok(m, open.out());
    assert.equal(Number(m[2]), port);
    assert.ok(!open.out().includes(readInfo(home).token));
    await assertTicketWorks(new URL(m[1]!));
    assert.deepEqual(fb.calls('google-chrome'), []);
  } finally {
    serve.child.kill('SIGTERM');
    await serve.exited;
    fb.cleanup();
    rmSync(home, { recursive: true, force: true });
  }
});

test('maitre prompt that cannot start the lounge says so, also as a desktop notification', { skip: NO_DISPLAY }, async () => {
  const home = mkdtempSync(join(tmpdir(), 'maitre-doors-'));
  const { fb, env } = doors(home);
  try {
    mkdirSync(join(home, 'config', 'systemd', 'user'), { recursive: true });
    writeFileSync(join(home, 'config', 'systemd', 'user', 'maitre.service'), '# Managed by maitre setup\n');
    const p = run(home, ['prompt'], { ...env, MAITRE_LOUNGE_WAIT_MS: '2000' });
    assert.equal(await p.exited, 1);
    assert.equal(p.out(), 'maitre: the lounge did not start; see journalctl --user -u maitre\n');
    assert.deepEqual(fb.calls('systemctl'), [['--user', 'start', 'maitre']]);
    assert.deepEqual(fb.calls('notify-send'), [['maître', 'the lounge did not start; see journalctl --user -u maitre']]);
    assert.deepEqual(fb.calls('google-chrome'), []);
  } finally {
    fb.cleanup();
    rmSync(home, { recursive: true, force: true });
  }
});

test('maitre lounge opens its own window with a ticket and still prints its key URL', { skip: NO_DISPLAY }, async () => {
  const home = mkdtempSync(join(tmpdir(), 'maitre-doors-'));
  const { fb, env } = doors(home);
  const live = run(home, ['lounge', '--port', '0', '--lang', 'pt-BR'], env);
  try {
    const printed = new URL((await live.line(/maitre lounge: (\S+)\n/))[1]!);
    const { token } = readInfo(home);
    assert.equal(printed.searchParams.get('key'), token);
    const [argv] = await fb.waitCalls('google-chrome');
    assert.ok(argv && !argv.join(' ').includes(token), 'no token in argv');
    const url = appUrl(argv!);
    assert.equal(url.origin, printed.origin);
    assert.equal(url.searchParams.get('lang'), 'pt-BR');
    await assertTicketWorks(url);
  } finally {
    live.child.kill('SIGTERM');
    await live.exited;
    fb.cleanup();
    rmSync(home, { recursive: true, force: true });
  }
});

test('maitre lounge --demo opens its window with a ticket too', { skip: NO_DISPLAY }, async () => {
  const home = mkdtempSync(join(tmpdir(), 'maitre-doors-'));
  const { fb, env } = doors(home);
  const demo = run(home, ['lounge', '--demo', '--port', '0'], env);
  try {
    const printed = new URL((await demo.line(/maitre lounge: (\S+demo=1)\n/))[1]!);
    const key = printed.searchParams.get('key')!;
    const [argv] = await fb.waitCalls('google-chrome');
    assert.ok(argv && !argv.join(' ').includes(key), 'no key in argv');
    const url = appUrl(argv!);
    assert.equal(url.searchParams.get('demo'), '1');
    await assertTicketWorks(url);
  } finally {
    demo.child.kill('SIGTERM');
    await demo.exited;
    fb.cleanup();
    rmSync(home, { recursive: true, force: true });
  }
});

test('parseArgs parses room wake; HELP lists it; room run passes --resume through to claude', () => {
  assert.deepEqual(parseArgs(['room', 'wake', '--all-dead']), { cmd: 'room-wake-dead' });
  assert.deepEqual(parseArgs(['room', 'wake', 'Nf Bug']), { cmd: 'room-wake', room: 'Nf Bug' });
  for (const argv of [['room', 'wake'], ['room', 'wake', 'x', 'y'], ['room', 'wake', '-x']]) assert.equal(parseArgs(argv).cmd, 'usage', argv.join(' '));
  assert.match(HELP, /^ {2}maitre room wake <room>$/m);
  assert.match(HELP, /^ {2}room wake {5}\S/m);
  assert.deepEqual(parseArgs(['room', 'run', 'x', '--', '--model', 'sonnet', '--resume', 's1']), { cmd: 'room-run', room: 'x', extra: ['--model', 'sonnet', '--resume', 's1'] });
});

test('parseArgs parses stats and stats --days; bad values are usage; HELP lists it', () => {
  assert.deepEqual(parseArgs(['stats']), { cmd: 'stats', days: 90 });
  assert.deepEqual(parseArgs(['stats', '--days', '30']), { cmd: 'stats', days: 30 });
  for (const argv of [['stats', '--days', '0'], ['stats', '--days', '-1'], ['stats', '--days', '1.5'], ['stats', '--days', 'abc'], ['stats', '--days'], ['stats', 'x'], ['stats', '--days', '3', 'x'], ['stats', '--days', '99999999999999999999']]) {
    assert.deepEqual(parseArgs(argv), { cmd: 'usage', error: 'usage: maitre stats [--days <n>]' }, argv.join(' '));
  }
  assert.ok(HELP.includes('  maitre stats [--days <n>]'));
  assert.ok(HELP.includes('  stats         Print how closed rooms turned out, per task type and model (numbers only)'));
});

test('a failed history import prints its message, whatever was thrown, and exits 1', async () => {
  for (const [thrown, shown] of [[new Error('history.salt vanished; nothing imported'), 'history.salt vanished; nothing imported'], [null, 'null'], [undefined, 'undefined'], ['plain', 'plain']] as const) {
    const err: string[] = [];
    assert.equal(await runHistoryImport(() => Promise.reject(thrown), (l) => err.push(l)), 1);
    assert.deepEqual(err, [`maitre: ${shown}`]);
  }
  const err: string[] = [];
  assert.equal(await runHistoryImport(async () => undefined, (l) => err.push(l)), 0);
  assert.deepEqual(err, []);
});

test('parseArgs parses history import and its flags; bad values are usage; HELP lists it', () => {
  assert.deepEqual(parseArgs(['history', 'import']), { cmd: 'history-import', days: 90, dryRun: false, yes: false });
  assert.deepEqual(parseArgs(['history', 'import', '--yes', '--days', '7', '--dry-run']), { cmd: 'history-import', days: 7, dryRun: true, yes: true });
  assert.deepEqual(parseArgs(['history', 'import', '--dry-run']), { cmd: 'history-import', days: 90, dryRun: true, yes: false });
  const bad = [
    ['history'],
    ['history', 'export'],
    ['history', 'import', '--days', '0'],
    ['history', 'import', '--days', '-1'],
    ['history', 'import', '--days', '1.5'],
    ['history', 'import', '--days', 'abc'],
    ['history', 'import', '--days', '99999999999999999999'],
    ['history', 'import', '--days'],
    ['history', 'import', '--yes', '--yes'],
    ['history', 'import', '--dry-run', '--dry-run'],
    ['history', 'import', '--days', '3', '--days', '4'],
    ['history', 'import', '--force'],
    ['history', 'import', 'x'],
  ];
  for (const argv of bad) assert.deepEqual(parseArgs(argv), { cmd: 'usage', error: 'usage: maitre history import [--days <n>] [--dry-run] [--yes]' }, argv.join(' '));
  assert.ok(HELP.includes('  maitre history import [--days <n>] [--dry-run] [--yes]'));
  assert.ok(HELP.includes('  history import Import your own Claude Code sessions as context for stats (one Haiku call per new session)'));
});

const SESSION = '0a1b2c3d-0000-4000-8000-0000000000aa';
const LATER = '0a1b2c3d-0000-4000-8000-0000000000bb';

function fakeClaudeProc(root: string, pid: number, start: string): void {
  const p = join(root, String(pid));
  mkdirSync(join(p, 'fd'), { recursive: true });
  const fields = ['S', '1', ...Array.from({ length: 17 }, () => '0'), start, '0', '0'];
  writeFileSync(join(p, 'stat'), `${pid} (claude) ${fields.join(' ')}\n`);
  writeFileSync(join(p, 'status'), `Name:\tclaude\nUid:\t${process.getuid!()}\t${process.getuid!()}\t${process.getuid!()}\t${process.getuid!()}\n`);
  writeFileSync(join(p, 'cmdline'), 'claude\0');
  writeFileSync(join(p, 'environ'), 'PATH=/bin\0');
  symlinkSync(CLAUDE_EXE, join(p, 'exe'));
  symlinkSync('/dev/pts/9', join(p, 'fd', '0'));
}

test('maitre serve shows every Claude Code session: the registry scan at once and every 5 s, the hook route, and a replay after a restart', async () => {
  const home = mkdtempSync(join(tmpdir(), 'maitre-serve-sessions-'));
  const registry = join(home, 'claude-sessions');
  const proc = join(home, 'proc');
  fakeClaudeProc(proc, 4242, '555');
  writeEntry(registry, { pid: 4242, procStart: '555', sessionId: SESSION, cwd: '/w/api', status: 'busy', name: 'refactor the api' });
  const extra = { MAITRE_CLAUDE_SESSIONS_DIR: registry, MAITRE_PROC_DIR: proc };
  const state = async (port: number, token: string): Promise<{ room: string; state: string; outside?: { plugin: boolean } }[]> =>
    ((await (await fetch(`http://127.0.0.1:${port}/api/state`, { headers: { 'x-maitre-token': token } })).json()) as { rooms: { room: string; state: string; outside?: { plugin: boolean } }[] }).rooms;
  const until = async (cond: () => Promise<boolean>, ms: number): Promise<void> => {
    const end = Date.now() + ms;
    while (!(await cond())) {
      if (Date.now() > end) throw new Error('timed out');
      await new Promise((r) => setTimeout(r, 100));
    }
  };
  const first = run(home, ['serve', '--port', '0'], extra);
  let second: Running | undefined;
  try {
    const port = Number((await first.line(/maitre serve: \S+:(\d+)\S*\n/))[1]);
    const { token } = readInfo(home);
    const fig = (await state(port, token)).find((r) => r.room === `@${SESSION}`);
    assert.equal(fig?.state, 'work', 'listed by the first scan, before any hook line');
    assert.equal(fig?.outside?.plugin, false);

    const line = { session: SESSION, event: 'SessionStart', entrypoint: 'cli', cwd: '/w/api' };
    const hook = await postJson(port, '/api/hook', { 'x-maitre-token': token }, JSON.stringify({ v: 1, line }));
    assert.deepEqual(JSON.parse(hook.body), { kind: 'ok' });
    assert.equal((await state(port, token)).find((r) => r.room === `@${SESSION}`)?.outside?.plugin, true);
    assert.equal(readFileSync(join(home, 'state', 'sessions', SESSION, 'events.jsonl'), 'utf8').split('\n').filter((l) => l !== '').length, 1);

    fakeClaudeProc(proc, 4243, '777');
    writeEntry(registry, { pid: 4243, procStart: '777', sessionId: LATER, cwd: '/w/api', status: 'waiting', waitingFor: 'permission prompt' });
    await until(async () => (await state(port, token)).find((r) => r.room === `@${LATER}`)?.state === 'blocked', 20_000);

    first.child.kill('SIGTERM');
    assert.equal(await first.exited, STOPPED);
    writeEntry(registry, { pid: 4242, procStart: '555', sessionId: SESSION, cwd: '/w/api', status: 'idle' });
    second = run(home, ['serve', '--port', '0'], extra);
    const port2 = Number((await second.line(/maitre serve: \S+:(\d+)\S*\n/))[1]);
    const again = (await state(port2, readInfo(home).token)).find((r) => r.room === `@${SESSION}`);
    assert.equal(again?.outside?.plugin, true, 'the replayed line is folded again');
    assert.equal(again?.state, 'coffee');
  } finally {
    first.child.kill('SIGTERM');
    second?.child.kill('SIGTERM');
    await first.exited;
    await second?.exited;
    rmSync(home, { recursive: true, force: true });
  }
});

test('maitre serve wires the decision board: a lounge answer reaches the hook’s poll and closes the card', async () => {
  const home = mkdtempSync(join(tmpdir(), 'maitre-serve-decisions-'));
  const registry = join(home, 'claude-sessions');
  const proc = join(home, 'proc');
  fakeClaudeProc(proc, 4242, '555');
  writeEntry(registry, { pid: 4242, procStart: '555', sessionId: SESSION, cwd: '/w/api', status: 'busy' });
  const serve = run(home, ['serve', '--port', '0'], { MAITRE_CLAUDE_SESSIONS_DIR: registry, MAITRE_PROC_DIR: proc });
  try {
    const port = Number((await serve.line(/maitre serve: \S+:(\d+)\S*\n/))[1]);
    const auth = { 'x-maitre-token': readInfo(home).token };
    const block = async (): Promise<{ promptId?: string } | undefined> =>
      ((await (await fetch(`http://127.0.0.1:${port}/api/state`, { headers: auth })).json()) as { rooms: { room: string; block?: { promptId?: string } }[] }).rooms.find((r) => r.room === `@${SESSION}`)?.block;
    const line = { session: SESSION, event: 'PermissionRequest', entrypoint: 'cli', cwd: '/w/api', tool: 'Bash', input: { command: 'ls' } };
    const asked = JSON.parse((await postJson(port, '/api/hook', auth, JSON.stringify({ v: 1, line }))).body) as { kind: string; prompt?: string };
    assert.equal(asked.kind, 'ok');
    assert.ok(asked.prompt, 'a prompt id for a registry-listed session');
    assert.equal((await block())?.promptId, asked.prompt, 'the card offers the buttons while the prompt is open');
    const poll = fetch(`http://127.0.0.1:${port}/api/hook/decision?session=${SESSION}&prompt=${asked.prompt}`, { headers: auth }).then((r) => r.json());
    const answered = await postJson(port, `/api/sessions/${SESSION}/answer`, auth, JSON.stringify({ prompt: asked.prompt, choice: 'yes-once' }));
    assert.deepEqual(JSON.parse(answered.body), { kind: 'ok', lines: ['answered'] });
    assert.deepEqual(await poll, { kind: 'decision', decision: { behavior: 'allow' } });
    assert.equal(await block(), undefined, 'delivered: the card is closed');
  } finally {
    serve.child.kill('SIGTERM');
    await serve.exited;
    rmSync(home, { recursive: true, force: true });
  }
});

test('maitre pass status: with no jobs it says so, then lists each project with a pass config', () => {
  const home = mkdtempSync(join(tmpdir(), 'maitre-pass-status-'));
  try {
    const env = { PATH: process.env.PATH ?? '', MAITRE_HOME: home };
    const run = () => spawnSync(process.execPath, [MAITRE, 'pass', 'status'], { env, encoding: 'utf8' });
    const none = run();
    assert.equal(none.status, 0, none.stderr);
    assert.equal(none.stdout, 'no open pass jobs\n');
    writeFileSync(
      join(home, 'config.json'),
      JSON.stringify({ roots: [], projects: { zeta: { pass: { enabled: true, autoMerge: true } }, alpha: { pass: {} }, plain: { base: 'main' } }, pass: { verifiers: 3 } }),
    );
    const r = run();
    assert.equal(r.status, 0, r.stderr);
    assert.equal(r.stdout, 'no open pass jobs\nalpha: enabled off, autoMerge off, verifiers 3\nzeta: enabled on, autoMerge on, verifiers 3\n');
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('maitre pass status: a broken config.json is reported without a stack trace, and project names are sanitized', () => {
  const home = mkdtempSync(join(tmpdir(), 'maitre-pass-status-'));
  try {
    const env = { PATH: process.env.PATH ?? '', MAITRE_HOME: home };
    const run = () => spawnSync(process.execPath, [MAITRE, 'pass', 'status'], { env, encoding: 'utf8' });
    writeFileSync(join(home, 'config.json'), '{ nope');
    const bad = run();
    assert.equal(bad.status, 1);
    assert.equal(bad.stdout, 'no open pass jobs\n');
    assert.match(bad.stderr, /^maitre: cannot read .*config\.json/);
    assert.doesNotMatch(bad.stderr, /\n\s+at /);
    writeFileSync(join(home, 'config.json'), JSON.stringify({ roots: [], projects: { 'a\nfake: enabled on': { pass: {} } } }));
    const r = run();
    assert.equal(r.stdout.split('\n').length, 3, r.stdout);
    assert.doesNotMatch(r.stdout, /\nfake/);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('room send to a busy room that ends unconfirmed exits 4, and the help says so', async () => {
  const sb = herdrSandbox();
  try {
    await openRoom({ name: 'x', model: 'sonnet', taskType: 'change', brief: 'x' }, process.env, { trustTimeoutMs: 120_000, pollMs: 10 });
    const s = sb.state();
    s.panes['w1:p1']!.agent = 'working';
    sb.setState(s);
    const r = spawnSync(process.execPath, [MAITRE, 'room', 'send', 'x', 'later'], {
      env: { ...sb.env, FAKE_HERDR_PROMPT_HOOK: '0', MAITRE_SEND_CONFIRM_MS: '300' },
      encoding: 'utf8',
    });
    assert.equal(r.status, 4, r.stderr);
    assert.match(HELP, /room send .*exit 3 .*4 /);
  } finally {
    sb.restore();
  }
});

test('start warnings wait for Enter only when herdr is about to take a TTY', async () => {
  const waits = async (warnings: string[], tty: boolean, env: NodeJS.ProcessEnv = {}) => {
    let n = 0;
    await pauseForWarnings(warnings, { stdin: tty, stdout: tty }, env, async () => void n++);
    return n;
  };
  assert.equal(await waits(['a', 'b'], true), 1);
  assert.equal(await waits(['a'], false), 0);
  assert.equal(await waits([], true), 0);
  assert.equal(await waits(['a'], true, { HERDR_ENV: '1' }), 0);
  for (const tty of [{ stdin: true, stdout: false }, { stdin: false, stdout: true }]) {
    await pauseForWarnings(['a'], tty, {}, async () => assert.fail('waited without a TTY'));
  }
});
