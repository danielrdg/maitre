import assert from 'node:assert/strict';
import type { ExecFileOptions } from 'node:child_process';
import { appendFileSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
// room-backend first, as production loads it.
import '../room-backend.js';
import { sleep } from '../paths.js';
import { inputText } from '../room-open.js';
import { createTmuxBackend, type LiveClaude, type TmuxDeps } from './tmux.js';

const root = mkdtempSync(join(tmpdir(), 'maitre-tmux-unit-'));
after(() => rmSync(root, { recursive: true, force: true }));

interface Call {
  cmd: string;
  args: string[];
  opts: ExecFileOptions;
  input?: string;
}
type Reply = { stdout?: string; stderr?: string; code?: number | string; killed?: boolean };

const SOCKET = { isSocket: () => true, uid: 1000 };

// `reply` answers by tmux subcommand (the argument after `-u -L <socket>`); a call with none succeeds, silent.
function rig(reply: (sub: string, args: string[]) => Reply | undefined = () => undefined, deps: Partial<TmuxDeps> = {}) {
  const calls: Call[] = [];
  const execFile: TmuxDeps['execFile'] = (cmd, args, opts, done) => {
    const call: Call = { cmd, args, opts };
    calls.push(call);
    const r = reply(args[3] ?? '', args) ?? {};
    const err = r.code === undefined && r.killed !== true ? null : Object.assign(new Error('failed'), { code: r.code, killed: r.killed === true });
    queueMicrotask(() => done(err, r.stdout ?? '', r.stderr ?? ''));
    return { stdin: { on: () => {}, end: (input: string) => void (call.input = input) } };
  };
  const backend = createTmuxBackend({
    execFile,
    uid: 1000,
    lstat: () => SOCKET,
    claudes: async () => [],
    scope: () => undefined,
    submitMs: 0,
    settleMs: 0,
    ...deps,
  });
  // Without the fixed `-u -L <socket>`.
  const sent = () => calls.map((c) => c.args.slice(3));
  return { backend, calls, sent };
}

const handle = { socket: 'maitre', windowId: '@3', paneId: '%7' };
const code = (c: string) => (e: unknown) => (e as { code?: string }).code === c;

const spec = {
  label: 'proj / fix',
  cwd: '/w/fix',
  argv: ['/bin/maitre', 'room', 'run', 'fix', '--run', 'abc', '--', '--model', 'haiku'],
  env: { MAITRE_ROOM: 'fix', MAITRE_HOME: join(root, 'open'), MAITRE_TMUX_SOCKET: 'maitre' },
};
const NEW_WINDOW = [
  'set-option', '-g', '-w', 'remain-on-exit', 'on', ';', 'set-option', '-g', '-w', 'allow-rename', 'off', ';',
  'new-window', '-d', '-t', '=maitre:', '-n', 'proj / fix', '-c', '/w/fix',
  '-e', 'MAITRE_ROOM=fix', '-e', `MAITRE_HOME=${join(root, 'open')}`, '-e', 'MAITRE_TMUX_SOCKET=maitre',
  '-P', '-F', '#{window_id} #{pane_id}', '--', ...spec.argv,
];

test('open starts the server when none runs, then a window that records its room', async () => {
  const r = rig((sub) => {
    if (sub === 'has-session') return { code: 1, stderr: 'no server running on /tmp/x' };
    if (sub === 'set-option') return { stdout: '@3 %7\n' };
    return undefined;
  });
  assert.deepEqual(await r.backend.open(spec), handle);
  assert.deepEqual(r.calls[0]!.args.slice(0, 3), ['-u', '-L', 'maitre']);
  const [has, session, window, mark] = r.sent();
  assert.deepEqual(has, ['has-session', '-t', '=maitre']);
  assert.deepEqual(session!.slice(0, 8), ['new-session', '-d', '-s', 'maitre', '-x', '200', '-y', '50']);
  assert.deepEqual(window, NEW_WINDOW);
  assert.deepEqual(mark, [
    'set-option', '-p', '-t', '%7', '@maitre_room', 'fix', ';',
    'set-option', '-p', '-t', '%7', '@maitre_home', join(root, 'open'), ';',
    'set-option', '-p', '-t', '%7', '@maitre_run', 'abc', ';',
    'set-option', '-p', '-t', '%7', '@maitre_from', '0',
  ]);
});

test('open leaves a running server alone and escapes what tmux would read as its own', async () => {
  const r = rig((sub) => (sub === 'set-option' ? { stdout: '@3 %7\n' } : undefined));
  await r.backend.open({ ...spec, label: 'a#{pid} / b;', cwd: '/w/#x', env: { K: 'v;' } });
  assert.ok(!r.sent().some((a) => a[0] === 'new-session'));
  const window = r.sent()[1]!;
  assert.equal(window[window.indexOf('-n') + 1], 'a##{pid} / b\\;');
  assert.equal(window[window.indexOf('-c') + 1], '/w/##x');
  assert.equal(window[window.indexOf('-e') + 1], 'K=v\\;');
});

test('the tmux client carries no session markers and no room of its caller', async () => {
  const before = { ...process.env };
  Object.assign(process.env, { TMUX: '/x,1,0', TMUX_PANE: '%1', HERDR_PANE_ID: 'p', CLAUDECODE: '1', MAITRE_ROOM: 'other', MAITRE_RECEPTION: '1' });
  try {
    const r = rig();
    await r.backend.list();
    const env = r.calls[0]!.opts.env!;
    for (const k of ['TMUX', 'TMUX_PANE', 'HERDR_PANE_ID', 'CLAUDECODE', 'MAITRE_ROOM', 'MAITRE_RECEPTION']) assert.equal(env[k], undefined, k);
    assert.equal(r.calls[0]!.opts.killSignal, 'SIGKILL');
    assert.ok(r.calls[0]!.opts.timeout! > 0);
  } finally {
    for (const k of Object.keys(process.env)) if (!(k in before)) delete process.env[k];
    Object.assign(process.env, before);
  }
});

test('MAITRE_TMUX_SOCKET names the server; a name that is no socket name is refused', async () => {
  const r = rig();
  assert.equal(r.backend.instance({}), 'maitre');
  assert.equal(r.backend.instance({ MAITRE_TMUX_SOCKET: 'other' }), 'other');
  assert.deepEqual(r.backend.sessionVar({ MAITRE_TMUX_SOCKET: 'other' }), { MAITRE_TMUX_SOCKET: 'other' });
  await r.backend.list({ MAITRE_TMUX_SOCKET: 'other' });
  assert.deepEqual(r.calls[0]!.args.slice(0, 3), ['-u', '-L', 'other']);
  await assert.rejects(r.backend.list({ MAITRE_TMUX_SOCKET: '../default' }), code('bad_target'));
  assert.equal(r.calls.length, 1);
});

test('list reads ids and labels; no server means no windows', async () => {
  const r = rig(() => ({ stdout: '@0 bash\n@3 proj / fix\n' }));
  assert.deepEqual(await r.backend.list(), [{ id: '@0', label: 'bash' }, { id: '@3', label: 'proj / fix' }]);
  assert.deepEqual(r.sent()[0], ['list-windows', '-a', '-F', '#{window_id} #{window_name}']);
  for (const stderr of ['no server running on /tmp/x', 'error connecting to /tmp/x (No such file or directory)', 'server exited unexpectedly']) {
    assert.deepEqual(await rig(() => ({ code: 1, stderr })).backend.list(), []);
  }
});

test('read, close, focus, panes and cwd', async () => {
  const r = rig((sub) => {
    if (sub === 'capture-pane') return { stdout: 'screen\n' };
    if (sub === 'list-panes') return { stdout: '%7\n%8\n' };
    if (sub === 'display-message') return { stdout: '\t/w/fix\n' };
    return undefined;
  });
  assert.equal(await r.backend.read(handle), 'screen\n');
  await r.backend.read(handle, { ansi: true });
  await r.backend.close('@3');
  assert.deepEqual(await r.backend.focus(handle), { attach: ['tmux', '-L', 'maitre', 'attach-session', '-t', 'maitre'] });
  assert.deepEqual(await r.backend.panes('@3'), [handle, { ...handle, paneId: '%8' }]);
  // A dead pane has no current path: where it started answers.
  assert.equal(await r.backend.cwd(handle), '/w/fix');
  assert.equal(r.backend.windowOf(handle), '@3');
  assert.deepEqual(r.sent().slice(0, 6), [
    ['capture-pane', '-p', '-t', '%7'],
    ['capture-pane', '-p', '-e', '-t', '%7'],
    ['kill-window', '-t', '@3'],
    ['select-window', '-t', '@3'],
    ['select-pane', '-t', '%7'],
    ['list-panes', '-t', '@3', '-F', '#{pane_id}'],
  ]);
});

// Claude Code 2.1.340 in a tmux pane, `capture-pane -p -e`: it draws its cursor as an inverse space.
test('read: a cursor alone in the input box is not a draft', async () => {
  const rule = `\x1b[38;5;244m${'─'.repeat(40)}`;
  const box = (typed: string) => `${rule}\n\x1b[39m❯\u00a0${typed}\n${rule}\x1b[39m\n`;
  const read = async (typed: string) => inputText(await rig(() => ({ stdout: box(typed) })).backend.read(handle, { ansi: true }));
  assert.equal(await read('\x1b[7m \x1b[0m'), '');
  assert.equal(await read('\x1b[7m \x1b[27m'), '');
  // Also seen: a colour between the inverse and the space, under a grey ❯.
  assert.equal(await read('\x1b[7m\x1b[39m \x1b[0m'), '');
  assert.equal(await read('hi\x1b[7m \x1b[0m'), 'hi ');
  assert.equal(await read('\x1b[7mh\x1b[0mi'), 'hi');
  assert.equal(await read('\x1b[7m \x1b[0mhi'), ' hi');
});

test("the reception's tab handle, which names a session and a workspace, works too", async () => {
  const r = rig();
  const tab = { session: 'maitre', workspaceId: '@3', paneId: '%7' } as unknown as typeof handle;
  assert.equal(r.backend.windowOf(tab), '@3');
  await r.backend.focus(tab);
  assert.deepEqual(r.sent(), [['select-window', '-t', '@3'], ['select-pane', '-t', '%7']]);
});

test("herdr's key names map to tmux's; an unknown one sends nothing", async () => {
  const r = rig();
  await r.backend.keys(handle, 'down', 'up', 'enter', 'escape', 'tab', 'space', '2');
  assert.deepEqual(r.sent()[0], ['copy-mode', '-q', '-t', '%7', ';', 'send-keys', '-t', '%7', 'Down', 'Up', 'Enter', 'Escape', 'Tab', 'Space', '2']);
  await assert.rejects(r.backend.keys(handle, 'down', 'C-c'), code('bad_key'));
  assert.equal(r.calls.length, 1);
});

test('text goes through a buffer loaded from stdin, with no Enter', async () => {
  const r = rig();
  await r.backend.text(handle, '-n looks like a flag;');
  const [load, paste] = r.sent();
  const buffer = load![2]!;
  assert.match(buffer, /^maitre-[0-9a-f]{12}$/);
  assert.deepEqual(load, ['load-buffer', '-b', buffer, '-']);
  assert.equal(r.calls[0]!.input, '-n looks like a flag;');
  assert.deepEqual(paste, ['paste-buffer', '-r', '-d', '-b', buffer, '-t', '%7']);
  assert.equal(r.calls.length, 2);
});

test('text refuses control and invisible characters; newlines only when asked', async () => {
  const r = rig();
  for (const bad of ['a\x1b[Ab', 'a\nb', 'a‮b']) await assert.rejects(r.backend.text(handle, bad), code('bad_text'));
  assert.equal(r.calls.length, 0);
  await r.backend.text(handle, 'a\nb', { newlines: true });
  assert.equal(r.calls[0]!.input, 'a\nb');
});

test('a paste that fails drops its buffer', async () => {
  const r = rig((sub) => (sub === 'paste-buffer' ? { code: 1, stderr: "can't find pane: %7" } : undefined));
  await assert.rejects(r.backend.text(handle, 'x'), code('pane_not_found'));
  assert.equal(r.sent().at(-1)![0], 'delete-buffer');
});

// A room's pane as display-message reports it, over a real events file.
let rooms = 0;
function room(lines: object[], opts: { dead?: boolean; claudes?: LiveClaude[] | undefined; screen?: string; before?: object[] } = {}) {
  const home = join(root, `home${++rooms}`);
  const dir = join(home, 'state', 'rooms', 'fix');
  mkdirSync(dir, { recursive: true });
  const jsonl = (l: object[]) => l.map((x) => `${JSON.stringify({ ts: 1, room: 'fix', ...x })}\n`).join('');
  const before = jsonl(opts.before ?? []);
  appendFileSync(join(dir, 'events.jsonl'), before + jsonl(lines));
  const facts = `${opts.dead ? 1 : 0}\t500\tfix\trun2\t${Buffer.byteLength(before)}\t${home}\n`;
  return rig(
    (sub) => {
      if (sub === 'display-message') return { stdout: facts };
      if (sub === 'list-panes') return { stdout: facts };
      if (sub === 'capture-pane') return { stdout: opts.screen ?? '' };
      return undefined;
    },
    { claudes: async () => ('claudes' in opts ? opts.claudes : [{ sessionId: 's1', ancestors: [900, 500] }]) },
  );
}
const started = { event: 'MaitreStart', run: 'run2' };
const session = { event: 'SessionStart', session: 's1', source: 'startup' };
const asked = { event: 'UserPromptSubmit', session: 's1', prompt: 'go' };
const permission = { event: 'PermissionRequest', session: 's1', tool: 'Bash', input: { command: 'rm x' } };
const stop = { event: 'Stop', session: 's1' };
const TRUST = 'Do you trust it?\n ❯ 1. No, exit\n   2. Yes, I trust this folder\n';

test('alive: the pane, the exit line, the registry and the hooks', async () => {
  const live = (lines: object[], opts?: Parameters<typeof room>[1]) => room(lines, opts).backend.alive(handle);
  assert.equal(await live([started, session]), 'idle');
  assert.equal(await live([started, session, asked]), 'working');
  assert.equal(await live([started, session, asked, permission]), 'blocked');
  assert.equal(await live([started, session, asked, stop]), 'idle');
  assert.equal(await live([started, session, asked, stop], { dead: true }), 'not running');
  assert.equal(await live([started, session, { event: 'MaitreExit', run: 'run2' }]), 'not running');
  assert.equal(await live([started, session], { claudes: [] }), 'not running');
  // Off Linux the registry cannot be checked: the pane and the exit line answer.
  assert.equal(await live([started, session], { claudes: undefined }), 'idle');
  assert.equal(await live([started]), 'unknown');
  assert.equal(await live([started], { screen: TRUST }), 'blocked');
  // The lines of the run before this window's say nothing about it.
  assert.equal(await live([started], { before: [session, asked, { event: 'MaitreExit', run: 'run1' }] }), 'unknown');
});

// Claude Code ignores keys for a moment after drawing the dialog: it is reported only once it has stayed.
test('alive: the trust dialog counts only when it is still there a moment later', async () => {
  let looks = 0;
  const r = rig((sub) => {
    if (sub === 'display-message') return { stdout: '0\t500\t\t\t\t\n' };
    return { stdout: ++looks === 1 ? TRUST : 'gone by now' };
  });
  assert.equal(await r.backend.alive(handle), 'unknown');
  assert.equal(looks, 2);
});

test('alive: what maître itself declares does not block typing', async () => {
  const declared = { event: 'MaitreStatus', status: 'blocked', text: 'which?', options: ['a'] };
  assert.equal(await room([started, session, asked, declared, stop]).backend.alive(handle), 'idle');
  assert.equal(await room([started, session, asked, stop, { event: 'MaitreStatus', status: 'waiting', text: 'CI' }]).backend.alive(handle), 'idle');
});

test('alive: a pane that is gone, and a window no longer under its label', async () => {
  assert.equal(await rig(() => ({ stdout: '\t\t\t\t\t\n' })).backend.alive(handle), 'gone');
  assert.equal(await rig(() => ({ code: 1, stderr: 'no server running on /tmp/x' })).backend.alive(handle), 'gone');
  const r = rig();
  assert.equal(await r.backend.alive(handle, { label: 'proj / fix', windows: [{ id: '@3', label: 'other' }] }), 'not running');
  assert.equal(r.calls.length, 0);
});

test('alive without a room (the reception): the registry under the pane', async () => {
  const pane = (claudes: LiveClaude[], screen = '') =>
    rig((sub) => (sub === 'display-message' ? { stdout: '0\t500\t\t\t\t\n' } : { stdout: screen }), { claudes: async () => claudes }).backend.alive(handle);
  const claude = { sessionId: 's1', ancestors: [900, 500] };
  assert.equal(await pane([{ ...claude, status: 'busy' }]), 'working');
  assert.equal(await pane([{ ...claude, status: 'idle' }]), 'idle');
  assert.equal(await pane([{ ...claude, status: 'waiting' }]), 'blocked');
  assert.equal(await pane([]), 'unknown');
  assert.equal(await pane([], TRUST), 'blocked');
  assert.equal(await pane([{ ...claude, ancestors: [900, 1], status: 'busy' }]), 'unknown');
});

test('holdsAgent: a live room command or a Claude under a pane, never a dead pane', async () => {
  assert.equal(await room([started]).backend.holdsAgent('@3'), true);
  assert.equal(await room([started], { dead: true }).backend.holdsAgent('@3'), false);
  assert.equal(await room([started, { event: 'MaitreExit', run: 'run2' }], { claudes: [] }).backend.holdsAgent('@3'), false);
  assert.equal(await rig(() => ({ stdout: '0\t500\t\t\t\t\n' })).backend.holdsAgent('@3'), false);
});

test('prompt refuses a blocked room and types nothing', async () => {
  const r = room([started, session, asked, permission]);
  await assert.rejects(r.backend.prompt(handle, 'go on'), (e: Error) => e.name === 'RoomBlockedError' && code('agent_blocked')(e));
  assert.ok(!r.sent().some((a) => a[0] === 'load-buffer' || a.includes('send-keys')));
});

test('prompt pastes, newlines and tabs included, then presses Enter', async () => {
  const r = room([started, session]);
  await r.backend.prompt(handle, 'one\n\ttwo');
  const typed = r.calls.filter((c) => c.args[3] !== 'display-message');
  assert.deepEqual(typed.map((c) => c.args[3]), ['load-buffer', 'paste-buffer', 'copy-mode']);
  assert.equal(typed[0]!.input, 'one\n    two');
  assert.deepEqual(typed[2]!.args.slice(3), ['copy-mode', '-q', '-t', '%7', ';', 'send-keys', '-t', '%7', 'Enter']);
  await assert.rejects(r.backend.prompt(handle, 'a\x1bb'), code('bad_text'));
});

test('prompt into a room whose Claude is gone types nothing', async () => {
  const r = room([started, session], { dead: true });
  await assert.rejects(r.backend.prompt(handle, 'x'), code('agent_not_found'));
  assert.ok(!r.sent().some((a) => a[0] === 'load-buffer'));
});

test('errors keep the herdr codes', async () => {
  const fail = (stderr: string) => rig(() => ({ code: 1, stderr })).backend;
  await assert.rejects(fail("can't find pane: %7").read(handle), code('pane_not_found'));
  await assert.rejects(fail("can't find window: @3").close('@3'), code('workspace_not_found'));
  await assert.rejects(fail('no server running on /tmp/x').close('@3'), code('workspace_not_found'));
  await assert.rejects(fail('no server running on /tmp/x').read(handle), code('pane_not_found'));
  await assert.rejects(fail('something else').read(handle), code('exec_failed'));
});

test('a missing tmux says what to install; a hung one is a timeout', async () => {
  const missing = rig(() => ({ code: 'ENOENT' })).backend;
  await assert.rejects(missing.list(), (e: Error) => code('exec_failed')(e) && e.message === 'tmux was not found on PATH');
  await assert.rejects(rig(() => ({ killed: true })).backend.read(handle), (e: Error & { timedOut?: boolean }) => e.timedOut === true && /timed out/.test(e.message) && code('exec_failed')(e));
});

test('a socket that is not the user’s own is refused before any call', async () => {
  for (const st of [{ isSocket: () => true, uid: 1001 }, { isSocket: () => false, uid: 1000 }]) {
    const r = rig(undefined, { lstat: () => st });
    await assert.rejects(r.backend.list(), code('bad_socket'));
    await assert.rejects(r.backend.open(spec), code('bad_socket'));
    assert.equal(r.calls.length, 0);
  }
});

test('attach inside tmux only says how', async () => {
  const log = console.log;
  const out: string[] = [];
  console.log = (s: string) => void out.push(s);
  try {
    assert.equal(await rig().backend.attach({ TMUX: '/x,1,0' }), 0);
  } finally {
    console.log = log;
  }
  assert.match(out[0]!, /tmux -L maitre attach -t maitre/);
});

// Against a real tmux server of its own: MAITRE_TMUX_IT=1 node --test dist/src/backends/tmux.test.js
test('real tmux: open, read, type, kill', { skip: process.env.MAITRE_TMUX_IT === '1' ? false : 'needs MAITRE_TMUX_IT=1 and tmux' }, async () => {
  const socket = `maitre-it-${process.pid}`;
  const backend = createTmuxBackend({ scope: () => undefined });
  const env = { ...process.env, MAITRE_TMUX_SOCKET: socket };
  const saved = process.env.MAITRE_TMUX_SOCKET;
  process.env.MAITRE_TMUX_SOCKET = socket;
  try {
    const h = await backend.open({ label: 'it / sh#{pid};', cwd: root, argv: ['sh'], env: { MAITRE_TMUX_SOCKET: socket, K: 'v;' } });
    assert.ok((await backend.list(env)).some((w) => w.id === h.windowId && w.label === 'it / sh#{pid};'));
    await backend.text(h, 'echo "got $K ❯"');
    await backend.keys(h, 'enter');
    let screen = '';
    for (let i = 0; i < 50 && !screen.includes('got v; ❯\n'); i++) {
      await sleep(100);
      screen = await backend.read(h);
    }
    assert.match(screen, /^got v; ❯$/m);
    assert.equal(await backend.cwd(h), root);
    assert.equal(await backend.foreground(h, process.env) > 0, true);
    assert.equal(await backend.alive(h), 'unknown');
    await backend.text(h, 'exit');
    await backend.keys(h, 'enter');
    for (let i = 0; i < 50 && (await backend.alive(h)) !== 'not running'; i++) await sleep(100);
    assert.equal(await backend.alive(h), 'not running');
    await backend.close(h.windowId);
    assert.equal(await backend.alive(h), 'gone');
    await assert.rejects(backend.close(h.windowId), code('workspace_not_found'));
  } finally {
    // Only this test's own server.
    const { execFileSync } = await import('node:child_process');
    try {
      execFileSync('tmux', ['-L', socket, 'kill-server'], { stdio: 'ignore' });
    } catch {
      // already gone
    }
    // tmux leaves the socket file behind.
    rmSync(join(process.env.TMUX_TMPDIR || '/tmp', `tmux-${process.getuid!()}`, socket), { force: true });
    if (saved === undefined) delete process.env.MAITRE_TMUX_SOCKET;
    else process.env.MAITRE_TMUX_SOCKET = saved;
  }
});
