import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mode } from './win32.js';
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { HookLine } from '../src/events.js';
import { appendSessionLine, pruneSessions, replaySessions, sessionEventsFile, sessionsStateDir, PRUNE_AFTER_MS } from '../src/session-files.js';
import { LiveSessions, sessionKey } from '../src/sessions.js';

function sandbox(): { env: NodeJS.ProcessEnv; home: string; done: () => void } {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'maitre-sfiles-')));
  const env = { HOME: home, MAITRE_HOME: join(home, '.maitre'), XDG_CONFIG_HOME: join(home, '.config'), CLAUDE_CONFIG_DIR: join(home, '.claude') };
  return { env, home, done: () => rmSync(home, { recursive: true, force: true }) };
}

const line = (session: string, event: string, ts: number, extra: Partial<HookLine> = {}): HookLine => ({
  v: 1,
  ts,
  room: sessionKey(session),
  session,
  event,
  entrypoint: 'cli',
  ...extra,
});

test('appendSessionLine writes 0600 under state/sessions/<id> and rotates past 1 MiB', () => {
  const sb = sandbox();
  try {
    appendSessionLine(line('s-a', 'SessionStart', 1), sb.env);
    const file = sessionEventsFile('s-a', sb.env);
    assert.equal(file, join(sb.env.MAITRE_HOME!, 'state', 'sessions', 's-a', 'events.jsonl'));
    assert.equal(sessionsStateDir(sb.env), join(sb.env.MAITRE_HOME!, 'state', 'sessions'));
    assert.equal(statSync(file).mode & 0o777, mode(0o600));
    assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), line('s-a', 'SessionStart', 1));
    const filler = 'x'.repeat(60 * 1024);
    for (let i = 0; i < 20; i++) appendSessionLine(line('s-a', 'Notification', 2 + i, { text: filler }), sb.env);
    assert.equal(existsSync(`${file}.1`), true, 'the first MiB rotated');
    assert.ok(statSync(file).size < 1024 * 1024 + 70 * 1024);
    assert.throws(() => appendSessionLine(line('s-a', 'Notification', 99, { text: 'y'.repeat(70 * 1024) }), sb.env), /line over 64 KB/);
  } finally {
    sb.done();
  }
});

test('a session id that is not one never becomes a path', () => {
  const sb = sandbox();
  try {
    for (const bad of ['../x', 'a/b', '', '-rf', '..', '.']) assert.throws(() => sessionEventsFile(bad, sb.env), /invalid session id/, JSON.stringify(bad));
    assert.throws(() => appendSessionLine(line('../x', 'SessionStart', 1), sb.env), /invalid session id/);
    const dir = sessionsStateDir(sb.env);
    mkdirSync(join(dir, '..x'), { recursive: true });
    writeFileSync(join(dir, '..x', 'events.jsonl'), JSON.stringify(line('..x', 'SessionStart', 1)) + '\n');
    mkdirSync(join(sb.home, 'elsewhere'));
    writeFileSync(join(sb.home, 'elsewhere', 'events.jsonl'), JSON.stringify(line('linked', 'SessionStart', 1)) + '\n');
    symlinkSync(join(sb.home, 'elsewhere'), join(dir, 'linked'));
    const old = new Date(Date.now() - 48 * 3_600_000);
    utimesSync(join(dir, '..x', 'events.jsonl'), old, old);
    utimesSync(join(sb.home, 'elsewhere', 'events.jsonl'), old, old);
    const seen: HookLine[] = [];
    assert.equal(replaySessions(sb.env, (l) => seen.push(l)), 0);
    assert.deepEqual(seen, []);
    assert.deepEqual(pruneSessions(sb.env, () => false, Date.now()), []);
    assert.equal(existsSync(join(dir, '..x', 'events.jsonl')), true);
    assert.equal(existsSync(join(sb.home, 'elsewhere', 'events.jsonl')), true);
    assert.equal(existsSync(join(dir, 'linked')), true);
  } finally {
    sb.done();
  }
});

test('replaySessions applies at most a rotation cap tail per file', () => {
  const sb = sandbox();
  try {
    const file = sessionEventsFile('s-a', sb.env);
    mkdirSync(join(file, '..'), { recursive: true });
    const filler = 'x'.repeat(60 * 1024);
    // Over the cap without rotating, as when the rotation lock is lost.
    const lines = [line('s-a', 'SessionStart', 1), ...Array.from({ length: 20 }, (_, i) => line('s-a', 'Notification', 100 + i, { text: filler }))];
    writeFileSync(file, lines.map((l) => JSON.stringify(l) + '\n').join(''));
    appendSessionLine(line('s-b', 'SessionStart', 5), sb.env);
    const seen: HookLine[] = [];
    const n = replaySessions(sb.env, (l) => seen.push(l));
    const a = seen.filter((l) => l.session === 's-a');
    assert.equal(n, seen.length);
    assert.equal(a.at(-1)!.ts, 119, 'the newest line is kept');
    assert.equal(a.some((l) => l.event === 'SessionStart'), false, 'the head fell outside the tail');
    assert.equal(seen.filter((l) => l.session === 's-b').length, 1);
  } finally {
    sb.done();
  }
});

test('replaySessions reads every line of a rotated file and of the one after it', () => {
  const sb = sandbox();
  try {
    const filler = 'x'.repeat(30 * 1024);
    appendSessionLine(line('s-a', 'SessionStart', 1), sb.env);
    // 60 lines of 30 KiB: one rotation, and both files end up over 256 KiB.
    for (let i = 0; i < 60; i++) appendSessionLine(line('s-a', 'Notification', 2 + i, { text: filler }), sb.env);
    const file = sessionEventsFile('s-a', sb.env);
    assert.ok(statSync(`${file}.1`).size > 1024 * 1024);
    assert.ok(statSync(file).size > 256 * 1024);
    const seen: number[] = [];
    replaySessions(sb.env, (l) => seen.push(l.ts));
    assert.deepEqual(seen, Array.from({ length: 61 }, (_, i) => 1 + i));
  } finally {
    sb.done();
  }
});

test('replaySessions skips a line of another room, a bad line and a version it does not know', () => {
  const sb = sandbox();
  try {
    appendSessionLine(line('s-a', 'SessionStart', 1), sb.env);
    const file = sessionEventsFile('s-a', sb.env);
    appendFileSync(file, 'not json\n');
    appendFileSync(file, JSON.stringify({ ...line('s-a', 'Stop', 2), room: '@other' }) + '\n');
    appendFileSync(file, JSON.stringify({ ...line('s-a', 'Stop', 3), session: 's-b' }) + '\n');
    appendFileSync(file, JSON.stringify({ ...line('s-a', 'Stop', 4), v: 2 }) + '\n');
    appendFileSync(file, JSON.stringify({ ...line('s-a', 'Stop', 5), ts: 'x' }) + '\n');
    appendFileSync(file, JSON.stringify(line('s-a', 'Stop', 6)) + '\n');
    const seen: number[] = [];
    replaySessions(sb.env, (l) => seen.push(l.ts));
    assert.deepEqual(seen, [1, 6]);
  } finally {
    sb.done();
  }
});

test('replaySessions reads the rotated .1 before the current file', () => {
  const sb = sandbox();
  try {
    const file = sessionEventsFile('s-a', sb.env);
    mkdirSync(join(file, '..'), { recursive: true });
    writeFileSync(`${file}.1`, [line('s-a', 'SessionStart', 1), line('s-a', 'SubagentStart', 2, { agent_id: 'a1', agent_type: 'Explore' })].map((l) => JSON.stringify(l) + '\n').join(''));
    writeFileSync(file, JSON.stringify(line('s-a', 'Stop', 3, { last_message: 'done' })) + '\n');
    const events: string[] = [];
    const store = new LiveSessions(sb.env, { now: () => 10, interactive: () => true, place: async () => ({}) });
    replaySessions(sb.env, (l) => {
      events.push(l.event);
      store.apply(l, { replay: true });
    });
    assert.deepEqual(events, ['SessionStart', 'SubagentStart', 'Stop']);
    assert.deepEqual(store.view('s-a')?.subagents.map((s) => s.id), ['a1']);
    assert.equal(store.view('s-a')?.state, 'ready');
  } finally {
    sb.done();
  }
});

test('pruneSessions removes only sessions ended over 24 h ago', () => {
  const sb = sandbox();
  try {
    const now = Date.now();
    const make = (id: string, ageH: number) => {
      appendSessionLine(line(id, 'SessionStart', 1), sb.env);
      const when = new Date(now - ageH * 3_600_000);
      utimesSync(sessionEventsFile(id, sb.env), when, when);
    };
    make('live-old', 30);
    make('dead-young', 23);
    make('dead-old', 25);
    const gone = pruneSessions(sb.env, (s) => s === 'live-old', now);
    assert.deepEqual(gone, ['dead-old']);
    assert.equal(PRUNE_AFTER_MS, 24 * 3_600_000);
    assert.equal(existsSync(join(sessionsStateDir(sb.env), 'dead-old')), false);
    assert.equal(existsSync(join(sessionsStateDir(sb.env), 'live-old')), true);
    assert.equal(existsSync(join(sessionsStateDir(sb.env), 'dead-young')), true);
  } finally {
    sb.done();
  }
});

test('with no sessions folder, replay and prune do nothing', () => {
  const sb = sandbox();
  try {
    assert.equal(replaySessions(sb.env, () => assert.fail('no line')), 0);
    assert.deepEqual(pruneSessions(sb.env, () => false, Date.now()), []);
  } finally {
    sb.done();
  }
});
