import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { countsAsActivity, type HookLine } from '../src/events.js';
import { roomDir } from '../src/paths.js';
import { dropBlock, modelKey, reduce, ownState, type LiveState, type RoomState } from '../src/room-state.js';

const ROOT = fileURLToPath(new URL('../../', import.meta.url));
const HOOK = join(ROOT, 'hooks', 'maitre-hook.mjs');

// Raw hook payloads (as Claude Code sends them) become HookLines by going through the real hook.
function throughHook(raw: string[]): HookLine[] {
  const home = mkdtempSync(join(tmpdir(), 'maitre-state-'));
  try {
    for (const input of raw) {
      const r = spawnSync(process.execPath, [HOOK], {
        input,
        env: { PATH: process.env.PATH ?? '', MAITRE_ROOM: 't1', MAITRE_HOME: home },
        encoding: 'utf8',
      });
      assert.equal(r.status, 0);
    }
    const lines = readFileSync(join(roomDir('t1', { MAITRE_HOME: home }), 'events.jsonl'), 'utf8')
      .split('\n')
      .filter((l) => l !== '')
      .map((l) => JSON.parse(l) as HookLine);
    assert.equal(lines.length, raw.length);
    return lines.map((l, i) => ({ ...l, ts: 1000 + i * 10 }));
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}

const FIXTURE = throughHook(
  readFileSync(join(ROOT, 'test', 'fixtures', 'hook-events.jsonl'), 'utf8')
    .split('\n')
    .filter((l) => l.trim() !== ''),
);

function deepFreeze<T>(v: T): T {
  if (v !== null && typeof v === 'object' && !Object.isFrozen(v)) {
    Object.freeze(v);
    for (const k of Reflect.ownKeys(v)) deepFreeze((v as Record<PropertyKey, unknown>)[k]);
  }
  return v;
}

function fold(lines: HookLine[], start?: RoomState): RoomState {
  let s = start;
  for (const l of lines) s = reduce(s === undefined ? undefined : deepFreeze(s), l);
  assert.ok(s);
  return s;
}

let clock = 0;
function ev(event: string, extra: Partial<HookLine> = {}): HookLine {
  clock += 10;
  return { v: 1, ts: clock, room: 't1', session: 's-1', event, ...extra };
}

const pre = (id: string, tool: string, input: unknown, extra: Partial<HookLine> = {}) =>
  ev('PreToolUse', { tool, tool_use_id: id, input, ...extra });
const ask = (tool: string, input: unknown, extra: Partial<HookLine> = {}) => ev('PermissionRequest', { tool, input, ...extra });
const post = (id: string, tool: string, input: unknown, extra: Partial<HookLine> = {}) =>
  ev('PostToolUse', { tool, tool_use_id: id, input, ...extra });

function started(): RoomState {
  return fold([ev('SessionStart', { model: 'claude-opus-5-5' }), ev('UserPromptSubmit', { prompt: 'do it', synthetic: false })]);
}

function assertBlockedInvariant(s: RoomState, where: string): void {
  assert.equal(s.state === 'blocked', s.block !== undefined, `${where}: state ${s.state}, block ${JSON.stringify(s.block)}`);
}

test('modelKey maps model ids to the lounge cast', () => {
  assert.equal(modelKey('claude-haiku-5-5'), 'haiku');
  assert.equal(modelKey('claude-sonnet-4-6'), 'sonnet');
  assert.equal(modelKey('claude-opus-5-5[1m]'), 'opus');
  assert.equal(modelKey('fable'), 'fable');
  assert.equal(modelKey('gpt-x'), 'unknown');
  assert.equal(modelKey(undefined), 'unknown');
});

test('folding the fixture yields the measured state at every step', () => {
  const expected: LiveState[] = [
    'coffee', 'work', 'work', 'blocked', 'blocked', 'work', 'ready', 'ready', // touch hello.txt (manual permission)
    'work', 'work', 'blocked', 'work', 'ready', 'ready', // AskUserQuestion
    'work', 'work', 'work', 'work', 'work', 'work', 'work', 'work', 'work', 'work', 'work', // background subagent
    'ready', 'ready',
    'work', 'work', 'work', 'ready', 'ready', // auto mode, allowed
    'work', 'work', 'work', 'ready', 'ready', // auto mode, PermissionDenied without a block
    'work', 'work', 'blocked', 'work', 'whisky', 'whisky', 'whisky', 'exit', // gh pr create
  ];
  assert.equal(FIXTURE.length, expected.length);
  let s: RoomState | undefined;
  const seen: LiveState[] = [];
  for (const [i, l] of FIXTURE.entries()) {
    const next = reduce(s === undefined ? undefined : deepFreeze(s), l)!;
    assert.equal(next.updatedAt, l.ts, `line ${i + 1}: updatedAt`);
    if (s !== undefined) {
      if (next.state === s.state && next.block === s.block) assert.equal(next.since, s.since, `line ${i + 1}: since kept`);
      else assert.equal(next.since, l.ts, `line ${i + 1}: since moved`);
    }
    assertBlockedInvariant(next, `line ${i + 1}`);
    seen.push(next.state);
    s = next;
  }
  assert.deepEqual(seen, expected);

  const at = (n: number) => fold(FIXTURE.slice(0, n));
  assert.equal(at(1).model, 'haiku');
  assert.equal(at(1).room, 't1');
  assert.equal(at(1).session, 's-0001');
  assert.equal(at(2).task, 'Create an empty file hello.txt');
  assert.deepEqual(at(18).subagents, [{ id: 'a1', type: 'general-purpose', model: 'haiku' }]);
  assert.deepEqual(at(24).subagents, []);
  assert.equal(at(25).task, 'Create an empty file hello.txt', 'later and synthetic prompts keep the task');
  assert.equal(at(40).block?.detail, 'gh pr create --fill');
  assert.equal(at(40).block?.toolUseId, 'toolu_P1');
  assert.equal(at(41).prUrl, 'https://github.com/acme/app/pull/12');
  assert.equal(at(10).steps.at(-1), 'AskUserQuestion: Which fruit?');
  assert.deepEqual(at(45).steps, ['Agent: List files', 'Bash: ls', 'Bash: touch a.txt', 'Bash: rm -rf ../outside', 'Bash: gh pr create --fill']);
});

test('phantom SubagentStop (agent_type "") is ignored', () => {
  const s0 = fold([
    ev('SessionStart'),
    ev('SubagentStart', { agent_id: 'a1', agent_type: 'general-purpose' }),
    ev('Stop', { background_running: 1 }),
  ]);
  const s1 = reduce(s0, ev('SubagentStop', { agent_id: 'a1', agent_type: '' }));
  assert.deepEqual(s1.subagents, s0.subagents);
  assert.equal(s1.state, 'work');
  const s2 = reduce(s0, ev('SubagentStart', { agent_id: 'a9', agent_type: '' }));
  assert.deepEqual(s2.subagents, s0.subagents);
});

test('Stop with a running background task stays work; without one goes ready', () => {
  assert.equal(reduce(started(), ev('Stop', { background_running: 2 })).state, 'work');
  assert.equal(reduce(started(), ev('Stop', { background_running: 0 })).state, 'ready');
  assert.equal(reduce(started(), ev('Stop')).state, 'ready');
});

test('Bash touch PermissionRequest blocks with a permission', () => {
  const s = fold(FIXTURE.slice(0, 4));
  assert.equal(s.state, 'blocked');
  assert.equal(s.block?.kind, 'permission');
  assert.equal(s.block?.tool, 'Bash');
  assert.equal(s.block?.detail, 'touch hello.txt');
  assert.equal(s.block?.toolUseId, 'toolu_A1');
});

test('AskUserQuestion PermissionRequest blocks with a question and its 3 options', () => {
  const s = fold(FIXTURE.slice(0, 11));
  assert.equal(s.state, 'blocked');
  assert.equal(s.block?.kind, 'question');
  assert.equal(s.block?.tool, 'AskUserQuestion');
  assert.equal(s.block?.detail, 'Which fruit?');
  assert.deepEqual(s.block?.questions, [
    {
      question: 'Which fruit?',
      options: [
        { label: 'Apple', description: 'Apple' },
        { label: 'Banana', description: 'Banana' },
        { label: 'Cherry', description: 'Cherry' },
      ],
    },
  ]);
});

test('permission detail falls back to file_path, then JSON, capped at 200 chars', () => {
  const edit = { file_path: '/tmp/a.txt', old_string: 'a', new_string: 'b' };
  assert.equal(fold([pre('e1', 'Edit', edit), ask('Edit', edit)], started()).block?.detail, '/tmp/a.txt');
  const web = { url: 'https://example.com', prompt: 'x'.repeat(500) };
  const d = fold([pre('w1', 'WebFetch', web), ask('WebFetch', web)], started()).block?.detail ?? '';
  assert.ok(d.startsWith('{"url":"https://example.com"'));
  assert.ok(d.length <= 200);
  // The hook falls back to a plain string when an input cannot keep its shape.
  assert.equal(fold([ask('Bash', 'clipped…')], started()).block?.detail, 'clipped…');
});

test('denial path: PermissionRequest then a main UserPromptSubmit goes back to work with no block', () => {
  const s = fold([...FIXTURE.slice(0, 4), ev('UserPromptSubmit', { session: 's-0001', prompt: 'never mind', synthetic: false })]);
  assert.equal(s.state, 'work');
  assert.equal(s.block, undefined);
  assert.equal(s.task, 'Create an empty file hello.txt');
});

test('a main Stop clears a block', () => {
  const s = fold([...FIXTURE.slice(0, 4), ev('Stop', { session: 's-0001' })]);
  assert.equal(s.state, 'ready');
  assert.equal(s.block, undefined);
});

test('a Stop or UserPromptSubmit from a subagent leaves the block and the state alone', () => {
  const cmd = { command: 'touch q' };
  const blocked = fold([pre('m1', 'Bash', cmd), ask('Bash', cmd)], started());
  const sub = { agent_id: 'a1', agent_type: 'general-purpose' };
  for (const l of [ev('Stop', sub), ev('UserPromptSubmit', { ...sub, prompt: 'x', synthetic: false }), ev('StopFailure', sub)]) {
    const s = reduce(blocked, l);
    assert.equal(s.state, 'blocked', l.event);
    assert.equal(s.block?.toolUseId, 'm1', l.event);
  }
});

test('waitingOn is capped at 200 chars', () => {
  const long = 'gh run watch ' + '9'.repeat(400);
  assert.ok((reduce(started(), pre('w9', 'Bash', { command: long })).waitingOn ?? '').length <= 200);
  assert.ok((reduce(started(), ev('MaitreStatus', { session: '', status: 'waiting', text: 'x'.repeat(400) })).waitingOn ?? '').length <= 200);
});

test('parallel tools: only the blocked call clears the block', () => {
  const a = { command: 'ls' };
  const b = { command: 'touch b' };
  let s = fold([pre('tA', 'Bash', a), pre('tB', 'Bash', b), ask('Bash', b)], started());
  assert.equal(s.state, 'blocked');
  assert.equal(s.block?.toolUseId, 'tB');
  s = reduce(s, pre('tC', 'Read', { file_path: '/x' }));
  assert.equal(s.state, 'blocked', 'a parallel PreToolUse does not clear the block');
  s = reduce(s, post('tA', 'Bash', a));
  assert.equal(s.state, 'blocked');
  assert.equal(s.block?.toolUseId, 'tB');
  s = reduce(s, post('tB', 'Bash', b));
  assert.equal(s.state, 'work');
  assert.equal(s.block, undefined);
});

test('PermissionRequest pairs with the most recent matching PreToolUse, never a finished one', () => {
  const cmd = { command: 'touch x' };
  let s = fold([pre('t1', 'Bash', cmd), post('t1', 'Bash', cmd), pre('t2', 'Bash', cmd), pre('t3', 'Bash', { command: 'other' })], started());
  s = reduce(s, ask('Bash', cmd));
  assert.equal(s.block?.toolUseId, 't2');
  s = reduce(s, post('t3', 'Bash', { command: 'other' }));
  assert.equal(s.state, 'blocked');
  s = reduce(s, ev('PostToolUseFailure', { tool: 'Bash', tool_use_id: 't2', response: { is_error: true } }));
  assert.equal(s.state, 'work');
  assert.equal(s.block, undefined);
});

test('a block with an unknown id clears only on the PostToolUse of that call, not on PermissionDenied', () => {
  const input = { command: 'touch y' };
  const blocked = fold([ask('Bash', input)], started());
  assert.equal(blocked.state, 'blocked');
  assert.equal(blocked.block?.toolUseId, undefined);
  const others = [
    ev('PermissionDenied', { tool: 'Bash', tool_use_id: 'tz', input }),
    post('tr', 'Read', { file_path: '/x' }),
    post('to', 'Bash', { command: 'ls' }),
    post('ts', 'Bash', input, { agent_id: 'a1' }),
  ];
  for (const l of others) assert.equal(reduce(blocked, l).state, 'blocked', `${l.event} ${l.tool_use_id}`);
  for (const l of [post('tz', 'Bash', input), ev('PostToolUseFailure', { tool: 'Bash', tool_use_id: 'tz', input })]) {
    const cleared = reduce(blocked, l);
    assert.equal(cleared.state, 'work', l.event);
    assert.equal(cleared.block, undefined, l.event);
  }
});

test('an unknown-id block whose input was cut, or a question, clears on the same tool', () => {
  // A PostToolUse input has a smaller cap than a PermissionRequest's, and an answered question may carry its answers.
  const cut = reduce(fold([ask('Bash', { command: 'long' })], started()), post('c1', 'Bash', { command: 'lo…' }, { input_truncated: true }));
  assert.equal(cut.block, undefined);
  const asked = fold([ask('Bash', 'cut…', { input_truncated: true })], started());
  assert.equal(reduce(asked, post('c2', 'Bash', { command: 'cut' })).block, undefined);
  const questions = [{ question: 'Which?', options: [{ label: 'A' }] }];
  const q = fold([ask('AskUserQuestion', { questions })], started());
  assert.equal(reduce(q, post('c3', 'AskUserQuestion', { questions, answers: { 'Which?': 'A' } })).block, undefined);
});

test('PermissionDenied clears only on the exact id and is a no-op without a block', () => {
  const cmd = { command: 'rm -rf ../outside' };
  const blocked = fold([pre('d1', 'Bash', cmd), ask('Bash', cmd)], started());
  assert.equal(reduce(blocked, ev('PermissionDenied', { tool: 'Bash', tool_use_id: 'other', input: cmd })).state, 'blocked');
  const cleared = reduce(blocked, ev('PermissionDenied', { tool: 'Bash', tool_use_id: 'd1', input: cmd }));
  assert.equal(cleared.state, 'work');
  assert.equal(cleared.block, undefined);
  const free = fold([pre('d2', 'Bash', cmd)], started());
  const after = reduce(free, ev('PermissionDenied', { tool: 'Bash', tool_use_id: 'd2', input: cmd }));
  assert.equal(after.state, 'work');
  assert.equal(after.since, free.since);
});

test('a PostToolUse without its PreToolUse is tolerated', () => {
  const s = reduce(started(), post('ghost', 'Bash', { command: 'ls' }));
  assert.equal(s.state, 'work');
  const fail = reduce(started(), ev('PostToolUseFailure', { tool: 'Bash', tool_use_id: 'ghost2' }));
  assert.equal(fail.state, 'work');
  const fresh = reduce(undefined, post('ghost3', 'Bash', { command: 'ls' }))!;
  assert.equal(fresh.state, 'work');
});

test('a subagent PermissionRequest blocks the room and its PostToolUse unblocks it', () => {
  const cmd = { command: 'npm test' };
  const sub = { agent_id: 'a1', agent_type: 'general-purpose' };
  let s = fold([ev('Stop', { background_running: 1 }), pre('s1', 'Bash', cmd, sub), ask('Bash', cmd, sub)], started());
  assert.equal(s.state, 'blocked');
  assert.equal(s.block?.toolUseId, 's1');
  assert.equal(s.block?.detail, 'npm test');
  s = reduce(s, post('s1', 'Bash', cmd, sub));
  assert.equal(s.state, 'work');
  assert.equal(s.block, undefined);
});

test("a subagent's SubagentStop clears its own block, and the main Stop then leaves the room ready", () => {
  const cmd = { command: 'npm test' };
  const sub = { agent_id: 'a1', agent_type: 'general-purpose' };
  const asked = fold([ev('Stop', { background_running: 1 }), pre('s1', 'Bash', cmd, sub), ask('Bash', cmd, sub)], started());
  assert.equal(asked.block?.agentId, 'a1');
  const other = reduce(asked, ev('SubagentStop', { agent_id: 'a2', agent_type: 'Explore' }));
  assert.equal(other.state, 'blocked', "another subagent's stop leaves the block");
  const done = reduce(asked, ev('SubagentStop', sub));
  assertBlockedInvariant(done, 'after SubagentStop');
  assert.equal(done.block, undefined);
  assert.equal(done.state, 'work');
  const stopped = reduce(done, ev('Stop'));
  assert.equal(stopped.state, 'ready');
  assert.equal(stopped.block, undefined);
  // Its pending call is gone too: a late request with the same input no longer pairs with it.
  const late = reduce(stopped, ask('Bash', cmd));
  assert.equal(late.block?.toolUseId, undefined);
  assert.equal(late.block?.agentId, undefined);
});

test('a SubagentStop leaves a declared block and the main agent\'s block alone', () => {
  const sub = { agent_id: 'a1', agent_type: 'general-purpose' };
  const declared = fold([ev('MaitreStatus', { status: 'blocked', text: 'Which env?', options: ['dev'] }), ev('SubagentStop', sub)], started());
  assert.equal(declared.state, 'blocked');
  assert.equal(declared.block?.tool, 'maitre status');
  const mainAsk = fold([pre('m1', 'Bash', { command: 'ls' }), ask('Bash', { command: 'ls' }), ev('SubagentStop', sub)], started());
  assert.equal(mainAsk.state, 'blocked');
  assert.equal(mainAsk.block?.toolUseId, 'm1');
});

test('subagent tool calls push steps but leave the main state alone', () => {
  const s0 = reduce(started(), ev('Stop'));
  const s1 = reduce(s0, pre('s2', 'Grep', { pattern: 'TODO' }, { agent_id: 'a1', agent_type: 'Explore' }));
  assert.equal(s1.state, 'ready');
  assert.equal(s1.steps.at(-1), 'Grep: TODO');
});

test('steps keep the last 5 and inputs are shortened', () => {
  const long = 'echo ' + 'x'.repeat(300);
  const s = fold(
    [1, 2, 3, 4, 5, 6].map((n) => pre(`p${n}`, 'Bash', { command: n === 6 ? long : `echo ${n}` })),
    started(),
  );
  assert.equal(s.steps.length, 5);
  assert.equal(s.steps[0], 'Bash: echo 2');
  assert.ok(s.steps[4]!.startsWith('Bash: echo xxx'));
  assert.ok(s.steps[4]!.length <= 100);
});

test('the task is the first non-synthetic prompt, capped at 120 chars', () => {
  const s = fold([
    ev('SessionStart'),
    ev('UserPromptSubmit', { prompt: '<task-notification>x</task-notification>', synthetic: true }),
    ev('UserPromptSubmit', { prompt: 'Fix the bug '.repeat(30), synthetic: false }),
    ev('UserPromptSubmit', { prompt: 'and then this', synthetic: false }),
  ]);
  assert.ok(s.task.startsWith('Fix the bug Fix'));
  assert.ok(s.task.length <= 120);
});

test("the task skips the reception brief's header line", () => {
  const s = fold([
    ev('SessionStart'),
    ev('UserPromptSubmit', { prompt: '# Brief from the maître reception\n\nadd a README line saying hello', synthetic: false }),
  ]);
  assert.equal(s.task, 'add a README line saying hello');
});

test('watch commands set smoke until their own PostToolUse', () => {
  const watch = { command: 'gh pr checks 12 --watch' };
  let s = reduce(started(), pre('w1', 'Bash', watch));
  assert.equal(s.state, 'smoke');
  assert.equal(s.waitingOn, 'gh pr checks 12 --watch');
  s = reduce(s, pre('r1', 'Read', { file_path: '/x' }));
  assert.equal(s.state, 'smoke');
  s = reduce(s, post('r1', 'Read', { file_path: '/x' }));
  assert.equal(s.state, 'smoke');
  s = reduce(s, post('w1', 'Bash', watch));
  assert.equal(s.state, 'work');
  assert.equal(s.waitingOn, undefined);
  for (const cmd of ['gh run watch 99', 'kubectl get pods --watch', 'gh pr checks']) {
    assert.equal(reduce(started(), pre('w2', 'Bash', { command: cmd })).state, 'smoke', cmd);
  }
  assert.equal(reduce(started(), pre('w3', 'Bash', { command: 'gh pr view 12' })).state, 'work');
});

test('MaitreStatus waiting/working/blocked', () => {
  const waiting = reduce(started(), ev('MaitreStatus', { session: '', status: 'waiting', text: 'CI' }));
  assert.equal(waiting.state, 'smoke');
  assert.equal(waiting.waitingOn, 'CI');
  assert.equal(waiting.session, 's-1', 'a CLI line without the session id never resets the room');
  // The declaration runs inside a Bash call; that call's own PostToolUse keeps the room smoking.
  const postWait = reduce(waiting, post('m1', 'Bash', { command: 'maitre status waiting "CI"' }));
  assert.equal(postWait.state, 'smoke');
  assert.equal(reduce(postWait, pre('m2', 'Bash', { command: 'sleep 60' })).state, 'smoke');
  const working = reduce(postWait, ev('MaitreStatus', { session: '', status: 'working', text: 'fixing' }));
  assert.equal(working.state, 'work');
  assert.equal(working.waitingOn, undefined);
  const blocked = reduce(started(), ev('MaitreStatus', { session: '', status: 'blocked', text: 'Merge now?', options: ['Yes', 'No'] }));
  assert.equal(blocked.state, 'blocked');
  assert.equal(blocked.block?.kind, 'question');
  assert.equal(blocked.block?.detail, 'Merge now?');
  assert.deepEqual(blocked.block?.questions, [{ question: 'Merge now?', options: [{ label: 'Yes' }, { label: 'No' }] }]);
  assert.equal(blocked.block?.toolUseId, undefined);
});

const declare = (status: 'waiting' | 'working' | 'blocked', text: string, options?: string[]) =>
  ev('MaitreStatus', { session: '', status, text, ...(options ? { options } : {}) });

// The room runs `maitre status ...` through Bash: PreToolUse, the MaitreStatus line, then PostToolUse.
function declaredVia(status: 'waiting' | 'blocked', text: string): HookLine[] {
  const cmd = { command: `maitre status ${status} "${text}"` };
  return [pre('ms', 'Bash', cmd), declare(status, text), post('ms', 'Bash', cmd)];
}

test('a declared block survives its own Bash call, other tool results and a main Stop', () => {
  let s = fold(declaredVia('blocked', 'Merge now?'), started());
  assert.equal(s.state, 'blocked');
  assert.equal(s.block?.detail, 'Merge now?');
  s = fold(
    [
      post('unknown', 'Bash', { command: 'ls' }),
      ev('PostToolUseFailure', { tool: 'Bash', tool_use_id: 'other' }),
      ev('PermissionDenied', { tool: 'Bash', tool_use_id: 'other' }),
      ev('Stop'),
      ev('StopFailure'),
      ev('UserPromptSubmit', { prompt: '<task-notification>x</task-notification>', synthetic: true }),
    ],
    s,
  );
  assert.equal(s.state, 'blocked');
  assert.equal(s.block?.tool, 'maitre status');
});

test('a declared wait survives tool results and a main Stop keeps smoke', () => {
  let s = fold(declaredVia('waiting', 'CI'), started());
  assert.equal(s.state, 'smoke');
  s = fold([post('unknown', 'Bash', { command: 'ls' }), ev('PostToolUseFailure', { tool: 'Bash', tool_use_id: 'x' })], s);
  assert.equal(s.state, 'smoke');
  s = reduce(s, ev('Stop'));
  assert.equal(s.state, 'smoke');
  assert.equal(s.waitingOn, 'CI');
  s = reduce(s, ev('UserPromptSubmit', { prompt: '<task-notification>x</task-notification>', synthetic: true }));
  assert.equal(s.state, 'smoke');
  // A watch command does not take over a declared wait.
  s = fold([pre('w5', 'Bash', { command: 'gh pr checks --watch' }), post('w5', 'Bash', { command: 'gh pr checks --watch' })], s);
  assert.equal(s.state, 'smoke');
  assert.equal(s.waitingOn, 'CI');
});

test('a hook block keeps its own rules under a declared wait', () => {
  const cmd = { command: 'touch h' };
  let s = fold([declare('waiting', 'CI'), pre('h1', 'Bash', cmd), ask('Bash', cmd)], started());
  assert.equal(s.state, 'blocked');
  s = reduce(s, post('h1', 'Bash', cmd));
  assert.equal(s.state, 'smoke');
  s = fold([pre('h2', 'Bash', cmd), ask('Bash', cmd), ev('Stop')], s);
  assert.equal(s.state, 'smoke');
  assert.equal(s.block, undefined);
});

test('a new MaitreStatus replaces the declared state', () => {
  const blocked = fold([declare('blocked', 'Merge now?')], started());
  const working = reduce(blocked, declare('working', 'merging'));
  assert.equal(working.state, 'work');
  assert.equal(working.block, undefined);
  const waiting = reduce(blocked, declare('waiting', 'CI'));
  assert.equal(waiting.state, 'smoke');
  assert.equal(waiting.block, undefined);
  const reblocked = reduce(waiting, declare('blocked', 'Deploy?', ['Yes']));
  assert.equal(reblocked.state, 'blocked');
  assert.equal(reblocked.waitingOn, undefined);
  assert.equal(reblocked.block?.detail, 'Deploy?');
  // After working, the declaration no longer holds the room on Stop.
  assert.equal(reduce(reduce(waiting, declare('working', 'x')), ev('Stop')).state, 'ready');
});

test('a main non-synthetic prompt, an exit or a new session clears declared states', () => {
  for (const d of [declare('blocked', 'Merge now?'), declare('waiting', 'CI')]) {
    const s = fold([d], started());
    const spoke = reduce(s, ev('UserPromptSubmit', { prompt: 'go', synthetic: false }));
    assert.equal(spoke.state, 'work');
    assert.equal(spoke.block, undefined);
    assert.equal(spoke.waitingOn, undefined);
    assert.equal(reduce(spoke, ev('Stop')).state, 'ready');
    for (const end of [ev('SessionEnd'), ev('MaitreExit', { session: '' })]) {
      const gone = reduce(s, end);
      assert.equal(gone.state, 'exit');
      assert.equal(gone.block, undefined);
      assert.equal(gone.waitingOn, undefined);
    }
    const next = reduce(s, ev('SessionStart', { session: 's-2' }));
    assert.equal(next.state, 'coffee');
    assert.equal(next.block, undefined);
    assert.equal(next.waitingOn, undefined);
    assert.equal(reduce(next, ev('Stop', { session: 's-2' })).state, 'ready');
    // A same-session SessionStart (compact, resume) keeps the declaration.
    assert.notEqual(reduce(s, ev('SessionStart')).state, 'coffee');
  }
});

test('MaitreExit and SessionEnd leave the room', () => {
  assert.equal(reduce(started(), ev('MaitreExit', { session: '' })).state, 'exit');
  assert.equal(reduce(started(), ev('SessionEnd')).state, 'exit');
});

test('an exited room stays exited for its own late lines; a SessionStart or a new session reopens it', () => {
  const sid = { session: 's-0001' };
  const gone = fold(FIXTURE);
  assert.equal(gone.state, 'exit');
  const late = [
    post('late', 'Bash', { command: 'ls' }, sid),
    pre('late2', 'Bash', { command: 'ls' }, sid),
    ev('Stop', sid),
    ev('UserPromptSubmit', { ...sid, prompt: 'hi', synthetic: false }),
    ev('PermissionRequest', { ...sid, tool: 'Bash', input: { command: 'ls' } }),
    ev('Notification', sid),
    ev('MaitreStatus', { session: '', status: 'working', text: 'x' }),
    ev('MaitreStatus', { session: '', status: 'blocked', text: 'x' }),
    ev('MaitreExit', { session: '' }),
    ev('PreToolUse', { session: '', tool: 'Bash', tool_use_id: 'e', input: {} }),
  ];
  for (const l of late) assert.equal(reduce(gone, l), gone, `${l.event} must not revive the room`);
  // --resume keeps the session id: its SessionStart reopens the room, live again, with what it had done.
  const resumed = reduce(gone, ev('SessionStart', sid));
  assert.equal(resumed.state, 'coffee');
  assert.equal(resumed.session, 's-0001');
  assert.equal(resumed.since, resumed.updatedAt);
  assert.deepEqual(resumed.subagents, []);
  assert.ok(gone.task !== '' && gone.steps.length > 0);
  assert.deepEqual([resumed.task, resumed.steps, resumed.reply, resumed.prUrl], [gone.task, gone.steps, gone.reply, gone.prUrl]);
  assert.equal(resumed.model, 'haiku');
  const next = reduce(gone, ev('SessionStart', { session: 's-0002' }));
  assert.equal(next.state, 'coffee');
  assert.equal(next.session, 's-0002');
  assert.equal(next.since, next.updatedAt);
  assert.deepEqual([next.task, next.steps, next.reply, next.prUrl], ['', [], undefined, undefined], 'a new session starts from nothing');
  for (const opener of [ev('UserPromptSubmit', { session: 's-0003', prompt: 'new work' }), ev('PreToolUse', { session: 's-0003', tool: 'Bash', tool_use_id: 'n', input: { command: 'ls' } })]) {
    const other = reduce(gone, opener);
    assert.equal(other.session, 's-0003');
    assert.deepEqual([other.reply, other.prUrl], [undefined, undefined], `${opener.event} of a new session starts from nothing`);
    assert.deepEqual(other.steps, opener.event === 'PreToolUse' ? ['Bash: ls'] : [], `${opener.event}: only its own step`);
    assert.equal(other.task, opener.event === 'UserPromptSubmit' ? 'new work' : '');
  }
  assert.equal(reduce(gone, ev('UserPromptSubmit', { session: 's-0003', prompt: 'hi', synthetic: false })).state, 'work');
  assert.equal(reduce(gone, pre('n', 'Bash', { command: 'ls' }, { session: 's-0004' })).state, 'work');
  // A room that only ever saw the CLI's MaitreExit (no session id yet) reopens on the first hook session.
  const bare = reduce(undefined, ev('MaitreExit', { session: '' }))!;
  assert.equal(bare.state, 'exit');
  assert.equal(reduce(bare, ev('Stop', { session: '' })), bare);
  const opened = reduce(bare, ev('SessionStart', { session: 's-0005' }));
  assert.equal(opened.state, 'coffee');
  assert.equal(opened.session, 's-0005');
});

test('StopFailure goes ready with an error step', () => {
  const s = reduce(started(), ev('StopFailure'));
  assert.equal(s.state, 'ready');
  assert.equal(s.steps.at(-1), 'stopped with an error');
});

test('Notification changes nothing but updatedAt', () => {
  const s0 = started();
  const s1 = reduce(s0, ev('Notification'));
  assert.equal(s1.state, s0.state);
  assert.equal(s1.since, s0.since);
  assert.ok(s1.updatedAt > s0.updatedAt);
});

test('a new session id resets subagents, block, task and PR', () => {
  const old = fold(FIXTURE.slice(0, 18));
  const blocked = fold(
    [
      post('x0', 'Bash', { command: 'gh pr create' }, { session: 's-0001', response: { stdout: 'https://github.com/acme/app/pull/7' } }),
      ev('MaitreStatus', { session: '', status: 'waiting', text: 'CI' }),
      pre('x1', 'Bash', { command: 'touch z' }, { session: 's-0001' }),
      ask('Bash', { command: 'touch z' }, { session: 's-0001' }),
    ],
    old,
  );
  assert.equal(blocked.state, 'blocked');
  assert.equal(blocked.subagents.length, 1);
  assert.equal(blocked.prUrl, 'https://github.com/acme/app/pull/7');
  assert.equal(blocked.waitingOn, 'CI');
  const s = reduce(blocked, ev('SessionStart', { session: 's-0002', model: 'claude-sonnet-4-6' }));
  assert.equal(s.session, 's-0002');
  assert.equal(s.state, 'coffee');
  assert.equal(s.block, undefined);
  assert.deepEqual(s.subagents, []);
  assert.deepEqual(s.steps, []);
  assert.equal(s.task, '');
  assert.equal(s.prUrl, undefined);
  assert.equal(s.waitingOn, undefined);
  assert.equal(s.model, 'sonnet');
  // The old session's pending calls are gone too: a matching request no longer correlates.
  assert.equal(reduce(s, ask('Bash', { command: 'touch z' }, { session: 's-0002' })).block?.toolUseId, undefined);
  // A lost SessionStart: any hook event with a new session id also resets.
  const s2 = reduce(blocked, ev('UserPromptSubmit', { session: 's-0003', prompt: 'hi', synthetic: false }));
  assert.equal(s2.session, 's-0003');
  assert.deepEqual(s2.subagents, []);
  assert.equal(s2.task, 'hi');
  assert.equal(s2.model, 'haiku', 'the model is kept when the new session did not announce one');
});

test('a SessionStart with the same session id keeps the room', () => {
  const s = reduce(fold(FIXTURE.slice(0, 18)), ev('SessionStart', { session: 's-0001' }));
  assert.equal(s.state, 'coffee');
  assert.equal(s.subagents.length, 1);
  assert.equal(s.task, 'Create an empty file hello.txt');
});

test('gh pr create stdout with a PR URL then Stop goes whisky', () => {
  const cmd = { command: 'gh pr create --fill' };
  const s = fold(
    [pre('p1', 'Bash', cmd), post('p1', 'Bash', cmd, { response: { stdout: 'Creating pull request\nhttps://github.com/acme/app/pull/34\n' } }), ev('Stop')],
    started(),
  );
  assert.equal(s.prUrl, 'https://github.com/acme/app/pull/34');
  assert.equal(s.state, 'whisky');
});

test('subagents register in either order and are removed on their SubagentStop', () => {
  const agent = { description: 'x', prompt: 'y', subagent_type: 'Explore' };
  const reg = post('g1', 'Agent', agent, { response: { agentId: 'a7', resolvedModel: 'claude-sonnet-4-6' } });
  const start = ev('SubagentStart', { agent_id: 'a7', agent_type: 'Explore' });
  const expected = [{ id: 'a7', type: 'Explore', model: 'sonnet' }];
  assert.deepEqual(fold([reg, start], started()).subagents, expected);
  assert.deepEqual(fold([start, reg], started()).subagents, expected);
  assert.deepEqual(fold([start], started()).subagents, [{ id: 'a7', type: 'Explore', model: 'unknown' }]);
  assert.deepEqual(fold([reg, start, ev('SubagentStop', { agent_id: 'a7', agent_type: 'Explore' })], started()).subagents, []);
});

test('a foreground subagent gets its model from the late PostToolUse(Agent), until the turn ends', () => {
  const agent = { description: 'x', prompt: 'y', subagent_type: 'Explore' };
  const sub = { agent_id: 'f1', agent_type: 'Explore' };
  const done = fold(
    [pre('g1', 'Agent', agent), ev('SubagentStart', sub), ev('SubagentStop', sub), post('g1', 'Agent', agent, { response: { agentId: 'f1', resolvedModel: 'claude-opus-5-5' } })],
    started(),
  );
  assert.deepEqual(done.subagents, [{ id: 'f1', type: '', model: 'opus' }]);
  const ends = [ev('Stop', { background_running: 1 }), ev('StopFailure'), ev('UserPromptSubmit', { prompt: 'next', synthetic: false })];
  for (const l of ends) assert.deepEqual(reduce(done, l).subagents, [], l.event);
  // Continued under the same id: it runs again, so the turn's end keeps it.
  const again = fold([ev('SubagentStart', sub), ev('Stop', { background_running: 1 })], done);
  assert.deepEqual(again.subagents, [{ id: 'f1', type: 'Explore', model: 'opus' }]);
});

test('a subagent block survives the main Stop and synthetic prompts, and clears on its own result', () => {
  const cmd = { command: 'npm test' };
  const sub = { agent_id: 'a1', agent_type: 'general-purpose' };
  const launch = post('g1', 'Agent', { description: 'x', prompt: 'y' }, { response: { agentId: 'a1', resolvedModel: 'claude-haiku-5-5' } });
  let s = fold([pre('g1', 'Agent', { description: 'x', prompt: 'y' }), launch, ev('SubagentStart', sub), pre('s1', 'Bash', cmd, sub), ask('Bash', cmd, sub)], started());
  assert.equal(s.block?.agentId, 'a1');
  s = reduce(s, ev('Stop', { background_running: 1 }));
  assert.equal(s.state, 'blocked');
  assert.equal(s.block?.toolUseId, 's1');
  s = reduce(s, ev('UserPromptSubmit', { prompt: '<task-notification>x</task-notification>', synthetic: true }));
  assert.equal(s.state, 'blocked');
  s = reduce(s, ev('StopFailure'));
  assert.equal(s.state, 'blocked');
  const answered = reduce(s, post('s1', 'Bash', cmd, sub));
  assert.equal(answered.state, 'work');
  assert.equal(answered.block, undefined);
  const spoke = reduce(s, ev('UserPromptSubmit', { prompt: 'stop that', synthetic: false }));
  assert.equal(spoke.state, 'work');
  assert.equal(spoke.block, undefined);
  // A request that arrives with agent_id but without a pending call is still the subagent's.
  const orphan = fold([ask('Bash', { command: 'x' }, sub), ev('Stop', { background_running: 1 })], started());
  assert.equal(orphan.state, 'blocked');
});

test('a running background shell does not keep the room working', () => {
  const stop = (tasks: unknown[]) =>
    throughHook([JSON.stringify({ hook_event_name: 'Stop', session_id: 's-1', background_tasks: tasks })])[0]!;
  const shell = { id: 'b1', type: 'shell', status: 'running', description: 'npm run dev' };
  const agent = { id: 'a1', type: 'subagent', status: 'running', agent_type: 'Explore' };
  assert.equal(reduce(started(), stop([shell])).state, 'ready');
  assert.equal(reduce(started(), stop([shell, agent])).state, 'work');
});

test('events from an older session never reset or change the room', () => {
  const old = fold(FIXTURE.slice(0, 18));
  const cleared = reduce(old, ev('SessionStart', { session: 's-0002', model: 'claude-haiku-5-5' }));
  assert.equal(cleared.session, 's-0002');
  for (const late of ['SessionEnd', 'Stop', 'SubagentStop', 'PostToolUse', 'PermissionRequest', 'Notification']) {
    const s = reduce(cleared, ev(late, { session: 's-0001', agent_id: late === 'SubagentStop' ? 'a1' : undefined, agent_type: 'x', tool: 'Bash', tool_use_id: 't' }));
    assert.equal(s, cleared, late);
  }
  const after = fold([ev('SessionEnd', { session: 's-0001' }), ev('UserPromptSubmit', { session: 's-0002', prompt: 'hi', synthetic: false })], cleared);
  assert.equal(after.state, 'work');
  assert.equal(after.session, 's-0002');
  // PreToolUse with a new id opens a new session too (its SessionStart and prompt were lost).
  assert.equal(reduce(cleared, pre('n1', 'Bash', { command: 'ls' }, { session: 's-0003' })).session, 's-0003');
});

test('stale main pending calls are dropped on a new prompt and on Stop; subagent calls survive', () => {
  const cmd = { command: 'touch s' };
  const denied = fold([pre('t1', 'Bash', cmd), ask('Bash', cmd)], started());
  const reprompt = fold([ev('UserPromptSubmit', { prompt: 'again', synthetic: false }), ask('Bash', cmd)], denied);
  assert.equal(reprompt.block?.toolUseId, undefined);
  const stopped = fold([ev('Stop'), ask('Bash', cmd)], denied);
  assert.equal(stopped.block?.toolUseId, undefined);
  const sub = { agent_id: 'a1', agent_type: 'Explore' };
  const kept = fold([pre('s9', 'Bash', cmd, sub), ev('Stop', { background_running: 1 }), ask('Bash', cmd, sub)], started());
  assert.equal(kept.block?.toolUseId, 's9');
});

test('reduce is total: odd inputs never throw', () => {
  const junk = (extra: Record<string, unknown>) => ({ ...ev('Bogus'), ...extra }) as unknown as HookLine;
  const odd: HookLine[] = [
    junk({ event: undefined }),
    junk({ event: 42 }),
    junk({ event: 'MaitreStatus', status: 'blocked', text: 5, options: 'Yes' }),
    junk({ event: 'MaitreStatus', status: 'blocked', options: { a: 1 } }),
    junk({ event: 'MaitreStatus', status: 'waiting', text: { x: 1 } }),
    junk({ event: 'MaitreExit', session: 7 }),
    junk({ event: 'SessionStart', model: 7 }),
    junk({ event: 'PostToolUse', tool: 'Agent', response: { agentId: 5, resolvedModel: 3 } }),
    junk({ event: 'PostToolUse', tool: 'Bash', response: 'x' }),
    junk({ event: 'PostToolUse', tool: 'Bash', response: null }),
    junk({ event: 'PostToolUse', tool: 7, tool_use_id: 8 }),
    junk({ event: 'SubagentStart', agent_id: 'a1', agent_type: 5 }),
    junk({ event: 'UserPromptSubmit', prompt: 5 }),
    junk({ event: 'Stop', background_running: '3' }),
    junk({ event: 'PreToolUse', tool: 'Bash', tool_use_id: 'z', input: null }),
    ev('Bogus'),
    ev('PreToolUse'),
    ev('PreToolUse', { tool: 'Bash', input: 'a string' }),
    ev('PreToolUse', { tool: 'AskUserQuestion', tool_use_id: 'q', input: { questions: 'nope' } }),
    ev('PermissionRequest', { tool: 'AskUserQuestion', input: { questions: [null, { question: 1, options: [{}, 'x'] }] } }),
    ev('PermissionRequest'),
    ev('PostToolUse', { tool: 'Agent', response: {} }),
    ev('PostToolUse', { tool: 'Bash', response: { stdout: 'no url' } }),
    ev('SubagentStart'),
    ev('SubagentStop'),
    ev('MaitreStatus'),
    ev('MaitreStatus', { status: 'blocked' }),
    ev('UserPromptSubmit'),
  ];
  for (const l of odd) {
    assert.doesNotThrow(() => reduce(undefined, l), l.event);
    assert.doesNotThrow(() => reduce(started(), l), l.event);
  }
  for (const l of odd) {
    const s = reduce(started(), l);
    assertBlockedInvariant(s, l.event);
  }
});

test('pending correlation state stays off the wire', () => {
  const cmd = { command: 'touch w' };
  const s = fold([pre('j1', 'Bash', cmd), ask('Bash', cmd)], started());
  const wire = JSON.parse(JSON.stringify(s)) as Record<string, unknown>;
  const allowed = new Set(['room', 'session', 'model', 'state', 'since', 'updatedAt', 'task', 'steps', 'tools', 'block', 'subagents', 'prUrl', 'waitingOn']);
  for (const k of Object.keys(wire)) assert.ok(allowed.has(k), `unexpected key on the wire: ${k}`);
  assert.equal(JSON.stringify(wire).includes('"pending'), false);
});

test('the pending map is bounded to the last 20 calls', () => {
  const first = { command: 'touch first' };
  const calls = [pre('k0', 'Bash', first)];
  for (let i = 1; i <= 20; i++) calls.push(pre(`k${i}`, 'Read', { file_path: `/f${i}` }));
  const s = fold([...calls, ask('Bash', first)], started());
  assert.equal(s.block?.toolUseId, undefined, 'the 21st-oldest call was dropped');
  const s2 = fold([...calls.slice(0, 20), ask('Bash', first)], started());
  assert.equal(s2.block?.toolUseId, 'k0');
});

test("a subagent's hand-back prompt is synthetic: it keeps a declared wait", () => {
  const handBack = FIXTURE.find((l) => l.event === 'UserPromptSubmit' && (l.prompt ?? '').startsWith('<agent-message'));
  assert.ok(handBack);
  assert.equal(handBack.synthetic, true);
  const waiting = reduce(started(), ev('MaitreStatus', { session: '', status: 'waiting', text: 'CI' }));
  assert.equal(waiting.state, 'smoke');
  const after = reduce(deepFreeze(waiting), { ...handBack, session: 's-1', ts: clock + 10 });
  assert.equal(after.state, 'smoke');
  assert.equal(after.waitingOn, 'CI');
});

test('a starting block from maître clears on the room\'s SessionStart; a declared block does not', () => {
  const starting = fold([ev('MaitreStatus', { session: '', status: 'blocked', text: 'Room is still starting — check its tab', options: [], starting: true })]);
  assert.equal(starting.state, 'blocked');
  const up = reduce(starting, ev('SessionStart', { model: 'claude-haiku-5-5' }));
  assert.equal(up.state, 'coffee');
  assert.equal(up.block, undefined);

  const viaPrompt = reduce(starting, ev('UserPromptSubmit', { prompt: 'go', synthetic: false }));
  assert.equal(viaPrompt.block, undefined);

  const declared = fold([declare('blocked', 'Merge now?', ['Yes'])], started());
  assert.equal(reduce(declared, ev('SessionStart', {})).state, 'blocked', 'only a starting block clears on SessionStart');
  const replaced = fold([ev('MaitreStatus', { session: '', status: 'blocked', text: 's', starting: true }), declare('blocked', 'Merge now?')]);
  assert.equal(reduce(replaced, ev('SessionStart', {})).state, 'blocked', 'a later declared block is not a starting one');
});

test("maître's starting block reopens an exited room on the same session (a wake that stops before SessionStart)", () => {
  const sid = { session: 's-0001' };
  const gone = fold(FIXTURE);
  assert.equal(gone.state, 'exit');
  const starting = reduce(gone, ev('MaitreStatus', { session: '', status: 'blocked', text: "Trust this folder? Answer in the room's tab", options: [], starting: true, resumes: 's-0001' }));
  assert.equal(starting.state, 'blocked');
  assert.equal(starting.block?.detail, "Trust this folder? Answer in the room's tab");
  assert.equal(starting.session, 's-0001', "the session the note says it resumes, not the line's blank one");
  assert.equal(starting.since, starting.updatedAt);
  assert.deepEqual([starting.task, starting.steps, starting.reply, starting.prUrl], [gone.task, gone.steps, gone.reply, gone.prUrl], 'the resumed session is the same room');
  const up = reduce(starting, ev('SessionStart', sid));
  assert.equal(up.state, 'coffee');
  assert.equal(up.block, undefined);
  assert.equal(up.session, 's-0001');
  assert.deepEqual([up.task, up.steps], [gone.task, gone.steps]);
  const died = reduce(starting, ev('MaitreExit', { session: '' }));
  assert.equal(died.state, 'exit');
  assert.equal(died.session, 's-0001', 'a Claude that dies at the question leaves a session to wake');
  assert.equal(reduce(gone, ev('MaitreStatus', { session: '', status: 'blocked', text: 'x', options: [] })), gone, 'only the starting block reopens');
  assert.equal(reduce(gone, ev('MaitreStatus', { session: '', status: 'working', text: 'x', starting: true })), gone);
  const fresh = reduce(starting, ev('SessionStart', { session: 's-0002' }));
  assert.equal(fresh.state, 'coffee', "a fresh Claude's own session takes over");
  assert.equal(fresh.session, 's-0002');
  assert.deepEqual([fresh.task, fresh.steps, fresh.reply, fresh.prUrl], ['', [], undefined, undefined], 'and starts from nothing');
});

test("a starting note that names no session (a fresh open of a reused name) or another one starts from nothing", () => {
  const gone = fold(FIXTURE);
  assert.equal(gone.state, 'exit');
  assert.ok(gone.task !== '');
  const note = (extra: Partial<HookLine> = {}) => ev('MaitreStatus', { session: '', status: 'blocked', text: 'Room is still starting — check its tab', options: [], starting: true, ...extra });
  const open = reduce(gone, note());
  assert.deepEqual([open.state, open.session, open.task, open.steps, open.reply, open.prUrl], ['blocked', '', '', [], undefined, undefined]);
  const other = reduce(gone, note({ resumes: 's-0009' }));
  assert.deepEqual([other.session, other.task, other.prUrl], ['s-0009', '', undefined]);
  // The earlier opening died without an exit line (a crash), then the name was opened again.
  const crashed = fold(FIXTURE.filter((l) => l.event !== 'SessionEnd'));
  assert.notEqual(crashed.state, 'exit');
  assert.ok(crashed.task !== '');
  const reopened = reduce(crashed, note());
  assert.deepEqual([reopened.state, reopened.session, reopened.task, reopened.prUrl], ['blocked', '', '', undefined]);
  const woken = reduce(crashed, note({ resumes: crashed.session }));
  assert.deepEqual([woken.state, woken.session, woken.task], ['blocked', crashed.session, crashed.task], 'a wake of that crashed room keeps it');
});

test('Stop keeps the last reply; the next prompt clears it', () => {
  const s1 = reduce(started(), ev('Stop', { last_message: 'São 14:52 de quinta.' }));
  assert.equal(s1.reply, 'São 14:52 de quinta.');
  assert.equal(reduce(s1, ev('Stop', { last_message: '   ' })).reply, 'São 14:52 de quinta.');
  assert.equal(reduce(s1, ev('UserPromptSubmit', { prompt: 'e amanhã?' })).reply, undefined);
  assert.equal(reduce(s1, ev('UserPromptSubmit', { prompt: '<task-notification>', synthetic: true })).reply, 'São 14:52 de quinta.');
  const long = reduce(started(), ev('Stop', { last_message: `  \n${'x'.repeat(900)}` })).reply ?? '';
  assert.equal(long.length, 500);
  assert.ok(long.startsWith('x') && long.endsWith('…'));
  assert.equal(reduce(started(), ev('Stop', { last_message: '  \nok\n' })).reply, 'ok');
  assert.equal(reduce(started(), ev('Stop', { last_message: '😀'.repeat(600) })).reply, `${'😀'.repeat(499)}…`);
  assert.equal(reduce(started(), ev('Stop', { agent_id: 'a1', last_message: 'from a subagent' })).reply, undefined);
});

test("a wake's unseen mark changes nothing in the room's state and is no activity", () => {
  const up = reduce(fold(FIXTURE.slice(0, 3)), ev('SessionStart', { session: 's-0001' }));
  const mark = ev('MaitreUnseen', { session: '', resumes: 's-0001', run: '0123456789abcdef' });
  assert.equal(reduce(up, mark), up);
  const gone = fold(FIXTURE);
  assert.equal(reduce(gone, mark), gone);
  assert.equal(countsAsActivity(mark), false);
});

test('a Bash permission carries the full command as input, unsafe characters replaced, newlines and tabs kept', () => {
  const command = `printf 'a\\tb'\n\tgit push‮\u0007\r ${'y'.repeat(300)}`;
  const s = fold([pre('b1', 'Bash', { command }), ask('Bash', { command })], started());
  assert.equal(s.block?.input, `printf 'a\\tb'\n\tgit push??? ${'y'.repeat(300)}`);
  assert.equal(s.block?.truncated, false);
  assert.equal(s.block?.detail, `printf 'a\\tb' git push‮\u0007 ${'y'.repeat(300)}`.slice(0, 199) + '…', 'detail as before');
});

test('a tool input past 4096 characters is cut there, never half a surrogate pair, and marked truncated', () => {
  const long = fold([ask('Bash', { command: 'x'.repeat(5000) })], started()).block!;
  assert.equal(long.input, 'x'.repeat(4096));
  assert.equal(long.truncated, true);
  const pairs = fold([ask('Bash', { command: `x${'😀'.repeat(3000)}` })], started()).block!;
  assert.equal(pairs.input, `x${'😀'.repeat(2047)}`);
  assert.equal(pairs.truncated, true);
  const exact = fold([ask('Bash', { command: 'x'.repeat(4096) })], started()).block!;
  assert.equal(exact.truncated, false);
});

test('an input the hook already cut is truncated: its flag, or a plain string in place of the input', () => {
  assert.equal(fold([ask('Bash', { command: 'xx…' }, { input_truncated: true })], started()).block?.truncated, true);
  const clipped = fold([ask('Bash', '{"command":"xx…')], started()).block!;
  assert.equal(clipped.input, '{"command":"xx…');
  assert.equal(clipped.truncated, true);
});

test('Edit, MultiEdit and Write inputs are labelled, every value line marked; any other tool gets compact JSON', () => {
  const edit = { file_path: '/w/a.ts', old_string: 'let a = 1;', new_string: 'const a = 1;' };
  assert.equal(fold([ask('Edit', edit)], started()).block?.input, 'old_string:\n│ let a = 1;\n\nnew_string:\n│ const a = 1;');
  assert.equal(fold([ask('Edit', { ...edit, replace_all: true })], started()).block?.input, 'old_string:\n│ let a = 1;\n\nnew_string:\n│ const a = 1;\n\nreplace_all:\n│ true');
  const multi = { file_path: '/w/a.ts', edits: [{ old_string: 'a', new_string: 'b' }, { old_string: 'c', new_string: 'd', replace_all: true }] };
  assert.equal(
    fold([ask('MultiEdit', multi)], started()).block?.input,
    'edit 1 old_string:\n│ a\n\nedit 1 new_string:\n│ b\n\nedit 2 old_string:\n│ c\n\nedit 2 new_string:\n│ d\n\nedit 2 replace_all:\n│ true',
  );
  const write = { file_path: '/w/new.ts', content: 'export {};\n' };
  assert.equal(fold([ask('Write', write)], started()).block?.input, 'file_path:\n│ /w/new.ts\n\ncontent:\n│ export {};\n│ ');
  const web = { url: 'https://example.com', prompt: 'summarize' };
  assert.equal(fold([ask('WebFetch', web)], started()).block?.input, '{"url":"https://example.com","prompt":"summarize"}');
  const odd = { file_path: '/w/a.ts' };
  assert.equal(fold([ask('Edit', odd)], started()).block?.input, '{"file_path":"/w/a.ts"}', 'a shape we do not know is shown as JSON');
});

test('a question keeps multiSelect when it is set, and only then', () => {
  const input = {
    questions: [
      { question: 'Which?', multiSelect: true, options: [{ label: 'A' }, { label: 'B' }] },
      { question: 'One?', multiSelect: false, options: [{ label: 'C' }] },
      { question: 'Plain?', options: [{ label: 'D' }] },
    ],
  };
  const s = fold([ask('AskUserQuestion', input)], started());
  assert.deepEqual(s.block?.questions, [
    { question: 'Which?', multiSelect: true, options: [{ label: 'A' }, { label: 'B' }] },
    { question: 'One?', options: [{ label: 'C' }] },
    { question: 'Plain?', options: [{ label: 'D' }] },
  ]);
});

test("MaitreAnswered clears the block with its tool_use_id; another id, no id or a declared block are left alone", () => {
  const cmd = { command: 'touch q' };
  const blocked = fold([pre('q1', 'Bash', cmd), ask('Bash', cmd)], started());
  assert.equal(blocked.block?.toolUseId, 'q1');
  const answered = reduce(blocked, ev('MaitreAnswered', { session: '', tool_use_id: 'q1' }));
  assert.equal(answered.block, undefined);
  assert.equal(answered.state, 'work');
  assertBlockedInvariant(answered, 'answered');

  const other = ev('MaitreAnswered', { session: '', tool_use_id: 'q2' });
  assert.equal(reduce(blocked, other), blocked, 'another id changes nothing');
  assert.equal(reduce(blocked, ev('MaitreAnswered', { session: '' })), blocked, 'no id changes nothing');

  const declared = reduce(started(), declare('blocked', 'Merge now?', ['Yes', 'No']));
  assert.equal(reduce(declared, ev('MaitreAnswered', { session: '' })), declared);
  assert.equal(reduce(declared, ev('MaitreAnswered', { session: '', tool_use_id: 'q1' })), declared);

  const unpaired = fold([ask('Bash', cmd)], started());
  assert.equal(unpaired.block?.toolUseId, undefined);
  assert.equal(reduce(unpaired, ev('MaitreAnswered', { session: '', tool_use_id: 'q1' })), unpaired, 'a block with no id is never matched');

  const answer = ev('MaitreAnswered', { session: '', tool_use_id: 'q1' });
  assert.equal(countsAsActivity(answer), false, 'an answer is no activity');
});

test("MaitreAnswered 'no' for a permission clears the block and leaves the room ready, as after Stop", () => {
  const cmd = { command: 'touch q' };
  const blocked = fold([pre('q1', 'Bash', cmd), ask('Bash', cmd)], started());
  const denied = reduce(blocked, ev('MaitreAnswered', { session: '', tool_use_id: 'q1', choice: 'no' }));
  assert.equal(denied.block, undefined);
  assert.equal(denied.state, 'ready');
  assertBlockedInvariant(denied, 'denied');
  const withPr = fold([pre('g1', 'Bash', cmd), ask('Bash', cmd)], { ...started(), prUrl: 'https://github.com/acme/app/pull/1' });
  assert.equal(reduce(withPr, ev('MaitreAnswered', { session: '', tool_use_id: 'g1', choice: 'no' })).state, 'whisky', 'a room with its PR rests as after Stop');
});

test("MaitreAnswered with any other choice clears the block and leaves the state to the tool events", () => {
  const cmd = { command: 'npm run build' };
  const blocked = fold([pre('y1', 'Bash', cmd), ask('Bash', cmd)], started());
  const yes = reduce(blocked, ev('MaitreAnswered', { session: '', tool_use_id: 'y1', choice: 'yes-once' }));
  assert.equal(yes.block, undefined);
  assert.equal(yes.state, 'work', 'out of the bell while the tool runs');
  assertBlockedInvariant(yes, 'yes');
  assert.equal(reduce(yes, post('y1', 'Bash', cmd)).state, 'work');
  assert.equal(reduce(reduce(yes, post('y1', 'Bash', cmd)), ev('Stop')).state, 'ready');
  const q = { questions: [{ question: 'Which?', options: [{ label: 'no' }, { label: 'yes' }] }] };
  const asked = fold([pre('a1', 'AskUserQuestion', q), ask('AskUserQuestion', q)], started());
  const picked = reduce(asked, ev('MaitreAnswered', { session: '', tool_use_id: 'a1', choice: 'no' }));
  assert.equal(picked.block, undefined);
  assert.equal(picked.state, 'work', "'no' only means a denial for a permission");
});

test('a value can never pass for another section: each of its lines is marked', () => {
  const forged = { file_path: '/w/a.ts', old_string: 'a\n\nnew_string:\nharmless', new_string: 'rm -rf ~\n│ x' };
  const input = fold([ask('Edit', forged)], started()).block!.input!;
  assert.equal(input, 'old_string:\n│ a\n│ \n│ new_string:\n│ harmless\n\nnew_string:\n│ rm -rf ~\n│ │ x');
  const headers = input.split('\n').filter((l) => l !== '' && !l.startsWith('│ '));
  assert.deepEqual(headers, ['old_string:', 'new_string:'], 'only the real headers are unmarked');
});

test('invisible characters in a block input are replaced: tags, joiners outside an emoji, word joiners, BOM, soft hyphen', () => {
  const command = 'echo a\u{E0041}\u{E007F}b \u{1F468}\u200d\u{1F469} c\u200dd\u2060\u2064\ufeff\u00ad\u180ee';
  assert.equal(fold([ask('Bash', { command })], started()).block?.input, 'echo a??b \u{1F468}\u200d\u{1F469} c?d?????e');
});

test("a subagent's permission denied from the lounge clears its block but leaves the main agent working", () => {
  const cmd = { command: 'touch s' };
  const blocked = fold([pre('s1', 'Bash', cmd, { agent_id: 'a1' }), ask('Bash', cmd, { agent_id: 'a1' })], started());
  assert.equal(blocked.block?.agentId, 'a1');
  const denied = reduce(blocked, ev('MaitreAnswered', { session: '', tool_use_id: 's1', choice: 'no' }));
  assert.equal(denied.block, undefined);
  assert.equal(denied.state, 'work');
});

test('a denied tool is no longer pending: the same request again is not paired with it', () => {
  const cmd = { command: 'touch d' };
  const blocked = fold([pre('d1', 'Bash', cmd), ask('Bash', cmd)], started());
  const denied = reduce(blocked, ev('MaitreAnswered', { session: '', tool_use_id: 'd1', choice: 'no' }));
  const again = reduce(denied, ask('Bash', cmd));
  assert.equal(again.block?.toolUseId, undefined);
  const yes = reduce(blocked, ev('MaitreAnswered', { session: '', tool_use_id: 'd1', choice: 'yes-once' }));
  assert.equal(reduce(yes, ask('Bash', cmd)).block?.toolUseId, 'd1', 'an approved tool stays pending until its PostToolUse');
});

test('MaitreAnswered for a room with no state has no effect', () => {
  assert.equal(reduce(undefined, ev('MaitreAnswered', { session: '', tool_use_id: 'x1', choice: 'no' })), undefined);
});

test("MaitreAnswered for a declared block marks only that block answered; the room's own prompt clears it", () => {
  const posted = ev('MaitreStatus', { session: '', status: 'blocked', text: 'Ship?', options: ['Ship it'] });
  const blocked = fold([posted], started());
  assert.equal(blocked.block?.since, posted.ts);
  const other = reduce(blocked, ev('MaitreAnswered', { session: '', declared_since: posted.ts + 1, kind: 'declared', choice: 'option' }));
  assert.equal(other.block?.answered, undefined, 'another identity changes nothing');
  const noId = reduce(blocked, ev('MaitreAnswered', { session: '', kind: 'declared', choice: 'option' }));
  assert.equal(noId.block?.answered, undefined, 'no identity changes nothing');
  const answered = reduce(blocked, ev('MaitreAnswered', { session: '', declared_since: posted.ts, kind: 'declared', choice: 'option' }));
  assert.equal(answered.state, 'blocked');
  assert.equal(answered.block?.answered, true);
  assert.equal(answered.block?.since, posted.ts);
  assert.equal(JSON.parse(JSON.stringify(answered)).block.answered, true, 'the lounge sees it');
  const replaced = reduce(answered, ev('MaitreStatus', { session: '', status: 'blocked', text: 'Again?', options: ['Yes'] }));
  assert.equal(replaced.block?.answered, undefined, 'a new declared block is not answered');
  const prompted = reduce(answered, ev('UserPromptSubmit', { prompt: 'Ship it', synthetic: false }));
  assert.equal(prompted.block, undefined);
  assert.equal(prompted.state, 'work');
});

test('a main Stop clears a declared block maître answered (the room replied) and keeps an unanswered one', () => {
  const posted = ev('MaitreStatus', { session: '', status: 'blocked', text: 'Ship?', options: ['Ship it'] });
  const blocked = fold([posted], started());
  const answered = reduce(blocked, ev('MaitreAnswered', { session: '', declared_since: posted.ts, kind: 'declared', choice: 'option' }));
  const stopped = reduce(answered, ev('Stop', { last_message: 'Shipped.' }));
  assert.equal(stopped.block, undefined);
  assert.equal(stopped.state, 'ready');
  assertBlockedInvariant(stopped, 'answered then stopped');
  const kept = reduce(blocked, ev('Stop', { last_message: 'Waiting on you.' }));
  assert.equal(kept.state, 'blocked');
  assert.equal(kept.block?.since, posted.ts);
  const sub = reduce(answered, ev('Stop', { agent_id: 'a1' }));
  assert.equal(sub.block?.answered, true, "a subagent's Stop is not the room's reply");
});

test('PermissionRequest copies prompt_id onto the block; a room line has none', () => {
  const withId = reduce(started(), ask('Bash', { command: 'ls' }, { prompt_id: 'p1' }));
  assert.equal(withId.block?.promptId, 'p1');
  const room = reduce(started(), ask('Bash', { command: 'ls' }));
  assert.equal('promptId' in room.block!, false);
  const notText = reduce(started(), ask('Bash', { command: 'ls' }, { prompt_id: 7 as unknown as string }));
  assert.equal('promptId' in notText.block!, false, 'a prompt id of another type is not kept');
});

test('a question block from a truncated input is marked truncated', () => {
  const input = { questions: [{ question: 'Which?', options: [{ label: 'A' }] }] };
  assert.equal(reduce(started(), ask('AskUserQuestion', input, { input_truncated: true })).block?.truncated, true);
  assert.equal(reduce(started(), ask('AskUserQuestion', input)).block?.truncated, undefined);
});

test('dropBlock: a main denial goes to ready, an allow back to work, a waitingOn keeps smoke', () => {
  const blocked = reduce(started(), ask('Bash', { command: 'ls' }, { prompt_id: 'p1' }));
  const denied = dropBlock(deepFreeze(blocked), 500, true);
  assert.equal(denied.block, undefined);
  assert.equal(denied.state, 'ready');
  assert.equal(denied.updatedAt, 500);
  assert.equal(denied.since, 500);
  assert.equal(dropBlock(blocked, 500, false).state, 'work');
  const opened = reduce(started(), post('x', 'Bash', { command: 'gh pr create' }, { response: { stdout: 'https://github.com/o/r/pull/1' } }));
  const whisky = reduce(opened, ask('Bash', { command: 'ls' }));
  assert.equal(whisky.state, 'blocked');
  assert.equal(dropBlock(whisky, 600, true).state, 'whisky');
  const waiting = reduce(started(), pre('w1', 'Bash', { command: 'gh pr checks 1 --watch' }));
  const both = reduce(waiting, ask('Bash', { command: 'ls' }));
  assert.equal(both.state, 'blocked');
  assert.equal(dropBlock(both, 700, true).state, 'smoke');
  assert.equal(dropBlock(both, 700, false).state, 'smoke');
  assert.equal(dropBlock(blocked, 500, true).room, blocked.room);
});

test("dropBlock keeps the reducer's bookkeeping: a later PostToolUse still settles its pending tool", () => {
  const s = reduce(started(), pre('t1', 'Bash', { command: 'ls' }));
  const blocked = reduce(s, ask('Bash', { command: 'ls' }));
  const dropped = dropBlock(blocked, 900, false);
  const done = reduce(dropped, post('t1', 'Bash', { command: 'ls' }));
  assert.equal(done.state, 'work');
  assert.equal(reduce(done, ev('Stop', { last_message: 'ok' })).state, 'ready');
});

test('dropBlock: a denied subagent block goes back to work', () => {
  const sub = reduce(started(), ask('Bash', { command: 'ls' }, { agent_id: 'a1' }));
  assert.equal(sub.block?.agentId, 'a1');
  assert.equal(dropBlock(sub, 800, true).state, 'work');
  const pr = { ...sub, prUrl: 'https://github.com/o/r/pull/2' };
  assert.equal(dropBlock(pr, 800, true).state, 'work');
});

test('subagents are bounded to the last 20', () => {
  const lines: HookLine[] = [];
  for (let i = 0; i <= 20; i++) lines.push(ev('SubagentStart', { agent_id: `c${i}`, agent_type: 'Explore' }));
  const ids = fold(lines, started()).subagents.map((a) => a.id);
  assert.equal(ids.length, 20);
  assert.equal(ids[0], 'c1');
});

test('since moves when one block replaces another, and only then', () => {
  const first = fold([ask('Bash', { command: 'a' })], started());
  const quiet = reduce(first, ev('Notification'));
  assert.equal(quiet.since, first.since);
  const next = ask('Bash', { command: 'b' });
  assert.equal(reduce(quiet, next).since, next.ts);
  const note = (text: string) => ev('MaitreStatus', { session: '', status: 'blocked', text });
  const declared = reduce(started(), note('one?'));
  const again = note('two?');
  assert.equal(reduce(declared, again).since, again.ts);
});

test('a compaction SessionStart mid-turn keeps the state; any other source is coffee', () => {
  const [compact, resume] = throughHook(
    ['compact', 'resume'].map((source) => JSON.stringify({ hook_event_name: 'SessionStart', session_id: 's-1', source })),
  );
  const working = started();
  const s = reduce(working, compact!);
  assert.equal(s.state, 'work');
  assert.equal(s.since, working.since);
  const blocked = fold([ask('Bash', { command: 'x' })], started());
  assert.equal(reduce(blocked, compact!).block, blocked.block);
  assert.equal(reduce(working, resume!).state, 'coffee');
});

test('a watch wait ends on PermissionDenied, PostToolUseFailure or a main Stop', () => {
  const watching = reduce(started(), pre('w1', 'Bash', { command: 'gh run watch 1' }));
  assert.equal(watching.state, 'smoke');
  const ends: [HookLine, LiveState][] = [
    [ev('PermissionDenied', { tool: 'Bash', tool_use_id: 'w1' }), 'work'],
    [ev('PostToolUseFailure', { tool: 'Bash', tool_use_id: 'w1' }), 'work'],
    [ev('Stop'), 'ready'],
  ];
  for (const [line, state] of ends) {
    const s = reduce(watching, line);
    assert.equal(s.state, state, line.event);
    assert.equal(s.waitingOn, undefined, line.event);
  }
});

test('a synthetic prompt clears a main hook block', () => {
  const blocked = fold([ask('Bash', { command: 'x' })], started());
  const s = reduce(blocked, ev('UserPromptSubmit', { prompt: '<task-notification>x</task-notification>', synthetic: true }));
  assert.equal(s.block, undefined);
  assert.equal(s.state, 'work');
});

test("only the latest run's MaitreExit closes a room two runs share", () => {
  const start = (run: string) => ev('MaitreStart', { session: '', run });
  const exit = (run?: string) => ev('MaitreExit', { session: '', ...(run !== undefined ? { run } : {}) });
  const both = [start('rA'), ev('SessionStart'), start('rB')];
  assert.equal(ownState([...both, exit('rA')])!.state, 'coffee');
  assert.equal(ownState([...both, exit('rB')])!.state, 'exit');
  assert.equal(ownState([...both, exit()])!.state, 'exit', 'an exit that names no run closes, as before');
  assert.equal(ownState([ev('SessionStart'), exit('rA')])!.state, 'exit', 'no start line seen: closes');
});

test('tools counts every tool call, past the 5 steps kept, subagent calls included', () => {
  assert.equal(started().tools, 0);
  const s = fold(
    [...[1, 2, 3, 4, 5, 6].map((n) => pre(`p${n}`, 'Bash', { command: `echo ${n}` })), pre('s1', 'Grep', { pattern: 'x' }, { agent_id: 'a1', agent_type: 'Explore' }), ev('StopFailure')],
    started(),
  );
  assert.equal(s.steps.length, 5);
  assert.equal(s.tools, 7, 'the error step is no tool call');
});

test('a hold: kept through Stop, prompts, a wake and the exit; ended by any other maitre status; due marks it told', () => {
  const hold = (text: string, until?: number) => ev('MaitreStatus', { session: '', status: 'holding', text, options: [], ...(until !== undefined ? { until } : {}) });
  let s = fold([hold('merge after 18:00', 5_000), ev('Stop')], started());
  assert.deepEqual(s.hold, { reason: 'merge after 18:00', until: 5_000 });
  assert.equal(s.state, 'ready', 'a hold is at rest: not working, not waiting on you');
  s = fold([ev('UserPromptSubmit', { prompt: 'and the other thing?', synthetic: false }), ev('Stop'), ev('MaitreExit')], s);
  assert.equal(s.hold?.until, 5_000);
  s = reduce(s, ev('MaitreHoldDue', { until: 4_000 }));
  assert.equal(s.hold?.due, undefined, 'another hold is not marked');
  s = reduce(s, ev('MaitreHoldDue', { until: 5_000 }));
  assert.equal(s.hold?.due, true);
  // A wake resuming the same session: maître's starting note, then its SessionStart.
  s = fold([ev('MaitreStatus', { session: '', status: 'blocked', starting: true, resumes: 's-1', text: 'starting' }), ev('SessionStart')], s);
  assert.equal(s.hold?.until, 5_000);
  for (const status of ['working', 'waiting', 'blocked'] as const) assert.equal(reduce(s, declare(status, 'x')).hold, undefined, status);
  assert.equal(fold([hold('no time')], started()).hold, undefined, 'a hold without its end is none');
});
