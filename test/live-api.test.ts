import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { request, type ClientRequest, type IncomingMessage } from 'node:http';
import { connect } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { roomActivity } from '../src/activity.js';
import type { HookLine } from '../src/events.js';
import { EventTail } from '../src/event-tail.js';
import { LiveRooms, forTicks, liveRoutes } from '../src/live-api.js';
import { startLoungeServer, type LoungeServer } from '../src/lounge-server.js';
import { roomDir } from '../src/paths.js';
import { writeQueue, type QueueEntry } from '../src/queue.js';
import { releaseClosing, takeClosing } from '../src/closing.js';
import { writeJob, type Job } from '../src/pass.js';
import { readPr, writePr, type PrState } from '../src/pr-state.js';
import { prTick } from '../src/pr-watch.js';
import { BRIEF_HEADER, writeBrief } from '../src/room-open.js';
import { couchHolds, writeRoom as writeRoomRecord } from '../src/rooms.js';
import { reduce, type RoomState } from '../src/room-state.js';

const ROOT = fileURLToPath(new URL('../../', import.meta.url));
const HOOK = join(ROOT, 'hooks', 'maitre-hook.mjs');
const TOKEN = 'tok-live';

const made: string[] = [];
after(() => {
  for (const d of made) rmSync(d, { recursive: true, force: true });
});

function tmp(prefix: string): string {
  const d = mkdtempSync(join(tmpdir(), prefix));
  made.push(d);
  return d;
}

// The fixture's raw hook payloads, turned into event lines by the real hook (room "t1").
const FIXTURE_LINES: string[] = (() => {
  const home = mkdtempSync(join(tmpdir(), 'maitre-live-fixture-'));
  try {
    const raw = readFileSync(join(ROOT, 'test', 'fixtures', 'hook-events.jsonl'), 'utf8')
      .split('\n')
      .filter((l) => l.trim() !== '');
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
      .filter((l) => l !== '');
    assert.equal(lines.length, raw.length);
    assert.equal((JSON.parse(lines.at(-1)!) as HookLine).event, 'SessionEnd');
    return lines;
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
})();

function asRoom(lines: string[], room: string): string[] {
  return lines.map((l) => JSON.stringify({ ...(JSON.parse(l) as HookLine), room }));
}

function fold(lines: string[]): RoomState {
  let s: RoomState | undefined;
  for (const l of lines) s = reduce(s, JSON.parse(l) as HookLine);
  assert.ok(s);
  return s;
}

function writeRoom(home: string, room: string, lines: string[]): string {
  const dir = roomDir(room, { MAITRE_HOME: home });
  mkdirSync(dir, { recursive: true });
  const file = join(dir, 'events.jsonl');
  writeFileSync(file, lines.map((l) => l + '\n').join(''));
  return file;
}

async function waitFor(cond: () => boolean, ms = 2000): Promise<void> {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error('timed out');
    await new Promise((r) => setTimeout(r, 10));
  }
}

interface Daemon {
  rooms: LiveRooms;
  server: LoungeServer;
  stop(): Promise<void>;
}

async function startDaemon(home: string, pingMs?: number): Promise<Daemon> {
  const root = tmp('maitre-live-root-');
  writeFileSync(join(root, 'index.html'), '<!doctype html><title>x</title>');
  // A frozen clock: the fixture's rooms have no record, and would turn into scratch once the start grace ran out.
  const rooms = new LiveRooms({ MAITRE_HOME: home }, { now: () => 0 });
  const tail = new EventTail(join(home, 'state'), (l) => rooms.apply(l), { pollMs: 50 });
  tail.start();
  const server = await startLoungeServer({
    root,
    port: 0,
    token: TOKEN,
    routes: liveRoutes(rooms, pingMs === undefined ? undefined : { pingMs }),
  });
  return {
    rooms,
    server,
    stop: async () => {
      tail.stop();
      await server.close();
    },
  };
}

function call(
  port: number,
  path: string,
  opts: { method?: string; key?: boolean } = {},
): Promise<{ status: number; headers: IncomingMessage['headers']; body: string }> {
  return new Promise((resolve, reject) => {
    const headers: Record<string, string> = opts.key === false ? {} : { cookie: `maitre_key_${port}=${TOKEN}` };
    if (opts.method !== undefined && opts.method !== 'GET' && opts.method !== 'HEAD') {
      Object.assign(headers, { origin: `http://127.0.0.1:${port}`, 'x-maitre-request': '1' });
    }
    const r = request({ host: '127.0.0.1', port, path, method: opts.method ?? 'GET', headers }, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (c: string) => (body += c));
      res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body }));
    });
    r.on('error', reject);
    r.end();
  });
}

interface SseEvent {
  event: string;
  data: string;
}

interface SseClient {
  events: SseEvent[];
  comments: string[];
  headers: () => IncomingMessage['headers'];
  close(): void;
}

function sse(port: number): Promise<SseClient> {
  return new Promise((resolve, reject) => {
    const events: SseEvent[] = [];
    const comments: string[] = [];
    let buf = '';
    let req: ClientRequest;
    let res: IncomingMessage | undefined;
    req = request(
      { host: '127.0.0.1', port, path: '/api/events', headers: { cookie: `maitre_key_${port}=${TOKEN}`, accept: 'text/event-stream' } },
      (r) => {
        res = r;
        if (r.statusCode !== 200) return reject(new Error(`status ${r.statusCode}`));
        r.setEncoding('utf8');
        r.on('data', (c: string) => {
          buf += c;
          let i: number;
          while ((i = buf.indexOf('\n\n')) !== -1) {
            const block = buf.slice(0, i);
            buf = buf.slice(i + 2);
            let event = 'message';
            const data: string[] = [];
            for (const ln of block.split('\n')) {
              if (ln.startsWith(':')) comments.push(ln.slice(1).trim());
              else if (ln.startsWith('event: ')) event = ln.slice(7);
              else if (ln.startsWith('data: ')) data.push(ln.slice(6));
            }
            if (data.length > 0) events.push({ event, data: data.join('\n') });
          }
        });
        r.on('error', () => {});
        resolve({ events, comments, headers: () => r.headers, close: () => req.destroy() });
      },
    );
    req.on('error', (e) => {
      if (res === undefined) reject(e);
    });
    req.end();
  });
}

test('LiveRooms: emits changes, emits exit once, omits exit rooms from the snapshot', () => {
  const rooms = new LiveRooms({ MAITRE_HOME: tmp('maitre-live-') });
  const seen: RoomState[] = [];
  const off = rooms.on((r) => seen.push(r));
  const ev = (event: string, extra: Partial<HookLine> = {}): HookLine => ({ v: 1, ts: Date.now(), room: 'a', session: 's-1', event, ...extra });

  rooms.apply(ev('SessionStart'));
  rooms.apply(ev('UserPromptSubmit', { prompt: 'go' }));
  assert.deepEqual(
    rooms.snapshot().map((r) => [r.room, r.state]),
    [['a', 'work']],
  );
  rooms.apply(ev('Stop', { session: 's-old' }));
  assert.equal(seen.length, 2, 'a stale-session event changes nothing and is not emitted');

  const exited = rooms.apply(ev('SessionEnd'));
  assert.equal(exited?.state, 'exit');
  rooms.apply(ev('SessionEnd'));
  rooms.apply(ev('MaitreExit', { session: '' }));
  assert.deepEqual(
    seen.map((r) => r.state),
    ['coffee', 'work', 'exit'],
  );
  assert.deepEqual(rooms.snapshot(), []);

  rooms.apply(ev('SessionStart', { session: 's-2' }));
  assert.deepEqual(
    rooms.snapshot().map((r) => [r.room, r.session, r.state]),
    [['a', 's-2', 'coffee']],
  );
  off();
  rooms.apply(ev('UserPromptSubmit', { session: 's-2', prompt: 'x' }));
  assert.equal(seen.length, 4);
  assert.equal(rooms.listenerCount(), 0);
});

test('LiveRooms: a late same-session line after SessionEnd does not bring the room back', () => {
  const lines = asRoom(FIXTURE_LINES, 'late');
  const end = JSON.parse(lines.at(-1)!) as HookLine;
  assert.equal(end.event, 'SessionEnd');
  const lateLine: HookLine = { v: 1, ts: end.ts + 1, room: 'late', session: end.session, event: 'PostToolUse', tool: 'Bash', tool_use_id: 'toolu_LATE' };
  const rooms = new LiveRooms({ MAITRE_HOME: tmp('maitre-live-') });
  const seen: RoomState[] = [];
  rooms.on((r) => seen.push(r));
  for (const l of [...lines, JSON.stringify(lateLine)]) rooms.apply(JSON.parse(l) as HookLine);
  assert.deepEqual(rooms.snapshot(), []);
  assert.equal(seen.at(-1)!.state, 'exit');
  assert.equal(seen.filter((r) => r.state === 'exit').length, 1);
});

test('LiveRooms: snapshot is sorted by room and holds only public fields', () => {
  const rooms = new LiveRooms({ MAITRE_HOME: tmp('maitre-live-') });
  for (const room of ['b', 'a']) rooms.apply({ v: 1, ts: 1, room, session: 's', event: 'SessionStart' });
  const snap = rooms.snapshot();
  assert.deepEqual(
    snap.map((r) => r.room),
    ['a', 'b'],
  );
  assert.deepEqual(Object.getOwnPropertySymbols(JSON.parse(JSON.stringify(snap[0]))), []);
});

test('/api/state is token-gated and returns the folded rooms', async () => {
  const home = tmp('maitre-live-');
  const live = FIXTURE_LINES.slice(0, -1);
  writeRoom(home, 't1', live);
  const d = await startDaemon(home);
  try {
    assert.equal((await call(d.server.port, '/api/state', { key: false })).status, 403);
    const res = await call(d.server.port, '/api/state');
    assert.equal(res.status, 200);
    assert.match(res.headers['content-type'] ?? '', /application\/json/);
    assert.equal(res.headers['cache-control'], 'no-store');
    const body = JSON.parse(res.body) as { rooms: RoomState[] };
    assert.equal(body.rooms.length, 1);
    assert.equal(JSON.stringify(body.rooms[0]), JSON.stringify(fold(live)));
    assert.notEqual(body.rooms[0]?.state, 'exit');

    const head = await call(d.server.port, '/api/state', { method: 'HEAD' });
    assert.equal(head.status, 200);
    assert.equal(head.body, '');
  } finally {
    await d.stop();
  }
});

test('API routes reject other methods with 405', async () => {
  const home = tmp('maitre-live-');
  const d = await startDaemon(home);
  try {
    for (const [method, path] of [
      ['POST', '/api/state'],
      ['DELETE', '/api/state'],
      ['POST', '/api/events'],
      ['HEAD', '/api/events'],
    ] as const) {
      const res = await call(d.server.port, path, { method });
      assert.equal(res.status, 405, `${method} ${path}`);
      assert.ok(res.headers.allow, `${method} ${path} has Allow`);
    }
  } finally {
    await d.stop();
  }
});

test('a //host request target never reaches the API', async () => {
  const home = tmp('maitre-live-');
  writeRoom(home, 't1', FIXTURE_LINES.slice(0, -1));
  const d = await startDaemon(home);
  try {
    for (const path of ['//evil.example/api/state', '/\\evil.example/api/state']) {
      const res = await call(d.server.port, path);
      assert.notEqual(res.status, 200, path);
      assert.ok(!res.body.includes('"rooms"'), `${path} leaked state`);
    }
  } finally {
    await d.stop();
  }
});

test('/api/events streams a snapshot, then room changes; every connection gets a full snapshot', async () => {
  const home = tmp('maitre-live-');
  const file = writeRoom(home, 't1', FIXTURE_LINES.slice(0, -2));
  const d = await startDaemon(home);
  const clients: SseClient[] = [];
  try {
    const a = await sse(d.server.port);
    clients.push(a);
    assert.match(a.headers()['content-type'] ?? '', /^text\/event-stream/);
    assert.equal(a.headers()['cache-control'], 'no-cache');
    assert.equal(a.headers()['connection'], 'keep-alive');
    await waitFor(() => a.events.length === 1);
    assert.equal(a.events[0]?.event, 'snapshot');
    const first = JSON.parse(a.events[0]!.data) as { rooms: RoomState[] };
    assert.equal(JSON.stringify(first.rooms), JSON.stringify([fold(FIXTURE_LINES.slice(0, -2))]));

    appendFileSync(file, FIXTURE_LINES.at(-2)! + '\n');
    await waitFor(() => a.events.length === 2);
    assert.equal(a.events[1]?.event, 'room');
    const changed = JSON.parse(a.events[1]!.data) as RoomState;
    assert.equal(JSON.stringify(changed), JSON.stringify(fold(FIXTURE_LINES.slice(0, -1))));

    const b = await sse(d.server.port);
    clients.push(b);
    await waitFor(() => b.events.length === 1);
    assert.equal(b.events[0]?.event, 'snapshot');
    assert.equal(JSON.stringify((JSON.parse(b.events[0]!.data) as { rooms: RoomState[] }).rooms), JSON.stringify([changed]));
    assert.equal(d.rooms.listenerCount(), 2);

    appendFileSync(file, FIXTURE_LINES.at(-1)! + '\n');
    await waitFor(() => a.events.length === 3 && b.events.length === 2);
    for (const e of [a.events[2]!, b.events[1]!]) {
      assert.equal(e.event, 'room');
      assert.equal((JSON.parse(e.data) as RoomState).state, 'exit');
    }
    assert.deepEqual(JSON.parse((await call(d.server.port, '/api/state')).body), { rooms: [] });

    a.close();
    b.close();
    await waitFor(() => d.rooms.listenerCount() === 0);
  } finally {
    for (const c of clients) c.close();
    await d.stop();
  }
});

test('/api/events sends a ping comment on its interval', async () => {
  const home = tmp('maitre-live-');
  const d = await startDaemon(home, 30);
  let c: SseClient | undefined;
  try {
    c = await sse(d.server.port);
    await waitFor(() => c!.comments.includes('ping'));
    assert.deepEqual(
      c.events.map((e) => e.event),
      ['snapshot'],
    );
  } finally {
    c?.close();
    await d.stop();
  }
});

test('a fresh start that replays files drops rooms that ended (SessionEnd or MaitreExit)', async () => {
  const home = tmp('maitre-live-');
  writeRoom(home, 'ended', asRoom(FIXTURE_LINES, 'ended'));
  const killed = asRoom(FIXTURE_LINES.slice(0, -1), 'killed');
  killed.push(JSON.stringify({ v: 1, ts: Date.now(), room: 'killed', session: '', event: 'MaitreExit' }));
  writeRoom(home, 'killed', killed);
  writeRoom(home, 'alive', asRoom(FIXTURE_LINES.slice(0, -1), 'alive'));
  const d = await startDaemon(home);
  let c: SseClient | undefined;
  try {
    const state = JSON.parse((await call(d.server.port, '/api/state')).body) as { rooms: RoomState[] };
    assert.deepEqual(
      state.rooms.map((r) => r.room),
      ['alive'],
    );
    c = await sse(d.server.port);
    await waitFor(() => c!.events.length === 1);
    assert.deepEqual(
      (JSON.parse(c.events[0]!.data) as { rooms: RoomState[] }).rooms.map((r) => r.room),
      ['alive'],
    );
  } finally {
    c?.close();
    await d.stop();
  }
});

const REC = { room: 'r1', project: 'backend', kind: 'code', dir: '/w', branch: 'maitre/nf-bug', model: 'sonnet', taskType: 'bug', createdAt: 1, resumable: true } as const;
const START = (room: string): HookLine => ({ v: 1, ts: 1, room, session: 's', event: 'SessionStart' });

test('LiveRooms: a registered room carries project and branch, and the registry model fills unknown', () => {
  const home = tmp('maitre-live-reg-');
  const env = { MAITRE_HOME: home };
  writeRoomRecord({ ...REC }, env);
  writeRoomRecord({ ...REC, room: 'plain' , project: undefined, branch: undefined, kind: 'scratch', model: 'opus' }, env);
  // Within the start grace of 'none' (no record), which later counts it under scratch.
  const rooms = new LiveRooms(env, { now: () => 1 });
  const seen: RoomState[] = [];
  rooms.on((r) => seen.push(r));
  for (const room of ['r1', 'plain', 'none']) rooms.apply(START(room));
  const by = Object.fromEntries(rooms.snapshot().map((r) => [r.room, r]));
  assert.equal(by.r1?.project, 'backend');
  assert.equal(by.r1?.branch, 'maitre/nf-bug');
  assert.equal(by.r1?.model, 'sonnet');
  assert.equal(by.plain?.kind, 'scratch');
  assert.equal(by.plain?.project, undefined);
  assert.equal(by.plain?.model, 'opus');
  assert.equal(JSON.stringify(by.none), JSON.stringify(fold([JSON.stringify(START('none'))])), 'no registry: unchanged');
  assert.equal(seen.find((r) => r.room === 'r1')?.project, 'backend', 'SSE room events are enriched too');
});

test('LiveRooms: only a room maître opened, still open, is sent as registered', () => {
  const home = tmp('maitre-live-reg-');
  const env = { MAITRE_HOME: home };
  writeRoomRecord({ ...REC }, env);
  writeRoomRecord({ ...REC, room: 'gone', closedAt: 5, closedBy: 'user' }, env);
  mkdirSync(roomDir('odd', env), { recursive: true });
  writeFileSync(join(roomDir('odd', env), 'room.json'), JSON.stringify({ project: 'backend' }));
  const rooms = new LiveRooms(env, { now: () => 1 });
  const seen: RoomState[] = [];
  rooms.on((r) => seen.push(r));
  // 'gone' runs again by hand under the old name, after its close; 'none' was never opened by maître.
  for (const room of ['r1', 'gone', 'odd', 'none']) rooms.apply({ ...START(room), ts: 10 });
  const by = Object.fromEntries(rooms.snapshot().map((r) => [r.room, r]));
  assert.equal(by.r1?.registered, true);
  assert.equal(seen.find((r) => r.room === 'r1')?.registered, true, 'on the SSE events too');
  for (const room of ['gone', 'odd', 'none']) assert.equal(by[room]?.registered, undefined, room);
});

test('LiveRooms: a block holding hidden or bidi characters is sent filtered and marked hidden; a plain one as it is', () => {
  const home = tmp('maitre-live-hidden-');
  const env = { MAITRE_HOME: home };
  const ask = (room: string, options: { label: string; description?: string }[], question = 'Pick one') => {
    const input = { questions: [{ question, options }] };
    rooms.apply({ ...START(room), ts: 1 });
    rooms.apply({ v: 1, ts: 2, room, session: 's', event: 'PreToolUse', tool: 'AskUserQuestion', tool_use_id: `t-${room}`, input });
    rooms.apply({ v: 1, ts: 3, room, session: 's', event: 'PermissionRequest', tool: 'AskUserQuestion', input });
  };
  const rooms = new LiveRooms(env);
  ask('plain', [{ label: 'Red ❤️', description: 'warm' }, { label: 'Blue' }]);
  ask('label', [{ label: 'Red' }, { label: '\u202edeR' }]);
  ask('desc', [{ label: 'Red', description: 'wa\u200brm' }, { label: 'Blue' }]);
  ask('question', [{ label: 'Red' }, { label: 'Blue' }], 'Pick\u2066 one');
  const by = Object.fromEntries(rooms.snapshot().map((r) => [r.room, r.block!]));
  assert.equal(by.plain!.hidden, undefined);
  assert.deepEqual(by.plain!.questions, [{ question: 'Pick one', options: [{ label: 'Red ❤️', description: 'warm' }, { label: 'Blue' }] }], 'a plain block is sent as it is');
  assert.equal(by.label!.hidden, true);
  assert.deepEqual(by.label!.questions![0]!.options.map((o) => o.label), ['Red', '?deR']);
  assert.equal(by.desc!.hidden, true);
  assert.equal(by.desc!.questions![0]!.options[0]!.description, 'wa?rm');
  assert.equal(by.question!.hidden, true);
  assert.equal(by.question!.questions![0]!.question, 'Pick? one');
  assert.equal(by.question!.detail, 'Pick? one', 'the detail is filtered too');
});

test('LiveRooms: the reducer model wins over the registry once known', () => {
  const home = tmp('maitre-live-reg-');
  const env = { MAITRE_HOME: home };
  writeRoomRecord({ ...REC }, env);
  const rooms = new LiveRooms(env);
  rooms.apply({ ...START('r1'), model: 'claude-opus-4-7' });
  assert.equal(rooms.snapshot()[0]?.model, 'opus');
});

test('LiveRooms: a corrupt or odd room.json never breaks the snapshot', () => {
  const home = tmp('maitre-live-reg-');
  const env = { MAITRE_HOME: home };
  mkdirSync(roomDir('bad', env), { recursive: true });
  writeFileSync(join(roomDir('bad', env), 'room.json'), '{nope');
  mkdirSync(roomDir('odd', env), { recursive: true });
  writeFileSync(join(roomDir('odd', env), 'room.json'), JSON.stringify({ project: 5, branch: {}, model: [] }));
  const rooms = new LiveRooms(env);
  for (const room of ['bad', 'odd']) rooms.apply(START(room));
  const snap = rooms.snapshot();
  assert.deepEqual(snap.map((r) => [r.room, r.project, r.branch, r.model]), [['bad', undefined, undefined, 'unknown'], ['odd', undefined, undefined, 'unknown']]);
});

test('LiveRooms: a registry written after the room first appeared shows up on the next change', () => {
  const home = tmp('maitre-live-reg-');
  const env = { MAITRE_HOME: home };
  const rooms = new LiveRooms(env);
  rooms.apply(START('r1'));
  assert.equal(rooms.snapshot()[0]?.project, undefined);
  writeRoomRecord({ ...REC }, env);
  assert.equal(rooms.snapshot()[0]?.project, 'backend');
});

test('LiveRooms: the start grace of a room is forgotten once its record appears or the room is gone', () => {
  const home = tmp('maitre-live-reg-');
  const env = { MAITRE_HOME: home };
  const rooms = new LiveRooms(env, { now: () => 1 });
  const graces = (rooms as unknown as { firstSeen: Map<string, number> }).firstSeen;
  rooms.apply(START('r1'));
  rooms.apply(START('gone'));
  assert.deepEqual([...graces.keys()].sort(), ['gone', 'r1']);
  writeRoomRecord({ ...REC }, env);
  assert.equal(rooms.snapshot().find((r) => r.room === 'r1')?.kind, 'code');
  assert.equal(graces.has('r1'), false, 'the record answers where the room belongs');
  rooms.apply({ ...START('gone'), event: 'SessionEnd' });
  assert.equal(graces.has('gone'), false, 'an exit ends the opening');
  rooms.apply({ ...START('gone'), session: 's-2' });
  assert.equal(graces.get('gone'), 1, 'a new opening starts its own grace');
});

test('LiveRooms: a room whose record goes away gets a fresh start grace, not scratch at once', () => {
  const home = tmp('maitre-live-reg-');
  const env = { MAITRE_HOME: home };
  let now = 1;
  const rooms = new LiveRooms(env, { now: () => now });
  writeRoomRecord({ ...REC }, env);
  rooms.apply(START('r1'));
  assert.equal(rooms.snapshot()[0]?.kind, 'code');
  now = 100_000;
  rmSync(join(roomDir('r1', env), 'room.json'));
  assert.equal(rooms.snapshot()[0]?.kind, undefined, 'waits in the lobby again');
  now += 9_999;
  assert.equal(rooms.snapshot()[0]?.kind, undefined);
  now += 1;
  assert.equal(rooms.snapshot()[0]?.kind, 'scratch', 'scratch once the new grace runs out');
});

const at = (room: string, event: string, ts: number, extra: Partial<HookLine> = {}): HookLine => ({ v: 1, ts, room, session: 's', event, ...extra });
const COUCH = { since: 100, reasons: ['2 commits not pushed', 'an open PR'] };

function queued(room: string, queuedAt: number, project: string | null = null): QueueEntry {
  return {
    room,
    requestIds: ['1'],
    route: { project, room: { kind: 'new', name: room }, taskType: 'simple', model: 'haiku', hasCode: project !== null, confidence: 0.9 },
    queuedAt,
    attempts: 0,
  };
}

test('LiveRooms: a couched idle room shows as couch with its reasons, and goes back to its live state after a new event', () => {
  const env = { MAITRE_HOME: tmp('maitre-live-couch-') };
  writeRoomRecord({ ...REC, couch: COUCH }, env);
  const rooms = new LiveRooms(env);
  const seen: RoomState[] = [];
  rooms.on((r) => seen.push(r));
  rooms.apply(at('r1', 'SessionStart', 10));
  rooms.apply(at('r1', 'Stop', 50));
  assert.deepEqual([rooms.snapshot()[0]?.state, rooms.snapshot()[0]?.couchReasons], ['couch', COUCH.reasons]);
  assert.equal(seen.at(-1)?.state, 'couch', 'the SSE event carries the couch too');
  rooms.apply(at('r1', 'UserPromptSubmit', 150, { prompt: 'go on' }));
  assert.equal(rooms.snapshot()[0]?.state, 'work');
  assert.equal(rooms.snapshot()[0]?.couchReasons, undefined);
  assert.equal(seen.at(-1)?.state, 'work');
  rooms.apply(at('r1', 'Stop', 160));
  assert.equal(rooms.snapshot()[0]?.state, 'ready', 'stale: an event came after the couch, until the janitor couches it again');
});

test("LiveRooms: Claude Code's Notification after the couch does not make it stale", () => {
  const env = { MAITRE_HOME: tmp('maitre-live-couch-') };
  writeRoomRecord({ ...REC, couch: COUCH }, env);
  const rooms = new LiveRooms(env);
  rooms.apply(at('r1', 'SessionStart', 10));
  rooms.apply(at('r1', 'Stop', 50));
  rooms.apply(at('r1', 'Notification', 160));
  assert.deepEqual([rooms.snapshot()[0]?.state, rooms.snapshot()[0]?.couchReasons], ['couch', COUCH.reasons]);
});

test('LiveRooms: a couch is shown only for an idle room, and an odd couch is ignored', () => {
  const env = { MAITRE_HOME: tmp('maitre-live-couch-') };
  writeRoomRecord({ ...REC, couch: COUCH }, env);
  writeRoomRecord({ ...REC, room: 'odd', couch: { since: 'x', reasons: 'no' } as unknown as typeof COUCH }, env);
  const rooms = new LiveRooms(env);
  rooms.apply(at('r1', 'SessionStart', 10));
  rooms.apply(at('r1', 'UserPromptSubmit', 20, { prompt: 'go' }));
  rooms.apply(at('odd', 'SessionStart', 10));
  assert.deepEqual(rooms.snapshot().map((r) => [r.room, r.state, 'couchReasons' in r]), [['odd', 'coffee', false], ['r1', 'work', false]]);
});

test('LiveRooms: refresh emits a couch the janitor wrote, once; nothing when nothing changed', () => {
  const env = { MAITRE_HOME: tmp('maitre-live-couch-') };
  writeRoomRecord({ ...REC }, env);
  const rooms = new LiveRooms(env);
  rooms.apply(at('r1', 'SessionStart', 10));
  rooms.apply(at('r1', 'Stop', 50));
  const seen: RoomState[] = [];
  rooms.on((r) => seen.push(r));
  rooms.refresh();
  assert.equal(seen.length, 0, 'nothing changed');
  writeRoomRecord({ ...REC, couch: COUCH }, env);
  rooms.refresh();
  rooms.refresh();
  assert.deepEqual(seen.map((r) => [r.room, r.state, r.couchReasons]), [['r1', 'couch', COUCH.reasons]]);
  writeRoomRecord({ ...REC }, env);
  rooms.refresh();
  assert.deepEqual(seen.map((r) => r.state), ['couch', 'ready'], 'a cleared couch goes back to the live state');
});

test('LiveRooms: queued rooms are rooms in state queue with their position, without events', () => {
  const env = { MAITRE_HOME: tmp('maitre-live-queue-') };
  writeQueue([queued('q1', 100, 'web'), queued('q2', 200)], env);
  // r1 has no record and is still in its start grace: no kind yet.
  const rooms = new LiveRooms(env, { now: () => 1 });
  rooms.apply(START('r1'));
  const snap = rooms.snapshot();
  assert.deepEqual(snap.map((r) => [r.room, r.state, r.queuePosition, r.project, r.kind]), [
    ['q1', 'queue', 1, 'web', 'code'],
    ['q2', 'queue', 2, undefined, 'scratch'],
    ['r1', 'coffee', undefined, undefined, undefined],
  ]);
  assert.deepEqual(snap[0], {
    room: 'q1', session: '', model: 'unknown', state: 'queue', since: 100, updatedAt: 100, task: '', steps: [], subagents: [], project: 'web', kind: 'code', queuePosition: 1,
  });
});

test('LiveRooms: a room leaving the queue walks out; the one behind moves up; a corrupt queue keeps the last one', () => {
  const env = { MAITRE_HOME: tmp('maitre-live-queue-') };
  writeQueue([queued('q1', 100), queued('q2', 200)], env);
  const rooms = new LiveRooms(env);
  rooms.snapshot();
  const seen: RoomState[] = [];
  rooms.on((r) => seen.push(r));
  writeQueue([queued('q2', 200)], env);
  rooms.refresh();
  assert.deepEqual(seen.map((r) => [r.room, r.state, r.queuePosition]).sort(), [['q1', 'exit', undefined], ['q2', 'queue', 1]]);
  writeFileSync(join(env.MAITRE_HOME, 'state', 'queue.json'), '{broken');
  assert.deepEqual(rooms.snapshot().map((r) => [r.room, r.queuePosition]), [['q2', 1]]);
});

test('LiveRooms: a queued room that opened shows its live state; leaving the queue then drops nothing', () => {
  const env = { MAITRE_HOME: tmp('maitre-live-queue-') };
  writeQueue([queued('q1', 100)], env);
  const rooms = new LiveRooms(env);
  rooms.apply(at('q1', 'SessionStart', 10));
  rooms.apply(at('q1', 'SessionEnd', 20));
  assert.deepEqual(rooms.snapshot().map((r) => [r.room, r.state]), [['q1', 'queue']], 'an older session of that name does not hide the queue');
  const seen: RoomState[] = [];
  rooms.on((r) => seen.push(r));
  rooms.apply(at('q1', 'SessionStart', 300, { session: 's2' }));
  assert.deepEqual(rooms.snapshot().map((r) => [r.room, r.state]), [['q1', 'coffee']]);
  writeQueue([], env);
  rooms.refresh();
  assert.deepEqual(seen.map((r) => r.state), ['coffee'], 'no exit for the room that just opened');
});

test('LiveRooms: watch polls the queue and the registry on its own', async () => {
  const env = { MAITRE_HOME: tmp('maitre-live-queue-') };
  const rooms = new LiveRooms(env);
  const seen: RoomState[] = [];
  rooms.on((r) => seen.push(r));
  const stop = rooms.watch(20);
  try {
    writeQueue([queued('q1', 100)], env);
    await waitFor(() => seen.some((r) => r.room === 'q1' && r.state === 'queue'));
  } finally {
    stop();
  }
});

test('/api/state lists queued rooms with their positions', async () => {
  const home = tmp('maitre-live-queue-');
  writeQueue([queued('q1', 100, 'web'), queued('q2', 200)], { MAITRE_HOME: home });
  const d = await startDaemon(home);
  try {
    const res = await call(d.server.port, '/api/state');
    const rooms = (JSON.parse(res.body) as { rooms: RoomState[] }).rooms;
    assert.deepEqual(rooms.map((r) => [r.room, r.state, r.queuePosition]), [['q1', 'queue', 1], ['q2', 'queue', 2]]);
  } finally {
    await d.stop();
  }
});

test('LiveRooms: a new snapshot never swallows a change the subscribers have not heard of', () => {
  const env = { MAITRE_HOME: tmp('maitre-live-couch-') };
  writeRoomRecord({ ...REC }, env);
  const rooms = new LiveRooms(env);
  rooms.apply(at('r1', 'SessionStart', 10));
  rooms.apply(at('r1', 'Stop', 50));
  const seen: RoomState[] = [];
  rooms.on((r) => seen.push(r));
  writeRoomRecord({ ...REC, couch: COUCH }, env);
  writeQueue([queued('q1', 100)], env);
  rooms.snapshot();
  rooms.refresh();
  assert.deepEqual(seen.map((r) => [r.room, r.state]).sort(), [['q1', 'queue'], ['r1', 'couch']]);
});

test('LiveRooms: a room the doorman opened stays on the sidewalk until its first event arrives, never walking out', () => {
  const env = { MAITRE_HOME: tmp('maitre-live-queue-') };
  writeQueue([queued('q1', 100)], env);
  const rooms = new LiveRooms(env);
  rooms.snapshot();
  const seen: string[] = [];
  rooms.on((r) => seen.push(`${r.room}:${r.state}`));
  writeRoomRecord({ ...REC, room: 'q1', fromQueue: 100, createdAt: 200 }, env);
  writeQueue([], env);
  rooms.refresh();
  assert.deepEqual(seen, [], 'opened from this entry: still shown queued while its events are on the way');
  assert.deepEqual(rooms.snapshot().map((r) => [r.room, r.state]), [['q1', 'queue']]);
  rooms.apply(at('q1', 'SessionStart', 300));
  assert.deepEqual(seen, ['q1:coffee']);
  rooms.refresh();
  assert.deepEqual(seen, ['q1:coffee']);

  writeQueue([queued('q2', 400)], env);
  rooms.refresh();
  writeRoomRecord({ ...REC, room: 'q2', fromQueue: 1 }, env);
  writeQueue([], env);
  rooms.refresh();
  assert.deepEqual(seen.slice(-2), ['q2:queue', 'q2:exit'], 'a record from another opening is not this entry');
});

test('LiveRooms: a room closed with minutes leaves the lounge even without an exit line; a reopen brings it back', () => {
  const env = { MAITRE_HOME: tmp('maitre-live-closed-') };
  writeRoomRecord({ ...REC }, env);
  const rooms = new LiveRooms(env);
  rooms.apply(at('r1', 'SessionStart', 10));
  rooms.apply(at('r1', 'Stop', 50));
  const seen: string[] = [];
  rooms.on((r) => seen.push(`${r.room}:${r.state}`));
  writeRoomRecord({ ...REC, closedAt: 60, closedBy: 'janitor' }, env);
  rooms.refresh();
  assert.deepEqual(seen, ['r1:exit']);
  assert.deepEqual(rooms.snapshot(), []);
  rooms.refresh();
  assert.deepEqual(seen, ['r1:exit'], 'told once');
  rooms.apply(at('r1', 'SessionStart', 70, { session: 's2' }));
  assert.deepEqual(rooms.snapshot().map((r) => [r.room, r.state]), [['r1', 'coffee']], 'events after the close: a new opening');
});

// --- parked, dancing and noticed rooms

const PR = 'https://github.com/example/repo/pull/7';
const openPr = (extra: Partial<PrState> = {}): PrState => ({ url: PR, number: 7, state: 'OPEN', headRefName: REC.branch, seenAt: 5, failing: [], ...extra });

test('LiveRooms: a parked room (seat on its record) sits on the couch though its reducer state is exit; a close walks it out', () => {
  const env = { MAITRE_HOME: tmp('maitre-live-parked-') };
  writeRoomRecord({ ...REC, seat: { releasedAt: 60, session: 's' } }, env);
  const rooms = new LiveRooms(env);
  const seen: string[] = [];
  rooms.on((r) => seen.push(`${r.room}:${r.state}`));
  rooms.apply(at('r1', 'SessionStart', 10));
  rooms.apply(at('r1', 'Stop', 50));
  rooms.apply(at('r1', 'SessionEnd', 70));
  assert.deepEqual(rooms.snapshot().map((r) => [r.room, r.state]), [['r1', 'parked']]);
  assert.equal(seen.at(-1), 'r1:parked');
  writeRoomRecord({ ...REC, closedAt: 80, closedBy: 'janitor' }, env);
  rooms.refresh();
  assert.equal(seen.at(-1), 'r1:exit');
  assert.deepEqual(rooms.snapshot(), []);
});

test('LiveRooms: a dead room with a session is parked; one being closed, or with no record, leaves', () => {
  const env = { MAITRE_HOME: tmp('maitre-live-dead-') };
  writeRoomRecord({ ...REC }, env);
  writeRoomRecord({ ...REC, room: 'closing' }, env);
  const rooms = new LiveRooms(env);
  const held = takeClosing('closing', env);
  assert.notEqual(held, 'busy');
  for (const room of ['r1', 'closing', 'bare']) {
    rooms.apply(at(room, 'SessionStart', 10));
    rooms.apply(at(room, 'Stop', 50));
    rooms.apply(at(room, 'MaitreExit', 70, { session: '' }));
  }
  assert.deepEqual(rooms.snapshot().map((r) => [r.room, r.state]), [['r1', 'parked']]);
  const seen: string[] = [];
  rooms.on((r) => seen.push(`${r.room}:${r.state}`));
  releaseClosing('closing', (held as { token: string }).token, env);
  rooms.refresh();
  assert.deepEqual(seen, ['closing:parked'], 'a close that stopped before closing the room leaves it parked');
});

test('LiveRooms: a room closed by hand before M3a (no stamp, no seat) is not parked: it keeps its last state; with a seat it is', () => {
  const env = { MAITRE_HOME: tmp('maitre-live-legacy-') };
  const { resumable: _r, ...old } = REC;
  writeRoomRecord({ ...old, closedAt: 75 }, env);
  writeRoomRecord({ ...old, room: 'seated', closedAt: 75, seat: { releasedAt: 60, session: 's' } }, env);
  const rooms = new LiveRooms(env);
  for (const room of ['r1', 'seated']) {
    rooms.apply(at(room, 'SessionStart', 10));
    rooms.apply(at(room, 'Stop', 50));
  }
  assert.deepEqual(rooms.snapshot().map((r) => [r.room, r.state]), [['r1', 'ready'], ['seated', 'parked']]);
});

test('LiveRooms: a parked room that wakes is back at its live state', () => {
  const env = { MAITRE_HOME: tmp('maitre-live-wake-') };
  writeRoomRecord({ ...REC, seat: { releasedAt: 60, session: 's' } }, env);
  const rooms = new LiveRooms(env);
  rooms.apply(at('r1', 'SessionStart', 10));
  rooms.apply(at('r1', 'SessionEnd', 70));
  rooms.apply(at('r1', 'SessionStart', 90));
  assert.equal(rooms.snapshot()[0]?.state, 'coffee', 'resumed before the seat is cleared');
});

const LIVE_JS = pathToFileURL(join(ROOT, 'lounge', 'js', 'live.js')).href;
type Bell = { snapshot(r: RoomState[], t: number): void; room(r: RoomState, t: number): void };

// The wake's own lines, as wakeRoom writes them: the starting note, then the record without seat or closedAt.
for (const [why, text] of [
  ['the folder-trust dialog', "Trust this folder? Answer in the lounge or in the room's tab"],
  ['a question Claude Code asks on resume', 'Room is still starting — check its tab'],
] as const) {
  test(`LiveRooms: a woken room stopped by ${why} before its SessionStart is blocked and rings, not parked`, async () => {
    const env = { MAITRE_HOME: tmp('maitre-live-wake-q-') };
    writeRoomRecord({ ...REC, seat: { releasedAt: 60, session: 's' } }, env);
    writeRoomRecord({ ...REC, room: 'dead', closedAt: 75 }, env);
    const rooms = new LiveRooms(env);
    for (const room of ['r1', 'dead']) {
      rooms.apply(at(room, 'SessionStart', 10));
      rooms.apply(at(room, 'Stop', 50));
      rooms.apply(at(room, 'SessionEnd', 70));
    }
    assert.deepEqual(rooms.snapshot().map((r) => [r.room, r.state]), [['dead', 'parked'], ['r1', 'parked']]);
    const { createBell } = (await import(LIVE_JS)) as { createBell: (o: { ring: () => void }) => Bell };
    let rang = 0;
    const bell = createBell({ ring: () => rang++ });
    bell.snapshot(rooms.snapshot(), 0);
    rooms.on((r) => bell.room(r, 1));
    for (const room of ['r1', 'dead']) {
      rooms.apply(at(room, 'MaitreStatus', 100, { session: '', status: 'blocked', text, options: [], starting: true, resumes: 's' }));
    }
    writeRoomRecord({ ...REC }, env);
    writeRoomRecord({ ...REC, room: 'dead' }, env);
    rooms.refresh();
    const shown = rooms.snapshot();
    assert.deepEqual(shown.map((r) => [r.room, r.state, r.block?.detail]), [['dead', 'blocked', text], ['r1', 'blocked', text]]);
    assert.ok(shown.every((r) => r.session === 's'));
    assert.ok(rang >= 1, 'the bell rings for it');
    rooms.apply(at('r1', 'SessionStart', 120));
    assert.equal(rooms.snapshot().find((r) => r.room === 'r1')?.state, 'coffee', 'answered: the resume goes on');
    rooms.apply(at('dead', 'MaitreExit', 130, { session: '' }));
    assert.equal(rooms.snapshot().find((r) => r.room === 'dead')?.state, 'parked', 'died at the question: parked again, with its session');
  });
}

test("LiveRooms: a starting note newer than closedAt (a wake that failed after writing it) leaves the room parked, as room list shows it", () => {
  const env = { MAITRE_HOME: tmp('maitre-live-wake-fail-') };
  writeRoomRecord({ ...REC, closedAt: 75 }, env);
  const rooms = new LiveRooms(env);
  rooms.apply(at('r1', 'SessionStart', 10));
  rooms.apply(at('r1', 'Stop', 50));
  rooms.apply(at('r1', 'SessionEnd', 70));
  rooms.apply(at('r1', 'MaitreStatus', 100, { session: '', status: 'blocked', text: 'Room is still starting — check its tab', options: [], starting: true, resumes: 's' }));
  assert.deepEqual(rooms.snapshot().map((r) => [r.room, r.state]), [['r1', 'parked']]);
  rooms.apply(at('r1', 'SessionStart', 120));
  assert.equal(rooms.snapshot()[0]?.state, 'coffee', 'a real event after closedAt is the room alive again');
});

test("LiveRooms: a room whose session does not know its PR (a fresh Claude) shows the PR of its own pr.json", () => {
  const env = { MAITRE_HOME: tmp('maitre-live-prlink-') };
  writeRoomRecord({ ...REC }, env);
  writeRoomRecord({ ...REC, room: 'old' }, env);
  writePr('r1', openPr(), env);
  writePr('old', openPr({ seenAt: 0 }), env);
  writeRoomRecord({ ...REC, room: 'odd' }, env);
  writePr('odd', openPr({ url: 'javascript:alert(1)' }), env);
  const rooms = new LiveRooms(env);
  for (const room of ['r1', 'old', 'odd']) rooms.apply(at(room, 'SessionStart', 10, { session: 's2' }));
  assert.deepEqual(rooms.snapshot().map((r) => [r.room, r.prUrl]), [['odd', undefined], ['old', undefined], ['r1', PR]]);
});

test('LiveRooms: the snapshot carries waitingOn, on one cleaned line, and prUrl', () => {
  const env = { MAITRE_HOME: tmp('maitre-live-waiting-') };
  writeRoomRecord({ ...REC }, env);
  writePr('r1', openPr(), env);
  const rooms = new LiveRooms(env);
  rooms.apply(at('r1', 'SessionStart', 10));
  rooms.apply(at('r1', 'MaitreStatus', 20, { session: '', status: 'waiting', text: 'CI\n\u202eon main' }));
  const shown = JSON.parse(JSON.stringify(rooms.snapshot()[0])) as RoomState;
  assert.deepEqual([shown.waitingOn, shown.prUrl], ['CI ?on main', PR]);
});

test('LiveRooms: the snapshot carries a hold, its reason on one cleaned line', () => {
  const env = { MAITRE_HOME: tmp('maitre-live-hold-') };
  writeRoomRecord({ ...REC }, env);
  const rooms = new LiveRooms(env);
  rooms.apply(at('r1', 'SessionStart', 10));
  rooms.apply(at('r1', 'MaitreStatus', 20, { session: '', status: 'holding', text: 'merge\n\u202eafter 18:00', until: 5_000 }));
  rooms.apply(at('r1', 'Stop', 30));
  const shown = JSON.parse(JSON.stringify(rooms.snapshot()[0])) as RoomState;
  assert.deepEqual(shown.hold, { reason: 'merge ?after 18:00', until: 5_000 });
});

test('LiveRooms: a merged room dances until dance.until, parked or not, then sits where it was; closing walks it out', () => {
  const env = { MAITRE_HOME: tmp('maitre-live-dance-') };
  let now = 500;
  writeRoomRecord({ ...REC }, env);
  writeRoomRecord({ ...REC, room: 'p', seat: { releasedAt: 60, session: 's' } }, env);
  writePr('r1', openPr({ state: 'MERGED', dance: { until: 1000 }, notice: { kind: 'merged', text: 'PR #7 merged', url: PR, since: 400 } }), env);
  writePr('p', openPr({ state: 'MERGED', dance: { until: 1000 } }), env);
  const rooms = new LiveRooms(env, { now: () => now });
  rooms.apply(at('r1', 'SessionStart', 10));
  rooms.apply(at('r1', 'Stop', 50));
  rooms.apply(at('p', 'SessionStart', 10));
  rooms.apply(at('p', 'SessionEnd', 70));
  assert.deepEqual(rooms.snapshot().map((r) => [r.room, r.state]), [['p', 'dance'], ['r1', 'dance']]);
  const seen: string[] = [];
  rooms.on((r) => seen.push(`${r.room}:${r.state}`));
  now = 1000;
  rooms.refresh();
  assert.deepEqual(seen.sort(), ['p:parked', 'r1:ready']);
  writeRoomRecord({ ...REC, closedAt: 1100, closedBy: 'janitor' }, env);
  rooms.refresh();
  assert.equal(seen.at(-1), 'r1:exit');
});

test('LiveRooms: the dance covers only a resting room: a blocked or working one keeps its state, a parked dancer stays parked', () => {
  const env = { MAITRE_HOME: tmp('maitre-live-dance-') };
  const rooms = new LiveRooms(env, { now: () => 500 });
  const lines: Record<string, HookLine[]> = {
    ready: [at('ready', 'Stop', 50)],
    coffee: [],
    whisky: [at('whisky', 'PostToolUse', 40, { tool: 'Bash', tool_use_id: 'u', response: { stdout: PR } }), at('whisky', 'Stop', 50)],
    couch: [at('couch', 'Stop', 50)],
    parked: [at('parked', 'SessionEnd', 70)],
    work: [at('work', 'UserPromptSubmit', 50, { prompt: 'go' })],
    smoke: [at('smoke', 'MaitreStatus', 50, { session: '', status: 'waiting', text: 'CI' })],
    blocked: [at('blocked', 'PreToolUse', 40, { tool: 'Bash', tool_use_id: 'u', input: { command: 'ls' } }), at('blocked', 'PermissionRequest', 50, { tool: 'Bash', input: { command: 'ls' } })],
  };
  for (const [room, extra] of Object.entries(lines)) {
    writeRoomRecord({
      ...REC,
      room,
      ...(room === 'couch' ? { couch: COUCH } : {}),
      ...(room === 'parked' ? { seat: { releasedAt: 60, session: 's' } } : {}),
    }, env);
    writePr(room, openPr({ state: 'MERGED', dance: { until: 1000 } }), env);
    rooms.apply(at(room, 'SessionStart', 10));
    for (const l of extra) rooms.apply(l);
  }
  const by = Object.fromEntries(rooms.snapshot().map((r) => [r.room, r]));
  assert.deepEqual(
    Object.fromEntries(Object.entries(by).map(([k, r]) => [k, r.state])),
    { blocked: 'blocked', couch: 'dance', coffee: 'dance', parked: 'dance', ready: 'dance', smoke: 'smoke', whisky: 'dance', work: 'work' },
  );
  assert.equal(by.blocked?.block?.kind, 'permission', 'its alert stays');
  assert.equal(by.parked?.parked, true, 'a parked dancer is still woken, not opened in a terminal');
  assert.deepEqual(Object.values(by).filter((r) => r.parked !== undefined).map((r) => r.room), ['parked']);
});

test("LiveRooms: a stale pr.json (another branch, or seen before this opening) neither dances nor notices", () => {
  const env = { MAITRE_HOME: tmp('maitre-live-stale-') };
  writeRoomRecord({ ...REC, createdAt: 10 }, env);
  writePr('r1', openPr({ state: 'MERGED', seenAt: 5, dance: { until: 1000 }, notice: { kind: 'merged', text: 'x', url: PR, since: 4 } }), env);
  const rooms = new LiveRooms(env, { now: () => 500 });
  rooms.apply(at('r1', 'SessionStart', 20));
  assert.deepEqual([rooms.snapshot()[0]?.state, 'notice' in rooms.snapshot()[0]!], ['coffee', false]);
});

test('LiveRooms: a PR notice rides on the room, its text filtered and its link only a GitHub PR; a real prompt after it clears it', () => {
  const env = { MAITRE_HOME: tmp('maitre-live-notice-') };
  writeRoomRecord({ ...REC }, env);
  writeRoomRecord({ ...REC, room: 'odd' }, env);
  writePr('r1', openPr({ notice: { kind: 'review', text: 'New comment from ‮rev\u0007', url: PR, since: 100 } }), env);
  writePr('odd', openPr({ notice: { kind: 'ci', text: 'CI failed: x', url: 'javascript:alert(1)', since: 100 } }), env);
  const rooms = new LiveRooms(env);
  rooms.apply(at('r1', 'SessionStart', 10));
  rooms.apply(at('r1', 'UserPromptSubmit', 20, { prompt: 'before the notice' }));
  rooms.apply(at('r1', 'Stop', 50));
  rooms.apply(at('odd', 'SessionStart', 10));
  const by = Object.fromEntries(rooms.snapshot().map((r) => [r.room, r]));
  assert.deepEqual(by.r1?.notice, { kind: 'review', text: 'New comment from ?rev?', url: PR });
  assert.deepEqual(by.odd?.notice, { kind: 'ci', text: 'CI failed: x' });
  rooms.apply(at('r1', 'UserPromptSubmit', 150, { prompt: 'retry', synthetic: true }));
  rooms.apply(at('r1', 'UserPromptSubmit', 151, { prompt: 'sub', agent_id: 'a1' }));
  assert.ok(rooms.snapshot().find((r) => r.room === 'r1')?.notice, 'a synthetic or subagent prompt is not the room being told');
  const seen: RoomState[] = [];
  rooms.on((r) => seen.push(r));
  rooms.apply(at('r1', 'UserPromptSubmit', 160, { prompt: 'look at the review' }));
  assert.equal(seen.at(-1)?.notice, undefined);
  assert.equal(readPr('r1', env)?.notice, undefined, 'cleared in pr.json too');
  assert.equal(readPr('r1', env)?.url, PR);
});

test('LiveRooms: pr.json written after the room appeared shows on the next refresh', () => {
  const env = { MAITRE_HOME: tmp('maitre-live-notice-') };
  writeRoomRecord({ ...REC }, env);
  const rooms = new LiveRooms(env);
  rooms.apply(at('r1', 'SessionStart', 10));
  rooms.apply(at('r1', 'Stop', 50));
  const seen: RoomState[] = [];
  rooms.on((r) => seen.push(r));
  writePr('r1', openPr({ notice: { kind: 'ci', text: 'CI failed: build', url: PR, since: 100 } }), env);
  rooms.refresh();
  rooms.refresh();
  assert.deepEqual(seen.map((r) => r.notice?.text), ['CI failed: build']);
});

test('couchHolds: a couched room delivering a PR (whisky) is on the couch too', () => {
  assert.equal(couchHolds({ since: 100, reasons: ['PR merged'] }, 'whisky', 90), true);
  assert.equal(couchHolds({ since: 100, reasons: ['PR merged'] }, 'work', 90), false);
});

test('LiveRooms: a couched room whose state is whisky shows as couch', () => {
  const env = { MAITRE_HOME: tmp('maitre-live-whisky-') };
  writeRoomRecord({ ...REC, couch: COUCH }, env);
  const rooms = new LiveRooms(env);
  const cmd = { command: 'gh pr create --fill' };
  rooms.apply(at('r1', 'SessionStart', 10));
  rooms.apply(at('r1', 'PreToolUse', 20, { tool: 'Bash', tool_use_id: 'p1', input: cmd }));
  rooms.apply(at('r1', 'PostToolUse', 30, { tool: 'Bash', tool_use_id: 'p1', input: cmd, response: { stdout: `${PR}\n` } }));
  rooms.apply(at('r1', 'Stop', 50));
  assert.deepEqual([rooms.snapshot()[0]?.state, rooms.snapshot()[0]?.couchReasons], ['couch', COUCH.reasons]);
});

test('LiveRooms: a room found not running (closedAt) with no exit line is parked; an event after it brings it back', () => {
  const env = { MAITRE_HOME: tmp('maitre-live-reboot-') };
  writeRoomRecord({ ...REC, closedAt: 60 }, env);
  const rooms = new LiveRooms(env);
  rooms.apply(at('r1', 'SessionStart', 10));
  rooms.apply(at('r1', 'UserPromptSubmit', 20, { prompt: 'go' }));
  assert.equal(rooms.snapshot()[0]?.state, 'parked', 'its Claude died mid-turn (a reboot): no exit line');
  writeRoomRecord({ ...REC }, env);
  writeRoomRecord({ ...REC, closedAt: 5 }, env);
  assert.equal(rooms.snapshot()[0]?.state, 'work', 'events after closedAt: running');
});

test("LiveRooms: autoWake's own notice line, or a fresh Claude's brief built with it, does not clear the notice", () => {
  const env = { MAITRE_HOME: tmp('maitre-live-notice-') };
  writeRoomRecord({ ...REC }, env);
  writePr('r1', openPr({ notice: { kind: 'ci', text: 'CI failed: build', url: PR, since: 100 } }), env);
  const rooms = new LiveRooms(env);
  rooms.apply(at('r1', 'SessionStart', 10));
  rooms.apply(at('r1', 'UserPromptSubmit', 150, { prompt: `maître PR notice (ci): ${PR}` }));
  assert.equal(rooms.snapshot()[0]?.notice?.text, 'CI failed: build');
  // A fresh Claude's brief, as wakeRoom writes it: the header first, then the lines.
  const brief = readFileSync(writeBrief('r1', `maître PR notice (ci): ${PR}\n\n# Earlier in this room (its session could not be resumed: x)\n\nnotes`, env), 'utf8');
  assert.ok(brief.startsWith(BRIEF_HEADER));
  rooms.apply(at('r1', 'SessionStart', 160, { session: 's2' }));
  rooms.apply(at('r1', 'UserPromptSubmit', 161, { session: 's2', prompt: brief }));
  assert.equal(rooms.snapshot()[0]?.notice?.text, 'CI failed: build');
  assert.equal(readPr('r1', env)?.notice?.text, 'CI failed: build');
});

test('LiveRooms: a prompt typed while gh runs does not hide the notice that poll writes', async () => {
  const env: NodeJS.ProcessEnv = { MAITRE_HOME: tmp('maitre-live-race-'), PATH: process.env.PATH };
  const dir = tmp('maitre-live-race-wt-');
  writeRoomRecord({ ...REC, dir, createdAt: 1 }, env);
  writePr('r1', openPr({ seenAt: 2 }), env);
  const rooms = new LiveRooms(env);
  rooms.apply(at('r1', 'SessionStart', 10));
  // The pass starts at 1000; the user prompts at 1500 while gh answers; the notice is written at 2000.
  const clock = [1000];
  const gh = async () => {
    rooms.apply(at('r1', 'UserPromptSubmit', 1500, { prompt: 'unrelated' }));
    clock[0] = 2000;
    return JSON.stringify({ state: 'OPEN', headRefName: REC.branch, author: { login: 'owner' }, statusCheckRollup: [{ name: 'build', conclusion: 'FAILURE' }], latestReviews: [], comments: [] });
  };
  await prTick(env, { gh, now: () => clock[0]! });
  assert.equal(readPr('r1', env)?.notice?.since, 2000);
  assert.equal(rooms.snapshot()[0]?.notice?.text, 'CI failed: build');
});

// --- floors

type FloorRow = { project: string; floor: number; theme: string; locked: boolean };
// Not resumable: a room that ends leaves instead of parking.
const onFloor = (room: string, project: string) => ({ room, project, kind: 'code' as const, dir: '/w', model: 'sonnet', taskType: 'bug', createdAt: 1 });

test('LiveRooms: floors are told when a project opens its first room and closes its last, before an arrival and after a departure', () => {
  const env = { MAITRE_HOME: tmp('maitre-live-floors-') };
  writeRoomRecord(onFloor('w1', 'webshop'), env);
  writeRoomRecord(onFloor('w2', 'webshop'), env);
  const rooms = new LiveRooms(env, { warn: () => {} });
  assert.deepEqual(rooms.floors(), []);
  const seen: string[] = [];
  rooms.on((r) => seen.push(`room ${r.room}:${r.state}`));
  rooms.onFloors((f: FloorRow[]) => seen.push(`floors ${f.map((x) => `${x.project}@${x.floor}/${x.theme}`).join(',')}`));
  rooms.snapshot();
  rooms.apply(at('w1', 'SessionStart', 10));
  rooms.apply(at('w1', 'UserPromptSubmit', 20, { prompt: 'go' }));
  rooms.apply(at('w2', 'SessionStart', 30));
  rooms.apply(at('w1', 'SessionEnd', 40));
  rooms.refresh();
  rooms.apply(at('w2', 'SessionEnd', 50));
  assert.deepEqual(seen, [
    'floors webshop@1/casino',
    'room w1:coffee',
    'room w1:work',
    'room w2:coffee',
    'room w1:exit',
    'room w2:exit',
    'floors ',
  ]);
  assert.deepEqual(rooms.floors(), []);
  rooms.apply(at('w1', 'SessionStart', 60, { session: 's2' }));
  assert.deepEqual(rooms.floors(), [{ project: 'webshop', floor: 1, theme: 'casino', locked: false }], 'reopened: same number and theme');
});

test('LiveRooms: a parked room keeps its floor open; closing it for good empties the floor', () => {
  const env = { MAITRE_HOME: tmp('maitre-live-floors-') };
  writeRoomRecord({ ...REC }, env);
  const rooms = new LiveRooms(env, { warn: () => {} });
  rooms.snapshot();
  rooms.apply(at('r1', 'SessionStart', 10));
  rooms.apply(at('r1', 'SessionEnd', 20));
  assert.deepEqual(rooms.snapshot().map((r) => r.state), ['parked']);
  assert.deepEqual(rooms.floors().map((f) => f.project), ['backend']);
  writeRoomRecord({ ...REC, closedAt: 30, closedBy: 'user' }, env);
  rooms.refresh();
  assert.deepEqual(rooms.floors(), []);
});

test('LiveRooms: rooms without a project are on scratch; queued rooms count under their routed project', () => {
  const env = { MAITRE_HOME: tmp('maitre-live-floors-') };
  writeQueue([queued('q1', 100, 'api')], env);
  writeRoomRecord({ ...REC, room: 'plain', project: undefined, branch: undefined, kind: 'scratch' }, env);
  const rooms = new LiveRooms(env, { warn: () => {} });
  rooms.apply(START('plain'));
  rooms.apply(START('bare'));
  rooms.snapshot();
  assert.deepEqual(
    rooms.floors().map((f) => [f.project, f.theme]).sort(),
    [['api', 'casino'], ['scratch', 'hall']].sort(),
  );
  writeQueue([], env);
  const told: FloorRow[][] = [];
  rooms.onFloors((f: FloorRow[]) => told.push(f));
  rooms.refresh();
  assert.deepEqual(told.map((f) => f.map((x) => x.project)), [['scratch']]);
});

test('LiveRooms: a room whose record is not written yet is on no floor; its record puts it on its project', () => {
  const env = { MAITRE_HOME: tmp('maitre-live-floors-') };
  // Within its start grace: past it, a room with no record counts under scratch.
  const rooms = new LiveRooms(env, { warn: () => {}, now: () => 15 });
  rooms.snapshot();
  const told: FloorRow[][] = [];
  rooms.onFloors((f: FloorRow[]) => told.push(f));
  rooms.apply(at('w1', 'SessionStart', 10));
  assert.deepEqual(rooms.snapshot().map((r) => r.room), ['w1']);
  assert.deepEqual(rooms.floors(), []);
  writeRoomRecord(onFloor('w1', 'webshop'), env);
  rooms.refresh();
  assert.deepEqual(told, [[{ project: 'webshop', floor: 1, theme: 'casino', locked: false }]]);
  assert.deepEqual(JSON.parse(readFileSync(join(env.MAITRE_HOME, 'state', 'floors.json'), 'utf8')), { webshop: { floor: 1, theme: 'casino' } }, 'no scratch number');
});

test('LiveRooms: a room with no record counts under scratch 10 s after its first event, and says so on the wire', () => {
  const env = { MAITRE_HOME: tmp('maitre-live-floors-') };
  const clock = [1_000];
  const rooms = new LiveRooms(env, { warn: () => {}, now: () => clock[0]! });
  rooms.snapshot();
  const seen: string[] = [];
  rooms.on((r) => seen.push(`room ${r.room}:${r.state}:${r.kind ?? '-'}`));
  rooms.onFloors((f: FloorRow[]) => seen.push(`floors ${f.map((x) => x.project).join(',')}`));
  rooms.apply(at('hand', 'SessionStart', 1_000));
  clock[0] = 6_000;
  rooms.apply(at('hand', 'UserPromptSubmit', 6_000, { prompt: 'go' }));
  rooms.refresh();
  assert.deepEqual(rooms.floors(), [], 'still in its start grace');
  assert.equal('kind' in rooms.snapshot()[0]!, false, 'no kind on the wire: the lounge does not guess');
  clock[0] = 11_000;
  rooms.refresh();
  assert.deepEqual(seen, ['room hand:coffee:-', 'room hand:work:-', 'floors scratch', 'room hand:work:scratch']);
  assert.deepEqual(rooms.floors(), [{ project: 'scratch', floor: 1, theme: 'hall', locked: true }]);
  assert.equal(rooms.snapshot()[0]!.kind, 'scratch');
  rooms.apply(at('hand', 'SessionEnd', 12_000));
  assert.deepEqual(rooms.floors(), [], 'its floor closes when it leaves');
  clock[0] = 100_000;
  rooms.apply(at('hand', 'SessionStart', 100_000, { session: 's2' }));
  assert.equal('kind' in rooms.snapshot()[0]!, false, 'a new opening of the same name starts a new grace');
});

test('LiveRooms: a hand-run room replayed at boot is on scratch at once', () => {
  const env = { MAITRE_HOME: tmp('maitre-live-floors-') };
  const rooms = new LiveRooms(env, { warn: () => {}, now: () => 60_000 });
  rooms.apply(at('hand', 'SessionStart', 1_000));
  assert.deepEqual(rooms.snapshot().map((r) => r.kind), ['scratch']);
  assert.deepEqual(rooms.floors().map((f) => f.project), ['scratch']);
});

test('LiveRooms: a record without a valid kind is still placed: by its project, else on scratch', () => {
  const env = { MAITRE_HOME: tmp('maitre-live-floors-') };
  const { kind: _k, ...old } = onFloor('old', 'docs');
  writeRoomRecord(old as never, env);
  writeRoomRecord({ ...onFloor('odd', 'x'), project: undefined, kind: 'weird' } as never, env);
  const rooms = new LiveRooms(env, { warn: () => {}, now: () => 1 });
  rooms.apply(at('old', 'SessionStart', 1));
  rooms.apply(at('odd', 'SessionStart', 1));
  assert.deepEqual(rooms.snapshot().map((r) => [r.room, r.kind]), [['odd', 'scratch'], ['old', 'code']]);
  assert.deepEqual(rooms.floors().map((f) => f.project).sort(), ['docs', 'scratch']);
});

test('LiveRooms: a registered room whose record lands within the grace never passes through scratch', () => {
  const env = { MAITRE_HOME: tmp('maitre-live-floors-') };
  const clock = [1_000];
  const rooms = new LiveRooms(env, { warn: () => {}, now: () => clock[0]! });
  rooms.snapshot();
  const wire: (string | undefined)[] = [];
  const told: string[][] = [];
  rooms.on((r) => wire.push(r.kind));
  rooms.onFloors((f: FloorRow[]) => told.push(f.map((x) => x.project)));
  rooms.apply(at('w1', 'MaitreStatus', 1_000, { status: 'blocked', text: 'starting', options: [], starting: true }));
  clock[0] = 9_000;
  rooms.apply(at('w1', 'SessionStart', 9_000));
  rooms.refresh();
  writeRoomRecord(onFloor('w1', 'webshop'), env);
  rooms.refresh();
  clock[0] = 30_000;
  rooms.refresh();
  assert.deepEqual(told, [['webshop']]);
  assert.ok(wire.every((k) => k === undefined || k === 'code'), `kinds sent: ${wire}`);
  assert.equal(JSON.parse(readFileSync(join(env.MAITRE_HOME, 'state', 'floors.json'), 'utf8')).scratch, undefined, 'no scratch number');
});

test('LiveRooms: a reopened name whose old record is still closed on disk is starting, not hand-run, until its new record lands', () => {
  const env = { MAITRE_HOME: tmp('maitre-live-reopen-') };
  const clock = [1_000];
  const rooms = new LiveRooms(env, { warn: () => {}, now: () => clock[0]! });
  writeRoomRecord({ ...REC, closedAt: 500, closedBy: 'janitor' }, env);
  const wire: RoomState[] = [];
  rooms.on((r) => wire.push(r));
  rooms.apply(at('r1', 'SessionStart', 1_000, { session: 's2' }));
  rooms.refresh();
  clock[0] = 9_000;
  rooms.refresh();
  const starting = rooms.snapshot().find((r) => r.room === 'r1')!;
  assert.equal(starting.kind, undefined, 'still starting: no floor, no hand-run');
  assert.equal(starting.registered, undefined);
  assert.equal(starting.project, undefined, "not the old opening's project");
  assert.ok(wire.every((r) => r.kind === undefined), `kinds sent: ${wire.map((r) => r.kind)}`);
  // The new opening writes its record over the closed one.
  writeRoomRecord({ ...REC }, env);
  rooms.refresh();
  const opened = rooms.snapshot().find((r) => r.room === 'r1')!;
  assert.equal(opened.registered, true);
  assert.equal(opened.kind, 'code');
});

test('LiveRooms: a reopened name keeps the grace of its reopen when the closed record goes away, and gets a fresh one when its new record does', () => {
  const env = { MAITRE_HOME: tmp('maitre-live-reopen-') };
  const clock = [1_000];
  const rooms = new LiveRooms(env, { warn: () => {}, now: () => clock[0]! });
  writeRoomRecord({ ...REC, closedAt: 500, closedBy: 'janitor' }, env);
  rooms.apply(at('r1', 'SessionStart', 1_000, { session: 's2' }));
  clock[0] = 5_000;
  rooms.refresh();
  rmSync(join(roomDir('r1', env), 'room.json'));
  clock[0] = 10_999;
  rooms.refresh();
  assert.equal(rooms.snapshot()[0]?.kind, undefined);
  clock[0] = 11_000;
  rooms.refresh();
  assert.equal(rooms.snapshot()[0]?.kind, 'scratch', 'counted from the reopen, not from when the closed record went away');
  writeRoomRecord({ ...REC }, env);
  clock[0] = 50_000;
  rooms.refresh();
  assert.equal(rooms.snapshot()[0]?.registered, true);
  rmSync(join(roomDir('r1', env), 'room.json'));
  rooms.refresh();
  assert.equal(rooms.snapshot()[0]?.kind, undefined, 'its own record gone: a fresh grace');
  clock[0] = 60_000;
  rooms.refresh();
  assert.equal(rooms.snapshot()[0]?.kind, 'scratch');
});

test('LiveRooms: a name reopened after a close this lounge saw, with no exit line, is starting again', () => {
  const env = { MAITRE_HOME: tmp('maitre-live-reopen-') };
  const clock = [1_000];
  const rooms = new LiveRooms(env, { warn: () => {}, now: () => clock[0]! });
  writeRoomRecord({ ...REC }, env);
  rooms.apply(at('r1', 'SessionStart', 1_000));
  rooms.apply(at('r1', 'Stop', 5_000));
  // Closed with its Claude killed hard, or across a reboot: no exit line.
  writeRoomRecord({ ...REC, closedAt: 60_000, closedBy: 'janitor' }, env);
  clock[0] = 60_000;
  rooms.refresh();
  assert.deepEqual(rooms.snapshot(), []);
  clock[0] = 100_000;
  rooms.apply(at('r1', 'MaitreStatus', 100_000, { status: 'blocked', text: 'starting', options: [], starting: true }));
  clock[0] = 102_000;
  rooms.apply(at('r1', 'SessionStart', 102_000, { session: 's2' }));
  clock[0] = 105_000;
  const starting = rooms.snapshot().find((r) => r.room === 'r1')!;
  assert.equal(starting.kind, undefined, 'its grace counts from the new opening');
  assert.equal(starting.registered, undefined);
  writeRoomRecord({ ...REC }, env);
  const opened = rooms.snapshot().find((r) => r.room === 'r1')!;
  assert.equal(opened.registered, true);
  assert.equal(opened.kind, 'code');
});

test('LiveRooms: a name run by hand over a closed record is placed once the grace ends, still unregistered', () => {
  const env = { MAITRE_HOME: tmp('maitre-live-reopen-') };
  const clock = [1_000];
  const rooms = new LiveRooms(env, { warn: () => {}, now: () => clock[0]! });
  writeRoomRecord({ ...REC, closedAt: 500, closedBy: 'user' }, env);
  rooms.apply(at('r1', 'SessionStart', 1_000, { session: 's2' }));
  assert.equal(rooms.snapshot()[0]!.kind, undefined);
  clock[0] = 11_000;
  const placed = rooms.snapshot()[0]!;
  assert.notEqual(placed.kind, undefined);
  assert.equal(placed.registered, undefined);
});

test('LiveRooms: replaying rooms that already ended mints no floor for them', () => {
  const env = { MAITRE_HOME: tmp('maitre-live-floors-') };
  writeRoomRecord(onFloor('old', 'docs'), env);
  writeRoomRecord(onFloor('now', 'api'), env);
  const rooms = new LiveRooms(env, { warn: () => {} });
  rooms.apply(at('old', 'SessionStart', 1));
  rooms.apply(at('old', 'SessionEnd', 2));
  rooms.apply(at('now', 'SessionStart', 3));
  rooms.snapshot();
  assert.deepEqual(rooms.floors(), [{ project: 'api', floor: 1, theme: 'casino', locked: false }]);
  assert.deepEqual(JSON.parse(readFileSync(join(env.MAITRE_HOME, 'state', 'floors.json'), 'utf8')), { api: { floor: 1, theme: 'casino' } });
});

test('LiveRooms: a theme changed on disk or by config is told on the next refresh, once', () => {
  const env = { MAITRE_HOME: tmp('maitre-live-floors-') };
  writeRoomRecord({ ...REC }, env);
  const rooms = new LiveRooms(env, { warn: () => {} });
  rooms.apply(START('r1'));
  rooms.snapshot();
  const told: FloorRow[][] = [];
  rooms.onFloors((f: FloorRow[]) => told.push(f));
  writeFileSync(join(env.MAITRE_HOME, 'config.json'), JSON.stringify({ projects: { backend: { theme: 'tiki' } } }));
  rooms.refresh();
  rooms.refresh();
  rooms.refreshFloors();
  assert.deepEqual(told, [[{ project: 'backend', floor: 1, theme: 'tiki', locked: true }]]);
});

test('LiveRooms: a corrupt floors.json never breaks the snapshot; it warns once and is rebuilt', () => {
  const env = { MAITRE_HOME: tmp('maitre-live-floors-') };
  writeRoomRecord({ ...REC }, env);
  mkdirSync(join(env.MAITRE_HOME, 'state'), { recursive: true });
  writeFileSync(join(env.MAITRE_HOME, 'state', 'floors.json'), '{oops');
  const warnings: string[] = [];
  const rooms = new LiveRooms(env, { warn: (w) => void warnings.push(w) });
  rooms.apply(START('r1'));
  assert.deepEqual(rooms.snapshot().map((r) => r.room), ['r1']);
  rooms.refresh();
  assert.deepEqual(rooms.floors(), [{ project: 'backend', floor: 1, theme: 'casino', locked: false }]);
  assert.equal(warnings.filter((w) => w.includes('floors.json')).length, 1, warnings.join('\n'));
  assert.deepEqual(JSON.parse(readFileSync(join(env.MAITRE_HOME, 'state', 'floors.json'), 'utf8')), { backend: { floor: 1, theme: 'casino' } });
  const kept = readdirSync(join(env.MAITRE_HOME, 'state')).filter((n) => n.startsWith('floors.json.bad-'));
  assert.equal(kept.length, 1);
  assert.equal(readFileSync(join(env.MAITRE_HOME, 'state', kept[0]!), 'utf8'), '{oops');
});

test('LiveRooms: the scratch floor is sent locked', () => {
  const env = { MAITRE_HOME: tmp('maitre-live-floors-') };
  writeRoomRecord({ ...REC, room: 'plain', project: undefined, branch: undefined, kind: 'scratch' }, env);
  const rooms = new LiveRooms(env, { warn: () => {} });
  rooms.apply(START('plain'));
  rooms.snapshot();
  assert.deepEqual(rooms.floors(), [{ project: 'scratch', floor: 1, theme: 'hall', locked: true }]);
});

test('/api/events: the snapshot carries floors, and a floors event follows when they change', async () => {
  const home = tmp('maitre-live-');
  writeRoomRecord(onFloor('w1', 'webshop'), { MAITRE_HOME: home });
  const d = await startDaemon(home);
  const clients: SseClient[] = [];
  try {
    const a = await sse(d.server.port);
    clients.push(a);
    await waitFor(() => a.events.length === 1);
    assert.equal(a.events[0]?.event, 'snapshot');
    assert.deepEqual(JSON.parse(a.events[0]!.data), { rooms: [], floors: [] });
    const file = writeRoom(home, 'w1', [JSON.stringify(at('w1', 'SessionStart', 10))]);
    await waitFor(() => a.events.length === 3);
    assert.deepEqual(a.events.map((e) => e.event), ['snapshot', 'floors', 'room']);
    assert.deepEqual(JSON.parse(a.events[1]!.data), [{ project: 'webshop', floor: 1, theme: 'casino', locked: false }]);
    const b = await sse(d.server.port);
    clients.push(b);
    await waitFor(() => b.events.length === 1);
    assert.deepEqual(JSON.parse(b.events[0]!.data).floors, [{ project: 'webshop', floor: 1, theme: 'casino', locked: false }]);
    appendFileSync(file, JSON.stringify(at('w1', 'SessionEnd', 20)) + '\n');
    await waitFor(() => a.events.length === 5);
    assert.deepEqual(a.events.slice(3).map((e) => [e.event, e.data]), [
      ['room', a.events[3]!.data],
      ['floors', '[]'],
    ]);
    assert.equal(JSON.parse(a.events[3]!.data).state, 'exit');
    b.close();
    a.close();
    await waitFor(() => d.rooms.listenerCount() === 0);
  } finally {
    for (const c of clients) c.close();
    await d.stop();
  }
});

test('LiveRooms: a permission block goes on the wire with its input and truncated flag; MaitreAnswered clears it and is no activity', () => {
  const rooms = new LiveRooms({ MAITRE_HOME: tmp('maitre-live-') });
  const sent: RoomState[] = [];
  rooms.on((r) => sent.push(JSON.parse(JSON.stringify(r)) as RoomState));
  const command = `rm -rf build\n${'x'.repeat(5000)}`;
  rooms.apply({ v: 1, ts: 1, room: 'a', session: 's', event: 'SessionStart' });
  rooms.apply({ v: 1, ts: 2, room: 'a', session: 's', event: 'PreToolUse', tool: 'Bash', tool_use_id: 'u1', input: { command } });
  rooms.apply({ v: 1, ts: 3, room: 'a', session: 's', event: 'PermissionRequest', tool: 'Bash', input: { command } });
  const block = sent.at(-1)!.block!;
  assert.equal(block.input, command.slice(0, 4096));
  assert.equal(block.truncated, true);
  assert.equal(block.toolUseId, 'u1');
  const before = sent.length;
  rooms.apply({ v: 1, ts: 4, room: 'a', session: '', event: 'MaitreAnswered', tool_use_id: 'u2' });
  assert.equal(sent.length, before, 'another id sends nothing');
  rooms.apply({ v: 1, ts: 5, room: 'a', session: '', event: 'MaitreAnswered', tool_use_id: 'u1' });
  assert.equal(sent.at(-1)!.block, undefined);
  assert.equal(sent.at(-1)!.state, 'work');

  const home = tmp('maitre-live-');
  writeRoom(home, 'b', [
    JSON.stringify({ v: 1, ts: 10, room: 'b', session: 's', event: 'Stop' }),
    JSON.stringify({ v: 1, ts: 20, room: 'b', session: '', event: 'MaitreAnswered', tool_use_id: 'u1' }),
  ]);
  assert.equal(roomActivity('b', { MAITRE_HOME: home }).lastEventAt, 10);
});

test('LiveRooms: a MaitreAnswered line for a room it has never seen sends nothing and adds no room', () => {
  const rooms = new LiveRooms({ MAITRE_HOME: tmp('maitre-live-') });
  const sent: RoomState[] = [];
  rooms.on((r) => sent.push(r));
  rooms.apply({ v: 1, ts: 1, room: 'ghost', session: '', event: 'MaitreAnswered', tool_use_id: 'x1', choice: 'no' });
  assert.deepEqual(sent, []);
  assert.deepEqual(rooms.snapshot(), []);
});

test("LiveRooms: maître's own starting note is marked on the wire, a room's own declared block is not", () => {
  const env = { MAITRE_HOME: tmp('maitre-live-own-note-') };
  writeRoomRecord({ ...REC }, env);
  writeRoomRecord({ ...REC, room: 'r2' }, env);
  const rooms = new LiveRooms(env);
  const told: RoomState[] = [];
  rooms.on((r) => told.push(JSON.parse(JSON.stringify(r)) as RoomState));
  rooms.apply(at('r1', 'SessionStart', 10));
  rooms.apply(at('r1', 'MaitreStatus', 20, { session: '', status: 'blocked', text: 'Room is still starting — check its tab', options: [], starting: true }));
  assert.equal(told.filter((r) => r.room === 'r1').at(-1)?.block?.starting, true, 'the live event carries it too');
  rooms.apply(at('r2', 'SessionStart', 10));
  rooms.apply(at('r2', 'MaitreStatus', 20, { session: '', status: 'blocked', text: 'Which env?', options: [] }));
  const wire = JSON.parse(JSON.stringify(rooms.snapshot())) as RoomState[];
  assert.equal(wire.find((r) => r.room === 'r1')?.block?.starting, true);
  assert.equal(wire.find((r) => r.room === 'r2')?.block?.starting, undefined);
  rooms.apply(at('r1', 'MaitreStatus', 30, { session: '', status: 'blocked', text: 'Ship?', options: ['Yes'] }));
  assert.equal(rooms.snapshot().find((r) => r.room === 'r1')?.block?.starting, undefined, 'the room took over');
});

// Claude Code's background sessions inherit the room's MAITRE_ROOM and --settings, so their lines land in the
// room's events, marked `outside` by the hook: each is its own figure, on the room's floor, read-only.
test("LiveRooms: another session under a room's marker is its own figure, and never moves or blocks the room", () => {
  const home = tmp('maitre-live-guest-');
  const env = { MAITRE_HOME: home };
  writeRoomRecord({ ...REC }, env);
  const rooms = new LiveRooms(env, { now: () => 1 });
  const seen: RoomState[] = [];
  rooms.on((r) => seen.push(r));
  let ts = 10;
  const line = (session: string, event: string, extra: Partial<HookLine> = {}): HookLine => ({ v: 1, ts: ts++, room: 'r1', session, event, ...extra });
  const out = (session: string, event: string, extra: Partial<HookLine> = {}): HookLine => line(session, event, { ...extra, outside: true });
  const input = { questions: [{ question: 'Clean up?', options: [{ label: 'A' }, { label: 'B' }, { label: 'C' }] }] };
  for (const l of [
    line('own-1', 'SessionStart'),
    line('own-1', 'UserPromptSubmit', { prompt: 'next task' }),
    out('spare-9', 'SessionStart'),
    out('doctor-2', 'SessionStart'),
    out('doctor-2', 'UserPromptSubmit', { prompt: 'claude doctor' }),
    out('doctor-2', 'SubagentStart', { agent_id: 'sub-d', agent_type: 'reader' }),
    out('doctor-2', 'PreToolUse', { tool: 'AskUserQuestion', tool_use_id: 'q1', input }),
    out('doctor-2', 'PermissionRequest', { tool: 'AskUserQuestion', input }),
    line('own-1', 'PreToolUse', { tool: 'Bash', tool_use_id: 'b1', input: { command: 'npm test' } }),
  ]) rooms.apply(l);
  const snap = rooms.snapshot();
  const own = snap.find((r) => r.room === 'r1');
  const guest = snap.find((r) => r.room !== 'r1');
  assert.equal(snap.length, 2, 'one figure per session at work; the spare that only started has none');
  assert.equal(own?.session, 'own-1');
  assert.equal(own?.state, 'work');
  assert.equal(own?.block, undefined);
  assert.equal(own?.registered, true);
  assert.ok(guest !== undefined);
  assert.equal(guest.guestOf, 'r1');
  assert.equal(guest.session, 'doctor-2');
  assert.equal(guest.state, 'blocked');
  assert.equal(guest.block?.toolUseId, 'q1');
  assert.deepEqual(guest.subagents.map((a) => a.id), ['sub-d']);
  assert.equal(guest.project, 'backend', "on the room's floor");
  assert.equal(guest.registered, undefined, 'never answered or written to from the lounge');
  assert.ok(!/^[a-z0-9-]+$/.test(guest.room), 'its key can never be a room name');
  assert.ok(seen.some((r) => r.room === guest.room && r.state === 'blocked'), 'sent over SSE too');
  assert.ok(!seen.some((r) => r.room === 'r1' && r.state === 'blocked'), 'the room itself never showed blocked');

  rooms.apply(out('doctor-2', 'SessionEnd'));
  assert.equal(seen.at(-1)?.room, guest.room);
  assert.equal(seen.at(-1)?.state, 'exit');
  assert.deepEqual(rooms.snapshot().map((r) => r.room), ['r1']);
});

test("LiveRooms: guests walk out when the room's Claude exits or the room is closed, and come back only by working", () => {
  const home = tmp('maitre-live-guest-close-');
  const env = { MAITRE_HOME: home };
  writeRoomRecord({ ...REC }, env);
  const rooms = new LiveRooms(env, { now: () => 1 });
  const seen: string[] = [];
  rooms.on((r) => seen.push(`${r.room}:${r.state}`));
  const line = (session: string, event: string, ts: number, outside = false): HookLine => ({ v: 1, ts, room: 'r1', session, event, ...(outside ? { outside: true as const } : {}) });
  for (const l of [line('own', 'SessionStart', 10), line('bg', 'SessionStart', 11, true), line('bg', 'UserPromptSubmit', 12, true)]) rooms.apply(l);
  assert.deepEqual(rooms.snapshot().map((r) => r.room), ['r1', 'r1~bg']);
  rooms.apply(line('', 'MaitreExit', 20));
  assert.ok(seen.includes('r1~bg:exit'), "the room's exit walks its guests out");
  assert.deepEqual(rooms.snapshot().filter((r) => r.guestOf !== undefined), []);
  rooms.apply(line('bg', 'PreToolUse', 30, true));
  assert.deepEqual(rooms.snapshot().filter((r) => r.guestOf !== undefined).map((r) => r.room), ['r1~bg'], 'back once it works');
  writeRoomRecord({ ...REC, closedAt: 40, closedBy: 'janitor' }, env);
  rooms.refresh();
  assert.equal(seen.at(-1), 'r1~bg:exit', 'a closed room shows no guest that has not worked since');
  rooms.apply(line('bg', 'PreToolUse', 50, true));
  assert.deepEqual(rooms.snapshot().map((r) => r.room), ['r1~bg'], 'a guest working after the close shows; the closed room does not reopen');
});

test('LiveRooms: a guest that died with no SessionEnd is gone once its room is found not running, and never shows in a later opening', () => {
  const home = tmp('maitre-live-guest-ghost-');
  const env = { MAITRE_HOME: home };
  writeRoomRecord({ ...REC, createdAt: 5 }, env);
  const input = { questions: [{ question: 'Clean up?', options: [{ label: 'A' }, { label: 'B' }] }] };
  const line = (session: string, event: string, ts: number, extra: Partial<HookLine> = {}): HookLine => ({ v: 1, ts, room: 'r1', session, event, ...extra });
  const lines = [
    line('own', 'SessionStart', 10),
    line('bg', 'PreToolUse', 11, { tool: 'AskUserQuestion', tool_use_id: 'q', input, outside: true }),
    line('bg', 'PermissionRequest', 12, { tool: 'AskUserQuestion', input, outside: true }),
  ];
  const rooms = new LiveRooms(env, { now: () => 1 });
  for (const l of lines) rooms.apply(l);
  assert.deepEqual(rooms.snapshot().map((r) => `${r.room}:${r.state}`), ['r1:coffee', 'r1~bg:blocked']);
  // A reboot: no exit line, and the janitor finds the room not running.
  writeRoomRecord({ ...REC, createdAt: 5, closedAt: 20 }, env);
  rooms.refresh();
  assert.deepEqual(rooms.snapshot().filter((r) => r.guestOf !== undefined), [], 'found not running');
  // The same name closed, then opened again: a lounge replaying the file never shows the old guest.
  writeRoomRecord({ ...REC, createdAt: 100 }, env);
  const replay = new LiveRooms(env, { now: () => 1 });
  for (const l of [...lines, line('new', 'SessionStart', 110)]) replay.apply(l);
  assert.deepEqual(replay.snapshot().map((r) => r.room), ['r1'], 'a guest from before this opening');
});

test("LiveRooms: a guest walks out at once when the room's Claude ends with SessionEnd then its exit line", () => {
  const env = { MAITRE_HOME: tmp('maitre-live-guest-exit-') };
  writeRoomRecord({ ...REC }, env);
  const rooms = new LiveRooms(env, { now: () => 1 });
  const seen: string[] = [];
  rooms.on((r) => seen.push(`${r.room}:${r.state}`));
  const line = (session: string, event: string, ts: number, outside = false): HookLine => ({ v: 1, ts, room: 'r1', session, event, ...(outside ? { outside: true as const } : {}) });
  for (const l of [line('own', 'SessionStart', 10), line('bg', 'UserPromptSubmit', 11, true), line('own', 'SessionEnd', 12), line('', 'MaitreExit', 13)]) rooms.apply(l);
  assert.ok(seen.includes('r1~bg:exit'), 'no refresh needed');
});

// A stand-in for LiveSessions: what LiveRooms.attach reads and subscribes to.
function fakeSource(initial: RoomState[] = []) {
  const fns = new Set<(s: RoomState) => void>();
  const held = new Map(initial.map((s) => [s.room, s]));
  return {
    states: (): RoomState[] => [...held.values()],
    on(fn: (s: RoomState) => void) {
      fns.add(fn);
      return () => {
        fns.delete(fn);
      };
    },
    send(s: RoomState) {
      if (s.state === 'exit') held.delete(s.room);
      else held.set(s.room, s);
      for (const fn of [...fns]) fn(s);
    },
    listeners: () => fns.size,
  };
}

const sessionView = (id: string, extra: Partial<RoomState> = {}): RoomState => ({
  room: `@${id}`,
  session: id,
  model: 'unknown',
  state: 'work',
  since: 1,
  updatedAt: 1,
  task: '',
  steps: [],
  subagents: [],
  kind: 'code',
  project: 'api',
  outside: { host: 'terminal', plugin: true, label: id, folder: '' },
  ...extra,
});

test('LiveRooms: attached sessions are in the snapshot, the SSE stream and the floors', async () => {
  const home = tmp('maitre-live-attach-');
  const root = tmp('maitre-live-root-');
  writeFileSync(join(root, 'index.html'), '<!doctype html><title>x</title>');
  const rooms = new LiveRooms({ MAITRE_HOME: home }, { warn: () => {} });
  const src = fakeSource();
  rooms.attach(src);
  const server = await startLoungeServer({ root, port: 0, token: TOKEN, routes: liveRoutes(rooms) });
  let client: SseClient | undefined;
  try {
    client = await sse(server.port);
    await waitFor(() => client!.events.length === 1);
    assert.deepEqual((JSON.parse(client.events[0]!.data) as { floors: unknown[] }).floors, []);
    src.send(sessionView('s1'));
    await waitFor(() => client!.events.some((e) => e.event === 'room'));
    const sent = client.events.find((e) => e.event === 'room');
    assert.equal((JSON.parse(sent!.data) as RoomState).room, '@s1');
    assert.deepEqual(rooms.floors().map((f) => f.project), ['api']);
    assert.deepEqual(rooms.snapshot().map((r) => r.room), ['@s1']);
    assert.deepEqual((JSON.parse((await call(server.port, '/api/state')).body) as { rooms: RoomState[] }).rooms.map((r) => r.room), ['@s1']);
  } finally {
    client?.close();
    await server.close();
  }
});

test('LiveRooms: a session already in the source when it is attached is shown, and its floor is told', () => {
  const rooms = new LiveRooms({ MAITRE_HOME: tmp('maitre-live-attach-pre-') }, { warn: () => {} });
  rooms.floors();
  const told: string[][] = [];
  rooms.onFloors((f: FloorRow[]) => told.push(f.map((x) => x.project)));
  const src = fakeSource([sessionView('s1')]);
  rooms.attach(src);
  assert.deepEqual(told, [['api']]);
  assert.deepEqual(rooms.snapshot().map((r) => r.room), ['@s1']);
});

test('LiveRooms: detaching a source stops its views', () => {
  const rooms = new LiveRooms({ MAITRE_HOME: tmp('maitre-live-detach-') }, { warn: () => {} });
  const src = fakeSource();
  const detach = rooms.attach(src);
  assert.equal(src.listeners(), 1);
  detach();
  assert.equal(src.listeners(), 0);
  src.send(sessionView('s1'));
  assert.deepEqual(rooms.snapshot(), []);
});

test('LiveRooms: detaching a source that holds figures walks each out once and closes their floor', () => {
  const rooms = new LiveRooms({ MAITRE_HOME: tmp('maitre-live-detach-held-') }, { warn: () => {} });
  const src = fakeSource([sessionView('s1'), sessionView('s2', { project: 'web' })]);
  const detach = rooms.attach(src);
  src.send(sessionView('s3'));
  src.send({ ...sessionView('s3'), state: 'exit' });
  rooms.floors();
  assert.deepEqual(rooms.floors().map((f) => f.project).sort(), ['api', 'web']);
  const seen: string[] = [];
  rooms.on((r) => seen.push(`${r.room}:${r.state}`));
  detach();
  assert.deepEqual(seen.sort(), ['@s1:exit', '@s2:exit']);
  assert.deepEqual(rooms.snapshot(), []);
  assert.deepEqual(rooms.floors(), []);
  detach();
  assert.equal(seen.length, 2, 'a second detach says nothing');
});

test('LiveRooms: refresh never sweeps a session as a vanished guest', () => {
  const rooms = new LiveRooms({ MAITRE_HOME: tmp('maitre-live-attach-sweep-') }, { warn: () => {} });
  const src = fakeSource();
  rooms.attach(src);
  const seen: string[] = [];
  rooms.on((r) => seen.push(`${r.room}:${r.state}`));
  src.send(sessionView('s1'));
  src.send(sessionView('a~b'));
  rooms.refresh();
  rooms.refresh();
  assert.deepEqual(seen, ['@s1:work', '@a~b:work'], 'a key with a tilde is still no guest');
  assert.deepEqual(rooms.snapshot().map((r) => r.room).sort(), ['@a~b', '@s1']);
});

test('LiveRooms: a session leaving closes its floor when it was the last, and keeps it while another stays', () => {
  const rooms = new LiveRooms({ MAITRE_HOME: tmp('maitre-live-attach-floor-') }, { warn: () => {} });
  const src = fakeSource();
  rooms.attach(src);
  rooms.floors();
  const seen: string[] = [];
  rooms.on((r) => seen.push(`room ${r.room}:${r.state}`));
  rooms.onFloors((f: FloorRow[]) => seen.push(`floors ${f.map((x) => x.project).join(',')}`));
  src.send(sessionView('s1'));
  src.send(sessionView('s2'));
  src.send({ ...sessionView('s1'), state: 'exit' });
  assert.deepEqual(rooms.floors().map((f) => f.project), ['api'], 'still s2 on it');
  src.send({ ...sessionView('s2'), state: 'exit' });
  assert.deepEqual(rooms.floors(), []);
  assert.deepEqual(seen, ['floors api', 'room @s1:work', 'room @s2:work', 'room @s1:exit', 'room @s2:exit', 'floors ']);
});

test('LiveRooms: knowsSession is true for a room\'s own session and for a guest under its marker, and false for any other', () => {
  const env = { MAITRE_HOME: tmp('maitre-live-knows-') };
  const rooms = new LiveRooms(env, { warn: () => {}, now: () => 1 });
  const line = (session: string, event: string, ts: number, outside = false): HookLine => ({ v: 1, ts, room: 'r1', session, event, ...(outside ? { outside: true as const } : {}) });
  assert.equal(rooms.knowsSession('own-1'), false);
  rooms.apply(line('own-1', 'SessionStart', 10));
  rooms.apply(line('guest-1', 'UserPromptSubmit', 11, true));
  assert.equal(rooms.knowsSession('own-1'), true);
  assert.equal(rooms.knowsSession('guest-1'), true);
  assert.equal(rooms.knowsSession('other-1'), false);
});

test('forTicks: a session never reaches the doorman, a room always does', () => {
  assert.equal(forTicks(sessionView('s1')), false);
  assert.equal(forTicks({ ...sessionView('s1'), outside: undefined }), true);
  const { outside: _o, ...room } = sessionView('r1');
  assert.equal(forTicks(room), true);
});

const passJob = (extra: Partial<Job> = {}): Job => ({
  url: PR, project: 'shop', repo: 'example/repo', number: 7, room: 'r1', headSha: 'abcdef0123456789', state: 'verifying',
  round: 0, onHold: false, verdicts: [], updatedAt: 1, ...extra,
});

test("LiveRooms: a room carries the pass job of its own PR, and never another room's", () => {
  const env = { MAITRE_HOME: tmp('maitre-live-pass-') };
  for (const room of ['r1', 'other-pr', 'other-project', 'no-pr']) {
    writeRoomRecord({ ...REC, room, project: room === 'other-project' ? 'api' : 'shop' }, env);
  }
  writePr('r1', openPr(), env);
  writePr('other-pr', openPr({ number: 8 }), env);
  writePr('other-project', openPr(), env);
  writeJob(passJob(), env);
  const rooms = new LiveRooms(env);
  for (const room of ['r1', 'other-pr', 'other-project', 'no-pr']) rooms.apply(at(room, 'SessionStart', 10));
  assert.deepEqual(rooms.snapshot().map((r) => [r.room, r.pass]), [
    ['no-pr', undefined], ['other-pr', undefined], ['other-project', undefined],
    ['r1', { state: 'verifying', round: 0, sha: 'abcdef0' }],
  ]);
});

test('LiveRooms: a rewritten pass job is sent on the next refresh: max rounds on issues, a cleaned reason on a hold, nothing once closed', () => {
  const env = { MAITRE_HOME: tmp('maitre-live-passmove-') };
  writeFileSync(join(env.MAITRE_HOME, 'config.json'), JSON.stringify({ projects: { shop: { pass: { maxRounds: 4 } } } }));
  writeRoomRecord({ ...REC, project: 'shop' }, env);
  writePr('r1', openPr(), env);
  const rooms = new LiveRooms(env);
  rooms.apply(at('r1', 'SessionStart', 10));
  const sent: RoomState['pass'][] = [];
  rooms.snapshot();
  rooms.on((r) => sent.push(r.pass));
  // A reason left over from an earlier state is sent only while the job is held.
  writeJob(passJob({ state: 'issues', round: 1, holdReason: 'old' }), env);
  rooms.refresh();
  writeJob(passJob({ state: 'held', round: 1, holdReason: 'the gate‮ said no\u0007' }), env);
  rooms.refresh();
  writeJob(passJob({ state: 'closed', round: 1 }), env);
  rooms.refresh();
  assert.deepEqual(sent[0], { state: 'issues', round: 1, sha: 'abcdef0', maxRounds: 4 });
  assert.equal(sent[1]?.state, 'held');
  assert.doesNotMatch(sent[1]!.reason!, /[‮\u0007]/);
  assert.match(sent[1]!.reason!, /^the gate.* said no/);
  assert.equal(sent[2], undefined);
});

test('/api/events destroys a client that stops reading, not one still receiving a large snapshot', async () => {
  const d = await startDaemon(tmp('maitre-live-home-'));
  const big = (n: number): RoomState => ({ ...fold(FIXTURE_LINES.slice(0, -2)), room: '@big', task: 'x'.repeat(n) });
  let held = [big(8 * 1024 * 1024)];
  let push!: (s: RoomState) => void;
  d.rooms.attach({
    states: () => held,
    on: (fn) => {
      push = fn;
      return () => {};
    },
  });
  // A raw socket with no 'data' listener never reads.
  const socket = connect(d.server.port, '127.0.0.1');
  socket.on('error', () => {});
  try {
    socket.write(`GET /api/events HTTP/1.1\r\nhost: 127.0.0.1:${d.server.port}\r\ncookie: maitre_key_${d.server.port}=${TOKEN}\r\n\r\n`);
    await waitFor(() => d.rooms.listenerCount() === 1);
    held = [];
    push(big(1));
    push(big(2));
    // 'close' of a destroyed response arrives a few turns later.
    await new Promise((r) => setTimeout(r, 50));
    assert.equal(d.rooms.listenerCount(), 1, 'the snapshot itself does not count against the cap');
    // The kernel buffers soak up some megabytes first, so push until the server gives up.
    for (let i = 0; i < 1000 && d.rooms.listenerCount() > 0; i++) {
      push(big(64 * 1024 + (i % 2)));
      await new Promise((r) => setImmediate(r));
    }
    await waitFor(() => d.rooms.listenerCount() === 0);
  } finally {
    socket.destroy();
    await d.stop();
  }
});

// A room blocked on a permission, started by a `room run` with this pid and boot id.
function blockedRun(room: string, start: Partial<HookLine>): HookLine[] {
  const ev = (event: string, extra: Partial<HookLine> = {}): HookLine => ({ v: 1, ts: Date.now(), room, session: 's-1', event, ...extra });
  return [
    ev('MaitreStart', { session: '', run: 'r1', ...start }),
    ev('SessionStart'),
    ev('PermissionRequest', { tool: 'Bash', input: { command: 'ls' } }),
  ];
}

const fakeLiveness = (home: string) => new LiveRooms({ MAITRE_HOME: home }, { alive: (pid) => pid === 100, bootId: 'boot-now' });

test('LiveRooms: a room whose run is dead or from another boot, with no exit line, is exited and never shown blocked', () => {
  const rooms = fakeLiveness(tmp('maitre-live-'));
  const lines = [
    ...blockedRun('killed', { pid: 999, boot_id: 'boot-now' }),
    ...blockedRun('rebooted', { pid: 100, boot_id: 'boot-before' }),
    ...blockedRun('alive', { pid: 100, boot_id: 'boot-now' }),
    ...blockedRun('no-boot-id', { pid: 100, boot_id: '' }),
    ...blockedRun('old-line', {}),
    ...blockedRun('bad-pid', { pid: -1, boot_id: 'boot-now' }),
  ];
  for (const l of lines) rooms.apply(l);
  assert.deepEqual(
    rooms.snapshot().map((r) => [r.room, r.state]),
    [['alive', 'blocked'], ['bad-pid', 'blocked'], ['no-boot-id', 'blocked'], ['old-line', 'blocked']],
  );
});

test('LiveRooms: a run killed while the lounge runs leaves on the next refresh', () => {
  let alive = true;
  const rooms = new LiveRooms({ MAITRE_HOME: tmp('maitre-live-') }, { alive: () => alive, bootId: 'b' });
  for (const l of blockedRun('a', { pid: 100, boot_id: 'b' })) rooms.apply(l);
  const seen: string[] = [];
  rooms.on((r) => seen.push(r.state));
  rooms.refresh();
  assert.deepEqual(seen, []);
  alive = false;
  rooms.refresh();
  rooms.refresh();
  assert.deepEqual(seen, ['exit']);
  assert.deepEqual(rooms.snapshot(), []);
});

test('LiveRooms: a room whose directory is removed leaves without a restart', () => {
  const home = tmp('maitre-live-');
  const rooms = new LiveRooms({ MAITRE_HOME: home });
  const dir = roomDir('a', { MAITRE_HOME: home });
  mkdirSync(dir, { recursive: true });
  for (const l of blockedRun('a', {})) rooms.apply(l);
  const seen: string[] = [];
  rooms.on((r) => seen.push(r.state));
  assert.equal(rooms.snapshot().length, 1);
  rmSync(dir, { recursive: true });
  assert.deepEqual(rooms.snapshot(), []);
  assert.deepEqual(seen.slice(-1), ['exit']);
  assert.equal(rooms.knowsSession('s-1'), false);
});

test("LiveRooms: a wake's starting note that lands before its run's start line is not closed with the dead run", () => {
  const rooms = fakeLiveness(tmp('maitre-live-'));
  // No refresh in between, as in the boot replay: the dead run is still the latest start.
  for (const l of blockedRun('a', { pid: 999, boot_id: 'boot-now' })) rooms.apply(l);
  const note: HookLine = { v: 1, ts: Date.now(), room: 'a', session: '', event: 'MaitreStatus', status: 'blocked', starting: true, text: 'resuming', resumes: 's-1', run: 'r2' };
  rooms.apply(note);
  assert.deepEqual(rooms.snapshot().map((r) => r.state), ['blocked']);
});

test('LiveRooms: an earlier run of a shared room name exiting leaves the room in place', () => {
  const rooms = fakeLiveness(tmp('maitre-live-'));
  const start = { pid: 100, boot_id: 'boot-now' };
  for (const l of blockedRun('a', start)) rooms.apply(l);
  rooms.apply({ v: 1, ts: Date.now(), room: 'a', session: '', event: 'MaitreStart', run: 'r2', ...start });
  const seen: string[] = [];
  rooms.on((r) => seen.push(r.state));
  rooms.apply({ v: 1, ts: Date.now(), room: 'a', session: '', event: 'MaitreExit', run: 'r1' });
  assert.equal(rooms.snapshot().length, 1);
  assert.ok(!seen.includes('exit'));
});

test('LiveRooms: each floor lists the sessions that opened its rooms still open, most rooms first', () => {
  const env = { MAITRE_HOME: tmp('maitre-live-openers-') };
  const rec = (room: string, project: string, session: string, createdAt: number) => ({ ...onFloor(room, project), createdAt, openedBy: { session } });
  writeRoomRecord(rec('a1', 'webshop', 'sess-a', 5), env);
  writeRoomRecord(rec('b1', 'webshop', 'sess-b', 2), env);
  writeRoomRecord(rec('b2', 'webshop', 'sess-b', 7), env);
  writeRoomRecord(rec('c1', 'webshop', 'sess-c', 3), env);
  writeRoomRecord(rec('a2', 'api', 'sess-a', 9), env);
  writeRoomRecord(onFloor('hand', 'docs'), env);
  const rooms = new LiveRooms(env, { warn: () => {}, now: () => 100_000 });
  for (const room of ['a1', 'b1', 'b2', 'c1', 'a2', 'hand']) rooms.apply(at(room, 'SessionStart', 10, { session: `own-${room}` }));
  rooms.refresh();
  const openers = () => Object.fromEntries((rooms.floors() as { project: string; openers?: unknown }[]).map((f) => [f.project, f.openers]));
  assert.deepEqual(openers(), {
    webshop: [{ session: 'sess-b', rooms: 2, since: 2 }, { session: 'sess-c', rooms: 1, since: 3 }, { session: 'sess-a', rooms: 1, since: 5 }],
    api: [{ session: 'sess-a', rooms: 1, since: 9 }],
    docs: undefined,
  });
  const told: unknown[] = [];
  rooms.onFloors((f) => told.push(f));
  writeRoomRecord({ ...rec('b2', 'webshop', 'sess-b', 7), closedAt: 20, closedBy: 'user' }, env);
  rooms.refresh();
  assert.deepEqual(openers().webshop, [
    { session: 'sess-b', rooms: 1, since: 2 }, { session: 'sess-c', rooms: 1, since: 3 }, { session: 'sess-a', rooms: 1, since: 5 },
  ]);
  assert.equal(told.length > 0, true, 'a count that changed is told');
});

test('LiveRooms: a very long project or branch is clipped, on the room, its guest, the queue and the floor', () => {
  const home = tmp('maitre-live-reg-');
  const env = { MAITRE_HOME: home };
  const long = 'p'.repeat(5000);
  writeRoomRecord({ ...REC, project: long, branch: long, openedBy: { session: '11111111-1111-1111-1111-111111111111' } }, env);
  writeQueue([queued('waits', 1, long)], env);
  const rooms = new LiveRooms(env, { now: () => 1 });
  rooms.apply(START('r1'));
  rooms.apply({ ...START('r1'), ts: 2, session: 'guest-session', event: 'UserPromptSubmit', outside: true });
  const snap = rooms.snapshot();
  assert.deepEqual(snap.map((r) => r.room).sort(), ['r1', 'r1~guest-se', 'waits']);
  for (const r of snap) {
    assert.equal(r.project?.length, 100, r.room);
    if (r.room !== 'waits') assert.equal(r.branch?.length, 100, r.room);
  }
  const floors = rooms.floors();
  assert.equal(floors.find((f) => f.project === snap[0]!.project)?.openers?.length, 1);
  assert.ok(floors.every((f) => f.project.length <= 100));
});

test('LiveRooms: a declared block in a room that cannot be typed into is marked to be answered in its window', () => {
  const env = { MAITRE_HOME: tmp('maitre-live-') };
  const base = { kind: 'scratch' as const, dir: env.MAITRE_HOME, model: 'sonnet', taskType: 'simple', createdAt: 0 };
  writeRoomRecord({ ...base, room: 'win', terminal: { platform: 'linux', run: '1' } }, env);
  writeRoomRecord({ ...base, room: 'tab', herdr: { session: 'maitre', workspaceId: 'w1', paneId: 'w1:p1' } }, env);
  const rooms = new LiveRooms(env, { now: () => 1 });
  for (const room of ['win', 'tab']) {
    rooms.apply({ ...START(room), ts: 10 });
    rooms.apply({ room, event: 'MaitreStatus', status: 'blocked', text: 'which?', options: ['a'], session: '', ts: 20 } as unknown as HookLine);
  }
  const by = Object.fromEntries(rooms.snapshot().map((r) => [r.room, r]));
  assert.equal((by.win?.block as { inWindow?: boolean }).inWindow, true);
  assert.equal('inWindow' in by.tab!.block!, false);
});
