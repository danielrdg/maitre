import { after } from 'node:test';
import { testOn } from './win32.js';
import assert from 'node:assert/strict';
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { request } from 'node:http';
import { spawn } from 'node:child_process';
import { createServer, type Server } from 'node:net';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import type { HookLine } from '../src/events.js';
import { LiveRooms, liveRoutes } from '../src/live-api.js';
import type { SpawnTerminal } from '../src/lounge-reception.js';
import { startLoungeServer, type LoungeServer } from '../src/lounge-server.js';
import type { ProcInfo, ScanDeps } from '../src/outside.js';
import type { RoomState } from '../src/room-state.js';
import { CANNOT_MESSAGE, actionsFor, REFUSE_BACKSLASH, REFUSE_BANG, REFUSE_BUSY, REFUSE_DRAFT, REFUSE_IN_MODE, REFUSE_SLASH, REFUSE_WAITING, TWO_AT_ONCE, TYPED, TYPED_UNCONFIRMED } from '../src/session-actions.js';
import { DEFAULT_DENY, DecisionBoard, MOVED, NOT_PICKED, STALE_MS, answerSession, roomKey } from '../src/session-decisions.js';
import { replaySessions } from '../src/session-files.js';
import { HOOK_BODY_MAX, HOOK_CAPS, HOOK_PROTOCOL, hookLine, interactive, sessionRoutes, type SessionRouteDeps } from '../src/session-routes.js';
import { HOOK_EVENTS } from '../src/events.js';
import { IN_WINDOW, NOT_WAITING, answerRoom } from '../src/answer.js';
import { roomDir } from '../src/paths.js';
import { scanOutside } from '../src/outside.js';
import { HOOK_PROTOCOL as PROTOCOL_FILE } from '../src/session-protocol.js';
import { LiveSessions, MAX_SESSIONS, SHOW_GRACE_MS, sessionKey, type SessionsDeps } from '../src/sessions.js';
import { fakeBin } from './fake-bin.js';
import { box, fakeTmux, type FakeTmux } from './fake-tmux.js';
import { herdrSandbox } from './herdr-sandbox.js';
import { CLAUDE_EXE, fakeProc, writeEntry } from './outside-fixtures.js';
import { writeTranscript } from './transcript-fixtures.js';

const test = testOn(import.meta.url);

const ROOT = fileURLToPath(new URL('../../', import.meta.url));
const TOKEN = 'ab'.repeat(32);
const UID = process.getuid?.() ?? 1000;
const SESSION = '0a1b2c3d-0000-4000-8000-000000000001';
const CWD = '/w/api';

const made: string[] = [];
const servers: LoungeServer[] = [];
after(async () => {
  for (const s of servers) await s.close();
  for (const d of made) rmSync(d, { recursive: true, force: true });
});

function tmp(prefix: string): string {
  const d = mkdtempSync(join(tmpdir(), prefix));
  made.push(d);
  return d;
}

const info = (extra: Partial<ProcInfo> = {}): ProcInfo => ({ start: '100', ppid: 1, uid: UID, exe: CLAUDE_EXE, cmdline: ['claude'], env: {}, tty: true, ...extra });
// A claude in front on its pane's terminal, as the follow-up's binding reads /proc.
const onPane = (pid: number, env: ProcInfo['env']): ProcInfo => info({ env, stdin: '/dev/pts/7', state: 'S', pgrp: pid, tpgid: pid });

interface Rig {
  port: number;
  home: string;
  registry: string;
  rooms: LiveRooms;
  sessions: LiveSessions;
  board: DecisionBoard;
  clock: { t: number };
  env: NodeJS.ProcessEnv;
  scan(): void;
  scanDeps: ScanDeps;
  opened: [string, string][];
  procs: Record<number, ProcInfo>;
  post(body: unknown, opts?: { headers?: Record<string, string>; raw?: string; contentType?: string | null; token?: string | null; chunked?: boolean }): Promise<{ status: number; json: unknown }>;
  live(session: string, pid: number, entry?: Parameters<typeof writeEntry>[1]): void;
  filesOf(): string[];
  lines(session: string): HookLine[];
  ids(): string[];
  http(method: string, path: string, opts?: Http): { done: Promise<{ status: number; json: unknown }>; abort(): void };
  answer(session: string, body: unknown, opts?: Http): Promise<{ status: number; json: unknown }>;
  poll(session: string, prompt: string, opts?: Http): { done: Promise<{ status: number; json: unknown }>; abort(): void };
  // A PermissionRequest of a registry-listed session, preceded by the PreToolUse that names its tool_use_id; resolves to the prompt id.
  ask(session: string, pid: number, extra?: { tool?: string; id?: string; input?: unknown; pre?: boolean }): Promise<string>;
}

interface Http {
  token?: boolean;
  browser?: boolean;
  body?: unknown;
  raw?: string;
  contentType?: string | null;
}

async function rig(deps: SessionsDeps = {}, holdMs = 1_000, routes: { env?: NodeJS.ProcessEnv; spawnTerminal?: SpawnTerminal; transcript?: (session: string) => string | undefined; followUp?: SessionRouteDeps['followUp'] } = {}): Promise<Rig> {
  const home = tmp('maitre-hook-api-');
  const registry = join(home, 'claude-sessions');
  const env = { HOME: home, MAITRE_HOME: join(home, '.maitre'), XDG_CONFIG_HOME: join(home, '.config'), CLAUDE_CONFIG_DIR: join(home, '.claude') };
  const clock = { t: 1_000_000 };
  const procs: Record<number, ProcInfo> = {};
  const scanDeps: ScanDeps = { sessionsDir: registry, projectsDir: join(home, '.claude', 'projects'), proc: { read: (pid) => fakeProc(procs).read(pid) }, uid: UID, home };
  const rooms = new LiveRooms(env, { now: () => clock.t, warn: () => {} });
  const board = new DecisionBoard({ now: () => clock.t, holdMs });
  const opened: [string, string][] = [];
  const open = board.open.bind(board);
  board.open = (session, prompt) => {
    opened.push([session, prompt]);
    open(session, prompt);
  };
  const sessions = new LiveSessions(env, {
    now: () => clock.t,
    place: async () => ({}),
    lastReply: () => undefined,
    isRoomSession: (s) => rooms.knowsSession(s),
    interactive: (s) => interactive(s, scanDeps),
    openPrompt: (s, p) => board.isOpen(s, p),
    promptGone: (s, p) => board.close(s, p),
    sessionGone: (s) => board.closeSession(s),
    ...deps,
  });
  board.onDelivered((s, p, d) => sessions.answered(s, p, d.behavior === 'deny'));
  rooms.attach(sessions);
  const hook = sessionRoutes({ sessions, env: { ...env, ...routes.env }, now: () => clock.t, scan: scanDeps, board, ...(routes.spawnTerminal !== undefined ? { spawnTerminal: routes.spawnTerminal } : {}), ...(routes.transcript !== undefined ? { transcript: routes.transcript } : {}), ...(routes.followUp !== undefined ? { followUp: routes.followUp } : {}) });
  const live = liveRoutes(rooms);
  const root = tmp('maitre-hook-root-');
  writeFileSync(join(root, 'index.html'), '<!doctype html><title>x</title>');
  const server = await startLoungeServer({ root, port: 0, token: TOKEN, routes: (req, res, url, auth) => hook(req, res, url, auth) || live(req, res, url, auth) });
  servers.push(server);
  const dir = join(env.MAITRE_HOME, 'state', 'sessions');
  const http: Rig['http'] = (method, path, o = {}) => {
    const payload = o.raw ?? (o.body === undefined ? undefined : JSON.stringify(o.body));
    const headers: Record<string, string> = {};
    if (o.token !== false && o.browser !== true) headers['x-maitre-token'] = TOKEN;
    if (o.browser === true) Object.assign(headers, { origin: `http://127.0.0.1:${server.port}`, 'x-maitre-request': '1', cookie: `maitre_key_${server.port}=${TOKEN}` });
    if (payload !== undefined) {
      headers['content-length'] = String(Buffer.byteLength(payload));
      if (o.contentType !== null) headers['content-type'] = o.contentType ?? 'application/json';
    }
    let abort = (): void => {};
    const done = new Promise<{ status: number; json: unknown }>((resolve, reject) => {
      const r = request({ host: '127.0.0.1', port: server.port, path, method, headers }, (res) => {
        let text = '';
        res.setEncoding('utf8');
        res.on('data', (c: string) => (text += c));
        res.on('end', () => {
          let json: unknown = text;
          try {
            json = JSON.parse(text);
          } catch {
            // plain text (a 403)
          }
          resolve({ status: res.statusCode ?? 0, json });
        });
      });
      abort = () => r.destroy();
      r.on('error', reject);
      r.end(payload);
    });
    return { done, abort: () => abort() };
  };
  const r: Rig = {
    port: server.port,
    home,
    registry,
    rooms,
    sessions,
    board,
    http,
    answer: (session, body, o = {}) => http('POST', `/api/sessions/${session}/answer`, { browser: true, body, ...o }).done,
    poll: (session, prompt, o = {}) => http('GET', `/api/hook/decision?session=${encodeURIComponent(session)}&prompt=${encodeURIComponent(prompt)}`, o),
    async ask(session, pid, extra = {}) {
      const tool = extra.tool ?? 'Bash';
      const input = extra.input ?? { command: 'ls' };
      const id = extra.id ?? 'tu1';
      if (!existsSync(join(registry, `${pid}.json`))) r.live(session, pid);
      if (extra.pre !== false) await r.post(body({ tool, tool_use_id: id, input }, session, 'PreToolUse'));
      const res = (await r.post(body({ tool, input }, session, 'PermissionRequest'))).json as { prompt?: string };
      assert.equal(typeof res.prompt, 'string');
      return res.prompt!;
    },
    clock,
    env,
    scan: () => sessions.scanned(scanOutside(env, scanDeps)),
    scanDeps,
    opened,
    procs,
    post: (body, opts = {}) =>
      new Promise((resolve, reject) => {
        const payload = opts.raw ?? JSON.stringify(body);
        const headers: Record<string, string> = { ...opts.headers };
        if (opts.token !== null) headers['x-maitre-token'] = opts.token ?? TOKEN;
        if (opts.chunked !== true) headers['content-length'] = String(Buffer.byteLength(payload));
        if (opts.contentType !== null) headers['content-type'] = opts.contentType ?? 'application/json';
        const r = request({ host: '127.0.0.1', port: server.port, path: '/api/hook', method: 'POST', headers }, (res) => {
          let text = '';
          res.setEncoding('utf8');
          res.on('data', (c: string) => (text += c));
          res.on('end', () => {
            let json: unknown = text;
            try {
              json = JSON.parse(text);
            } catch {
              // plain text (a 403)
            }
            resolve({ status: res.statusCode ?? 0, json });
          });
        });
        r.on('error', reject);
        r.end(payload);
      }),
    live(session, pid, entry = { pid }) {
      procs[pid] = info();
      writeEntry(registry, { cwd: CWD, sessionId: session, ...entry, pid });
    },
    filesOf: () => (existsSync(dir) ? readdirSync(dir) : []),
    lines: (session) => {
      const file = join(dir, session, 'events.jsonl');
      return existsSync(file) ? readFileSync(file, 'utf8').split('\n').filter((l) => l !== '').map((l) => JSON.parse(l) as HookLine) : [];
    },
    ids: () => rooms.snapshot().map((room) => room.room),
  };
  return r;
}

const body = (extra: Record<string, unknown> = {}, session = SESSION, event = 'SessionStart') => ({ v: 1, line: { session, event, entrypoint: 'cli', cwd: CWD, ...extra } });

test('/api/hook refuses a missing or wrong token', async () => {
  const r = await rig();
  r.live(SESSION, 101);
  assert.equal((await r.post(body(), { token: null })).status, 403);
  assert.equal((await r.post(body(), { token: 'cd'.repeat(32) })).status, 403);
  assert.deepEqual(r.ids(), []);
  assert.deepEqual(r.filesOf(), []);
});

test('/api/hook: a cookie or a key is refused by the route itself, with the full browser shape the server lets through', async () => {
  const r = await rig();
  r.live(SESSION, 101);
  const send = (path: string, headers: Record<string, string>) =>
    new Promise<number>((resolve, reject) => {
      const payload = JSON.stringify(body());
      const req = request(
        { host: '127.0.0.1', port: r.port, path, method: 'POST', headers: { 'content-type': 'application/json', 'content-length': String(Buffer.byteLength(payload)), origin: `http://127.0.0.1:${r.port}`, 'x-maitre-request': '1', ...headers } },
        (res) => {
          res.resume();
          res.on('end', () => resolve(res.statusCode ?? 0));
        },
      );
      req.on('error', reject);
      req.end(payload);
    });
  assert.equal(await send('/api/hook', { cookie: `maitre_key_${r.port}=${TOKEN}` }), 403, 'cookie');
  assert.equal(await send(`/api/hook?key=${TOKEN}`, {}), 403, 'key');
  assert.deepEqual(r.ids(), []);
  assert.deepEqual(r.filesOf(), []);
  assert.equal((await r.post(body())).status, 200, 'the same body with the token header is taken');
});

test('/api/hook takes POST only', async () => {
  const r = await rig();
  const status = await new Promise<number>((resolve, reject) => {
    const req = request({ host: '127.0.0.1', port: r.port, path: '/api/hook', method: 'GET', headers: { 'x-maitre-token': TOKEN } }, (res) => {
      res.resume();
      res.on('end', () => resolve(res.statusCode ?? 0));
    });
    req.on('error', reject);
    req.end();
  });
  assert.equal(status, 405);
});

test('a wrong protocol answers 409 outdated and marks the session', async () => {
  const r = await rig();
  r.live(SESSION, 101);
  assert.equal((await r.post(body())).status, 200);
  const old = await r.post({ v: 2, line: { session: SESSION, event: 'Stop', entrypoint: 'cli' } });
  assert.equal(old.status, 409);
  assert.deepEqual(old.json, { kind: 'outdated', want: 1 });
  const fig = r.rooms.snapshot().find((s) => s.room === sessionKey(SESSION));
  assert.equal(fig?.outside?.outdated, true);
  assert.equal(r.lines(SESSION).length, 1, 'the line of another protocol was not applied or written');
  const noV = await r.post({ line: { session: SESSION, event: 'Stop' } });
  assert.equal(noV.status, 409);
  const badId = await r.post({ v: 2, line: { session: '../../x', event: 'Stop' } });
  assert.equal(badId.status, 409);
  assert.deepEqual(r.filesOf(), [SESSION]);
});

test('an old plugin that only ever sends another protocol still marks its registry-listed session outdated', async () => {
  const r = await rig();
  r.live(SESSION, 101);
  r.scan();
  assert.equal(r.rooms.snapshot().find((s) => s.room === sessionKey(SESSION))?.outside?.outdated, undefined);
  for (const v of [2, 2, 3]) assert.equal((await r.post({ v, line: { session: SESSION, event: 'SessionStart', entrypoint: 'cli' } })).status, 409);
  const fig = r.rooms.snapshot().find((s) => s.room === sessionKey(SESSION));
  assert.equal(fig?.outside?.outdated, true);
  assert.equal(fig?.outside?.plugin, false, 'no line of it was ever folded');
  assert.deepEqual(r.filesOf(), []);
});

test('HOOK_PROTOCOL is 1 and the route file re-exports the protocol file', () => {
  assert.equal(HOOK_PROTOCOL, 1);
  assert.equal(PROTOCOL_FILE, HOOK_PROTOCOL);
  assert.equal(HOOK_BODY_MAX, 32 * 1024);
});

test('a line becomes a figure and a file line', async () => {
  const r = await rig();
  r.live(SESSION, 101);
  assert.deepEqual(r.filesOf(), []);
  const res = await r.post(body({ evil: 1, prompt_id: 'mine', outside: true, source: 'resume', ts: 5, room: 'r1', v: 9, model: 'claude-x-1' }));
  assert.deepEqual(res, { status: 200, json: { kind: 'ok' } });
  const fig = r.rooms.snapshot().find((s) => s.room === sessionKey(SESSION));
  assert.ok(fig, 'the session is a figure in the snapshot');
  assert.equal(fig.session, SESSION);
  const lines = r.lines(SESSION);
  assert.equal(lines.length, 1);
  assert.deepEqual(lines[0], { v: 1, ts: r.clock.t, room: sessionKey(SESSION), session: SESSION, event: 'SessionStart', entrypoint: 'cli', cwd: CWD, model: 'claude-x-1', source: 'resume' });
});

test('a traversal session id is refused 400 and writes nothing', async () => {
  const r = await rig();
  for (const session of ['../../x', 'a/b', '', '-x', '..']) {
    const res = await r.post(body({}, session));
    assert.equal(res.status, 400, session);
  }
  assert.equal((await r.post({ v: 1, line: { event: 'SessionStart', entrypoint: 'cli' } })).status, 400, 'no session');
  assert.deepEqual(r.filesOf(), []);
  assert.deepEqual(r.ids(), []);
});

test('headless entrypoints are ignored and never get a prompt id', async () => {
  const r = await rig();
  r.live(SESSION, 101);
  for (const entrypoint of ['sdk-cli', 'sdk-ts', '', 5]) {
    const res = await r.post(body({ entrypoint }, SESSION, 'PermissionRequest'));
    assert.deepEqual(res, { status: 200, json: { kind: 'ignored' } }, String(entrypoint));
  }
  const none = await r.post({ v: 1, line: { session: SESSION, event: 'PermissionRequest' } });
  assert.deepEqual(none, { status: 200, json: { kind: 'ignored' } });
  assert.deepEqual(r.filesOf(), []);
  assert.deepEqual(r.opened, []);
});

test('a PermissionRequest gets a prompt id only from an interactive registry entry', async () => {
  const r = await rig();
  const ask = (session: string) => r.post(body({ tool: 'Bash', tool_use_id: 'tu1', input: { command: 'ls' } }, session, 'PermissionRequest'));

  const none = await ask('no-entry');
  assert.deepEqual(none, { status: 200, json: { kind: 'ok' } });

  r.live('headless', 102, { pid: 102, entrypoint: 'sdk-cli' });
  const headless = await ask('headless');
  assert.deepEqual(headless, { status: 200, json: { kind: 'ok' } });

  r.live('piped', 103, { pid: 103 });
  r.procs[103] = info({ tty: false });
  assert.deepEqual(await ask('piped'), { status: 200, json: { kind: 'ok' } }, 'cli with no terminal, herdr or tmux is host other');

  r.live('mine', 104, { pid: 104 });
  const ok = (await ask('mine')).json as { kind: string; prompt?: string };
  assert.equal(ok.kind, 'ok');
  assert.match(ok.prompt ?? '', /^[A-Za-z0-9_-]{16}$/);
  assert.deepEqual(r.opened, [['mine', ok.prompt!]]);
  assert.equal(r.lines('mine')[0]?.prompt_id, ok.prompt, 'the line carries the id the lounge issued');
  assert.equal(r.lines('no-entry')[0]?.prompt_id, undefined);

  const stop = (await r.post(body({}, 'mine', 'Stop'))).json as { prompt?: string };
  assert.equal(stop.prompt, undefined, 'only a PermissionRequest gets one');

  const again = (await ask('mine')).json as { prompt?: string };
  assert.notEqual(again.prompt, ok.prompt, 'each request a fresh id');
});

test("a PermissionRequest the store drops gets no prompt id, no board entry and no file line", async () => {
  const r = await rig();
  const ask = (session: string) => r.post(body({ tool: 'Bash', tool_use_id: 'tu1', input: { command: 'ls' } }, session, 'PermissionRequest'));

  r.live('gone', 106, { pid: 106 });
  assert.equal((await r.post(body({}, 'gone', 'SessionStart'))).status, 200);
  assert.equal((await r.post(body({}, 'gone', 'SessionEnd'))).status, 200);
  const before = r.lines('gone').length;
  assert.deepEqual(await ask('gone'), { status: 200, json: { kind: 'ignored' } }, 'a late line of an ended session');
  assert.equal(r.lines('gone').length, before);

  for (let i = 0; i < MAX_SESSIONS; i++) r.sessions.apply({ v: 1, ts: r.clock.t, room: sessionKey(`fill-${i}`), session: `fill-${i}`, event: 'SessionStart', entrypoint: 'cli' });
  r.live('over', 107, { pid: 107 });
  assert.deepEqual(await ask('over'), { status: 200, json: { kind: 'ignored' } }, 'past MAX_SESSIONS');
  assert.deepEqual(r.lines('over'), []);
  assert.deepEqual(r.opened, [], 'the board was never asked');
});

test('a prompt id or outside mark sent by the plugin is never kept', async () => {
  const r = await rig();
  r.live(SESSION, 101);
  await r.post(body({ prompt_id: 'sent-by-hook', outside: true }, SESSION, 'PermissionRequest'));
  const [line] = r.lines(SESSION);
  assert.notEqual(line?.prompt_id, 'sent-by-hook');
  assert.equal(line?.outside, undefined);
});

test("a session a room already folds is ignored: no figure, no file, no double events", async () => {
  const r = await rig();
  r.rooms.apply({ v: 1, ts: 1, room: 'r1', session: 'own-1', event: 'SessionStart' });
  r.live('own-1', 105);
  const res = await r.post(body({}, 'own-1'));
  assert.deepEqual(res, { status: 200, json: { kind: 'ignored' } });
  assert.deepEqual(r.filesOf(), []);
  assert.ok(!r.ids().includes('@own-1'));
  r.rooms.apply({ v: 1, ts: 2, room: 'r1', session: 'guest-1', event: 'UserPromptSubmit', outside: true });
  assert.deepEqual((await r.post(body({}, 'guest-1'))).json, { kind: 'ignored' }, 'a guest under a room marker too');
});

test('the reply comes before any git call finishes', async () => {
  const r = await rig({ place: () => new Promise(() => {}) });
  r.live(SESSION, 101);
  const t0 = Date.now();
  const res = await r.post(body());
  assert.equal(res.status, 200);
  const took = Date.now() - t0;
  assert.ok(took < 2000, `answered in ${took} ms`);
  if (process.env.MAITRE_PERF === '1') assert.ok(took < 300, `answered in ${took} ms`);
});

test('the body cap answers 413', async () => {
  const r = await rig();
  r.live(SESSION, 101);
  const big = await r.post(body({ message: 'x'.repeat(40_000) }));
  assert.equal(big.status, 413);
  const chunked = await r.post(undefined, { raw: JSON.stringify(body({ message: 'x'.repeat(HOOK_BODY_MAX) })), chunked: true });
  assert.equal(chunked.status, 413, 'no content-length: the reader stops at the cap');
  assert.deepEqual(r.filesOf(), []);
  assert.equal((await r.post(body())).status, 200, 'the server keeps serving');
});

test('the body must be JSON', async () => {
  const r = await rig();
  assert.equal((await r.post(undefined, { raw: 'v=1', contentType: 'text/plain' })).status, 400);
  assert.equal((await r.post(undefined, { raw: '{', contentType: 'application/json' })).status, 400);
  assert.equal((await r.post(undefined, { raw: '{}', contentType: null })).status, 400);
  assert.equal((await r.post(body(), { contentType: 'application/json; charset=utf-8' })).status, 200);
});

test('unknown, missing and mistyped fields degrade: nothing throws and the server keeps serving', async () => {
  const r = await rig();
  r.live(SESSION, 101);
  for (const odd of [null, [], 5, 'x', { v: 1 }, { v: 1, line: 5 }, { v: 1, line: null }, { v: 1, line: [] }, { v: 1, line: {} }, { v: 1, line: { session: SESSION } }]) {
    const res = await r.post(odd);
    assert.ok(res.status === 400 || res.status === 409, `${JSON.stringify(odd)} -> ${res.status}`);
  }
  const res = await r.post(
    body({ tool: 5, tool_use_id: ['x'], agent_id: {}, input_truncated: 'yes', background_running: 'many', synthetic: 1, response: 'no', notification_type: null, model: 7, extra: { deep: true } }, SESSION, 'PostToolUse'),
  );
  assert.deepEqual(res, { status: 200, json: { kind: 'ok' } });
  assert.deepEqual(r.lines(SESSION)[0], { v: 1, ts: r.clock.t, room: sessionKey(SESSION), session: SESSION, event: 'PostToolUse', entrypoint: 'cli', cwd: CWD });
  assert.equal((await r.post(body({}, SESSION, 'Stop'))).status, 200);
});

test('an internal error answers 500, not a 400 that blames the line', async () => {
  const broken = { takes: () => { throw new Error('boom'); }, outdated: () => {}, apply: () => {} } as unknown as LiveSessions;
  const hook = sessionRoutes({ sessions: broken, env: { MAITRE_HOME: tmp('maitre-hook-500-') } });
  const root = tmp('maitre-hook-root-');
  writeFileSync(join(root, 'index.html'), '<!doctype html><title>x</title>');
  const server = await startLoungeServer({ root, port: 0, token: TOKEN, routes: (req, res, url, auth) => hook(req, res, url, auth) });
  servers.push(server);
  const res = await new Promise<number>((resolve, reject) => {
    const payload = JSON.stringify(body());
    const req = request({ host: '127.0.0.1', port: server.port, path: '/api/hook', method: 'POST', headers: { 'x-maitre-token': TOKEN, 'content-type': 'application/json', 'content-length': String(Buffer.byteLength(payload)) } }, (r) => {
      r.resume();
      r.on('end', () => resolve(r.statusCode ?? 0));
    });
    req.on('error', reject);
    req.end(payload);
  });
  assert.equal(res, 500);
});

test('an event outside HOOK_EVENTS is 400 and writes nothing', async () => {
  const r = await rig();
  r.live(SESSION, 101);
  for (const event of ['MaitreNote', 'MaitreStart', 'Foo', 'x'.repeat(48), '', 5]) {
    const res = await r.post(body({}, SESSION, event as string));
    assert.equal(res.status, 400, String(event));
  }
  assert.deepEqual(r.filesOf(), []);
  assert.deepEqual(r.ids(), []);
});

test('a session with no registry entry stays hidden until the grace ends', async () => {
  const r = await rig();
  assert.deepEqual(await r.post(body()), { status: 200, json: { kind: 'ok' } });
  assert.deepEqual(r.ids(), []);
  assert.equal(r.lines(SESSION).length, 1, 'the line is written all the same');
  r.clock.t += SHOW_GRACE_MS;
  r.sessions.scanned({ sessions: [], unreadable: [] });
  assert.deepEqual(r.ids(), [sessionKey(SESSION)]);
});

test("the lounge's caps equal the hook's", async () => {
  const trim = (await import(pathToFileURL(join(ROOT, 'plugin', 'hooks', 'trim.mjs')).href)) as { CAP: unknown };
  assert.deepEqual(HOOK_CAPS, trim.CAP);
});

test('hookLine keeps only the whitelist, re-caps every string, and drops an input over its cap', () => {
  const line = hookLine(
    {
      v: 1,
      line: {
        session: SESSION,
        event: 'PreToolUse',
        entrypoint: 'cli',
        tool: 'T'.repeat(500),
        tool_use_id: 'u'.repeat(500),
        message: 'm'.repeat(5000),
        last_message: 'l'.repeat(5000),
        cwd: '/' + 'c'.repeat(5000),
        transcript: '/' + 't'.repeat(5000),
        input: { command: 'x'.repeat(5000) },
        response: { agentId: 'a', stdout: 'ok https://github.com/o/r/pull/1 and more', answers: { q: 'a' }, is_error: true, evil: 1 },
        background_running: 2,
        synthetic: false,
        evil: 1,
      },
    },
    42,
  ) as HookLine;
  assert.equal(typeof line, 'object');
  assert.equal(line.ts, 42);
  assert.equal(line.room, sessionKey(SESSION));
  assert.equal(line.v, 1);
  assert.ok((line.tool?.length ?? 0) <= HOOK_CAPS.tool.chars);
  assert.ok((line.tool_use_id?.length ?? 0) <= HOOK_CAPS.id.chars);
  assert.equal('message' in line, false);
  assert.ok((line.last_message?.length ?? 0) <= HOOK_CAPS.last_message.chars);
  assert.ok((line.cwd?.length ?? 0) <= HOOK_CAPS.path.chars);
  assert.ok((line.transcript?.length ?? 0) <= HOOK_CAPS.path.chars);
  assert.equal(line.input, undefined);
  assert.equal(line.input_truncated, true);
  assert.deepEqual(line.response, { agentId: 'a', stdout: 'https://github.com/o/r/pull/1', answers: { q: 'a' }, is_error: true });
  assert.equal(line.background_running, 2);
  assert.equal(line.synthetic, false);
  assert.equal('evil' in line, false);
  assert.equal(hookLine({ v: 1, line: { session: SESSION, event: 'Stop' } }, 1) !== 'outdated', true);
  assert.equal(hookLine({ v: 2, line: { session: SESSION, event: 'Stop' } }, 1), 'outdated');
  assert.equal(typeof hookLine({ v: 1, line: { session: 'a/b', event: 'Stop' } }, 1), 'string');
});

test('hookLine keeps an input within its cap, and the asked events have the larger one', () => {
  const small = { command: 'ls' };
  const mid = { command: 'x'.repeat(3000) };
  const at = (event: string, input: unknown) => hookLine({ v: 1, line: { session: SESSION, event, input } }, 1) as HookLine;
  assert.deepEqual(at('PostToolUse', small).input, small);
  assert.equal(at('PostToolUse', mid).input, undefined, 'over the 2000-byte input cap');
  assert.deepEqual(at('PreToolUse', mid).input, mid, 'within the 4096-byte asked cap');
  assert.deepEqual(at('PermissionRequest', mid).input, mid);
});

test("the route's copies of the plugin's trimming agree with trim.mjs, field by field", async () => {
  const trim = (await import(pathToFileURL(join(ROOT, 'plugin', 'hooks', 'trim.mjs')).href)) as { trimEvent: (p: Record<string, unknown>) => Record<string, unknown> };
  const defined = (o: Record<string, unknown>) => Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined));
  const long = (n: number) => `${'é'.repeat(n)}😀${'z'.repeat(n)}`;
  const payloads: Record<string, unknown>[] = [
    { tool_name: 'T'.repeat(300), tool_use_id: long(80), agent_id: long(80), agent_type: 'x'.repeat(60), model: long(60), notification_type: 'n'.repeat(70) },
    { message: long(700), last_assistant_message: long(700), transcript_path: `/${long(900)}` },
    { message: '😀'.repeat(400), last_assistant_message: '"\\'.repeat(500) },
    { background_tasks: [{ type: 'subagent', status: 'running' }, { type: 'subagent', status: 'done' }, { type: 'shell', status: 'running' }, 5] },
    { tool_response: { agentId: long(70), resolvedModel: 'm', stdout: 'noise https://github.com/o/r/pull/12 trailing', answers: { q: 'a', n: 5 }, is_error: true } },
    { tool_response: { stdout: 'no url here', answers: { q: 'x'.repeat(100) } } },
    { tool_response: { stdout: 'https://github.com/o/r/pull/12345678901 and https://github.com/a/b/pull/3' } },
    { tool_response: { stdout: `x https://github.com/${'o'.repeat(60)}/${'r'.repeat(100)}/pull/9999999999 y` } },
    { tool_response: { stdout: `x https://github.com/${'o'.repeat(101)}/r/pull/1 y` } },
    { tool_input: { command: 'ls', description: 'd'.repeat(100) } },
    { source: 'compact' },
  ];
  for (const event of HOOK_EVENTS) {
    for (const [i, extra] of payloads.entries()) {
      const payload: Record<string, unknown> = { session_id: SESSION, hook_event_name: event, ...extra };
      const trimmed = defined(trim.trimEvent(payload));
      const raw = {
        session: SESSION,
        event,
        tool: payload.tool_name,
        tool_use_id: payload.tool_use_id,
        agent_id: payload.agent_id,
        agent_type: payload.agent_type,
        input: payload.tool_input,
        last_message: payload.last_assistant_message,
        background_running: trimmed.background_running,
        model: payload.model,
        transcript: payload.transcript_path,
        source: payload.source,
      };
      const failed = event === 'PostToolUseFailure' ? { is_error: true } : {};
      const rawResponse = payload.tool_response === undefined && event !== 'PostToolUseFailure' ? undefined : { ...(payload.tool_response as object | undefined), ...failed };
      const built = hookLine({ v: 1, line: { ...raw, response: rawResponse } }, 7) as HookLine;
      const { v: _v, ts: _t, room: _r, ...ours } = built;
      const { prompt: _p, synthetic: _s, input_truncated: _i, ...theirs } = trimmed;
      assert.deepEqual(defined(ours as Record<string, unknown>), defined(theirs), `${event} #${i}`);
      assert.equal(theirs.source, event === 'SessionStart' ? payload.source : undefined, `${event} #${i}: source`);
    }
  }
});

test("the route keeps an input exactly where the plugin keeps it: the asked events with the larger cap, the rest with the smaller", async () => {
  const trim = (await import(pathToFileURL(join(ROOT, 'plugin', 'hooks', 'trim.mjs')).href)) as { trimEvent: (p: Record<string, unknown>) => { input?: unknown } };
  const mid = { command: 'x'.repeat(3000) };
  for (const event of HOOK_EVENTS) {
    const theirs = trim.trimEvent({ session_id: SESSION, hook_event_name: event, tool_input: mid }).input;
    const ours = (hookLine({ v: 1, line: { session: SESSION, event, input: mid } }, 1) as HookLine).input;
    const asked = event === 'PreToolUse' || event === 'PermissionRequest';
    if (asked) assert.deepEqual([ours, theirs], [mid, mid], event);
    else {
      assert.equal(ours, undefined, event);
      assert.notDeepEqual(theirs, mid, `${event}: the plugin shrinks it`);
    }
  }
});

// Decisions: the long-poll and the answer route

const sleep = (ms: number): Promise<void> => new Promise((ok) => setTimeout(ok, ms));
const view = (r: Rig, session = SESSION) => r.sessions.view(session);
const decision = (d: unknown) => ({ status: 200, json: { kind: 'decision', decision: d } });
const GONE = { status: 200, json: { kind: 'gone' } };
async function until(cond: () => boolean, ms = 5_000): Promise<void> {
  for (const end = Date.now() + ms; !cond(); ) {
    assert.ok(Date.now() < end, 'timed out');
    await sleep(10);
  }
}
const NOT_SENT = (status: number, message: string) => ({ status, json: { kind: 'error', message } });

async function pending(p: Promise<unknown>, ms = 80): Promise<boolean> {
  return Promise.race([p.then(() => false), sleep(ms).then(() => true)]);
}

test('allow from the lounge reaches the poll, and the card closes', async () => {
  const r = await rig();
  const prompt = await r.ask(SESSION, 201);
  assert.equal(view(r)?.block?.promptId, prompt);
  const poll = r.poll(SESSION, prompt);
  const res = await r.answer(SESSION, { prompt, choice: 'yes-once' });
  assert.deepEqual(res, { status: 200, json: { kind: 'ok', lines: ['answered'] } });
  assert.deepEqual(await poll.done, decision({ behavior: 'allow' }));
  assert.equal(view(r)?.block, undefined);
  assert.equal(view(r)?.state, 'work');
});

test('deny carries the reason, or the default', async () => {
  const r = await rig();
  const first = await r.ask(SESSION, 201);
  const pollFirst = r.poll(SESSION, first);
  assert.equal((await r.answer(SESSION, { prompt: first, choice: 'no', message: '  not on prod  ' })).status, 200);
  assert.deepEqual(await pollFirst.done, decision({ behavior: 'deny', message: 'not on prod' }));
  assert.equal(view(r)?.block, undefined);

  const other = '0a1b2c3d-0000-4000-8000-000000000002';
  const second = await r.ask(other, 202);
  const pollSecond = r.poll(other, second);
  assert.equal((await r.answer(other, { prompt: second, choice: 'no', message: '   ' })).status, 200);
  assert.deepEqual(await pollSecond.done, decision({ behavior: 'deny', message: DEFAULT_DENY }));
  assert.equal(DEFAULT_DENY, 'Denied from the maître lounge');
});

test('a question answer sends the label; a label not offered is 400', async () => {
  const r = await rig();
  const input = { questions: [{ question: 'Which color?', header: 'Color', multiSelect: false, options: [{ label: 'Green', description: 'g' }, { label: 'Blue', description: 'b' }] }] };
  const prompt = await r.ask(SESSION, 201, { tool: 'AskUserQuestion', input });
  assert.equal(view(r)?.block?.kind, 'question');
  assert.deepEqual(await r.answer(SESSION, { prompt, choice: 'Purple' }), NOT_SENT(400, 'choice must be one of the offered options'));
  assert.deepEqual(await r.answer(SESSION, { prompt, choice: 'yes-once' }), NOT_SENT(400, 'choice must be one of the offered options'));
  assert.equal(r.board.isOpen(SESSION, prompt), true, 'a refused answer decides nothing');
  const poll = r.poll(SESSION, prompt);
  assert.equal((await r.answer(SESSION, { prompt, choice: 'Blue' })).status, 200);
  assert.deepEqual(await poll.done, decision({ behavior: 'answer', label: 'Blue' }));
});

test('a question with two questions or multiSelect is answered in the session', async () => {
  const r = await rig();
  const q = (extra: object) => ({ question: 'Which?', header: 'h', options: [{ label: 'a', description: 'a' }, { label: 'b', description: 'b' }], ...extra });
  const multi = await r.ask(SESSION, 201, { tool: 'AskUserQuestion', input: { questions: [q({ multiSelect: true })] } });
  assert.deepEqual(await r.answer(SESSION, { prompt: multi, choice: 'a' }), NOT_SENT(400, 'answer it in the session'));
  const other = '0a1b2c3d-0000-4000-8000-000000000002';
  const two = await r.ask(other, 202, { tool: 'AskUserQuestion', input: { questions: [q({}), q({ question: 'And?' })] } });
  assert.deepEqual(await r.answer(other, { prompt: two, choice: 'a' }), NOT_SENT(400, 'answer it in the session'));
});

test('a stale click is refused, and the older prompt’s poll gets gone', async () => {
  const r = await rig();
  const p1 = await r.ask(SESSION, 201, { id: 'tu1' });
  const poll1 = r.poll(SESSION, p1);
  const p2 = await r.ask(SESSION, 201, { id: 'tu2' });
  assert.notEqual(p1, p2);
  assert.deepEqual(await poll1.done, GONE);
  assert.deepEqual(await r.answer(SESSION, { prompt: p1, choice: 'yes-once' }), NOT_SENT(409, MOVED));
  assert.equal(view(r)?.block?.promptId, p2, 'the card shows the newer prompt');
  assert.equal(r.board.isOpen(SESSION, p2), true);
});

test('a prompt nobody has polled or opened for 35 s is refused, even while it is still the session’s block', async () => {
  const r = await rig();
  const prompt = await r.ask(SESSION, 201);
  r.clock.t += STALE_MS;
  assert.equal(view(r)?.block?.promptId, undefined, 'the card loses its buttons');
  assert.deepEqual(await r.answer(SESSION, { prompt, choice: 'yes-once' }), NOT_SENT(409, MOVED));
  // the hook is alive after all: its poll opens it again
  const poll = r.poll(SESSION, prompt);
  await until(() => r.board.isOpen(SESSION, prompt));
  assert.equal((await r.answer(SESSION, { prompt, choice: 'yes-once' })).status, 200);
  assert.deepEqual(await poll.done, decision({ behavior: 'allow' }));
});

test('a duplicate click is refused; the poll sees exactly one decision', async () => {
  const r = await rig();
  const prompt = await r.ask(SESSION, 201);
  const clicks = Promise.all([r.answer(SESSION, { prompt, choice: 'yes-once' }), r.answer(SESSION, { prompt, choice: 'no' })]);
  await sleep(50);
  const poll = r.poll(SESSION, prompt);
  const [allow, deny] = await clicks;
  assert.deepEqual([allow.status, deny.status].sort(), [200, 409]);
  assert.deepEqual([allow, deny].find((x) => x.status === 409), NOT_SENT(409, MOVED));
  assert.deepEqual(await poll.done, decision(allow.status === 200 ? { behavior: 'allow' } : { behavior: 'deny', message: DEFAULT_DENY }));
  assert.deepEqual(await r.answer(SESSION, { prompt, choice: 'yes-once' }), NOT_SENT(409, MOVED), 'and a click after it was delivered');
  assert.deepEqual(await r.poll(SESSION, prompt).done, GONE, 'delivered once, then gone');
});

test('the paired PostToolUse closes the card; its poll gets gone', async () => {
  const r = await rig();
  const prompt = await r.ask(SESSION, 201, { id: 'tu1' });
  const poll = r.poll(SESSION, prompt);
  await sleep(30);
  await r.post(body({ tool: 'Bash', tool_use_id: 'tu1', response: {} }, SESSION, 'PostToolUse'));
  assert.deepEqual(await poll.done, GONE);
  assert.equal(view(r)?.block, undefined);
  assert.deepEqual(await r.answer(SESSION, { prompt, choice: 'yes-once' }), NOT_SENT(409, MOVED));
});

test('a parallel tool’s PostToolUse does not close the card', async () => {
  const r = await rig();
  r.live(SESSION, 201);
  await r.post(body({ tool: 'Read', tool_use_id: 'tu-other', input: { file_path: '/w/a' } }, SESSION, 'PreToolUse'));
  const prompt = await r.ask(SESSION, 201, { id: 'tu1' });
  const poll = r.poll(SESSION, prompt);
  await r.post(body({ tool: 'Read', tool_use_id: 'tu-other', response: {} }, SESSION, 'PostToolUse'));
  assert.equal(view(r)?.block?.promptId, prompt);
  assert.equal(await pending(poll.done), true, 'the poll is still held');
  assert.equal((await r.answer(SESSION, { prompt, choice: 'yes-once' })).status, 200);
  assert.deepEqual(await poll.done, decision({ behavior: 'allow' }));
});

test('a block with no matching PreToolUse closes only on the PostToolUse of that call', async () => {
  const r = await rig();
  const prompt = await r.ask(SESSION, 201, { pre: false });
  const poll = r.poll(SESSION, prompt);
  await sleep(30);
  await r.post(body({ tool: 'Read', tool_use_id: 'tu-other', response: {} }, SESSION, 'PostToolUse'));
  assert.equal(await pending(poll.done), true, 'another call leaves the card up');
  await r.post(body({ tool: 'Bash', tool_use_id: 'tu1', input: { command: 'ls' }, response: {} }, SESSION, 'PostToolUse'));
  assert.deepEqual(await poll.done, GONE);
  assert.equal(view(r)?.block, undefined);
});

test('a replayed PermissionRequest is read-only after a restart', async () => {
  const r = await rig();
  r.live(SESSION, 201, { pid: 201, status: 'waiting' });
  const prompt = await r.ask(SESSION, 201);
  const board = new DecisionBoard({ now: () => r.clock.t });
  const sessions = new LiveSessions(r.env, {
    now: () => r.clock.t,
    place: async () => ({}),
    lastReply: () => undefined,
    openPrompt: (s, p) => board.isOpen(s, p),
    promptGone: (s, p) => board.close(s, p),
    sessionGone: (s) => board.closeSession(s),
  });
  replaySessions(r.env, (line) => sessions.apply(line, { replay: true }));
  sessions.scanned(scanOutside(r.env, r.scanDeps));
  const replayed = sessions.view(SESSION);
  assert.equal(replayed?.block?.tool, 'Bash', 'the prompt is still shown');
  assert.equal(replayed?.block?.promptId, undefined, 'but without buttons');
  assert.deepEqual(await answerSession(sessions, board, SESSION, { prompt, choice: 'yes-once' }), { status: 409, error: MOVED });
});

test('a decision for a session that left is refused, and its poll gets gone', async () => {
  const r = await rig();
  const prompt = await r.ask(SESSION, 201);
  const poll = r.poll(SESSION, prompt);
  await sleep(30);
  await r.post(body({}, SESSION, 'SessionEnd'));
  assert.equal(r.sessions.live(SESSION), false);
  assert.deepEqual(await poll.done, GONE);
  assert.deepEqual(await r.answer(SESSION, { prompt, choice: 'yes-once' }), NOT_SENT(409, MOVED));
});

test('nobody polling: the answer is sent but marked needsYou; a poll that comes later still gets it and closes the card', async () => {
  const r = await rig();
  const prompt = await r.ask(SESSION, 201);
  const res = await r.answer(SESSION, { prompt, choice: 'yes-once' });
  assert.deepEqual(res, { status: 200, json: { kind: 'ok', needsYou: true, lines: [NOT_PICKED] } });
  assert.equal(view(r)?.block?.promptId, undefined, 'decided: no more buttons');
  assert.notEqual(view(r)?.block, undefined, 'but the card is still there until the hook has it');
  assert.deepEqual(await r.poll(SESSION, prompt).done, decision({ behavior: 'allow' }));
  await sleep(50);
  assert.equal(view(r)?.block, undefined, 'delivery closes the card, however late');
});

test('truncated input: yes-once is 400, no works', async () => {
  const r = await rig();
  const prompt = await r.ask(SESSION, 201, { input: { command: 'x'.repeat(5000) } });
  assert.equal(r.sessions.block(SESSION)?.truncated, true);
  assert.deepEqual(await r.answer(SESSION, { prompt, choice: 'yes-once' }), NOT_SENT(400, 'approve it in the session'));
  const poll = r.poll(SESSION, prompt);
  assert.equal((await r.answer(SESSION, { prompt, choice: 'no' })).status, 200);
  assert.deepEqual(await poll.done, decision({ behavior: 'deny', message: DEFAULT_DENY }));
});

test('ExitPlanMode: yes-once and no are 400', async () => {
  const r = await rig();
  const prompt = await r.ask(SESSION, 201, { tool: 'ExitPlanMode', input: { plan: 'do it' } });
  assert.deepEqual(await r.answer(SESSION, { prompt, choice: 'yes-once' }), NOT_SENT(400, 'approve it in the session'));
  assert.deepEqual(await r.answer(SESSION, { prompt, choice: 'no' }), NOT_SENT(400, 'approve it in the session'));
  assert.equal(r.board.isOpen(SESSION, prompt), true);
});

test('the answer route validates its input before it reads the block', async () => {
  const r = await rig();
  const prompt = await r.ask(SESSION, 201);
  const bad = async (b: unknown, status = 400) => assert.equal((await r.answer(SESSION, b)).status, status, JSON.stringify(b).slice(0, 80));
  await bad({ choice: 'yes-once' });
  await bad({ prompt, choice: '' });
  await bad({ prompt });
  await bad({ prompt, choice: 'x'.repeat(501) });
  await bad({ prompt: 'a'.repeat(33), choice: 'yes-once' });
  await bad({ prompt: 'p/../x', choice: 'yes-once' });
  await bad({ prompt, choice: 'no', message: 'x'.repeat(501) });
  await bad({ prompt, choice: 'no', message: 'two\nlines' });
  await bad({ prompt, choice: 'no', message: 'bidi ‮' });
  await bad({ prompt, choice: 'no', message: 7 });
  await bad({ prompt, choice: 'yes-once', extra: 1 });
  await bad([prompt]);
  await bad('text');
  await bad(null);
  assert.equal((await r.http('POST', `/api/sessions/${SESSION}/answer`, { browser: true, raw: '{not json' }).done).status, 400);
  assert.equal((await r.http('POST', `/api/sessions/${SESSION}/answer`, { browser: true, body: { prompt, choice: 'no' }, contentType: 'text/plain' }).done).status, 400);
  assert.equal((await r.http('POST', `/api/sessions/${SESSION}/answer`, { browser: true, raw: JSON.stringify({ prompt, choice: 'x', pad: 'x'.repeat(HOOK_BODY_MAX) }) }).done).status, 413);
  assert.equal((await r.http('POST', '/api/sessions/..%2F..%2Fetc/answer', { browser: true, body: { prompt, choice: 'no' } }).done).status, 400);
  assert.equal((await r.http('POST', '/api/sessions/%E0%A4%A/answer', { browser: true, body: { prompt, choice: 'no' } }).done).status, 400);
  assert.equal((await r.http('POST', '/api/sessions/-rf/answer', { browser: true, body: { prompt, choice: 'no' } }).done).status, 400);
  assert.equal((await r.http('GET', `/api/sessions/${SESSION}/answer`, { browser: true }).done).status, 405);
  assert.equal(r.board.isOpen(SESSION, prompt), true, 'nothing above decided anything');
  const unknown = '0a1b2c3d-0000-4000-8000-0000000000ff';
  assert.deepEqual(await r.answer(unknown, { prompt, choice: 'no' }), NOT_SENT(409, MOVED));
});

test('the answer route keeps the server’s browser rules: no origin or request header, no answer', async () => {
  const r = await rig();
  const prompt = await r.ask(SESSION, 201);
  const call = (headers: Record<string, string>) =>
    new Promise<number>((resolve, reject) => {
      const payload = JSON.stringify({ prompt, choice: 'yes-once' });
      const req = request({ host: '127.0.0.1', port: r.port, path: `/api/sessions/${SESSION}/answer`, method: 'POST', headers: { 'content-type': 'application/json', 'content-length': String(Buffer.byteLength(payload)), cookie: `maitre_key_${r.port}=${TOKEN}`, ...headers } }, (res) => {
        res.resume();
        res.on('end', () => resolve(res.statusCode ?? 0));
      });
      req.on('error', reject);
      req.end(payload);
    });
  assert.equal(await call({}), 403, 'a cookie alone');
  assert.equal(await call({ origin: 'http://evil.example', 'x-maitre-request': '1' }), 403, 'another origin');
  assert.equal(await call({ origin: `http://127.0.0.1:${r.port}` }), 403, 'no x-maitre-request');
  assert.equal(r.board.isOpen(SESSION, prompt), true);
});

test('the decision route needs the token header', async () => {
  const r = await rig();
  const prompt = await r.ask(SESSION, 201);
  const path = `/api/hook/decision?session=${SESSION}&prompt=${prompt}`;
  assert.equal((await r.http('GET', path, { token: false, browser: true }).done).status, 403, 'a cookie');
  assert.equal((await r.http('GET', `${path}&key=${TOKEN}`, { token: false }).done).status, 403, 'a key');
  assert.equal((await r.http('GET', path, { token: false }).done).status, 403, 'nothing');
  assert.equal((await r.http('POST', path, {}).done).status, 405, 'GET only');
  assert.equal(r.board.isOpen(SESSION, prompt), true);
});

test('the decision route validates session and prompt, and an unknown prompt is gone', async () => {
  const r = await rig();
  const get = (q: string) => r.http('GET', `/api/hook/decision?${q}`).done;
  assert.equal((await get(`session=${SESSION}`)).status, 400);
  assert.equal((await get(`prompt=abc`)).status, 400);
  assert.equal((await get(`session=..%2Fx&prompt=abc`)).status, 400);
  assert.equal((await get(`session=-rf&prompt=abc`)).status, 400);
  assert.equal((await get(`session=${SESSION}&prompt=${'a'.repeat(33)}`)).status, 400);
  assert.equal((await get(`session=${SESSION}&prompt=a%2Fb`)).status, 400);
  assert.deepEqual(await get(`session=${SESSION}&prompt=nope`), GONE);
});

test('a poll holds for the lounge’s hold, ends with wait, and a client that left does not eat the decision', async () => {
  const r = await rig({}, 300);
  const prompt = await r.ask(SESSION, 201);
  const t0 = Date.now();
  const held = await r.poll(SESSION, prompt).done;
  assert.deepEqual(held, { status: 200, json: { kind: 'wait' } });
  assert.ok(Date.now() - t0 >= 250, `held ${Date.now() - t0} ms`);

  const closedSeen: Promise<void>[] = [];
  const hold = r.board.poll.bind(r.board);
  r.board.poll = (session, id, closed) => {
    closedSeen.push(closed);
    return hold(session, id, closed);
  };
  const dying = r.poll(SESSION, prompt);
  dying.done.catch(() => undefined);
  await until(() => closedSeen.length === 1);
  dying.abort();
  assert.equal(await Promise.race([closedSeen[0]!.then(() => true), sleep(2_000).then(() => false)]), true, 'the route resolves `closed` when the client leaves');
  await sleep(250);
  const click = r.answer(SESSION, { prompt, choice: 'yes-once' });
  await sleep(50);
  assert.deepEqual(await r.poll(SESSION, prompt).done, decision({ behavior: 'allow' }), 'the decision was not spent on the connection that left');
  assert.deepEqual((await click).json, { kind: 'ok', lines: ['answered'] });
});

test('a prompt that closes after the click: the click says needsYou and the hook is never handed the decision', async () => {
  const r = await rig();
  const prompt = await r.ask(SESSION, 201, { id: 'tu1' });
  const click = r.answer(SESSION, { prompt, choice: 'yes-once' });
  await until(() => !r.board.isOpen(SESSION, prompt));
  await r.post(body({ tool: 'Bash', tool_use_id: 'tu1', response: {} }, SESSION, 'PostToolUse'));
  assert.deepEqual(await click, { status: 200, json: { kind: 'ok', needsYou: true, lines: [NOT_PICKED] } });
  assert.deepEqual(await r.poll(SESSION, prompt).done, GONE);
});

test('the plugin hook and the lounge agree end to end', async () => {
  const r = await rig({}, 400);
  r.live(SESSION, 301);
  const box = tmp('maitre-hook-e2e-');
  mkdirSync(join(box, 'cfg', 'maitre'), { recursive: true });
  mkdirSync(r.env.MAITRE_HOME!, { recursive: true });
  writeFileSync(join(box, 'cfg', 'maitre', 'runtime.json'), JSON.stringify({ v: 1, node: process.execPath, maitreHome: r.env.MAITRE_HOME }, null, 2) + '\n', { mode: 0o600 });
  writeFileSync(join(r.env.MAITRE_HOME!, 'lounge.json'), JSON.stringify({ port: r.port, token: TOKEN, pid: process.pid }), { mode: 0o600 });
  const child = spawn('sh', [join(ROOT, 'plugin', 'hooks', 'run.sh')], {
    cwd: box,
    env: { PATH: process.env.PATH ?? '', HOME: box, XDG_CONFIG_HOME: join(box, 'cfg'), CLAUDE_CODE_ENTRYPOINT: 'cli' },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  const out: string[] = [];
  child.stdout.setEncoding('utf8').on('data', (c: string) => out.push(c));
  const exited = new Promise<number | null>((ok) => child.on('close', ok));
  after(() => void child.kill('SIGKILL'));
  child.stdin.end(JSON.stringify({ session_id: SESSION, hook_event_name: 'PermissionRequest', tool_name: 'Bash', tool_input: { command: 'ls' }, cwd: CWD, permission_mode: 'default' }));

  let prompt: string | undefined;
  for (let i = 0; i < 100 && prompt === undefined; i++) {
    prompt = view(r)?.block?.promptId;
    if (prompt === undefined) await sleep(50);
  }
  assert.ok(prompt, 'the hook posted its PermissionRequest and got a prompt id');
  assert.deepEqual(await r.answer(SESSION, { prompt, choice: 'yes-once' }), { status: 200, json: { kind: 'ok', lines: ['answered'] } });
  assert.equal(await exited, 0);
  assert.equal(out.join(''), JSON.stringify({ hookSpecificOutput: { hookEventName: 'PermissionRequest', decision: { behavior: 'allow' } } }));
  assert.equal(view(r)?.block, undefined);
});

const HERDR_SOCK = '/h/.config/herdr/sessions/maitre-other/herdr.sock';
const sockets: Server[] = [];
after(() => {
  for (const s of sockets) s.close();
});

async function peer(): Promise<{ path: string; got: string[] }> {
  const path = join(tmp('mt-peer-'), 's');
  const got: string[] = [];
  const server = createServer((c) => {
    c.setEncoding('utf8');
    c.on('data', (d: string) => got.push(d));
    c.on('error', () => {});
  });
  sockets.push(server);
  await new Promise<void>((ok) => server.listen(path, ok));
  return { path, got };
}

const openPost = (r: Rig, session: string, b: unknown = {}) => r.http('POST', `/api/sessions/${session}/open`, { browser: true, body: b }).done;
const messagePost = (r: Rig, session: string, b: unknown) => r.http('POST', `/api/sessions/${session}/message`, { browser: true, body: b }).done;

test('open is refused for a session with no verified backend', async () => {
  const spawned: unknown[] = [];
  const r = await rig({}, 1_000, { spawnTerminal: () => void spawned.push(1) });
  r.live(SESSION, 301);
  r.scan();
  assert.deepEqual(await openPost(r, SESSION), NOT_SENT(409, 'cannot open this session from the lounge'));
  assert.deepEqual(await openPost(r, '0a1b2c3d-0000-4000-8000-0000000000ff'), NOT_SENT(409, 'not running'), 'a session the lounge does not know');
  await r.post(body({ reason: 'other' }, SESSION, 'SessionEnd'));
  assert.deepEqual(await openPost(r, SESSION), NOT_SENT(409, 'not running'), 'a session that left');
  assert.deepEqual(spawned, []);
});

test('open replies {kind: ok} when the backend opens it (herdr)', async () => {
  const sb = herdrSandbox();
  const fb = fakeBin();
  try {
    fb.add('x-terminal-emulator');
    sb.setState({ next: 3, workspaces: { w2: { label: 'x' } }, panes: { 'w2:p1': { ws: 'w2', agent: 'idle' } } });
    const spawned: { cmd: string; args: string[] }[] = [];
    const r = await rig({}, 1_000, { env: { DISPLAY: ':99', PATH: [fb.bin, sb.bin].join(delimiter) }, spawnTerminal: (c) => void spawned.push(c) });
    r.live(SESSION, 302);
    r.procs[302] = info({ env: { HERDR_PANE_ID: 'w2:p1', HERDR_SOCKET_PATH: HERDR_SOCK } });
    r.scan();
    assert.deepEqual(await openPost(r, SESSION), { status: 200, json: { kind: 'ok' } });
    assert.equal(spawned.length, 1);
    assert.deepEqual(spawned[0]!.args.slice(-2), ['--session', 'maitre-other']);
    const log = readFileSync(sb.log, 'utf8').trim().split('\n').map((l) => JSON.parse(l) as string[]);
    assert.deepEqual(log.at(-1), ['--session', 'maitre-other', 'tab', 'focus', 'w2:t1']);
    sb.setState({ next: 1, workspaces: {}, panes: {} });
    assert.deepEqual(await openPost(r, SESSION), NOT_SENT(409, 'not running'), 'the pane is gone');
    assert.equal(spawned.length, 1);
  } finally {
    fb.cleanup();
    sb.restore();
  }
});

test('open replies {kind: ok} when the backend opens it (tmux)', async () => {
  const fb = fakeBin();
  try {
    fb.add('x-terminal-emulator');
    fb.add('tmux');
    const spawned: { cmd: string; args: string[] }[] = [];
    const r = await rig({}, 1_000, { env: { DISPLAY: ':99', PATH: fb.bin }, spawnTerminal: (c) => void spawned.push(c) });
    const tsock = (await peer()).path;
    r.live(SESSION, 303);
    r.procs[303] = info({ env: { TMUX: `${tsock},77,0`, TMUX_PANE: '%3' } });
    r.scan();
    assert.deepEqual(await openPost(r, SESSION), { status: 200, json: { kind: 'ok' } });
    assert.deepEqual(fb.calls('tmux').map((c) => c[2]), ['select-window', 'select-pane']);
    assert.deepEqual(spawned[0]!.args.slice(1), ['tmux', '-S', tsock, 'attach-session', '-t', '%3']);
  } finally {
    fb.cleanup();
  }
});

// A session in a tmux pane of the fake tmux, idle, with the box empty; the follow-up's clock and transcript are the test's.
interface Typing {
  r: Rig;
  fx: FakeTmux;
  sock: string;
  transcript: string;
  // What each sleep of the confirmation does (it runs once per poll).
  onSleep: (n: number) => void | Promise<void>;
  sleeps: number;
}

const SIGN_OFF = 'ok, go ahead with the second option';

async function typing(opts: { session?: string; pid?: number; entry?: Partial<Parameters<typeof writeEntry>[1]>; confirmMs?: number } = {}): Promise<Typing> {
  const session = opts.session ?? SESSION;
  const pid = opts.pid ?? 501;
  const fx = fakeTmux();
  fx.setScreen(box());
  fakes.push(fx);
  const sock = (await peer()).path;
  const t: Typing = { r: undefined as never, fx, sock, transcript: '', onSleep: () => {}, sleeps: 0 };
  t.r = await rig({ actions: (f) => actionsFor(f) }, 1_000, {
    env: { PATH: fx.bin },
    transcript: () => t.transcript,
    followUp: { confirmMs: opts.confirmMs ?? 1_000, pollMs: 100, sleep: async () => void (await t.onSleep(t.sleeps++)) },
  });
  // The session's own file under the Claude config dir's projects folder: the only place a follow-up reads.
  t.transcript = ownTranscriptFile(t.r, session);
  writeFileSync(t.transcript, JSON.stringify({ type: 'user', origin: { kind: 'human' }, message: { role: 'user', content: 'an earlier message' } }) + '\n');
  t.r.live(session, pid, { pid, ...opts.entry });
  t.r.procs[pid] = onPane(pid, { TMUX: `${sock},77,0`, TMUX_PANE: '%3' });
  fx.setPane('/dev/pts/7', pid);
  assert.equal((await t.r.post(body({}, session))).status, 200);
  t.r.scan();
  return t;
}

function ownTranscriptFile(r: Rig, session: string): string {
  const dir = join(r.env.CLAUDE_CONFIG_DIR!, 'projects', '-w-api');
  mkdirSync(dir, { recursive: true });
  return join(dir, `${session}.jsonl`);
}

const fakes: FakeTmux[] = [];
after(() => {
  for (const f of fakes) f.cleanup();
});

const humanLine = (text: string): string => JSON.stringify({ type: 'user', origin: { kind: 'human' }, promptSource: 'typed', message: { role: 'user', content: text } }) + '\n';
// What reached the pane: a loaded buffer (deleted again on a refusal) is not.
const keystrokes = (fx: FakeTmux): string[] => fx.subs().filter((s) => ['paste-buffer', 'send-keys'].includes(s));

test('message types the text into the session’s own tmux pane and says the session received it', async () => {
  const t = await typing();
  t.onSleep = () => appendFileSync(t.transcript, humanLine(SIGN_OFF));
  assert.deepEqual(await messagePost(t.r, SESSION, { text: SIGN_OFF }), { status: 200, json: { kind: 'ok', lines: [TYPED] } });
  const calls = t.fx.calls();
  assert.deepEqual(calls.map((c) => c.argv.slice(0, 3)), [
    ['-S', t.sock, 'load-buffer'],
    ['-S', t.sock, 'capture-pane'],
    ['-S', t.sock, 'display-message'],
    ['-S', t.sock, 'paste-buffer'],
    ['-S', t.sock, 'capture-pane'],
    ['-S', t.sock, 'display-message'],
    ['-S', t.sock, 'send-keys'],
  ]);
  assert.equal(calls[0]!.stdin, SIGN_OFF);
  assert.deepEqual(calls[6]!.argv.slice(3), ['-t', '%3', 'Enter']);
  assert.ok(!calls.some((c) => c.argv.some((a) => a.includes('go ahead'))), 'the text is in no argv');
});

test('message is confirmed by the transcript alone: a UserPromptSubmit (which carries no prompt) is not proof, so the reply says check the session', async () => {
  const t = await typing();
  t.onSleep = async () => void (await t.r.post(body({}, SESSION, 'UserPromptSubmit')));
  assert.deepEqual(await messagePost(t.r, SESSION, { text: SIGN_OFF }), { status: 200, json: { kind: 'ok', lines: [TYPED_UNCONFIRMED] } });

  const quiet = await typing({ session: '0a1b2c3d-0000-4000-8000-000000000002', pid: 502 });
  assert.deepEqual(await messagePost(quiet.r, '0a1b2c3d-0000-4000-8000-000000000002', { text: SIGN_OFF }), { status: 200, json: { kind: 'ok', lines: [TYPED_UNCONFIRMED] } });
  assert.deepEqual(keystrokes(quiet.fx), ['paste-buffer', 'send-keys'], 'Enter was pressed once');
});

test('message refuses with 409 and types nothing while the session is busy, waits on you, or shows a block', async () => {
  const busy = await typing({ entry: { status: 'busy' } });
  assert.deepEqual(await messagePost(busy.r, SESSION, { text: 'hi' }), NOT_SENT(409, REFUSE_BUSY));
  const waiting = await typing({ session: '0a1b2c3d-0000-4000-8000-000000000002', pid: 502, entry: { status: 'waiting', waitingFor: 'permission prompt' } });
  assert.deepEqual(await messagePost(waiting.r, '0a1b2c3d-0000-4000-8000-000000000002', { text: 'hi' }), NOT_SENT(409, REFUSE_WAITING));
  const blocked = await typing({ session: '0a1b2c3d-0000-4000-8000-000000000003', pid: 503 });
  await blocked.r.ask('0a1b2c3d-0000-4000-8000-000000000003', 503);
  blocked.r.scan();
  assert.deepEqual(await messagePost(blocked.r, '0a1b2c3d-0000-4000-8000-000000000003', { text: 'hi' }), NOT_SENT(409, REFUSE_WAITING));
  for (const t of [busy, waiting, blocked]) assert.deepEqual(keystrokes(t.fx), [], 'no keystroke');
});

test('message refuses, with the reason, a draft on the prompt, a pane in a mode, and the texts that would run or submit early', async () => {
  const t = await typing();
  t.fx.setScreen(box('half a sentence'));
  assert.deepEqual(await messagePost(t.r, SESSION, { text: 'hi' }), NOT_SENT(409, REFUSE_DRAFT));
  t.fx.setScreen(box());
  t.fx.setInMode('1');
  assert.deepEqual(await messagePost(t.r, SESSION, { text: 'hi' }), NOT_SENT(409, REFUSE_IN_MODE));
  t.fx.setInMode('0');
  assert.deepEqual(await messagePost(t.r, SESSION, { text: '!echo hi' }), NOT_SENT(400, REFUSE_BANG));
  assert.deepEqual(await messagePost(t.r, SESSION, { text: '/compact' }), NOT_SENT(400, REFUSE_SLASH));
  assert.deepEqual(await messagePost(t.r, SESSION, { text: 'ends with a slash\\' }), NOT_SENT(400, REFUSE_BACKSLASH));
  assert.equal((await messagePost(t.r, SESSION, { text: 'one\rtwo' })).status, 400);
  assert.deepEqual(keystrokes(t.fx), []);
});

test('message: a desktop session, a plain terminal and two live processes get 409 and nothing is typed', async () => {
  const fx = fakeTmux();
  fakes.push(fx);
  const r = await rig({ actions: (f) => actionsFor(f) }, 1_000, { env: { PATH: fx.bin } });
  const sock = (await peer()).path;
  const desktop = '0a1b2c3d-0000-4000-8000-000000000004';
  r.live(desktop, 511, { pid: 511, entrypoint: 'claude-desktop' });
  r.procs[511] = info({ env: { TMUX: `${sock},77,0`, TMUX_PANE: '%3' } });
  const plain = '0a1b2c3d-0000-4000-8000-000000000005';
  r.live(plain, 512);
  const twice = '0a1b2c3d-0000-4000-8000-000000000006';
  r.live(twice, 513, { pid: 513 });
  r.live(twice, 514, { pid: 514 });
  r.procs[513] = r.procs[514] = info({ env: { TMUX: `${sock},77,0`, TMUX_PANE: '%3' } });
  for (const id of [desktop, plain, twice]) assert.equal((await r.post(body({}, id))).status, 200);
  r.scan();
  for (const id of [desktop, plain, twice]) {
    assert.deepEqual(await messagePost(r, id, { text: 'hi' }), NOT_SENT(409, CANNOT_MESSAGE), id);
    assert.equal(r.sessions.view(id)?.outside?.message, undefined, 'the panel is not offered the field');
  }
  assert.deepEqual(await messagePost(r, '0a1b2c3d-0000-4000-8000-0000000000ff', { text: 'hi' }), NOT_SENT(409, 'not running'));
  assert.deepEqual(fx.calls(), []);
});

test('message is offered to a tmux session and a herdr session, and to nothing else', async () => {
  const t = await typing();
  assert.equal(t.r.sessions.view(SESSION)?.outside?.message, true);
});

test('message: a client cannot choose the pane, the socket or the path, and a second message waits for the first', async () => {
  const t = await typing();
  for (const extra of [{ pane: '%9' }, { socket: t.sock }, { path: '/tmp/x.sock' }, { command: true }]) assert.equal((await messagePost(t.r, SESSION, { text: 'hi', ...extra })).status, 400, JSON.stringify(extra));
  assert.deepEqual(t.fx.calls(), [], 'nothing was called for any of them');
  let release: () => void = () => {};
  const held = new Promise<void>((ok) => (release = ok));
  t.onSleep = () => held;
  const first = messagePost(t.r, SESSION, { text: 'first' });
  while (t.sleeps === 0) await new Promise((ok) => setTimeout(ok, 10));
  assert.deepEqual(await messagePost(t.r, SESSION, { text: 'second' }), NOT_SENT(409, TWO_AT_ONCE));
  release();
  assert.equal((await first).status, 200);
  assert.equal(t.fx.calls().filter((c) => c.argv[2] === 'load-buffer').length, 1, 'only the first was typed');
  assert.ok(t.fx.calls().every((c) => c.argv.includes('%3') || c.argv[2] === 'load-buffer'), 'always the registry’s pane');
});

test('message on herdr types with send-text in the session the socket names, then Enter; a blocked agent refuses', async () => {
  const sb = herdrSandbox();
  try {
    sb.setState({ next: 3, workspaces: { w2: { label: 'x' } }, panes: { 'w2:p1': { ws: 'w2', agent: 'idle', echo: true, shellPid: 521 } } } as never);
    let transcript = '';
    const r = await rig({ actions: (f) => actionsFor(f) }, 1_000, { transcript: () => transcript, followUp: { confirmMs: 1_000, pollMs: 100, sleep: async () => void appendFileSync(transcript, humanLine('hello there')) } });
    transcript = ownTranscriptFile(r, SESSION);
    writeFileSync(transcript, '');
    r.live(SESSION, 521);
    r.procs[521] = onPane(521, { HERDR_PANE_ID: 'w2:p1', HERDR_SOCKET_PATH: HERDR_SOCK });
    assert.equal((await r.post(body({}))).status, 200);
    r.scan();
    assert.equal(r.sessions.view(SESSION)?.outside?.message, true);
    assert.deepEqual(await messagePost(r, SESSION, { text: 'hello there' }), { status: 200, json: { kind: 'ok', lines: [TYPED] } });
    const log = readFileSync(sb.log, 'utf8').trim().split('\n').map((l) => JSON.parse(l) as string[]);
    const sent = log.find((a) => a[3] === 'send-text')!;
    assert.deepEqual(sent, ['--session', 'maitre-other', 'pane', 'send-text', 'w2:p1', 'hello there']);
    assert.deepEqual(log.at(-1), ['--session', 'maitre-other', 'pane', 'send-keys', 'w2:p1', 'enter']);
    sb.setState({ next: 3, workspaces: { w2: { label: 'x' } }, panes: { 'w2:p1': { ws: 'w2', agent: 'blocked', echo: true, shellPid: 521 } } } as never);
    assert.deepEqual(await messagePost(r, SESSION, { text: 'again' }), NOT_SENT(409, REFUSE_WAITING));
  } finally {
    sb.restore();
  }
});

test('message is the browser’s alone: the token, in the header or in ?key=, gets 403 and types nothing', async () => {
  const t = await typing();
  const res = await t.r.http('POST', `/api/sessions/${SESSION}/message`, { body: { text: SIGN_OFF } }).done;
  assert.equal(res.status, 403);
  const port = t.r.port;
  const byKey = await t.r.http('POST', `/api/sessions/${SESSION}/message?key=${TOKEN}`, { token: false, body: { text: SIGN_OFF } }).done;
  assert.equal(byKey.status, 403, 'the token in ?key= without the page’s headers');
  const keyAsPage = await new Promise<number>((resolve, reject) => {
    const payload = JSON.stringify({ text: SIGN_OFF });
    const req = request({ host: '127.0.0.1', port, path: `/api/sessions/${SESSION}/message?key=${TOKEN}`, method: 'POST', headers: { 'content-type': 'application/json', 'content-length': String(Buffer.byteLength(payload)), origin: `http://127.0.0.1:${port}`, 'x-maitre-request': '1' } }, (res) => {
      res.resume();
      res.on('end', () => resolve(res.statusCode ?? 0));
    });
    req.on('error', reject);
    req.end(payload);
  });
  assert.equal(keyAsPage, 403, 'the token in ?key=, even with the page’s headers: only the cookie or a ticket');
  assert.deepEqual(t.fx.calls(), [], 'no tmux call');
});

test('message: two sessions on one pane never type into it at once', async () => {
  const t = await typing();
  const other = '0a1b2c3d-0000-4000-8000-000000000007';
  t.r.live(other, 507, { pid: 507 });
  t.r.procs[507] = onPane(507, { TMUX: `${t.sock},77,0`, TMUX_PANE: '%3' });
  assert.equal((await t.r.post(body({}, other))).status, 200);
  t.r.scan();
  let release: () => void = () => {};
  const held = new Promise<void>((ok) => (release = ok));
  t.onSleep = () => held;
  const first = messagePost(t.r, SESSION, { text: 'first' });
  while (t.sleeps === 0) await new Promise((ok) => setTimeout(ok, 10));
  assert.deepEqual(await messagePost(t.r, other, { text: 'second' }), NOT_SENT(409, TWO_AT_ONCE));
  release();
  assert.equal((await first).status, 200);
});

test('the message and open routes validate their input and keep the server’s browser rules', async () => {
  const t = await typing();
  const r = t.r;
  t.onSleep = () => appendFileSync(t.transcript, humanLine('x'.repeat(2000)));
  const bad = async (b: unknown) => assert.equal((await messagePost(r, SESSION, b)).status, 400, JSON.stringify(b)?.slice(0, 60));
  for (const b of [{}, { text: '' }, { text: '   ' }, { text: 5 }, { text: 'x'.repeat(2001) }, { text: 'a\x1b[2Jb' }, { text: 'bidi ‮' }, [], 'text', null]) await bad(b);
  assert.equal((await messagePost(r, SESSION, { text: 'x'.repeat(2000) })).status, 200, 'the cap is 2000 characters');
  for (const kind of ['message', 'open']) {
    const path = `/api/sessions/${SESSION}/${kind}`;
    assert.equal((await r.http('POST', path, { browser: true, raw: '{not json' }).done).status, 400, `${kind}: not JSON`);
    assert.equal((await r.http('POST', path, { browser: true, body: { text: 'x' }, contentType: 'text/plain' }).done).status, 400, `${kind}: not a JSON content-type`);
    assert.equal((await r.http('POST', path, { browser: true, raw: JSON.stringify({ text: 'x', pad: 'x'.repeat(HOOK_BODY_MAX) }) }).done).status, 413, `${kind}: too long`);
    assert.equal((await r.http('GET', path, { browser: true }).done).status, 405, `${kind}: POST only`);
    assert.equal((await r.http('POST', `/api/sessions/-rf/${kind}`, { browser: true, body: {} }).done).status, 400, `${kind}: an id that is not a session id`);
    assert.equal((await r.http('POST', `/api/sessions/..%2F..%2Fetc/${kind}`, { browser: true, body: {} }).done).status, 400, `${kind}: an encoded path`);
    const call = (headers: Record<string, string>) =>
      new Promise<number>((resolve, reject) => {
        const payload = JSON.stringify(kind === 'open' ? {} : { text: 'x' });
        const req = request({ host: '127.0.0.1', port: r.port, path, method: 'POST', headers: { 'content-type': 'application/json', 'content-length': String(Buffer.byteLength(payload)), cookie: `maitre_key_${r.port}=${TOKEN}`, ...headers } }, (res) => {
          res.resume();
          res.on('end', () => resolve(res.statusCode ?? 0));
        });
        req.on('error', reject);
        req.end(payload);
      });
    assert.equal(await call({}), 403, `${kind}: a cookie alone`);
    assert.equal(await call({ origin: 'http://evil.example', 'x-maitre-request': '1' }), 403, `${kind}: another origin`);
    assert.equal(await call({ origin: `http://127.0.0.1:${r.port}` }), 403, `${kind}: no x-maitre-request`);
  }
  assert.equal(t.fx.calls().filter((c) => c.argv[2] === 'load-buffer').length, 1, 'only the one valid message was typed');
});

// --- GET /api/sessions/<id>/conversation

const said = (who: 'user' | 'assistant', content: unknown, extra: Record<string, unknown> = {}) => ({ type: who, message: { role: who, content }, ...extra });
const convoGet = (r: Rig, session: string, o: Http = { browser: true }) => r.http('GET', `/api/sessions/${session}/conversation`, o).done;
const projectsOf = (r: Rig) => join(r.home, '.claude', 'projects');

// A session the store knows and the registry lists live.
async function liveSession(r: Rig, session = SESSION, pid = 301): Promise<void> {
  r.live(session, pid);
  assert.equal((await r.post(body({}, session))).status, 200);
  r.scan();
}

test('conversation: the transcript is found once, kept, and found again only once its file is gone', async () => {
  const r = await rig();
  await liveSession(r);
  writeTranscript(projectsOf(r), '-w-api', SESSION, [said('user', 'first home')]);
  const first = await convoGet(r, SESSION);
  assert.deepEqual((first.json as { turns: { text: string }[] }).turns.map((t) => t.text), ['first home']);
  writeTranscript(projectsOf(r), '-w-copy', SESSION, [said('user', 'a copy')]);
  const kept = await convoGet(r, SESSION);
  assert.deepEqual((kept.json as { turns: { text: string }[] }).turns.map((t) => t.text), ['first home'], 'the path found first is kept, a copy elsewhere does not move it');
  rmSync(join(projectsOf(r), '-w-api', `${SESSION}.jsonl`));
  const moved = await convoGet(r, SESSION);
  assert.deepEqual((moved.json as { turns: { text: string }[] }).turns.map((t) => t.text), ['a copy'], 'once gone, looked for again');
  writeTranscript(projectsOf(r), '-w-api', SESSION, [said('user', 'back')]);
  rmSync(join(projectsOf(r), '-w-copy', `${SESSION}.jsonl`));
  writeTranscript(projectsOf(r), '-w-two', SESSION, [said('user', 'two')]);
  const ambiguous = await convoGet(r, SESSION);
  assert.deepEqual((ambiguous.json as { turns: unknown[] }).turns, [], 'two copies on a fresh look: none is taken');
});

test('conversation: a bad, unknown or not-live session id reads no transcript', async () => {
  const reads: string[] = [];
  const r = await rig({}, 1_000, { transcript: (s) => (reads.push(s), undefined) });
  await liveSession(r);
  for (const bad of ['..%2F..%2Fetc', '-rf', '%E0%A4%A', 'a%20b']) assert.equal((await convoGet(r, bad)).status, 400, bad);
  const unknown = await convoGet(r, 'unknown-session');
  assert.equal(unknown.status, 404);
  assert.deepEqual(Object.keys(unknown.json as object), ['kind', 'message']);
  assert.deepEqual(reads, [], 'nothing was looked for yet');
  // Known to the store, but the registry no longer lists it live.
  const gone = '0a1b2c3d-0000-4000-8000-000000000002';
  r.live(gone, 302);
  assert.equal((await r.post(body({}, gone))).status, 200);
  r.procs[302] = info({ start: '999' });
  const notLive = await convoGet(r, gone);
  assert.equal(notLive.status, 409);
  assert.deepEqual(notLive.json, { kind: 'error', message: 'not running' });
  assert.deepEqual(reads, [], 'a session the registry does not list live reads nothing');
  await convoGet(r, SESSION);
  assert.deepEqual(reads, [SESSION], 'only a live session is looked up, by its id');
});

test('conversation: a live session answers its own transcript, with a tool line between the turns', async () => {
  const r = await rig();
  await liveSession(r);
  const empty = await convoGet(r, SESSION);
  assert.deepEqual(empty, { status: 200, json: { turns: [] } }, 'no transcript yet');
  writeTranscript(projectsOf(r), '-w-api', SESSION, [
    said('user', 'fix the bug'),
    said('assistant', [{ type: 'text', text: 'reading it' }, { type: 'tool_use', name: 'Read', input: { file_path: '/w/api/a.ts' } }]),
    said('user', [{ type: 'tool_result', content: 'secret file contents' }]),
    said('assistant', [{ type: 'tool_use', name: 'Bash', input: { command: `echo ${'x'.repeat(200)}` } }]),
    said('assistant', [{ type: 'text', text: 'fixed' }]),
  ]);
  writeTranscript(projectsOf(r), '-w-api', 'another-session', [said('user', 'not mine')]);
  const res = await convoGet(r, SESSION);
  assert.equal(res.status, 200);
  const turns = (res.json as { turns: { who: string; text: string }[] }).turns;
  assert.deepEqual(turns.map((t) => t.who), ['user', 'assistant', 'tool', 'tool', 'assistant']);
  assert.deepEqual(turns[2], { who: 'tool', text: 'Read /w/api/a.ts' });
  assert.equal(turns[3]!.text, 'Bash echo …', 'a command shows its program and a plain first word only');
  assert.ok(!JSON.stringify(res.json).includes('secret file contents') && !JSON.stringify(res.json).includes('not mine'));
});

test('conversation: the same caps and filtering as a room\'s', async () => {
  const r = await rig();
  await liveSession(r);
  const many = Array.from({ length: 40 }, (_, i) => said(i % 2 ? 'assistant' : 'user', `turn ${i} ${'é'.repeat(300)}`));
  writeTranscript(projectsOf(r), '-w-api', SESSION, [
    said('user', 'the very first ask'),
    ...many,
    said('user', 'a command caveat', { isMeta: true }),
    said('assistant', 'a subagent turn', { isSidechain: true }),
    said('assistant', [{ type: 'text', text: 'all <b>done</b>‮ here\u0007' }]),
    said('user', `${'x'.repeat(5000)} the end`),
  ]);
  const res = await convoGet(r, SESSION);
  assert.equal(res.status, 200);
  const turns = (res.json as { turns: { who: string; text: string }[] }).turns;
  const last = turns.at(-1)!;
  assert.ok(last.text.startsWith('…') && last.text.endsWith(' the end') && Buffer.byteLength(last.text) <= 2048);
  assert.deepEqual(turns.at(-2), { who: 'assistant', text: 'all <b>done</b>? here?' });
  const total = turns.reduce((n, t) => n + Buffer.byteLength(t.text), 0);
  assert.ok(total <= 8192 && total > 6000, `${total} bytes`);
  assert.ok(!turns.some((t) => /first ask|caveat|subagent/.test(t.text)));
});

test('conversation: a path, a pane or a transcript sent by the client is ignored', async () => {
  const r = await rig();
  await liveSession(r);
  const elsewhere = join(tmp('maitre-elsewhere-'), `${SESSION}.jsonl`);
  writeFileSync(elsewhere, JSON.stringify(said('user', 'FROM ELSEWHERE')) + '\n');
  writeTranscript(projectsOf(r), '-w-api', SESSION, [said('user', 'the real one')]);
  for (const q of [`?path=${encodeURIComponent(elsewhere)}`, `?transcript=${encodeURIComponent(elsewhere)}&session=other&cwd=/etc`]) {
    const res = await r.http('GET', `/api/sessions/${SESSION}/conversation${q}`, { browser: true }).done;
    assert.deepEqual(res.json, { turns: [{ who: 'user', text: 'the real one' }] }, q);
  }
  // A transcript line cannot point the lounge at another file either: a link out of the projects folder is not read.
  rmSync(join(projectsOf(r), '-w-api', `${SESSION}.jsonl`));
  symlinkSync(elsewhere, join(projectsOf(r), '-w-api', `${SESSION}.jsonl`));
  assert.deepEqual((await convoGet(r, SESSION)).json, { turns: [] });
});

test('conversation: GET only, and read like the other lounge reads (token header, or the cookie with x-maitre-request)', async () => {
  const r = await rig();
  await liveSession(r);
  writeTranscript(projectsOf(r), '-w-api', SESSION, [said('user', 'hello')]);
  const want = { turns: [{ who: 'user', text: 'hello' }] };
  assert.deepEqual((await convoGet(r, SESSION)).json, want, 'browser');
  assert.deepEqual((await convoGet(r, SESSION, {})).json, want, 'the token header');
  assert.equal((await r.http('POST', `/api/sessions/${SESSION}/conversation`, { browser: true, body: {} }).done).status, 405);
  const call = (headers: Record<string, string>) =>
    new Promise<number>((resolve, reject) => {
      const req = request({ host: '127.0.0.1', port: r.port, path: `/api/sessions/${SESSION}/conversation`, method: 'GET', headers: { cookie: `maitre_key_${r.port}=${TOKEN}`, ...headers } }, (res) => {
        res.resume();
        res.on('end', () => resolve(res.statusCode ?? 0));
      });
      req.on('error', reject);
      req.end();
    });
  assert.equal(await call({}), 403, 'a cookie alone');
  assert.equal(await call({ 'x-maitre-request': '1' }), 200, 'the cookie with x-maitre-request');
  assert.equal(await call({ origin: 'http://evil.example', 'x-maitre-request': '1' }), 403, 'another origin');
});

// --- a room whose backend cannot type (§6.15.3) -------------------------------------------------

const TERMINAL = { terminal: { platform: 'linux', run: 'r1' } };

// The room's record and the two lines its hook wrote for one prompt.
function roomAsks(r: Rig, over: { handle?: object; tool?: string; input?: unknown; id?: string; prompt?: string } = {}): void {
  const { handle = TERMINAL, tool = 'mcp__x__send', input = { to: 'a' }, id = 'tu1', prompt = 'p1' } = over;
  const dir = roomDir('api', r.env);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'room.json'), JSON.stringify({ room: 'api', kind: 'scratch', dir, ...handle }));
  const base = { v: 1, ts: 1, room: 'api', session: SESSION, tool, tool_use_id: id, input };
  for (const l of [{ ...base, event: 'PreToolUse' }, { ...base, event: 'PermissionRequest', tool_use_id: undefined, prompt_id: prompt }]) appendFileSync(join(dir, 'events.jsonl'), `${JSON.stringify(l)}\n`);
}
const roomPrompt = (r: Rig, prompt = 'p1', room = 'api') => r.post({ room, prompt });
const roomPoll = (r: Rig, prompt = 'p1', o: Http = {}) => r.http('GET', `/api/hook/decision?room=api&prompt=${prompt}`, o);
const answered = (r: Rig): HookLine[] => readFileSync(join(roomDir('api', r.env), 'events.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l) as HookLine).filter((l) => l.event === 'MaitreAnswered');

test("a room's prompt is answered through its hook, for any tool, with no screen read", async () => {
  const r = await rig();
  roomAsks(r);
  assert.deepEqual((await roomPrompt(r)).json, { kind: 'ok', prompt: 'p1' });
  assert.deepEqual(r.ids(), [], 'a room is no session');
  const poll = roomPoll(r);
  const result = answerRoom('api', { toolUseId: 'tu1', choice: 'yes-once' }, r.env);
  assert.deepEqual((await poll.done).json, { kind: 'decision', decision: { behavior: 'allow' } });
  assert.deepEqual(await result, { ok: true, lines: ['api: approved its mcp__x__send once'] });
  assert.equal(answered(r)[0]!.tool_use_id, 'tu1');
});

test("a room's No and a single question's option reach its hook", async () => {
  const cases: [Parameters<typeof roomAsks>[1], string, object][] = [
    [{}, 'no', { behavior: 'deny', message: DEFAULT_DENY }],
    [{ tool: 'AskUserQuestion', input: { questions: [{ question: 'Env?', options: [{ label: 'dev' }, { label: 'prod' }] }] } }, 'prod', { behavior: 'answer', label: 'prod' }],
  ];
  for (const [over, choice, decision] of cases) {
    const r = await rig();
    roomAsks(r, over);
    await roomPrompt(r);
    const poll = roomPoll(r);
    const result = answerRoom('api', { toolUseId: 'tu1', choice }, r.env);
    assert.deepEqual((await poll.done).json, { kind: 'decision', decision });
    assert.equal((await result).ok, true);
  }
});

test("a room's answer is refused when no hook waits for it, the choice is not offered or the tool needs its window", async () => {
  const r = await rig();
  roomAsks(r);
  assert.deepEqual(await answerRoom('api', { toolUseId: 'tu1', choice: 'yes-once' }, r.env), { ok: false, reason: NOT_WAITING, needsYou: true });
  await roomPrompt(r);
  assert.equal((await answerRoom('api', { toolUseId: 'tu1', choice: 'always' }, r.env)).ok, false);
  assert.equal((await answerRoom('api', { toolUseId: 'tu1', text: 'hi' }, r.env)).ok, false);
  const plan = await rig();
  roomAsks(plan, { tool: 'ExitPlanMode', input: { plan: 'x' } });
  await roomPrompt(plan);
  assert.deepEqual(await answerRoom('api', { toolUseId: 'tu1', choice: 'yes-once' }, plan.env), { ok: false, reason: IN_WINDOW, needsYou: true });
});

test('a room that can type, or none, gets no prompt on the board', async () => {
  const r = await rig();
  roomAsks(r, { handle: { herdr: { session: 'maitre', workspaceId: 'w', paneId: 'p' } } });
  assert.deepEqual((await roomPrompt(r)).json, { kind: 'ignored' });
  assert.deepEqual((await roomPrompt(r, 'p1', 'nope')).json, { kind: 'ignored' });
  assert.equal((await roomPrompt(r, 'p1', '../x')).status, 400);
  assert.deepEqual(r.opened, []);
});

test("a room's decision is dropped once its prompt moved on", async () => {
  const r = await rig();
  roomAsks(r);
  await roomPrompt(r);
  assert.equal(r.board.decide(roomKey('api'), 'p1', { behavior: 'allow' }), 'ok');
  roomAsks(r, { id: 'tu2', input: { to: 'b' }, prompt: 'p2' });
  assert.deepEqual((await roomPoll(r).done).json, { kind: 'gone' });
  assert.equal(r.board.decide(roomKey('api'), 'p1', { behavior: 'allow' }), 'moved');
});

test("a room's card shows every key of the input its Yes approves", async () => {
  const r = await rig();
  roomAsks(r, { tool: 'Bash', input: { command: 'ls', dangerouslyDisableSandbox: true } });
  await roomPrompt(r);
  assert.deepEqual(await answerRoom('api', { toolUseId: 'tu1', choice: 'yes-once' }, r.env), { ok: false, reason: IN_WINDOW, needsYou: true });
});
