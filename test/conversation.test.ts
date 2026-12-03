import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CONVERSATION_BYTES, TURN_BYTES, conversationTurns } from '../src/conversation.js';
import { transcriptConversation, transcriptTurns } from '../src/minutes.js';
import { writeTranscript } from './transcript-fixtures.js';

const made: string[] = [];
after(() => {
  for (const d of made) rmSync(d, { recursive: true, force: true });
});

const SESSION = 's-conv-1';
const setup = () => {
  const home = mkdtempSync(join(tmpdir(), 'maitre-convo-'));
  made.push(home);
  const env = { HOME: home, MAITRE_HOME: join(home, '.maitre'), XDG_CONFIG_HOME: join(home, '.config'), CLAUDE_CONFIG_DIR: join(home, '.claude') };
  const projects = join(home, '.claude', 'projects');
  return { env, write: (lines: unknown[], id = SESSION) => writeTranscript(projects, '-w-api', id, lines as (object | string)[]) };
};

const said = (who: 'user' | 'assistant', content: unknown, extra: Record<string, unknown> = {}) => ({ type: who, message: { role: who, content }, ...extra });
const tool = (name: string, input: unknown) => ({ type: 'tool_use', id: 'tu', name, input });

test('transcriptConversation: one short line per tool call, between the turns, in order', () => {
  const { env, write } = setup();
  const file = write([
    said('user', 'fix the bug'),
    said('assistant', [{ type: 'text', text: 'reading it' }, tool('Read', { file_path: '/w/api/src/a.ts' })]),
    said('user', [{ type: 'tool_result', content: 'file contents' }]),
    said('assistant', [tool('Bash', { command: 'npm test' }), tool('Grep', { pattern: 'foo.*bar', path: '/w' })]),
    said('assistant', [{ type: 'text', text: 'fixed' }]),
  ]);
  assert.deepEqual(transcriptConversation(file, SESSION, env), [
    { who: 'user', text: 'fix the bug' },
    { who: 'assistant', text: 'reading it' },
    { who: 'tool', text: 'Read /w/api/src/a.ts' },
    { who: 'tool', text: 'Bash npm test' },
    { who: 'tool', text: 'Grep foo.*bar' },
    { who: 'assistant', text: 'fixed' },
  ]);
});

test('transcriptConversation: an argument is one line clipped to 80 characters; a tool with no input is just its name; a subagent\'s calls are not shown', () => {
  const { env, write } = setup();
  const long = `echo ${'é'.repeat(200)}\nsecond line\twith a tab`;
  const file = write([
    said('assistant', [tool('Grep', { pattern: long })]),
    said('assistant', [tool('Bash', { command: 'line one\n  line two' })]),
    said('assistant', [tool('TodoWrite', {})]),
    said('assistant', [tool('Bash', { command: 'sidechain' })], { isSidechain: true }),
    said('assistant', [{ type: 'tool_use', name: 5, input: {} }, tool('Read', { file_path: 7 })]),
  ]);
  const turns = transcriptConversation(file, SESSION, env);
  assert.equal(turns.length, 4);
  assert.ok(turns.every((t) => t.who === 'tool'));
  const first = turns[0]!.text;
  assert.ok(first.startsWith('Grep echo ééé') && first.endsWith('…'));
  assert.equal(Array.from(first.slice('Grep '.length)).length, 80);
  assert.ok(!/[\n\t]/.test(first));
  assert.equal(turns[1]!.text, 'Bash line one', 'a command over lines: its program and first word');
  assert.equal(turns[2]!.text, 'TodoWrite');
  assert.equal(turns[3]!.text, 'Read');
});

test('transcriptConversation: a Bash line shows the program and a plain first argument only, and no tool line shows a secret', () => {
  const { env, write } = setup();
  const lines: [string, unknown, string][] = [
    ['Bash', { command: 'git status --short' }, 'Bash git status'],
    ['Bash', { command: 'npm --prefix /w/api test' }, 'Bash npm …'],
    ['Bash', { command: 'ls' }, 'Bash ls'],
    ['Bash', { command: '/usr/bin/git log' }, 'Bash git log'],
    ['Bash', { command: 'API_TOKEN=abc123 curl -H "Authorization: Bearer abc123" https://x' }, 'Bash curl …'],
    ['Bash', { command: 'echo "$(cat ~/.ssh/id)"' }, 'Bash echo …'],
    ['Bash', { command: '"weird prog" x' }, 'Bash …'],
    ['WebFetch', { url: 'https://api.example/v1?token=abc123&q=1' }, 'WebFetch https://api.example/v1?token=…&q=1'],
    ['WebFetch', { url: 'https://api.example/v1?api_key=abc123' }, 'WebFetch https://api.example/v1?api_key=…'],
    ['Task', { description: 'call it with Authorization: Bearer abc123 now' }, 'Task call it with Authorization: … now'],
    ['Task', { description: 'use bearer abc123' }, 'Task use Bearer …'],
    ['Task', { description: 'set MY_SECRET=abc123 and DB_PASSWORD="abc 123" then GITHUB_KEY=abc123' }, 'Task set MY_SECRET=… and DB_PASSWORD=… then GITHUB_KEY=…'],
    ['Grep', { pattern: 'password=hunter2' }, 'Grep password=…'],
  ];
  const file = write(lines.map(([name, input]) => said('assistant', [tool(name, input)])));
  assert.deepEqual(transcriptConversation(file, SESSION, env).map((t) => t.text), lines.map(([, , want]) => want));
  for (const t of transcriptConversation(file, SESSION, env)) assert.ok(!/abc123|hunter2|abc 123/.test(t.text), t.text);
});

test('transcriptTurns (the minutes and the last reply) never carries a tool line', () => {
  const { env, write } = setup();
  const file = write([said('user', 'hi'), said('assistant', [{ type: 'text', text: 'ok' }, tool('Bash', { command: 'ls' })])]);
  assert.deepEqual(transcriptTurns(file, SESSION, env), [{ who: 'user', text: 'hi' }, { who: 'assistant', text: 'ok' }]);
});

test('conversationTurns: the same filter as the turns, tool lines included, inside the same byte budget', () => {
  const { env, write } = setup();
  const many = Array.from({ length: 40 }, (_, i) => said(i % 2 ? 'assistant' : 'user', `turn ${i} ${'é'.repeat(300)}`));
  const file = write([
    said('user', 'the very first ask'),
    ...many,
    said('assistant', [{ type: 'text', text: 'all <b>done</b>‮ here\u0007' }, tool('Grep', { pattern: 'rm‮ -rf\u0007 x' })]),
    said('user', `${'x'.repeat(5000)} the end`),
  ]);
  const turns = conversationTurns('@k1', file, SESSION, env);
  assert.deepEqual(turns.at(-2), { who: 'tool', text: 'Grep rm? -rf? x' });
  assert.deepEqual(turns.at(-3), { who: 'assistant', text: 'all <b>done</b>? here?' });
  const last = turns.at(-1)!;
  assert.ok(Buffer.byteLength(last.text) <= TURN_BYTES && last.text.startsWith('…'));
  const total = turns.reduce((n, t) => n + Buffer.byteLength(t.text), 0);
  assert.ok(total <= CONVERSATION_BYTES && total > 6000, `${total} bytes`);
  assert.ok(!turns.some((t) => /first ask/.test(t.text)));
});

test('conversationTurns: no path, or a path that is not the session\'s own file, has no turns', () => {
  const { env, write } = setup();
  const file = write([said('user', 'hi')], 'other-session');
  assert.deepEqual(conversationTurns('@k2', undefined, SESSION, env), []);
  assert.deepEqual(conversationTurns('@k3', file, SESSION, env), []);
  assert.deepEqual(conversationTurns('@k3', file, 'other-session', env), [{ who: 'user', text: 'hi' }]);
});
