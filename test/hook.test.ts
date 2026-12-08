import { testOn } from './win32.js';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createHmac } from 'node:crypto';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { HookLine } from '../src/events.js';
import { roomDir, roomSlug } from '../src/paths.js';
import { LiveRooms } from '../src/live-api.js';
import { hookSettings } from '../src/hook-settings.js';

const test = testOn(import.meta.url);

const ROOT = fileURLToPath(new URL('../../', import.meta.url));
const HOOK = join(ROOT, 'hooks', 'maitre-hook.mjs');
const FIXTURES = readFileSync(join(ROOT, 'test', 'fixtures', 'hook-events.jsonl'), 'utf8')
  .split('\n')
  .filter((l) => l.trim() !== '');
const CEILING_MS = 500;
// Wall-clock limits fail on a busy machine, so they only run on request.
const PERF = process.env.MAITRE_PERF === '1';
const PERF_SKIP = 'wall-time ceiling: set MAITRE_PERF=1 to time the hook';

interface Run {
  status: number | null;
  stdout: string;
  stderr: string;
  ms: number;
  input: string;
  env: Record<string, string | undefined>;
}

function runHook(input: string, env: Record<string, string | undefined>): Run {
  const childEnv: NodeJS.ProcessEnv = { PATH: process.env.PATH ?? '' };
  for (const [k, v] of Object.entries(env)) if (v !== undefined) childEnv[k] = v;
  const t0 = performance.now();
  const r = spawnSync(process.execPath, [HOOK], { input, env: childEnv, encoding: 'utf8' });
  return { status: r.status, stdout: r.stdout, stderr: r.stderr, ms: performance.now() - t0, input, env };
}

function tmpHome(): string {
  return mkdtempSync(join(tmpdir(), 'maitre-hook-'));
}

function eventsFile(home: string, room = 't1'): string {
  return join(roomDir(room, { MAITRE_HOME: home }), 'events.jsonl');
}

function readLines(file: string): HookLine[] {
  return readFileSync(file, 'utf8')
    .split('\n')
    .filter((l) => l !== '')
    .map((l) => JSON.parse(l) as HookLine);
}

function assertQuiet(r: Run): void {
  assert.equal(r.status, 0);
  assert.equal(r.stdout, '');
  assert.equal(r.stderr, '');
  if (PERF) assertFast(r);
}

function assertFast(r: Run): void {
  let ms = r.ms;
  if (ms >= CEILING_MS) {
    // One scheduler hiccup on a loaded machine is not a slow hook: time the same payload once more.
    const home = tmpHome();
    try {
      ms = Math.min(ms, runHook(r.input, { ...r.env, MAITRE_HOME: home }).ms);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  }
  assert.ok(ms < CEILING_MS, `hook took ${r.ms.toFixed(1)} ms, then ${ms.toFixed(1)} ms`);
}

function fixture(pred: (p: Record<string, unknown>) => boolean): string {
  const line = FIXTURES.find((l) => pred(JSON.parse(l) as Record<string, unknown>));
  assert.ok(line, 'fixture not found');
  return line;
}

function hookOne(payload: string, run?: string): HookLine {
  const home = tmpHome();
  try {
    const r = runHook(payload, { MAITRE_ROOM: 't1', MAITRE_HOME: home, MAITRE_RUN_PID: run });
    assertQuiet(r);
    const lines = readLines(eventsFile(home));
    assert.equal(lines.length, 1);
    return lines[0]!;
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}

// Warm the module cache and the disk before anything is timed.
runHook('', { MAITRE_HOME: tmpdir() });

test(`every fixture line is hooked in under ${CEILING_MS} ms`, { skip: !PERF && PERF_SKIP }, () => {
  const home = tmpHome();
  try {
    for (const raw of FIXTURES) assertFast(runHook(raw, { MAITRE_ROOM: 't1', MAITRE_HOME: home }));
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('fixtures cover every required event kind', () => {
  const kinds = new Set(FIXTURES.map((l) => (JSON.parse(l) as { hook_event_name: string }).hook_event_name));
  for (const k of ['SessionStart', 'UserPromptSubmit', 'PreToolUse', 'PermissionRequest', 'PostToolUse', 'Notification',
    'Stop', 'SubagentStart', 'SubagentStop', 'SessionEnd', 'PermissionDenied']) {
    assert.ok(kinds.has(k), k);
  }
});

test('each fixture line appends exactly one matching event line', () => {
  const home = tmpHome();
  try {
    const file = eventsFile(home);
    FIXTURES.forEach((raw, i) => {
      const p = JSON.parse(raw) as Record<string, unknown>;
      const before = Date.now();
      const r = runHook(raw, { MAITRE_ROOM: 't1', MAITRE_HOME: home });
      assertQuiet(r);
      const lines = readLines(file);
      assert.equal(lines.length, i + 1, `line ${i + 1}`);
      const ev = lines[i]!;
      assert.equal(ev.v, 1);
      assert.equal(ev.room, 't1');
      assert.equal(ev.event, p.hook_event_name);
      assert.equal(ev.session, 's-0001');
      assert.equal(ev.tool, p.tool_name);
      assert.equal(ev.tool_use_id, p.tool_use_id);
      assert.equal(ev.agent_id, p.agent_id);
      assert.equal(ev.agent_type, p.agent_type);
      assert.ok(ev.ts >= before && ev.ts <= Date.now());
      assert.equal(ev.transcript, p.transcript_path);
      const line = JSON.stringify({ ...ev, transcript: undefined });
      assert.ok(!line.includes('/tmp/room'), 'cwd and paths are not copied, except the transcript path');
      assert.ok(!line.includes('permission_suggestions'));
    });
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('SessionStart keeps the model', () => {
  const ev = hookOne(fixture((p) => p.hook_event_name === 'SessionStart'));
  assert.equal(ev.model, 'claude-haiku-5-5');
});

test('UserPromptSubmit keeps the prompt and flags task notifications and agent messages as synthetic', () => {
  const normal = hookOne(fixture((p) => p.hook_event_name === 'UserPromptSubmit' && p.prompt_id === 'p-1'));
  assert.equal(normal.prompt, 'Create an empty file hello.txt');
  assert.equal(normal.synthetic, false);
  const synth = hookOne(fixture((p) => typeof p.prompt === 'string' && p.prompt.startsWith('<task-notification>')));
  assert.equal(synth.synthetic, true);
  const handBack = fixture((p) => typeof p.prompt === 'string' && p.prompt.startsWith('<agent-message'));
  assert.equal(hookOne(handBack).synthetic, true);
  const padded = JSON.parse(handBack) as { prompt: string };
  padded.prompt = `\n  ${padded.prompt}`;
  assert.equal(hookOne(JSON.stringify(padded)).synthetic, true);
  const quoted = JSON.parse(handBack) as { prompt: string };
  quoted.prompt = `see ${quoted.prompt}`;
  assert.equal(hookOne(JSON.stringify(quoted)).synthetic, false);
  for (const prompt of ['<agent-messages are fun> hi', '<agent-message', '<task-notification', '<task-notifications> x']) {
    assert.equal(hookOne(JSON.stringify({ ...quoted, prompt })).synthetic, false, prompt);
  }
  assert.equal(hookOne(JSON.stringify({ ...quoted, prompt: '<agent-message>hi</agent-message>' })).synthetic, true);
});

test('Bash PreToolUse and PermissionRequest keep the same input', () => {
  const pre = hookOne(fixture((p) => p.hook_event_name === 'PreToolUse' && p.tool_use_id === 'toolu_A1'));
  const req = hookOne(fixture((p) => p.hook_event_name === 'PermissionRequest' && p.tool_name === 'Bash'));
  assert.deepEqual(pre.input, { command: 'touch hello.txt', description: 'Create empty hello.txt' });
  assert.deepEqual(req.input, pre.input);
  assert.equal(req.tool_use_id, undefined);
});

test('AskUserQuestion keeps the option labels and the answers', () => {
  for (const kind of ['PreToolUse', 'PermissionRequest']) {
    const ev = hookOne(fixture((p) => p.hook_event_name === kind && p.tool_name === 'AskUserQuestion'));
    const input = ev.input as { questions: { question: string; options: { label: string }[] }[] };
    assert.equal(input.questions[0]!.question, 'Which fruit?');
    assert.deepEqual(input.questions[0]!.options.map((o) => o.label), ['Apple', 'Banana', 'Cherry']);
  }
  const post = hookOne(fixture((p) => p.hook_event_name === 'PostToolUse' && p.tool_name === 'AskUserQuestion'));
  assert.deepEqual(post.response, { answers: { 'Which fruit?': 'Banana' } });
});

test('PostToolUse(Agent) keeps resolvedModel and agentId', () => {
  const ev = hookOne(fixture((p) => p.hook_event_name === 'PostToolUse' && p.tool_name === 'Agent'));
  assert.deepEqual(ev.response, { agentId: 'a1', resolvedModel: 'claude-haiku-5-5' });
});

test('PostToolUse(Bash) keeps only the PR URL from stdout', () => {
  const ev = hookOne(fixture((p) => p.hook_event_name === 'PostToolUse' && p.tool_use_id === 'toolu_P1'));
  assert.deepEqual(ev.response, { stdout: 'https://github.com/acme/app/pull/12' });
  const plain = hookOne(fixture((p) => p.hook_event_name === 'PostToolUse' && p.tool_use_id === 'toolu_G2'));
  assert.equal(plain.response, undefined, 'stdout without a PR URL is not kept');
});

test('stdout never leaks beyond the PR URL', () => {
  const secret = 'API_TOKEN=sk-fake-0000000000000000';
  const base = { hook_event_name: 'PostToolUse', session_id: 's-0008', tool_name: 'Bash', tool_use_id: 't' };
  const none = hookOne(JSON.stringify({ ...base, tool_response: { stdout: `env\n${secret}\n`, stderr: secret } }));
  assert.equal(none.response, undefined);
  assert.ok(!JSON.stringify(none).includes('sk-fake'));
  const withUrl = hookOne(JSON.stringify({
    ...base,
    tool_response: { stdout: `${secret}\nhttps://github.com/acme/app/pull/34\nhttps://github.com/acme/app/pull/35\n` },
  }));
  assert.deepEqual(withUrl.response, { stdout: 'https://github.com/acme/app/pull/34' });
  assert.ok(!JSON.stringify(withUrl).includes('sk-fake'));
});

test('PostToolUseFailure is stored with is_error true, whatever the tool_response says', () => {
  const p = { hook_event_name: 'PostToolUseFailure', session_id: 's-0001', tool_name: 'Bash', tool_use_id: 'toolu_F1' };
  assert.deepEqual(hookOne(JSON.stringify(p)).response, { is_error: true });
  assert.deepEqual(hookOne(JSON.stringify({ ...p, tool_response: { is_error: false } })).response, { is_error: true });
  assert.equal(hookOne(JSON.stringify({ ...p, hook_event_name: 'PostToolUse' })).response, undefined);
});

test('the hook command runs through sh -c from a directory with spaces and quotes in its path', () => {
  const home = tmpHome();
  try {
    // hookSettings refuses `"` in the script path, so double quotes only go in the cwd and MAITRE_HOME.
    const install = join(home, "it's an 'odd' dir");
    const cwd = join(install, 'a "quoted" cwd');
    mkdirSync(cwd, { recursive: true });
    for (const rel of [join('hooks', 'maitre-hook.mjs'), join('plugin', 'hooks', 'trim.mjs')]) {
      mkdirSync(dirname(join(install, rel)), { recursive: true });
      copyFileSync(join(ROOT, rel), join(install, rel));
    }
    const s = hookSettings(join(install, 'hooks', 'maitre-hook.mjs')) as { hooks: { Stop: { hooks: { command: string }[] }[] } };
    const r = spawnSync('sh', ['-c', s.hooks.Stop[0]!.hooks[0]!.command], {
      cwd, input: JSON.stringify({ hook_event_name: 'Stop', session_id: 's-0001' }), encoding: 'utf8',
      env: { PATH: process.env.PATH ?? '', MAITRE_ROOM: 't1', MAITRE_HOME: cwd },
    });
    assert.equal(r.status, 0);
    assert.equal(r.stdout + r.stderr, '');
    assert.deepEqual(readLines(eventsFile(cwd)).map((l) => l.event), ['Stop']);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('Stop counts running background tasks and keeps the last message', () => {
  const running = hookOne(fixture((p) => p.hook_event_name === 'Stop' && p.prompt_id === 'p-3'));
  assert.equal(running.background_running, 1);
  assert.equal(running.last_message, 'The subagent is running in the background.');
  const normal = hookOne(fixture((p) => p.hook_event_name === 'Stop' && p.prompt_id === 'p-1'));
  assert.equal(normal.background_running, 0);
});

test('Stop counts only running background subagents, not shells', () => {
  const stop = (tasks: unknown[]) => hookOne(JSON.stringify({ hook_event_name: 'Stop', session_id: 's-0009', background_tasks: tasks }));
  const shell = { id: 'b1', type: 'shell', status: 'running', description: 'npm run dev' };
  const sub = { id: 'a1', type: 'subagent', status: 'running', agent_type: 'Explore' };
  assert.equal(stop([shell]).background_running, 0);
  assert.equal(stop([shell, sub, { ...sub, id: 'a2', status: 'completed' }, { status: 'running' }]).background_running, 1);
});

test('subagent events keep agent ids; the phantom SubagentStop keeps an empty agent_type', () => {
  const start = hookOne(fixture((p) => p.hook_event_name === 'SubagentStart'));
  assert.equal(start.agent_id, 'a1');
  assert.equal(start.agent_type, 'general-purpose');
  const phantom = hookOne(fixture((p) => p.hook_event_name === 'SubagentStop' && p.agent_type === ''));
  assert.equal(phantom.agent_type, '');
  const inner = hookOne(fixture((p) => p.hook_event_name === 'PreToolUse' && p.agent_id === 'a1'));
  assert.equal(inner.agent_id, 'a1');
});

test('Notification, PermissionDenied and SessionEnd', () => {
  const n = hookOne(fixture((p) => p.notification_type === 'permission_prompt'));
  assert.equal(n.event, 'Notification');
  assert.equal('notification_type' in n, false);
  assert.equal('message' in n, false);
  const d = hookOne(fixture((p) => p.hook_event_name === 'PermissionDenied'));
  assert.equal(d.tool_use_id, 'toolu_D1');
  assert.deepEqual(d.input, { command: 'rm -rf ../outside', description: 'Remove dummy folder' });
  const end = hookOne(fixture((p) => p.hook_event_name === 'SessionEnd'));
  assert.equal(end.event, 'SessionEnd');
});

test('long prompt and last message are truncated, a PR URL is found in a long stdout', () => {
  const big = 'y'.repeat(5000);
  const prompt = hookOne(JSON.stringify({ hook_event_name: 'UserPromptSubmit', session_id: 's-0002', prompt: big }));
  assert.ok(prompt.prompt!.length <= 300);
  assert.ok(prompt.prompt!.startsWith('yyy'));
  const stop = hookOne(JSON.stringify({ hook_event_name: 'Stop', session_id: 's-0002', last_assistant_message: big }));
  assert.ok(stop.last_message!.length <= 500);
  const post = hookOne(JSON.stringify({
    hook_event_name: 'PostToolUse', session_id: 's-0002', tool_name: 'Bash', tool_use_id: 't',
    tool_response: { stdout: big + '\nhttps://github.com/acme/app/pull/13\n' },
  }));
  assert.deepEqual(post.response, { stdout: 'https://github.com/acme/app/pull/13' });
});

test('multibyte and control characters cannot push a line past its cap: 5000 bytes, 7096 with an asked input', () => {
  const nasty = ('\u0001\u00e9\u4e2d\u001b[31m\ud83d\ude00"\\').repeat(20_000);
  const answers: Record<string, string> = {};
  for (let i = 0; i < 50; i++) answers[nasty.slice(0, 300) + i] = nasty.slice(0, 2000);
  const input = { command: nasty, file_path: nasty, questions: [{ question: nasty, options: [{ label: nasty }] }] };
  const all = {
    session_id: nasty, tool_name: nasty, tool_use_id: nasty, agent_id: nasty, agent_type: nasty,
    tool_input: input, prompt: nasty, last_assistant_message: nasty, message: nasty, notification_type: nasty, model: nasty,
    background_tasks: [{ status: 'running' }],
    tool_response: { stdout: nasty + 'https://github.com/acme/app/pull/9', agentId: nasty, resolvedModel: nasty, answers, is_error: false },
  };
  const home = tmpHome();
  try {
    for (const event of ['PreToolUse', 'PermissionRequest', 'PostToolUseFailure']) {
      assertQuiet(runHook(JSON.stringify({ ...all, hook_event_name: event }), { MAITRE_ROOM: 't1', MAITRE_HOME: home }));
    }
    const raw = readFileSync(eventsFile(home), 'utf8').split('\n').filter((l) => l !== '');
    assert.equal(raw.length, 3);
    raw.forEach((l, i) => assert.ok(Buffer.byteLength(l) <= (i < 2 ? 7096 : 5000), `line ${i + 1}: ${Buffer.byteLength(l)} bytes`));
    const [pre, req, failure] = raw.map((l) => JSON.parse(l) as HookLine);
    assert.ok(Buffer.byteLength(JSON.stringify(pre!.input)) <= 4096);
    assert.ok(Buffer.byteLength(JSON.stringify(failure!.input)) <= 2000);
    assert.ok(Buffer.byteLength(JSON.stringify(pre!.prompt)) <= 400);
    assert.ok(Buffer.byteLength(JSON.stringify(pre!.last_message)) <= 600);
    assert.deepEqual(req!.input, pre!.input, 'Pre and PermissionRequest inputs stay deep-equal');
    assert.equal(pre!.response!.stdout, 'https://github.com/acme/app/pull/9');
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('a 1 MB tool_input becomes one small line, truncated the same way for Pre and PermissionRequest', () => {
  const input = { command: 'x'.repeat(1024 * 1024), description: 'big' };
  const pre = { hook_event_name: 'PreToolUse', session_id: 's-0003', tool_name: 'Bash', tool_use_id: 'toolu_BIG', tool_input: input };
  const req = { hook_event_name: 'PermissionRequest', session_id: 's-0003', tool_name: 'Bash', tool_input: input };
  const home = tmpHome();
  try {
    for (const p of [pre, req]) assertQuiet(runHook(JSON.stringify(p), { MAITRE_ROOM: 't1', MAITRE_HOME: home }));
    const raw = readFileSync(eventsFile(home), 'utf8').split('\n').filter((l) => l !== '');
    assert.equal(raw.length, 2);
    for (const l of raw) assert.ok(Buffer.byteLength(l) <= 5000, `${Buffer.byteLength(l)} bytes`);
    const [a, b] = raw.map((l) => JSON.parse(l) as HookLine);
    assert.equal(a!.tool, 'Bash');
    assert.equal(a!.tool_use_id, 'toolu_BIG');
    assert.ok(JSON.stringify(a!.input).length <= 2000);
    const cmd = (a!.input as { command: string }).command;
    assert.ok(cmd.startsWith('xxx'), 'input stays an object with a clipped command');
    assert.deepEqual(b!.input, a!.input);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('an input the hook had to cut is flagged input_truncated on Pre and PermissionRequest alike; one that fits is not', () => {
  const big = { command: 'x'.repeat(5000) };
  for (const event of ['PreToolUse', 'PermissionRequest']) {
    const cut = hookOne(JSON.stringify({ hook_event_name: event, session_id: 's-0005', tool_name: 'Bash', tool_use_id: 'toolu_C', tool_input: big }));
    assert.equal(cut.input_truncated, true, event);
    assert.ok(!('input_truncated' in (cut.input as object)), 'the flag stays out of the input');
  }
  const small = hookOne(JSON.stringify({ hook_event_name: 'PermissionRequest', session_id: 's-0005', tool_name: 'Bash', tool_input: { command: 'ls' } }));
  assert.equal(small.input_truncated, undefined);
  const none = hookOne(JSON.stringify({ hook_event_name: 'Stop', session_id: 's-0005' }));
  assert.equal(none.input_truncated, undefined);
});

test('a 3 KB command reaches the room whole on Pre and PermissionRequest; a 5 KB one is cut the same way on both', async () => {
  const { reduce } = await import('../src/room-state.js');
  const run = (command: string) => {
    const home = tmpHome();
    try {
      for (const [event, id] of [['PreToolUse', 'toolu_K'], ['PermissionRequest', undefined]] as const) {
        const p = { hook_event_name: event, session_id: 's-0006', tool_name: 'Bash', tool_input: { command }, ...(id ? { tool_use_id: id } : {}) };
        assertQuiet(runHook(JSON.stringify(p), { MAITRE_ROOM: 't1', MAITRE_HOME: home }));
      }
      const [pre, req] = readLines(eventsFile(home));
      assert.deepEqual(req!.input, pre!.input, 'paired on the same input');
      assert.equal(req!.input_truncated, pre!.input_truncated);
      let s = reduce(undefined, { v: 1, ts: 1, room: 't1', session: 's-0006', event: 'SessionStart' })!;
      for (const l of [pre!, req!]) s = reduce(s, l);
      assert.equal(s.block?.toolUseId, 'toolu_K');
      return s.block!;
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  };
  const whole = run('y'.repeat(3 * 1024));
  assert.equal(whole.input, 'y'.repeat(3 * 1024));
  assert.equal(whole.truncated, false);
  const cut = run('y'.repeat(5 * 1024));
  assert.equal(cut.truncated, true);
  assert.ok(cut.input!.length < 5 * 1024);
});

test('other events keep the 2000-byte input cap', () => {
  const post = hookOne(JSON.stringify({ hook_event_name: 'PostToolUse', session_id: 's-0007', tool_name: 'Bash', tool_use_id: 'toolu_P', tool_input: { command: 'y'.repeat(3 * 1024) } }));
  assert.ok(Buffer.byteLength(JSON.stringify(post.input)) <= 2000);
  assert.equal(post.input_truncated, true);
});

test('a wide tool_input (many keys, many items) still fits its cap: 4096 asked, 2000 otherwise', () => {
  const wide: Record<string, unknown> = {};
  for (let i = 0; i < 5000; i++) wide[`k${i}`] = ['a'.repeat(50), i];
  const ev = hookOne(JSON.stringify({ hook_event_name: 'PreToolUse', session_id: 's-0004', tool_name: 'Edit', tool_input: wide }));
  assert.ok(JSON.stringify(ev.input).length <= 4096);
  const post = hookOne(JSON.stringify({ hook_event_name: 'PostToolUse', session_id: 's-0004', tool_name: 'Edit', tool_input: wide }));
  assert.ok(JSON.stringify(post.input).length <= 2000);
});

test('huge notification messages, answers and ids are capped too', () => {
  const big = 'z'.repeat(200_000);
  const answers: Record<string, string> = {};
  for (let i = 0; i < 200; i++) answers[`${big.slice(0, 500)}${i}`] = big;
  const raw = JSON.stringify({
    hook_event_name: 'PostToolUse', session_id: big, tool_name: big, tool_use_id: big,
    agent_id: big, agent_type: big, message: big, notification_type: big, tool_response: { answers, agentId: big, resolvedModel: big },
  });
  const ev = hookOne(raw);
  assert.ok(Buffer.byteLength(JSON.stringify(ev)) <= 5000, `${Buffer.byteLength(JSON.stringify(ev))} bytes`);
  assert.equal(ev.event, 'PostToolUse');
});

test("the hook's slug() names the same room directory as roomSlug()", () => {
  const names = ['t1', 'MyRoom', 'two  words here', '../..', 'Ação Ünïcode 部屋', 'İstanbul', 'x'.repeat(70), `${'a'.repeat(39)}-b`, '--edge--', 'trailing---', ''];
  for (const name of names) {
    const home = tmpHome();
    try {
      assertQuiet(runHook(JSON.stringify({ hook_event_name: 'Stop', session_id: 's-0006' }), { MAITRE_ROOM: name, MAITRE_HOME: home }));
      let expected: string[] = [];
      try {
        expected = [roomSlug(name)];
      } catch {
        // A name that slugs to nothing: the hook must write no room either.
      }
      const rooms = dirname(roomDir('x', { MAITRE_HOME: home }));
      assert.deepEqual(existsSync(rooms) ? readdirSync(rooms) : [], expected, JSON.stringify(name));
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  }
});

test('hostile inputs exit 0, print nothing and write nothing', () => {
  const ok = JSON.stringify({ hook_event_name: 'Stop', session_id: 's-0005' });
  const cases: [string, string, Record<string, string | undefined>][] = [
    ['no MAITRE_ROOM', ok, { MAITRE_ROOM: undefined }],
    ['empty MAITRE_ROOM', ok, { MAITRE_ROOM: '' }],
    ['room that slugs to nothing', ok, { MAITRE_ROOM: '../..' }],
    ['empty stdin', '', { MAITRE_ROOM: 't1' }],
    ['whitespace stdin', '  \n', { MAITRE_ROOM: 't1' }],
    ['invalid JSON', '{"hook_event_name":', { MAITRE_ROOM: 't1' }],
    ['JSON array', '[1,2]', { MAITRE_ROOM: 't1' }],
    ['JSON null', 'null', { MAITRE_ROOM: 't1' }],
    ['no hook_event_name', '{"session_id":"s"}', { MAITRE_ROOM: 't1' }],
  ];
  for (const rel of ['rel-home', './rel-home']) {
    const cwd = tmpHome();
    try {
      const childEnv = { PATH: process.env.PATH ?? '', MAITRE_ROOM: 't1', MAITRE_HOME: rel };
      const r = spawnSync(process.execPath, [HOOK], { input: ok, env: childEnv, cwd, encoding: 'utf8' });
      assert.equal(r.status, 0);
      assert.equal(r.stdout + r.stderr, '');
      assert.deepEqual(readdirSync(cwd), [], `relative MAITRE_HOME ${rel} writes nothing into the cwd`);
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  }
  for (const [name, input, env] of cases) {
    const home = tmpHome();
    try {
      const r = runHook(input, { MAITRE_HOME: home, ...env });
      assertQuiet(r);
      assert.deepEqual(readdirSync(home), [], name);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  }
});

test('a room name with path characters is slugged, never escapes the rooms dir', () => {
  const home = tmpHome();
  try {
    const r = runHook(JSON.stringify({ hook_event_name: 'Stop', session_id: 's-0006' }), { MAITRE_ROOM: '../Evil Room', MAITRE_HOME: home });
    assertQuiet(r);
    assert.deepEqual(readdirSync(join(home, 'state', 'rooms')), ['evil-room']);
    assert.equal(readLines(eventsFile(home, 'evil-room'))[0]!.room, 'evil-room');
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('an unwritable MAITRE_HOME exits 0 quietly', () => {
  const home = tmpHome();
  const locked = join(home, 'locked');
  mkdirSync(locked);
  chmodSync(locked, 0o500);
  try {
    const r = runHook(JSON.stringify({ hook_event_name: 'Stop', session_id: 's-0007' }), { MAITRE_ROOM: 't1', MAITRE_HOME: locked });
    assertQuiet(r);
    if (process.getuid?.() !== 0) assert.equal(existsSync(join(locked, 'state')), false);
  } finally {
    chmodSync(locked, 0o700);
    rmSync(home, { recursive: true, force: true });
  }
});

test('the hook stores transcript_path as transcript, capped, and omits it when absent', () => {
  const base = { session_id: 's1', hook_event_name: 'Stop' };
  assert.equal(hookOne(JSON.stringify({ ...base, transcript_path: '/h/.claude/projects/p/s1.jsonl' })).transcript, '/h/.claude/projects/p/s1.jsonl');
  assert.equal('transcript' in hookOne(JSON.stringify(base)), false);
  assert.equal('transcript' in hookOne(JSON.stringify({ ...base, transcript_path: 5 })), false);
  const long = hookOne(JSON.stringify({ ...base, transcript_path: '/' + 'a'.repeat(5000) })).transcript!;
  assert.ok(long.length <= 1024 && long.endsWith('…'));
});

// Claude Code's background sessions keep the room's env (MAITRE_ROOM, MAITRE_RUN_PID) but live in a daemon that
// does not descend from the room's `maitre room run`: the hook tells them apart by ancestry alone.
test("a line from a process that does not descend from the room's run is marked outside, and the lounge shows it apart", { skip: process.platform !== 'linux' && 'hooks/maitre-hook.mjs reads ancestry from /proc' }, async () => {
  const home = tmpHome();
  const sibling = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], { stdio: 'ignore' });
  try {
    const at = (session: string, payload: Record<string, unknown>, run: string) => {
      const r = runHook(JSON.stringify({ session_id: session, ...payload }), { MAITRE_ROOM: 't1', MAITRE_HOME: home, MAITRE_RUN_PID: run });
      assertQuiet(r);
    };
    const ours = String(process.pid);
    const theirs = String(sibling.pid);
    at('tab', { hook_event_name: 'SessionStart' }, ours);
    at('tab', { hook_event_name: 'SubagentStart', agent_id: 'a-tab', agent_type: 'reader' }, ours);
    at('bg', { hook_event_name: 'SessionStart' }, theirs);
    at('bg', { hook_event_name: 'UserPromptSubmit', prompt: 'claude doctor' }, theirs);
    at('bg', { hook_event_name: 'SubagentStart', agent_id: 'a-bg', agent_type: 'explorer' }, theirs);
    const lines = readLines(eventsFile(home));
    assert.deepEqual(lines.map((l) => [l.session, l.outside]), [['tab', undefined], ['tab', undefined], ['bg', true], ['bg', true], ['bg', true]]);

    const rooms = new LiveRooms({ MAITRE_HOME: home }, { now: () => 0 });
    for (const l of lines) rooms.apply(l);
    const snap = rooms.snapshot();
    assert.deepEqual(snap.map((r) => [r.session, r.guestOf, r.subagents.map((a) => a.id)]), [['tab', undefined, ['a-tab']], ['bg', 't1', ['a-bg']]]);
  } finally {
    sibling.kill();
    rmSync(home, { recursive: true, force: true });
  }
});

test("the room's own Claude several processes below the run (a shell between) is still the room's", { skip: process.platform !== 'linux' && 'hooks/maitre-hook.mjs reads ancestry from /proc' }, () => {
  const home = tmpHome();
  const sibling = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], { stdio: 'ignore' });
  try {
    const input = fixture((p) => p.hook_event_name === 'SessionStart');
    const run = (marker: number) => {
      const env: NodeJS.ProcessEnv = { PATH: process.env.PATH ?? '', MAITRE_ROOM: 't1', MAITRE_HOME: home, MAITRE_RUN_PID: String(marker), HOOK: HOOK, NODE: process.execPath };
      const r = spawnSync('sh', ['-c', 'sh -c \'"$NODE" "$HOOK"\''], { input, env, encoding: 'utf8' });
      assert.equal(r.status, 0, r.stderr);
    };
    run(process.pid);
    // The same chain under a marker it does not pass: the walk must climb every step to pid 1 to say so.
    run(sibling.pid!);
    assert.deepEqual(readLines(eventsFile(home)).map((l) => l.outside), [undefined, true]);
  } finally {
    sibling.kill();
    rmSync(home, { recursive: true, force: true });
  }
});

test('no marker, a marker that is pid 1 or not a number: every line is the room\'s, as before the marker existed', () => {
  for (const run of [undefined, '1', '0', 'abc', '-5']) {
    const ev = hookOne(fixture((p) => p.hook_event_name === 'SessionStart'), run);
    assert.equal(ev.outside, undefined, String(run));
  }
});

test('a walk that runs out of steps before pid 1 is not known: no mark, never a guess', () => {
  const home = tmpHome();
  const sibling = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], { stdio: 'ignore' });
  try {
    const input = fixture((p) => p.hook_event_name === 'SessionStart');
    // 20 shells, one inside the other, then the hook: deeper than the walk goes. `; true` keeps each shell
    // from exec-ing its last command, which would not add a level.
    const nest = 'if [ "$DEPTH" -gt 0 ]; then DEPTH=$((DEPTH - 1)) sh -c "$NEST"; else "$NODE" "$HOOK"; fi; true';
    const env: NodeJS.ProcessEnv = { PATH: process.env.PATH ?? '', MAITRE_ROOM: 't1', MAITRE_HOME: home, MAITRE_RUN_PID: String(sibling.pid), HOOK, NODE: process.execPath, NEST: nest, DEPTH: '20' };
    const r = spawnSync('sh', ['-c', nest], { input, env, encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
    assert.deepEqual(readLines(eventsFile(home)).map((l) => l.outside), [undefined]);
  } finally {
    sibling.kill();
    rmSync(home, { recursive: true, force: true });
  }
});

// A room whose backend cannot type waits on the lounge for its PermissionRequest (docs/design.md §6.15.3).
const TOKEN = 'a'.repeat(64);
const ASK = { hook_event_name: 'PermissionRequest', session_id: 's1', tool_name: 'Bash', tool_input: { command: 'ls' } };
const QUESTION = { ...ASK, tool_name: 'AskUserQuestion', tool_input: { questions: [{ question: 'Env?', options: [{ label: 'dev' }, { label: 'prod' }] }] } };
const printed = (decision: object): object => ({ hookSpecificOutput: { hookEventName: 'PermissionRequest', decision } });
const TERMINAL = { terminal: { platform: 'linux', run: 'r1' } };

interface Waited {
  status: number | null;
  stdout: string;
  stderr: string;
  requests: string[];
  posted: unknown[];
  lines: HookLine[];
}

async function askRoom(opts: { record?: object; payload?: object; reply?: object; down?: boolean; env?: Record<string, string> }): Promise<Waited> {
  const home = tmpHome();
  const requests: string[] = [];
  const posted: unknown[] = [];
  const server = createServer((req, res) => {
    const url = new URL(req.url!, 'http://x');
    requests.push(url.pathname);
    const send = (json: object): void => void res.end(JSON.stringify(json));
    const { port } = server.address() as AddressInfo;
    if (url.pathname === '/api/ping') return send({ app: 'maitre', pid: process.pid, proof: createHmac('sha256', TOKEN).update(`${port}:${url.searchParams.get('nonce')}`).digest('hex') });
    if (url.pathname === '/api/hook') {
      let body = '';
      req.on('data', (c) => (body += c));
      req.on('end', () => {
        const parsed = JSON.parse(body) as { prompt: string };
        posted.push(parsed);
        send({ kind: 'ok', prompt: parsed.prompt });
      });
      return;
    }
    send(opts.reply ?? { kind: 'wait' });
  });
  await new Promise<void>((ok) => server.listen(0, '127.0.0.1', ok));
  const { port } = server.address() as AddressInfo;
  try {
    mkdirSync(roomDir('t1', { MAITRE_HOME: home }), { recursive: true });
    writeFileSync(join(roomDir('t1', { MAITRE_HOME: home }), 'room.json'), JSON.stringify({ room: 't1', ...(opts.record ?? TERMINAL) }));
    writeFileSync(join(home, 'lounge.json'), JSON.stringify({ port, token: TOKEN, pid: process.pid }), { mode: 0o600 });
    if (opts.down) await new Promise((ok) => server.close(ok));
    const child = spawn(process.execPath, [HOOK], { env: { PATH: process.env.PATH ?? '', MAITRE_ROOM: 't1', MAITRE_HOME: home, MAITRE_SESSION_HOOK_POST_MS: '5000', ...opts.env } });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (c) => (stdout += c));
    child.stderr.on('data', (c) => (stderr += c));
    child.stdin.end(JSON.stringify(opts.payload ?? ASK));
    const status = await new Promise<number | null>((ok) => child.on('close', ok));
    return { status, stdout, stderr, requests, posted, lines: readLines(eventsFile(home)) };
  } finally {
    server.closeAllConnections();
    server.close();
    rmSync(home, { recursive: true, force: true });
  }
}

const decided = (decision: object): object => ({ kind: 'decision', decision });

test('a room that cannot type prints the allow, deny or answer the lounge decided', async () => {
  const cases: [object, object, object][] = [
    [ASK, { behavior: 'allow' }, { behavior: 'allow' }],
    [ASK, { behavior: 'deny', message: 'no' }, { behavior: 'deny', message: 'no' }],
    [QUESTION, { behavior: 'answer', label: 'prod' }, { behavior: 'allow', updatedInput: { ...QUESTION.tool_input, answers: { 'Env?': 'prod' } } }],
  ];
  for (const [payload, decision, out] of cases) {
    const r = await askRoom({ payload, reply: decided(decision) });
    assert.deepEqual([r.status, r.stderr], [0, '']);
    assert.deepEqual(JSON.parse(r.stdout), printed(out));
    assert.deepEqual(r.requests, ['/api/ping', '/api/hook', '/api/hook/decision']);
    const prompt = r.lines[0]!.prompt_id!;
    assert.match(prompt, /^[A-Za-z0-9_-]{16}$/);
    assert.deepEqual(r.posted, [{ room: 't1', prompt }]);
  }
});

test('a room that cannot type says nothing when the lounge is down, the wait ends or the prompt is gone', async () => {
  for (const opts of [{ down: true }, { env: { MAITRE_SESSION_HOOK_WAIT_MS: '600' } }, { reply: { kind: 'gone' } }, { reply: decided({ behavior: 'answer', label: 'x' }) }]) {
    const r = await askRoom(opts);
    assert.deepEqual([r.status, r.stdout, r.stderr], [0, '', ''], JSON.stringify(opts));
    assert.equal(r.lines.length, 1, 'the line is written whatever happens');
  }
});

test('a room whose backend can type, and every other event, never asks the lounge', async () => {
  const herdr = { herdr: { session: 'maitre', workspaceId: 'w', paneId: 'p' } };
  const tmux = { tmux: { socket: 'maitre', windowId: '@1', paneId: '%1' } };
  const cases = [{ record: herdr }, { record: tmux }, { record: {} }, { record: { ...herdr, ...TERMINAL } }, { payload: { ...ASK, hook_event_name: 'PreToolUse' } }];
  for (const opts of cases) {
    const r = await askRoom(opts);
    assert.deepEqual([r.status, r.stdout, r.stderr, r.requests], [0, '', '', []], JSON.stringify(opts));
    assert.equal(r.lines[0]!.prompt_id, undefined);
  }
});
