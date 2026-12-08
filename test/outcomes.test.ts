import { testOn, mode } from './win32.js';
import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { chmodSync, closeSync, constants, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, readSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { appendOutcomeLine, buildCloseLine, buildUpdateLine, countBlocks, finalClose, OUTCOMES, outcomesFile, type CloseFacts } from '../src/outcomes.js';
import { roomDir } from '../src/paths.js';
import { tallyOf, type RoomRecord } from '../src/rooms.js';

const test = testOn(import.meta.url);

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

test('finalClose adds the final park and the stopped time, never negative', () => {
  const now = 1_000_000;
  const { closedAt: _a, closedBy: _b, ...open } = REC;
  const fresh: RoomRecord = { ...open, pending: { since: 1, reasons: ['y'] }, seat: { releasedAt: now - 10, session: 's1' }, tally: { parks: 1, wakes: 0, parkedMs: 100, resumedGapMs: 0 } };

  const parked = finalClose(fresh, 'janitor', now, true);
  assert.equal(parked.stoppedAtCloseMs, 10);
  assert.equal(tallyOf(parked.record).parkedMs, 110);
  assert.equal(tallyOf(parked.record).parks, 1);
  assert.deepEqual(
    [parked.record.seat, parked.record.pending, parked.record.couch, parked.record.closedAt, parked.record.closedFinalAt, parked.record.closedBy],
    [undefined, undefined, undefined, now, now, 'janitor'],
  );
  assert.equal(parked.record.run, REC.run, 'every other field stays');
  assert.equal(fresh.seat?.releasedAt, now - 10, 'pure: the record given is left as it was');

  const dead = finalClose({ ...open, closedAt: now - 20 }, 'user', now, true);
  assert.equal(dead.stoppedAtCloseMs, 20);
  assert.equal(dead.record.closedAt, now - 20, 'an earlier closedAt is kept');
  assert.equal(dead.record.closedFinalAt, now);
  assert.equal(dead.record.closedBy, 'user');
  assert.equal(tallyOf(dead.record).parkedMs, 0);

  assert.equal(finalClose(open, 'janitor', now, true).stoppedAtCloseMs, 0, 'neither a seat nor a closedAt');
  const running = finalClose(fresh, 'janitor', now, false);
  assert.equal(running.stoppedAtCloseMs, 0, 'not stopped');
  assert.equal(tallyOf(running.record).parkedMs, 110);

  const ahead = finalClose({ ...open, seat: { releasedAt: now + 5, session: 's1' } }, 'janitor', now, true);
  assert.equal(ahead.stoppedAtCloseMs, 0);
  assert.equal(tallyOf(ahead.record).parkedMs, 0);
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

const FACTS: CloseFacts = { closedHow: 'idle', closedFinalAt: 4000, lastEventAt: 3000, pr: 'MERGED', blocks: 2, stoppedAtCloseMs: 7 };
const V2_KEYS = [
  'v', 'room', 'project', 'kind', 'taskType', 'model', 'tableModel', 'via', 'createdAt', 'closedAt',
  'closedFinalAt', 'closedBy', 'closedHow', 'lastEventAt', 'pr', 'blocks', 'parks', 'wakes', 'parkedMs', 'resumedGapMs',
  'stoppedAtCloseMs',
];

test('buildCloseLine gives exactly the v2 fields, in order', () => {
  assert.deepEqual(Object.keys(buildCloseLine(REC, FACTS)), V2_KEYS);
  const guessed = Object.keys(buildCloseLine({ ...REC, typeGuessed: true }, FACTS));
  assert.equal(guessed[guessed.indexOf('taskType') + 1], 'typeGuessed');
  assert.equal(guessed.length, V2_KEYS.length + 1);
  const line = buildCloseLine({ ...REC, via: 'route', tableModel: 'opus', tally: { parks: 1, wakes: 2, parkedMs: 3, resumedGapMs: 4 } }, FACTS);
  assert.deepEqual(line, {
    v: 2, room: 'a', project: 'proj', kind: 'code', taskType: 'change', model: 'sonnet', tableModel: 'opus', via: 'route',
    createdAt: 1000, closedAt: 5000, closedFinalAt: 4000, closedBy: 'janitor', closedHow: 'idle', lastEventAt: 3000,
    pr: 'MERGED', blocks: 2, parks: 1, wakes: 2, parkedMs: 3, resumedGapMs: 4, stoppedAtCloseMs: 7,
  });
});

test('buildUpdateLine slugs a 10 KB room to 40 characters and turns a non-finite createdAt or prSeenAt into null', () => {
  const line = buildUpdateLine({ room: 'A'.repeat(10_000), createdAt: NaN, pr: 'MERGED', prSeenAt: Infinity });
  assert.deepEqual(line, { v: 2, update: 'pr', room: 'a'.repeat(40), createdAt: null, pr: 'MERGED', prSeenAt: null });
  assert.deepEqual(buildUpdateLine({ room: 'r', createdAt: 5, pr: 'CLOSED', prSeenAt: 9 }), { v: 2, update: 'pr', room: 'r', createdAt: 5, pr: 'CLOSED', prSeenAt: 9 });
});

test('buildCloseLine clips taskType to the five or "other", the project to 100 characters, and a model or tableModel that fails MODEL to null', () => {
  const l = (over: object, f: Partial<CloseFacts> = {}) => buildCloseLine({ ...REC, ...over } as RoomRecord, { ...FACTS, ...f });
  assert.equal(l({ taskType: 'build' }).taskType, 'build');
  assert.equal(l({ taskType: 'nope' }).taskType, 'other');
  assert.equal(l({ taskType: 5 }).taskType, 'other');
  assert.equal(l({ project: 'p'.repeat(300) }).project, 'p'.repeat(OUTCOMES.projectChars));
  assert.equal(l({ project: '😀'.repeat(300) }).project, '😀'.repeat(OUTCOMES.projectChars));
  assert.equal(l({ project: 7 }).project, null);
  assert.equal(l({ model: 'bad model!', tableModel: 'x'.repeat(65) }).model, null);
  assert.equal(l({ model: 'bad model!', tableModel: 'x'.repeat(65) }).tableModel, null);
  assert.equal(l({ kind: 'weird' }).kind, 'scratch');
  assert.equal(l({ via: 'x' }).via, null);
  assert.equal(l({}, { lastEventAt: undefined }).lastEventAt, null);
});

test('a worst-case line stays under 2 KB, even from a hand-edited record', () => {
  const big = Number.MAX_SAFE_INTEGER;
  for (const model of ['m'.repeat(64), 'm'.repeat(10_000)]) {
    const rec = {
      ...REC,
      room: 'R'.repeat(10_000),
      project: '\u0001'.repeat(200),
      model,
      tableModel: model,
      via: 'route',
      typeGuessed: true,
      createdAt: 'x',
      closedAt: 'y',
      tally: { parks: big, wakes: big, parkedMs: big, resumedGapMs: big },
    } as unknown as RoomRecord;
    const line = buildCloseLine(rec, { closedHow: 'pr-closed', closedFinalAt: big, lastEventAt: big, pr: 'x' as never, blocks: NaN, stoppedAtCloseMs: big });
    assert.ok(Buffer.byteLength(JSON.stringify(line)) < 2048);
    assert.ok((line.room as string).length <= 40);
    assert.equal(line.createdAt, null);
    assert.equal(line.blocks, null);
    assert.equal(line.pr, null);
    for (const blocks of [Infinity, 'x' as unknown as number]) {
      assert.equal(buildCloseLine(rec, { closedHow: 'idle', closedFinalAt: big, pr: null, blocks, stoppedAtCloseMs: big }).blocks, null);
    }
    const all = buildCloseLine({ ...rec, createdAt: big, closedAt: big }, { closedHow: 'pr-closed', closedFinalAt: big, lastEventAt: big, pr: 'MERGED', blocks: big, stoppedAtCloseMs: big });
    assert.ok(Buffer.byteLength(JSON.stringify(all)) < 2048);
  }
});

test('appendOutcomeLine refuses a line over 2 KB and writes nothing', () => {
  const h = home();
  try {
    assert.throws(() => appendOutcomeLine({ x: 'a'.repeat(2048) }, h.env), /outcome line over 2 KB/);
    assert.equal(existsSync(outcomesFile(h.env)), false);
    appendOutcomeLine({ x: 'a'.repeat(2048 - 9) }, h.env);
    assert.equal(readFileSync(outcomesFile(h.env)).length, 2048);
  } finally {
    h.done();
  }
});

test('appendOutcomeLine refuses a symlink in place of the file and leaves its target untouched', () => {
  const h = home();
  try {
    mkdirSync(join(h.env.MAITRE_HOME!, 'state'), { recursive: true });
    const target = join(h.env.MAITRE_HOME!, 'target.txt');
    writeFileSync(target, 'precious\n');
    symlinkSync(target, outcomesFile(h.env));
    assert.throws(() => appendOutcomeLine({ a: 1 }, h.env));
    assert.equal(readFileSync(target, 'utf8'), 'precious\n');
  } finally {
    h.done();
  }
});

test('appendOutcomeLine leaves a file left readable by others at 0600', () => {
  const h = home();
  try {
    mkdirSync(join(h.env.MAITRE_HOME!, 'state'), { recursive: true });
    writeFileSync(outcomesFile(h.env), '{"old":1}\n', { mode: 0o644 });
    chmodSync(outcomesFile(h.env), 0o644);
    appendOutcomeLine({ a: 1 }, h.env);
    assert.equal(statSync(outcomesFile(h.env)).mode & 0o777, mode(0o600));
    assert.equal(readFileSync(outcomesFile(h.env), 'utf8'), '{"old":1}\n{"a":1}\n');
  } finally {
    h.done();
  }
});

test('past rotateBytes the file becomes outcomes.jsonl.1, replacing an older .1, and the line starts a new file', () => {
  const h = home();
  try {
    mkdirSync(join(h.env.MAITRE_HOME!, 'state'), { recursive: true });
    const file = outcomesFile(h.env);
    writeFileSync(file, 'x'.repeat(100) + '\n');
    writeFileSync(`${file}.1`, 'OLD\n');
    appendOutcomeLine({ a: 1 }, h.env, { rotateBytes: 10 });
    assert.equal(readFileSync(`${file}.1`, 'utf8'), 'x'.repeat(100) + '\n');
    assert.equal(readFileSync(file, 'utf8'), '{"a":1}\n');
    appendOutcomeLine({ a: 2 }, h.env, { rotateBytes: 10 });
    assert.equal(readFileSync(file, 'utf8'), '{"a":1}\n{"a":2}\n');
  } finally {
    h.done();
  }
});

test('with the rotation lock held elsewhere, the line still lands in the current file', async () => {
  const h = home();
  const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], { stdio: 'ignore' });
  try {
    mkdirSync(join(h.env.MAITRE_HOME!, 'state'), { recursive: true });
    const file = outcomesFile(h.env);
    writeFileSync(file, 'x'.repeat(100) + '\n');
    writeFileSync(`${file}.1`, 'OLD\n');
    await new Promise((r) => setTimeout(r, 50));
    writeFileSync(`${file}.lock`, JSON.stringify({ pid: child.pid, token: 'other' }));
    appendOutcomeLine({ a: 1 }, h.env, { rotateBytes: 10 });
    assert.equal(readFileSync(`${file}.1`, 'utf8'), 'OLD\n');
    assert.equal(readFileSync(file, 'utf8'), 'x'.repeat(100) + '\n{"a":1}\n');
  } finally {
    child.kill();
    h.done();
  }
});

test('a FIFO with no reader in place of the file is refused at once, never waited on', () => {
  const h = home();
  try {
    mkdirSync(join(h.env.MAITRE_HOME!, 'state'), { recursive: true });
    execFileSync('mkfifo', [outcomesFile(h.env)]);
    // In a child: a blocking open would hang this process, and no test timeout can stop a synchronous call.
    const code = `import { appendOutcomeLine } from ${JSON.stringify(new URL('../src/outcomes.js', import.meta.url).href)};
try { appendOutcomeLine({ a: 1 }, { MAITRE_HOME: process.argv[1] }); console.log('written'); } catch (e) { console.log('refused ' + e.code); }`;
    const r = spawnSync(process.execPath, ['--input-type=module', '-e', code, h.env.MAITRE_HOME!], { encoding: 'utf8', timeout: 5000 });
    assert.equal(r.signal, null);
    assert.equal(r.stdout.trim(), 'refused ENXIO');
  } finally {
    h.done();
  }
});

test('a FIFO with a reader in place of the file is refused, and nothing reaches the reader', () => {
  const h = home();
  try {
    mkdirSync(join(h.env.MAITRE_HOME!, 'state'), { recursive: true });
    const file = outcomesFile(h.env);
    execFileSync('mkfifo', [file]);
    const reader = openSync(file, constants.O_RDONLY | constants.O_NONBLOCK);
    try {
      assert.throws(() => appendOutcomeLine({ a: 1 }, h.env), /not a regular file/);
      assert.equal(readSync(reader, Buffer.alloc(64)), 0);
    } finally {
      closeSync(reader);
    }
  } finally {
    h.done();
  }
});

test('a rotation that cannot rename still appends the line to the current file, with one warning', (t) => {
  const h = home();
  try {
    mkdirSync(join(h.env.MAITRE_HOME!, 'state'), { recursive: true });
    const file = outcomesFile(h.env);
    assert.equal(file, join(h.env.MAITRE_HOME!, 'state', 'outcomes.jsonl'));
    writeFileSync(file, 'x'.repeat(100) + '\n');
    mkdirSync(`${file}.1`);
    writeFileSync(join(`${file}.1`, 'keep'), 'k');
    const warn = t.mock.method(console, 'error', () => {});
    appendOutcomeLine({ a: 1 }, h.env, { rotateBytes: 10 });
    appendOutcomeLine({ a: 2 }, h.env, { rotateBytes: 10 });
    assert.equal(readFileSync(file, 'utf8'), 'x'.repeat(100) + '\n{"a":1}\n{"a":2}\n');
    assert.equal(readFileSync(join(`${file}.1`, 'keep'), 'utf8'), 'k');
    assert.equal(warn.mock.callCount(), 1);
    assert.match(String(warn.mock.calls[0]!.arguments[0]), /could not rotate/);
    assert.equal(existsSync(`${file}.lock`), false);
  } finally {
    h.done();
  }
});

test('the close line and the update line go through the same appender', () => {
  const h = home();
  try {
    const close = buildCloseLine(REC, FACTS);
    const update = buildUpdateLine({ room: 'a', createdAt: 1000, pr: 'MERGED', prSeenAt: 9000 });
    appendOutcomeLine(close, h.env);
    appendOutcomeLine(update, h.env);
    assert.deepEqual(lines(h.env), [JSON.parse(JSON.stringify(close)), update]);
  } finally {
    h.done();
  }
});

test("countBlocks leaves out another session's prompts and starts (lines marked outside)", () => {
  const h = home();
  try {
    const dir = roomDir('a', h.env);
    mkdirSync(dir, { recursive: true });
    const ev = (ts: number, event: string, extra: Record<string, unknown> = {}) => JSON.stringify({ v: 1, ts, room: 'a', session: 's', event, ...extra });
    writeFileSync(
      join(dir, 'events.jsonl'),
      [
        ev(1, 'SessionStart'),
        ev(2, 'PermissionRequest', { tool: 'Bash', input: { command: 'ls' } }),
        ev(3, 'SessionStart', { session: 'bg', outside: true }),
        ev(4, 'PermissionRequest', { session: 'bg', tool: 'Bash', input: { command: 'ls' }, outside: true }),
        ev(5, 'PermissionRequest', { session: 'bg', tool: 'Bash', input: { command: 'pwd' }, outside: true }),
        '',
      ].join('\n'),
    );
    assert.equal(countBlocks('a', h.env, 1), 1);
  } finally {
    h.done();
  }
});
