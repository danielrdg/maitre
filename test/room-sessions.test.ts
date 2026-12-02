import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { HookLine } from '../src/events.js';
import { RoomSessions, ownState, reduce, type RoomState } from '../src/room-state.js';
import { openRequests } from '../src/answer.js';

let clock = 1000;
const own = (session: string, event: string, extra: Partial<HookLine> = {}): HookLine => ({ v: 1, ts: (clock += 10), room: 'r1', session, event, ...extra });
const out = (session: string, event: string, extra: Partial<HookLine> = {}): HookLine => own(session, event, { ...extra, outside: true });
const askInput = { questions: [{ question: 'Clean up?', options: [{ label: 'A' }, { label: 'B' }, { label: 'C' }] }] };
const ask = (line: typeof own, session: string, id: string, by: Partial<HookLine> = {}): HookLine[] => [
  line(session, 'PreToolUse', { tool: 'AskUserQuestion', tool_use_id: id, input: askInput, ...by }),
  line(session, 'PermissionRequest', { tool: 'AskUserQuestion', input: askInput, ...by }),
];

function fold(lines: HookLine[]): RoomSessions {
  const s = new RoomSessions();
  for (const l of lines) s.add(l);
  return s;
}

// The owner's case: Claude Code's background sessions keep the room's MAITRE_ROOM and --settings, so their
// lines land in the room's events; the hook marks them `outside` (they do not descend from the room's run).
test("another session's lines never move the room, and its question stays its own", () => {
  const s = fold([
    own('', 'MaitreStatus', { status: 'blocked', starting: true, text: 'starting' }),
    own('tab', 'SessionStart', { model: 'claude-sonnet-5-5' }),
    own('tab', 'UserPromptSubmit', { prompt: 'next task' }),
    own('tab', 'PreToolUse', { tool: 'Bash', tool_use_id: 'b1', input: { command: 'npm test' } }),
    out('doctor', 'SessionStart', { model: 'claude-opus-5-5' }),
    out('doctor', 'UserPromptSubmit', { prompt: 'run claude doctor' }),
    ...ask(out, 'doctor', 'q1'),
    out('theme', 'SessionStart'),
    out('theme', 'UserPromptSubmit', { prompt: 'herdr colors' }),
    own('tab', 'PostToolUse', { tool: 'Bash', tool_use_id: 'b1' }),
  ]);
  assert.equal(s.own?.session, 'tab');
  assert.equal(s.own?.state, 'work');
  assert.equal(s.own?.block, undefined);
  assert.equal(s.own?.task, 'next task');
  assert.deepEqual([...s.others.keys()].sort(), ['doctor', 'theme']);
  assert.equal(s.others.get('doctor')?.state, 'blocked');
  assert.equal(s.others.get('doctor')?.block?.toolUseId, 'q1');
  assert.equal(s.others.get('theme')?.task, 'herdr colors');
});

test('each session keeps its own subagents and their blocks', () => {
  const s = fold([
    own('tab', 'SessionStart'),
    own('tab', 'SubagentStart', { agent_id: 'a-tab', agent_type: 'reader' }),
    out('bg', 'SessionStart'),
    out('bg', 'UserPromptSubmit', { prompt: 'x' }),
    out('bg', 'SubagentStart', { agent_id: 'a-bg', agent_type: 'explorer' }),
    ...ask(out, 'bg', 'q2', { agent_id: 'a-bg', agent_type: 'explorer' }),
  ]);
  assert.deepEqual(s.own?.subagents.map((a) => a.id), ['a-tab']);
  assert.deepEqual(s.others.get('bg')?.subagents.map((a) => a.id), ['a-bg']);
  assert.equal(s.others.get('bg')?.block?.agentId, 'a-bg');
  assert.equal(s.own?.block, undefined);
});

test('a session that only started (a spare) or only stopped is not shown until it works', () => {
  const s = fold([own('tab', 'SessionStart'), out('spare', 'SessionStart'), out('late', 'Stop')]);
  assert.equal(s.shown('spare'), false);
  assert.equal(s.shown('late'), false);
  s.add(out('spare', 'UserPromptSubmit', { prompt: 'hi' }));
  assert.equal(s.shown('spare'), true);
  assert.equal(s.own?.session, 'tab');
});

test("another session's end is its own: the room keeps working, and the session is no longer shown", () => {
  const s = fold([own('tab', 'SessionStart'), own('tab', 'UserPromptSubmit', { prompt: 'go' }), out('bg', 'SessionStart'), out('bg', 'UserPromptSubmit', { prompt: 'x' }), out('bg', 'SessionEnd')]);
  assert.equal(s.own?.state, 'work');
  assert.equal(s.others.has('bg'), false);
  assert.equal(s.shown('bg'), false);
});

test("the room's own lines fold exactly as before: /clear, a late SessionEnd and a wake's resume included", () => {
  const lines = [
    own('s1', 'SessionStart'),
    own('s1', 'UserPromptSubmit', { prompt: 'a' }),
    out('bg', 'SessionStart'),
    out('bg', 'UserPromptSubmit', { prompt: 'x' }),
    own('s2', 'SessionStart'),
    own('s1', 'SessionEnd'),
    own('s2', 'UserPromptSubmit', { prompt: 'b' }),
    out('bg', 'PreToolUse', { tool: 'Bash', tool_use_id: 'z', input: { command: 'ls' } }),
  ];
  const s = fold(lines);
  assert.equal(s.own?.session, 's2');
  assert.equal(s.own?.task, 'b');
  let plain: RoomState | undefined;
  for (const l of lines.filter((x) => x.outside !== true)) plain = reduce(plain, l);
  assert.equal(JSON.stringify(ownState(lines)), JSON.stringify(plain), 'the reducer on the unmarked lines alone');
});

test("lines with no mark (written before it, or by a room run that set none) are the room's, as before", () => {
  const s = fold([own('s1', 'SessionStart'), own('s2', 'SessionStart'), own('s2', 'UserPromptSubmit', { prompt: 'b' })]);
  assert.equal(s.own?.session, 's2');
  assert.equal(s.others.size, 0);
});

test("a /clear in the room's own Claude (its old SessionEnd first) keeps the other sessions' figures", () => {
  const s = fold([own('s1', 'SessionStart'), out('bg', 'SessionStart'), ...ask(out, 'bg', 'q4'), own('s1', 'SessionEnd'), own('s2', 'SessionStart')]);
  assert.equal(s.own?.session, 's2');
  assert.equal(s.shown('bg'), true);
  assert.equal(s.others.get('bg')?.state, 'blocked');
});

test("a new run of the room (maître's starting note) drops what other sessions left behind: one that died sends no SessionEnd", () => {
  const s = fold([own('s1', 'SessionStart'), out('bg', 'SessionStart'), ...ask(out, 'bg', 'q5'), own('', 'MaitreStatus', { status: 'blocked', starting: true, text: 'resuming', resumes: 's1' })]);
  assert.equal(s.others.size, 0);
  assert.equal(s.shown('bg'), false);
});

test("openRequests: another session's prompt counts until it ends or a new run of the room starts; the room's Claude moving on drops only its own", () => {
  const lines = [own('s1', 'SessionStart'), ...ask(out, 'bg', 'q6'), ...ask(own, 's1', 'q7')];
  assert.equal(openRequests(lines), 2);
  assert.equal(openRequests([...lines, own('s2', 'SessionStart')]), 1, "a /clear drops the room's old prompt, not another session's");
  assert.equal(openRequests([...lines, out('bg', 'SessionEnd')]), 1);
  const note = own('', 'MaitreStatus', { status: 'blocked', starting: true, text: 'resuming', resumes: 's1' });
  for (const start of [own('', 'MaitreStart', { run: 'r2' }), note]) {
    const reboot = [...lines, start, own('s1', 'SessionStart'), ...ask(own, 's1', 'q8')];
    assert.equal(openRequests(reboot), 1, `${start.event}: a guest that died before the reboot does not hold every answer back`);
  }
});

test("the room's Claude leaving drops what other sessions left behind, until they work again", () => {
  const s = fold([own('tab', 'SessionStart'), out('bg', 'SessionStart'), ...ask(out, 'bg', 'q3'), own('', 'MaitreExit')]);
  assert.equal(s.own?.state, 'exit');
  assert.equal(s.others.size, 0);
  assert.equal(s.shown('bg'), false);
  s.add(out('bg', 'PreToolUse', { tool: 'Bash', tool_use_id: 'b', input: { command: 'ls' } }));
  assert.equal(s.shown('bg'), true);
  assert.equal(s.others.get('bg')?.state, 'work');
  assert.equal(s.own?.state, 'exit', 'never reopens the room');
});

test("every new run of the room (room run's start line, a clean wake included) drops guests that died, and the start is no state", () => {
  const s = fold([own('s1', 'SessionStart'), out('bg', 'SessionStart'), ...ask(out, 'bg', 'q9'), own('', 'MaitreStart', { run: 'r2' })]);
  assert.equal(s.shown('bg'), false);
  assert.equal(s.own?.state, 'coffee', 'the start line changes nothing in the room');
  assert.equal(ownState([own('', 'MaitreStart', { run: 'r1' })]), undefined, 'and starts no room on its own');
});

test('a PR another session opened is kept after that session leaves', () => {
  const s = fold([
    own('tab', 'SessionStart'),
    out('bg', 'PreToolUse', { tool: 'Bash', tool_use_id: 'p', input: { command: 'gh pr create' } }),
    out('bg', 'PostToolUse', { tool: 'Bash', tool_use_id: 'p', response: { stdout: 'https://github.com/acme/app/pull/4' } }),
    out('bg', 'SessionEnd'),
  ]);
  assert.equal(s.otherPr, 'https://github.com/acme/app/pull/4');
});
