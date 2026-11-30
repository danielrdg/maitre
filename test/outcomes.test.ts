import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { appendOutcome, countBlocks, outcomesFile } from '../src/outcomes.js';
import { roomDir } from '../src/paths.js';
import type { RoomRecord } from '../src/rooms.js';

function home(): { env: NodeJS.ProcessEnv; done: () => void } {
  const dir = mkdtempSync(join(tmpdir(), 'maitre-outcomes-'));
  return { env: { MAITRE_HOME: dir }, done: () => rmSync(dir, { recursive: true, force: true }) };
}

const REC: RoomRecord = {
  room: 'a',
  project: 'proj',
  kind: 'code',
  dir: '/somewhere/worktrees/proj/a',
  branch: 'maitre/a',
  model: 'sonnet',
  taskType: 'change',
  herdr: { session: 'h', workspaceId: 'w1', paneId: 'p1' },
  createdAt: 1000,
  closedAt: 5000,
  closedBy: 'janitor',
  couch: { since: 1, reasons: ['x'] },
  run: '0123456789abcdef',
  resumable: true,
};

const lines = (env: NodeJS.ProcessEnv) =>
  readFileSync(outcomesFile(env), 'utf8')
    .split('\n')
    .filter((l) => l !== '')
    .map((l) => JSON.parse(l) as Record<string, unknown>);

test('appendOutcome writes one line with exactly the outcome fields, in state/outcomes.jsonl, mode 0600', () => {
  const h = home();
  try {
    appendOutcome(REC, { pr: 'MERGED', blocks: 3 }, h.env);
    assert.equal(outcomesFile(h.env), join(h.env.MAITRE_HOME!, 'state', 'outcomes.jsonl'));
    assert.deepEqual(lines(h.env), [
      { room: 'a', project: 'proj', kind: 'code', taskType: 'change', model: 'sonnet', createdAt: 1000, closedAt: 5000, closedBy: 'janitor', pr: 'MERGED', blocks: 3 },
    ]);
    assert.equal(statSync(outcomesFile(h.env)).mode & 0o777, 0o600);

    const { project: _p, taskType: _t, ...bare } = REC;
    appendOutcome({ ...bare, taskType: undefined as unknown as string, kind: 'scratch', closedBy: 'user' }, { pr: null, blocks: 0 }, h.env);
    const all = lines(h.env);
    assert.equal(all.length, 2, 'appended, never rewritten');
    assert.deepEqual(all[1], { room: 'a', project: null, kind: 'scratch', taskType: null, model: 'sonnet', createdAt: 1000, closedAt: 5000, closedBy: 'user', pr: null, blocks: 0 });
  } finally {
    h.done();
  }
});

test('an outcomes file left readable by others is made 0600 again', () => {
  const h = home();
  try {
    mkdirSync(join(h.env.MAITRE_HOME!, 'state'), { recursive: true });
    writeFileSync(outcomesFile(h.env), '');
    chmodSync(outcomesFile(h.env), 0o644);
    appendOutcome(REC, { pr: null, blocks: 0 }, h.env);
    assert.equal(statSync(outcomesFile(h.env)).mode & 0o777, 0o600);
  } finally {
    h.done();
  }
});

test("countBlocks counts permission requests and the room's own blocked statuses, not maître's notes", () => {
  const h = home();
  try {
    assert.equal(countBlocks('a', h.env), 0, 'no events file');
    const dir = roomDir('a', h.env);
    mkdirSync(dir, { recursive: true });
    const ev = (event: string, extra: Record<string, unknown> = {}) => JSON.stringify({ v: 1, ts: 1, room: 'a', session: 's', event, ...extra });
    writeFileSync(
      join(dir, 'events.jsonl'),
      [
        ev('MaitreStatus', { status: 'blocked', text: 'Room is still starting', options: [], starting: true }),
        ev('MaitreStatus', { status: 'blocked', text: 'Trust this folder?', options: [], starting: true }),
        ev('SessionStart'),
        ev('PreToolUse', { tool: 'Bash', input: { command: 'PermissionRequest' } }),
        ev('PermissionRequest', { tool: 'Bash', input: { command: 'ls' } }),
        ev('PermissionRequest', { tool: 'AskUserQuestion', input: { questions: [] } }),
        ev('MaitreStatus', { status: 'blocked', text: 'Merge now?', options: ['Yes'] }),
        ev('MaitreStatus', { status: 'waiting', text: 'CI' }),
        ev('MaitreAnswered', { tool_use_id: 't1' }),
        '{"event":"PermissionRequest", not json',
        '',
      ].join('\n'),
    );
    assert.equal(countBlocks('a', h.env), 3);
  } finally {
    h.done();
  }
});

test("countBlocks counts only this opening's blocks: from its own start, wakes included", () => {
  const h = home();
  try {
    const dir = roomDir('a', h.env);
    mkdirSync(dir, { recursive: true });
    const ev = (ts: number, event: string, extra: Record<string, unknown> = {}) => JSON.stringify({ v: 1, ts, room: 'a', session: `s${ts}`, event, ...extra });
    const ask = (ts: number) => ev(ts, 'PermissionRequest', { tool: 'Bash', input: { command: 'ls' } });
    const note = (ts: number) => ev(ts, 'MaitreStatus', { status: 'blocked', text: 'Room is still starting', options: [], starting: true });
    const write = (lines: string[]) => writeFileSync(join(dir, 'events.jsonl'), lines.join('\n') + '\n');
    // An earlier opening of the same name, an hour before; this one's Claude started (T - 2 s) before its record
    // was written (T), then it was woken.
    const T = 10_000_000;
    const earlier = [ev(T - 3_600_000, 'SessionStart'), ask(T - 3_590_000), ask(T - 3_580_000), ev(T - 3_570_000, 'MaitreExit')];
    write([...earlier, ev(T - 2_000, 'SessionStart'), ask(T - 1_000), ask(T + 1_000), note(T + 3_000), ev(T + 3_100, 'SessionStart'), ask(T + 3_200)]);
    assert.equal(countBlocks('a', h.env, T), 3);
    assert.equal(countBlocks('a', h.env), 5, 'no opening given: the whole file');
    // A folder-trust question held its session back: the starting note opens it.
    write([...earlier, note(T - 5_000), ev(T + 2_000, 'SessionStart'), ask(T + 2_100)]);
    assert.equal(countBlocks('a', h.env, T), 1);
    // No trust step to wait on: the record came before the session's first line.
    write([...earlier, ev(T + 500, 'SessionStart'), ask(T + 1_000)]);
    assert.equal(countBlocks('a', h.env, T), 1);
    // Reopened within the minute: the earlier opening's last lines are still cut by this one's SessionStart.
    write([ev(T - 50_000, 'SessionStart'), ask(T - 40_000), ev(T - 30_000, 'SessionEnd'), ev(T - 2_000, 'SessionStart'), ask(T + 1_000)]);
    assert.equal(countBlocks('a', h.env, T), 1);
  } finally {
    h.done();
  }
});

test('countBlocks reads a large events file in chunks and finds lines across their edges', () => {
  const h = home();
  try {
    const dir = roomDir('a', h.env);
    mkdirSync(dir, { recursive: true });
    const filler = JSON.stringify({ v: 1, ts: 1, room: 'a', session: 's', event: 'PreToolUse', tool: 'Bash', input: { command: 'z'.repeat(997) } });
    const block = JSON.stringify({ v: 1, ts: 1, room: 'a', session: 's', event: 'PermissionRequest', tool: 'Bash', input: { command: 'ls' } });
    const out: string[] = [];
    for (let i = 0; i < 2000; i++) out.push(i % 10 === 0 ? block : filler);
    writeFileSync(join(dir, 'events.jsonl'), out.join('\n') + '\n');
    assert.ok(statSync(join(dir, 'events.jsonl')).size > 1024 * 1024);
    assert.equal(countBlocks('a', h.env), 200);
  } finally {
    h.done();
  }
});
