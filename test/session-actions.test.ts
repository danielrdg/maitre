import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:net';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import type { EnvName, OutsideSession } from '../src/outside.js';
import {
  CANNOT_MESSAGE, NOT_RUNNING, NOT_SUBMITTED, NOT_TYPED, REFUSE_BACKSLASH, REFUSE_BANG, REFUSE_BUSY, REFUSE_CR, REFUSE_DRAFT, REFUSE_HIDDEN, REFUSE_IN_MODE, REFUSE_PROMPT_UNKNOWN, REFUSE_SLASH,
  REFUSE_WAITING, TYPED, TYPED_UNCONFIRMED, actionsFor, herdrTarget, openOutside, tmuxTarget, typeFollowUp,
  type FollowUp, type FollowUpDeps, type TranscriptReader,
} from '../src/session-actions.js';
import { fakeBin } from './fake-bin.js';
import { box, fakeTmux, suggestionBox, type FakeTmux } from './fake-tmux.js';
import { herdrSandbox } from './herdr-sandbox.js';

const UID = process.getuid?.() ?? 1000;
const SESSION = '0a1b2c3d-0000-4000-8000-000000000001';
const HERDR_SOCK = '/h/.config/herdr/sessions/maitre-other/herdr.sock';

const made: string[] = [];
const servers: Server[] = [];
after(async () => {
  for (const s of servers) s.close();
  for (const d of made) rmSync(d, { recursive: true, force: true });
});

function tmp(): string {
  const d = mkdtempSync(join(tmpdir(), 'mt-act-'));
  made.push(d);
  return d;
}

function facts(env: Partial<Record<EnvName, string>>, extra: Partial<OutsideSession> = {}): OutsideSession {
  return { session: SESSION, pid: 4242, procStart: '100', host: 'terminal', entrypoint: 'cli', cwd: '/w/api', addDirs: [], status: 'idle', env, pids: 1, ...extra };
}

async function listen(path: string, onData: (chunk: string, end: () => void) => void = () => {}): Promise<Server> {
  const server = createServer((c) => {
    c.setEncoding('utf8');
    c.on('data', (d: string) => onData(d, () => c.end()));
    c.on('error', () => {});
  });
  servers.push(server);
  await new Promise<void>((ok) => server.listen(path, ok));
  return server;
}

test('herdrTarget reads the pane and the session from the env (rule from Step 1)', () => {
  const ok = facts({ HERDR_PANE_ID: 'w2:p1', HERDR_SOCKET_PATH: HERDR_SOCK }, { host: 'herdr' });
  assert.deepEqual(herdrTarget(ok), { pane: 'w2:p1', session: 'maitre-other' });
  const no = (env: Partial<Record<EnvName, string>>) => assert.equal(herdrTarget(facts(env, { host: 'herdr' })), undefined, JSON.stringify(env));
  no({ HERDR_PANE_ID: 'w2:p1' });
  no({ HERDR_SOCKET_PATH: HERDR_SOCK });
  no({ HERDR_PANE_ID: '-w2', HERDR_SOCKET_PATH: HERDR_SOCK });
  no({ HERDR_PANE_ID: 'w2 p1', HERDR_SOCKET_PATH: HERDR_SOCK });
  no({ HERDR_PANE_ID: '', HERDR_SOCKET_PATH: HERDR_SOCK });
  no({ HERDR_PANE_ID: 'w2:p1', HERDR_SOCKET_PATH: 'sessions/maitre-other/herdr.sock' });
  no({ HERDR_PANE_ID: 'w2:p1', HERDR_SOCKET_PATH: '/h/.config/herdr/herdr.sock' });
  no({ HERDR_PANE_ID: 'w2:p1', HERDR_SOCKET_PATH: '/h/.config/herdr/sessions/-x/herdr.sock' });
  no({ HERDR_PANE_ID: 'w2:p1', HERDR_SOCKET_PATH: '/h/.config/herdr/sessions/../herdr.sock' });
  no({ HERDR_PANE_ID: 'w2:p1', HERDR_SOCKET_PATH: '/h/.config/herdr/sessions/maitre-other/other.sock' });
  no({ HERDR_PANE_ID: 'w2:p1', HERDR_SOCKET_PATH: '/h/.config/herdr/sessions/maitre\nx/herdr.sock' });
});

test('tmuxTarget needs an absolute socket and a %n pane', () => {
  const t = (TMUX: string | undefined, TMUX_PANE: string | undefined) => tmuxTarget(facts({ ...(TMUX !== undefined ? { TMUX } : {}), ...(TMUX_PANE !== undefined ? { TMUX_PANE } : {}) }, { host: 'tmux' }));
  assert.deepEqual(t('/tmp/tmux-1000/default,1234,0', '%3'), { pane: '%3', socket: '/tmp/tmux-1000/default' });
  assert.deepEqual(t('/tmp/a,b/s,12,3', '%0'), { pane: '%0', socket: '/tmp/a,b/s' }, 'the socket path may hold commas: parsed from the right');
  assert.equal(t('tmux-1000/default,1234,0', '%3'), undefined, 'relative socket');
  assert.equal(t('/tmp/s,1234', '%3'), undefined, 'no session index');
  assert.equal(t('/tmp/s,x,0', '%3'), undefined, 'pid not a number');
  assert.equal(t('/tmp/s\n,1,0', '%3'), undefined, 'control character');
  assert.equal(t('/tmp/s,1,0', '3'), undefined);
  assert.equal(t('/tmp/s,1,0', '%'), undefined);
  assert.equal(t('/tmp/s,1,0', '%3;x'), undefined);
  assert.equal(t('/tmp/s,1,0', '-t'), undefined);
  assert.equal(t('/tmp/s,1,0', undefined), undefined);
  assert.equal(t(undefined, '%3'), undefined);
});

function sandboxEnv(extra: NodeJS.ProcessEnv = {}): { fb: ReturnType<typeof fakeBin>; env: NodeJS.ProcessEnv } {
  const fb = fakeBin();
  fb.add('x-terminal-emulator');
  const env: NodeJS.ProcessEnv = { HOME: tmp(), DISPLAY: ':99', PATH: [fb.bin, extra.PATH].filter((p): p is string => p !== undefined).join(delimiter) };
  return { fb, env };
}

test('openOutside focuses the herdr tab and opens a terminal on that herdr session', async () => {
  const sb = herdrSandbox();
  const { fb, env } = sandboxEnv({ PATH: sb.bin });
  try {
    sb.setState({ next: 3, workspaces: { w2: { label: 'x' } }, panes: { 'w2:p1': { ws: 'w2', agent: 'idle' } } });
    const spawned: { cmd: string; args: string[]; env: NodeJS.ProcessEnv }[] = [];
    const f = facts({ HERDR_PANE_ID: 'w2:p1', HERDR_SOCKET_PATH: HERDR_SOCK }, { host: 'herdr' });
    const res = await openOutside(f, { ...env, HERDR_PANE_ID: 'w9:p9', TMUX: '/x,1,0' }, { spawnTerminal: (c, e) => void spawned.push({ ...c, env: e }) });
    assert.deepEqual(res, { ok: true });
    const log = readFileSync(sb.log, 'utf8').trim().split('\n').map((l) => JSON.parse(l) as string[]);
    assert.deepEqual(log.at(-2), ['--session', 'maitre-other', 'pane', 'get', 'w2:p1']);
    assert.deepEqual(log.at(-1), ['--session', 'maitre-other', 'tab', 'focus', 'w2:t1']);
    assert.equal(spawned.length, 1);
    const c = spawned[0]!;
    assert.match(c.cmd, /x-terminal-emulator$/);
    assert.equal(c.args[0], '-e');
    assert.match(c.args.at(-3)!, /\/herdr$/);
    assert.deepEqual(c.args.slice(-2), ['--session', 'maitre-other']);
    for (const k of ['HERDR_PANE_ID', 'HERDR_SOCKET_PATH', 'TMUX', 'TMUX_PANE']) assert.equal(c.env[k], undefined, `${k} is not handed to the new terminal`);
    assert.equal(c.env.DISPLAY, ':99');
  } finally {
    fb.cleanup();
    sb.restore();
  }
});

test('openOutside on herdr: a pane that is gone is not running, no display is 503, and neither opens a terminal', async () => {
  const sb = herdrSandbox();
  const { fb, env } = sandboxEnv({ PATH: sb.bin });
  try {
    sb.setState({ next: 1, workspaces: {}, panes: {} });
    const spawned: unknown[] = [];
    const deps = { spawnTerminal: () => void spawned.push(1) };
    const f = facts({ HERDR_PANE_ID: 'w2:p1', HERDR_SOCKET_PATH: HERDR_SOCK }, { host: 'herdr' });
    assert.deepEqual(await openOutside(f, env, deps), { ok: false, status: 409, message: 'not running' });
    sb.setState({ next: 3, workspaces: { w2: { label: 'x' } }, panes: { 'w2:p1': { ws: 'w2', agent: 'idle' } } });
    const before = readFileSync(sb.log, 'utf8');
    const { DISPLAY: _d, ...noDisplay } = env;
    const r = await openOutside(f, { ...noDisplay, PATH: fb.bin, XDG_RUNTIME_DIR: tmp() }, deps);
    assert.deepEqual(r, { ok: false, status: 503, message: 'no display; run maitre in a terminal' });
    assert.equal(readFileSync(sb.log, 'utf8'), before, 'no display: the tab is not focused either');
    assert.deepEqual(spawned, []);
  } finally {
    fb.cleanup();
    sb.restore();
  }
});

async function tmuxSocket(): Promise<string> {
  const sock = join(tmp(), 't');
  await listen(sock);
  return sock;
}

test('openOutside on tmux selects the pane, then attaches', async () => {
  const { fb, env } = sandboxEnv();
  try {
    fb.add('tmux');
    const sock = await tmuxSocket();
    const spawned: { cmd: string; args: string[]; env: NodeJS.ProcessEnv }[] = [];
    const f = facts({ TMUX: `${sock},77,0`, TMUX_PANE: '%3' }, { host: 'tmux' });
    const res = await openOutside(f, { ...env, TMUX: '/other,1,0', TMUX_PANE: '%9' }, { spawnTerminal: (c, e) => void spawned.push({ ...c, env: e }) });
    assert.deepEqual(res, { ok: true });
    assert.deepEqual(fb.calls('tmux'), [
      ['-S', sock, 'select-window', '-t', '%3'],
      ['-S', sock, 'select-pane', '-t', '%3'],
    ]);
    assert.equal(spawned.length, 1);
    const c = spawned[0]!;
    assert.equal(c.args[0], '-e');
    assert.deepEqual(c.args.slice(1), ['tmux', '-S', sock, 'attach-session', '-t', '%3']);
    assert.equal(c.env.TMUX, undefined);
    assert.equal(c.env.TMUX_PANE, undefined);
  } finally {
    fb.cleanup();
  }
});

test('openOutside on tmux: a pane that is gone is not running and opens nothing', async () => {
  const { fb, env } = sandboxEnv();
  try {
    fb.add('tmux', { exit: 1 });
    const sock = await tmuxSocket();
    const spawned: unknown[] = [];
    const f = facts({ TMUX: `${sock},77,0`, TMUX_PANE: '%3' }, { host: 'tmux' });
    assert.deepEqual(await openOutside(f, env, { spawnTerminal: () => void spawned.push(1) }), { ok: false, status: 409, message: 'not running' });
    assert.deepEqual(fb.calls('tmux'), [['-S', sock, 'select-window', '-t', '%3']], 'select-pane is not tried after select-window failed');
    assert.deepEqual(spawned, []);
  } finally {
    fb.cleanup();
  }
});

test('openOutside on tmux never calls tmux on a socket that is a file or another user’s', async () => {
  const { fb, env } = sandboxEnv();
  try {
    fb.add('tmux');
    const dir = tmp();
    writeFileSync(join(dir, 'file'), 'x');
    const real = await tmuxSocket();
    const spawned: unknown[] = [];
    const deps = { spawnTerminal: () => void spawned.push(1), uid: UID };
    const file = facts({ TMUX: `${join(dir, 'file')},77,0`, TMUX_PANE: '%3' }, { host: 'tmux' });
    assert.deepEqual(await openOutside(file, env, deps), { ok: false, status: 409, message: 'cannot open this session from the lounge' });
    symlinkSync(real, join(dir, 'link'));
    const link = facts({ TMUX: `${join(dir, 'link')},77,0`, TMUX_PANE: '%3' }, { host: 'tmux' });
    assert.equal((await openOutside(link, env, deps)).ok, false, 'a symlink');
    const missing = facts({ TMUX: `${join(dir, 'missing')},77,0`, TMUX_PANE: '%3' }, { host: 'tmux' });
    assert.equal((await openOutside(missing, env, deps)).ok, false);
    const theirs = facts({ TMUX: `${real},77,0`, TMUX_PANE: '%3' }, { host: 'tmux' });
    assert.deepEqual(await openOutside(theirs, env, { ...deps, uid: UID + 1 }), { ok: false, status: 409, message: 'cannot open this session from the lounge' });
    assert.deepEqual(fb.calls('tmux'), [], 'no tmux call on any of them');
    assert.deepEqual(spawned, []);
    assert.equal((await openOutside(theirs, env, deps)).ok, true, 'the same socket with the right owner opens');
    assert.equal(fb.calls('tmux').length, 2);
  } finally {
    fb.cleanup();
  }
});

test('openOutside refuses what has no target', async () => {
  const { fb, env } = sandboxEnv();
  try {
    const spawned: unknown[] = [];
    const deps = { spawnTerminal: () => void spawned.push(1) };
    for (const f of [facts({ HERDR_PANE_ID: 'w2:p1', HERDR_SOCKET_PATH: HERDR_SOCK }, { host: 'herdr', pids: 2 }), facts({}, { host: 'terminal' }), facts({}, { host: 'desktop' }), facts({ TMUX: '/s,1,0' }, { host: 'tmux' }), facts({ HERDR_PANE_ID: 'w1:p1' }, { host: 'herdr' })]) {
      const r = await openOutside(f, env, deps);
      assert.equal(r.ok, false);
      assert.ok(!r.ok && r.status === 409);
    }
    assert.deepEqual(spawned, []);
  } finally {
    fb.cleanup();
  }
});

test('actionsFor offers only what was verified and what the facts support', async () => {
  const dir = tmp();
  const sock = join(dir, 's');
  await listen(sock);
  const env: NodeJS.ProcessEnv = {};
  const herdrEnv = { HERDR_PANE_ID: 'w2:p1', HERDR_SOCKET_PATH: HERDR_SOCK } as const;
  const tmuxEnv = { TMUX: `${await tmuxSocket()},77,0`, TMUX_PANE: '%3' } as const;
  assert.deepEqual(actionsFor(facts(herdrEnv, { host: 'herdr' }), env), { open: 'herdr', message: true });
  assert.deepEqual(actionsFor(facts(tmuxEnv, { host: 'tmux' }), env), { open: 'tmux', message: true });
  assert.deepEqual(actionsFor(facts(herdrEnv, { host: 'herdr', messagingSocket: sock }), env), { open: 'herdr', message: true }, 'a messaging socket changes nothing');
  assert.deepEqual(actionsFor(facts({}, { host: 'terminal', messagingSocket: sock }), env), {}, 'a plain terminal has no pane to type into');
  assert.deepEqual(actionsFor(facts({}, { host: 'desktop', entrypoint: 'claude-desktop', messagingSocket: sock }), env), {}, 'the desktop app is answered in the app');
  assert.deepEqual(actionsFor(facts({ HERDR_PANE_ID: 'w2:p1' }, { host: 'herdr' }), env), {}, 'herdr without a session named by its socket');
  assert.deepEqual(actionsFor(facts({ ...herdrEnv, ...tmuxEnv }, { host: 'tmux' }), env), { open: 'tmux', message: true }, 'the host the registry facts name decides');
  assert.deepEqual(actionsFor(facts(herdrEnv, { host: 'tmux' }), env), {}, 'tmux host without tmux env');
  assert.deepEqual(actionsFor(facts(tmuxEnv, { host: 'tmux' }), env, UID + 1), {}, 'a tmux socket of another owner');
  assert.deepEqual(actionsFor(facts({ TMUX: `${join(dir, 'nope')},77,0`, TMUX_PANE: '%3' }, { host: 'tmux' }), env), {}, 'no socket at that path');
  assert.deepEqual(actionsFor(facts(herdrEnv, { host: 'herdr', pids: 2 }), env), {}, 'two live processes for one session id: nothing is offered');
  assert.deepEqual(actionsFor(facts(herdrEnv, { host: 'herdr', pids: 0 }), env), {});
});

// --- typeFollowUp ---

const TEXT = 'ok, go ahead with the second option';
const NOW = 1_000_000;

interface Clock {
  t: number;
  now(): number;
  sleep(ms: number): Promise<void>;
  // Runs once the clock passes `at` ms after the start.
  on(at: number, fn: () => void): void;
}

function clock(): Clock {
  const c = { t: NOW, timers: [] as { at: number; fn: () => void }[] };
  return {
    get t() {
      return c.t;
    },
    now: () => c.t,
    sleep: async (ms) => {
      c.t += ms;
      for (const x of c.timers.filter((y) => y.at <= c.t)) {
        c.timers.splice(c.timers.indexOf(x), 1);
        x.fn();
      }
    },
    on: (at, fn) => void c.timers.push({ at: NOW + at, fn }),
  } as Clock;
}

// A transcript held in memory: an offset is a line count.
function memoryTranscript(initial: object[] = []): { lines: string[]; reader: TranscriptReader; add(o: object): void } {
  const lines = initial.map((o) => JSON.stringify(o));
  return {
    lines,
    reader: { path: () => '/t/session.jsonl', size: () => lines.length, since: (_p, from) => lines.slice(from) },
    add: (o) => void lines.push(JSON.stringify(o)),
  };
}

const human = (text: string, extra: object = {}): object => ({ type: 'user', isSidechain: false, origin: { kind: 'human' }, promptSource: 'typed', message: { role: 'user', content: text }, ...extra });

interface Rig {
  deps: FollowUpDeps;
  clock: Clock;
  transcript: ReturnType<typeof memoryTranscript>;
  registry: { status: string; waitingFor?: string; pids: number } | undefined;
  blocked: boolean;
  hook: { text: string; at: number }[];
}

function rig(env: NodeJS.ProcessEnv, extra: Partial<FollowUpDeps> = {}): Rig {
  const c = clock();
  const transcript = memoryTranscript([human('an earlier message')]);
  const r: Rig = { clock: c, transcript, registry: { status: 'idle', pids: 1 }, blocked: false, hook: [], deps: undefined as never };
  r.deps = {
    env,
    uid: UID,
    registry: () => r.registry,
    blocked: () => r.blocked,
    transcript: transcript.reader,
    hookSeen: (text, since) => r.hook.some((h) => h.text === text && h.at >= since),
    now: c.now,
    sleep: c.sleep,
    confirmMs: 4_000,
    pollMs: 250,
    ...extra,
  };
  return r;
}

async function tmuxFollowRig(): Promise<{ fx: FakeTmux; r: Rig; f: OutsideSession; sock: string }> {
  const fx = fakeTmux();
  const sock = await tmuxSocket();
  fx.setScreen(box());
  const f = facts({ TMUX: `${sock},77,0`, TMUX_PANE: '%3' }, { host: 'tmux' });
  return { fx, r: rig({ PATH: fx.bin }), f, sock };
}

const READ_ONLY = ['display-message', 'capture-pane'];

test('typeFollowUp on tmux: the text goes to a buffer on stdin, is pasted raw into the pane, then Enter; nothing but stdin holds the text', async () => {
  const { fx, r, f, sock } = await tmuxFollowRig();
  try {
    const text = '-n first line\nsecond line;';
    r.clock.on(1_000, () => r.transcript.add(human(text)));
    assert.deepEqual(await typeFollowUp(f, text, r.deps), { kind: 'ok', lines: [TYPED] });
    const calls = fx.calls();
    assert.deepEqual(calls.map((c) => c.argv.slice(0, 3)), [
      ['-S', sock, 'display-message'],
      ['-S', sock, 'capture-pane'],
      ['-S', sock, 'load-buffer'],
      ['-S', sock, 'paste-buffer'],
      ['-S', sock, 'send-keys'],
    ]);
    assert.deepEqual(calls[0]!.argv.slice(3), ['-p', '-t', '%3', '#{pane_in_mode}']);
    assert.deepEqual(calls[1]!.argv.slice(3), ['-p', '-e', '-t', '%3']);
    const load = calls[2]!;
    const buffer = load.argv[load.argv.indexOf('-b') + 1]!;
    assert.match(buffer, /^maitre-[0-9a-f]{8,}$/);
    assert.deepEqual(load.argv.slice(3), ['-b', buffer, '-']);
    assert.equal(load.stdin, text, 'the text arrives on stdin, byte for byte');
    assert.deepEqual(calls[3]!.argv.slice(3), ['-r', '-d', '-b', buffer, '-t', '%3']);
    assert.deepEqual(calls[4]!.argv.slice(3), ['-t', '%3', 'Enter']);
    for (const c of calls) assert.ok(!c.argv.some((a) => a.includes('first line') || a.includes('second line')), `no argv holds the text: ${c.argv.join(' ')}`);
    assert.ok(r.clock.t - NOW < 4_000, 'confirmed before the window ended');
  } finally {
    fx.cleanup();
  }
});

test('typeFollowUp on tmux: two sends use two buffers', async () => {
  const { fx, r, f } = await tmuxFollowRig();
  try {
    r.transcript.add(human('a'));
    r.clock.on(100, () => r.transcript.add(human('a')));
    await typeFollowUp(f, 'a', r.deps);
    await typeFollowUp(f, 'a', r.deps);
    const names = fx.calls().filter((c) => c.argv[2] === 'load-buffer').map((c) => c.argv[c.argv.indexOf('-b') + 1]);
    assert.equal(names.length, 2);
    assert.notEqual(names[0], names[1]);
  } finally {
    fx.cleanup();
  }
});

test('typeFollowUp on tmux: a grey suggestion on the prompt line is not a draft', async () => {
  const { fx, r, f } = await tmuxFollowRig();
  try {
    fx.setScreen(suggestionBox('Try "refactor <filepath>"'));
    r.clock.on(500, () => r.transcript.add(human(TEXT)));
    assert.deepEqual(await typeFollowUp(f, TEXT, r.deps), { kind: 'ok', lines: [TYPED] });
    assert.deepEqual(fx.subs(), ['display-message', 'capture-pane', 'load-buffer', 'paste-buffer', 'send-keys']);
  } finally {
    fx.cleanup();
  }
});

const refused = (message: string, status = 409): FollowUp => ({ kind: 'refused', status, message });

test('typeFollowUp on tmux refuses, and sends nothing, for each check that fails', async () => {
  const cases: [string, (r: Rig, fx: FakeTmux) => void, string, string, string[]][] = [
    ['busy', (r) => void (r.registry = { status: 'busy', pids: 1 }), TEXT, REFUSE_BUSY, []],
    ['shell', (r) => void (r.registry = { status: 'shell', pids: 1 }), TEXT, REFUSE_BUSY, []],
    ['unknown status', (r) => void (r.registry = { status: 'unknown', pids: 1 }), TEXT, REFUSE_BUSY, []],
    ['waiting', (r) => void (r.registry = { status: 'waiting', waitingFor: 'permission prompt', pids: 1 }), TEXT, REFUSE_WAITING, []],
    ['idle but waitingFor set', (r) => void (r.registry = { status: 'idle', waitingFor: 'input needed', pids: 1 }), TEXT, REFUSE_WAITING, []],
    ['the registry no longer lists it', (r) => void (r.registry = undefined), TEXT, NOT_RUNNING, []],
    ['two live processes now', (r) => void (r.registry = { status: 'idle', pids: 2 }), TEXT, CANNOT_MESSAGE, []],
    ['a block in the store', (r) => void (r.blocked = true), TEXT, REFUSE_WAITING, []],
    ['pane in a mode', (_r, fx) => fx.setInMode('1'), TEXT, REFUSE_IN_MODE, READ_ONLY.slice(0, 1)],
    ['a half-typed draft', (_r, fx) => fx.setScreen(box('my own half-typed')), TEXT, REFUSE_DRAFT, READ_ONLY],
    ['no input box on screen', (_r, fx) => fx.setScreen(' Do you want to proceed?\n ❯ 1. Yes\n   2. No\n'), TEXT, REFUSE_PROMPT_UNKNOWN, READ_ONLY],
    ['vim mode', (_r, fx) => fx.setScreen(`${box()}  -- INSERT --\n`), TEXT, REFUSE_PROMPT_UNKNOWN, READ_ONLY],
    ['a leading !', () => {}, '!rm -rf x', REFUSE_BANG, []],
    ['a leading ! after spaces', () => {}, '  !ls', REFUSE_BANG, []],
    ['a carriage return', () => {}, 'one\rtwo', REFUSE_CR, []],
    ['a trailing backslash', () => {}, 'one two\\', REFUSE_BACKSLASH, []],
    ['a trailing backslash before a newline', () => {}, 'one two\\\n', REFUSE_BACKSLASH, []],
    ['a leading /', () => {}, '/compact', REFUSE_SLASH, []],
    ['hidden characters', () => {}, 'a\u202eb', REFUSE_HIDDEN, []],
  ];
  for (const [name, setup, text, message, expected] of cases) {
    const { fx, r, f } = await tmuxFollowRig();
    try {
      setup(r, fx);
      assert.deepEqual(await typeFollowUp(f, text, r.deps), refused(message, [REFUSE_BANG, REFUSE_CR, REFUSE_BACKSLASH, REFUSE_SLASH, REFUSE_HIDDEN].includes(message) ? 400 : 409), name);
      assert.deepEqual(fx.subs(), expected, `${name}: only reads, never a keystroke`);
    } finally {
      fx.cleanup();
    }
  }
});

test('typeFollowUp refuses a desktop session, a plain terminal, two pids and a target that fails its rules, before any call', async () => {
  const fx = fakeTmux();
  try {
    const r = rig({ PATH: fx.bin });
    const sock = await tmuxSocket();
    const tmuxEnv = { TMUX: `${sock},77,0`, TMUX_PANE: '%3' } as const;
    const bad: [string, OutsideSession][] = [
      ['desktop', facts(tmuxEnv, { host: 'desktop', entrypoint: 'claude-desktop' })],
      ['terminal', facts({}, { host: 'terminal' })],
      ['two pids', facts(tmuxEnv, { host: 'tmux', pids: 2 })],
      ['no pane', facts({ TMUX: `${sock},77,0` }, { host: 'tmux' })],
      ['a socket of another owner', facts(tmuxEnv, { host: 'tmux' })],
    ];
    for (const [name, f] of bad) {
      const deps = name === 'a socket of another owner' ? { ...r.deps, uid: UID + 1 } : r.deps;
      assert.deepEqual(await typeFollowUp(f, TEXT, deps), refused(CANNOT_MESSAGE), name);
    }
    assert.deepEqual(fx.calls(), [], 'no tmux call at all');
  } finally {
    fx.cleanup();
  }
});

test('typeFollowUp: delivery is confirmed by the transcript, by the hook, and not by anything else', async () => {
  const seen = async (arrange: (r: Rig) => void): Promise<{ res: FollowUp; r: Rig; enters: number }> => {
    const { fx, r, f } = await tmuxFollowRig();
    try {
      arrange(r);
      const res = await typeFollowUp(f, TEXT, r.deps);
      return { res, r, enters: fx.calls().filter((c) => c.argv[2] === 'send-keys').length };
    } finally {
      fx.cleanup();
    }
  };
  const ok = { kind: 'ok', lines: [TYPED] };
  const unconfirmed = { kind: 'ok', lines: [TYPED_UNCONFIRMED] };

  const byTranscript = await seen((r) => r.clock.on(1_500, () => r.transcript.add(human(TEXT))));
  assert.deepEqual(byTranscript.res, ok);
  assert.ok(byTranscript.r.clock.t - NOW >= 1_500 && byTranscript.r.clock.t - NOW < 2_500, 'it stops waiting once the line is there');

  const byArrayContent = await seen((r) => r.clock.on(300, () => r.transcript.add(human('', { message: { role: 'user', content: [{ type: 'text', text: TEXT }] } }))));
  assert.deepEqual(byArrayContent.res, ok);

  const byHook = await seen((r) => r.clock.on(700, () => r.hook.push({ text: TEXT, at: r.clock.t })));
  assert.deepEqual(byHook.res, ok);

  const nothing = await seen(() => {});
  assert.deepEqual(nothing.res, unconfirmed);
  assert.ok(nothing.r.clock.t - NOW >= 4_000, 'it waited the whole window');
  assert.equal(nothing.enters, 1, 'Enter is never pressed again');

  const before = await seen((r) => r.transcript.lines.push(JSON.stringify(human(TEXT))));
  assert.deepEqual(before.res, unconfirmed, 'the same text sent earlier is not this delivery');

  const hookBefore = await seen((r) => r.hook.push({ text: TEXT, at: NOW - 1 }));
  assert.deepEqual(hookBefore.res, unconfirmed, 'a hook line from before the typing is not this delivery');

  const peer = await seen((r) => r.clock.on(100, () => r.transcript.add(human(TEXT, { origin: { kind: 'peer', from: 'unknown' }, promptSource: 'system' }))));
  assert.deepEqual(peer.res, unconfirmed, 'a peer message with the same text is not the user');

  const meta = await seen((r) => r.clock.on(100, () => r.transcript.add(human(TEXT, { isMeta: true }))));
  assert.deepEqual(meta.res, unconfirmed);

  const other = await seen((r) => r.clock.on(100, () => r.transcript.add(human(`${TEXT} and more`))));
  assert.deepEqual(other.res, unconfirmed, 'only the exact text counts');

  const assistant = await seen((r) => r.clock.on(100, () => r.transcript.add({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: TEXT }] } })));
  assert.deepEqual(assistant.res, unconfirmed);
});

test('typeFollowUp: the confirmation window starts after the typing, however long the typing took', async () => {
  const { fx, r, f } = await tmuxFollowRig();
  try {
    const plain = r.deps.now!;
    r.deps.now = () => plain() + (fx.subs().includes('send-keys') ? 10_000 : 0);
    r.clock.on(500, () => r.transcript.add(human(TEXT)));
    assert.deepEqual(await typeFollowUp(f, TEXT, r.deps), { kind: 'ok', lines: [TYPED] });
  } finally {
    fx.cleanup();
  }
});

test('typeFollowUp: a transcript that did not exist before the typing counts from its first line', async () => {
  const { fx, r, f } = await tmuxFollowRig();
  try {
    let path: string | undefined;
    const lines: string[] = [];
    r.deps.transcript = { path: () => path, size: () => 0, since: (_p, from) => lines.slice(from) };
    r.clock.on(600, () => {
      path = '/t/new.jsonl';
      lines.push(JSON.stringify(human(TEXT)));
    });
    assert.deepEqual(await typeFollowUp(f, TEXT, r.deps), { kind: 'ok', lines: [TYPED] });
  } finally {
    fx.cleanup();
  }
});

test('typeFollowUp on tmux: a failed load or paste types nothing; a failed Enter says the text is in the terminal', async () => {
  for (const sub of ['load-buffer', 'paste-buffer']) {
    const { fx, r, f } = await tmuxFollowRig();
    try {
      fx.failOn(sub);
      assert.deepEqual(await typeFollowUp(f, TEXT, r.deps), refused(NOT_TYPED, 502), sub);
      assert.ok(!fx.subs().includes('send-keys'), `${sub}: no Enter`);
    } finally {
      fx.cleanup();
    }
  }
  const { fx, r, f } = await tmuxFollowRig();
  try {
    fx.failOn('send-keys');
    assert.deepEqual(await typeFollowUp(f, TEXT, r.deps), { kind: 'notSent', lines: [NOT_SUBMITTED] });
    assert.ok(r.clock.t === NOW, 'it does not wait for a delivery that cannot come');
  } finally {
    fx.cleanup();
  }
  const gone = await tmuxFollowRig();
  try {
    gone.fx.failOn('display-message');
    assert.deepEqual(await typeFollowUp(gone.f, TEXT, gone.r.deps), refused(NOT_RUNNING));
    assert.deepEqual(gone.fx.subs(), ['display-message']);
  } finally {
    gone.fx.cleanup();
  }
});

const herdrFacts = (): OutsideSession => facts({ HERDR_PANE_ID: 'w2:p1', HERDR_SOCKET_PATH: HERDR_SOCK }, { host: 'herdr' });

test('typeFollowUp on herdr: agent prompt in the session the socket names, the text one argv item, never a draft read', async () => {
  const sb = herdrSandbox();
  try {
    sb.setState({ next: 3, workspaces: { w2: { label: 'x' } }, panes: { 'w2:p1': { ws: 'w2', agent: 'idle' } } });
    process.env.FAKE_HERDR_PROMPT_HOOK = '0';
    const r = rig({});
    const text = '-n two\nlines;';
    r.clock.on(500, () => r.transcript.add(human(text)));
    assert.deepEqual(await typeFollowUp(herdrFacts(), text, r.deps), { kind: 'ok', lines: [TYPED] });
    const log = readFileSync(sb.log, 'utf8').trim().split('\n').map((l) => JSON.parse(l) as string[]);
    assert.deepEqual(log, [['--session', 'maitre-other', 'agent', 'prompt', 'w2:p1', text, '--wait', '--timeout', '4000']]);
  } finally {
    sb.restore();
  }
});

test('typeFollowUp on herdr: agent_blocked is a refusal, and so is anything the registry or the store says', async () => {
  const sb = herdrSandbox();
  try {
    process.env.FAKE_HERDR_PROMPT_HOOK = '0';
    sb.setState({ next: 3, workspaces: { w2: { label: 'x' } }, panes: { 'w2:p1': { ws: 'w2', agent: 'blocked' } } });
    const r = rig({});
    assert.deepEqual(await typeFollowUp(herdrFacts(), TEXT, r.deps), refused(REFUSE_WAITING));
    assert.equal(sb.calls().length, 1, 'herdr itself refused: nothing was typed');
    sb.setState({ next: 3, workspaces: { w2: { label: 'x' } }, panes: { 'w2:p1': { ws: 'w2', agent: 'idle' } } });
    const before = sb.calls().length;
    for (const [setup, message] of [
      [(x: Rig) => void (x.registry = { status: 'busy', pids: 1 }), REFUSE_BUSY],
      [(x: Rig) => void (x.registry = { status: 'waiting', waitingFor: 'input needed', pids: 1 }), REFUSE_WAITING],
      [(x: Rig) => void (x.blocked = true), REFUSE_WAITING],
    ] as const) {
      const x = rig({});
      setup(x);
      assert.deepEqual(await typeFollowUp(herdrFacts(), TEXT, x.deps), refused(message));
    }
    for (const text of ['!ls', 'a\rb', 'a\\', '/exit']) assert.equal((await typeFollowUp(herdrFacts(), text, rig({}).deps)).kind, 'refused', text);
    assert.equal(sb.calls().length, before, 'no herdr call for any of them');
  } finally {
    sb.restore();
  }
});

function herdrThatAnswers(code: string): { restore(): void } {
  const dir = tmp();
  writeFileSync(join(dir, 'herdr'), `#!/bin/sh\nprintf '%s' '{"error":{"code":"${code}","message":"no"}}' >&2\nexit 1\n`, { mode: 0o755 });
  const saved = process.env.PATH;
  process.env.PATH = `${dir}${delimiter}${saved}`;
  return { restore: () => void (process.env.PATH = saved) };
}

test('typeFollowUp on herdr: a timeout may have typed it, so it is checked; a missing agent is not running', async () => {
  const late = herdrThatAnswers('timeout');
  try {
    const r = rig({});
    r.clock.on(1_000, () => r.transcript.add(human(TEXT)));
    assert.deepEqual(await typeFollowUp(herdrFacts(), TEXT, r.deps), { kind: 'ok', lines: [TYPED] });
    const r2 = rig({});
    assert.deepEqual(await typeFollowUp(herdrFacts(), TEXT, r2.deps), { kind: 'ok', lines: [TYPED_UNCONFIRMED] });
  } finally {
    late.restore();
  }
  const odd = herdrThatAnswers('a_code_nobody_measured');
  try {
    assert.deepEqual(await typeFollowUp(herdrFacts(), TEXT, rig({}).deps), { kind: 'ok', lines: [TYPED_UNCONFIRMED] }, 'an unknown error may have come after the typing: it is checked, never called "not typed"');
  } finally {
    odd.restore();
  }
  const gone = herdrThatAnswers('pane_not_found');
  try {
    assert.deepEqual(await typeFollowUp(herdrFacts(), TEXT, rig({}).deps), refused(NOT_RUNNING));
  } finally {
    gone.restore();
  }
  const none = herdrThatAnswers('agent_not_found');
  try {
    assert.deepEqual(await typeFollowUp(herdrFacts(), TEXT, rig({}).deps), refused(NOT_RUNNING));
  } finally {
    none.restore();
  }
});

test('the strings the lounge says', () => {
  assert.equal(TYPED, 'typed into the terminal as you; the session received it');
  assert.equal(TYPED_UNCONFIRMED, 'typed into the terminal, but the session has not shown it yet; check the session');
});
