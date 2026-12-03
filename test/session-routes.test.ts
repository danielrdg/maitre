import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import type { HookLine } from '../src/events.js';
import { LiveRooms, liveRoutes } from '../src/live-api.js';
import { startLoungeServer, type LoungeServer } from '../src/lounge-server.js';
import type { ProcInfo, ScanDeps } from '../src/outside.js';
import type { RoomState } from '../src/room-state.js';
import { HOOK_BODY_MAX, HOOK_CAPS, HOOK_PROTOCOL, hookLine, interactive, sessionRoutes } from '../src/session-routes.js';
import { HOOK_PROTOCOL as PROTOCOL_FILE } from '../src/session-protocol.js';
import { LiveSessions, SHOW_GRACE_MS, sessionKey, type SessionsDeps } from '../src/sessions.js';
import { CLAUDE_EXE, fakeProc, writeEntry } from './outside-fixtures.js';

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

interface Rig {
  port: number;
  home: string;
  registry: string;
  rooms: LiveRooms;
  sessions: LiveSessions;
  clock: { t: number };
  scanDeps: ScanDeps;
  opened: [string, string][];
  procs: Record<number, ProcInfo>;
  post(body: unknown, opts?: { headers?: Record<string, string>; raw?: string; contentType?: string | null; token?: string | null; chunked?: boolean }): Promise<{ status: number; json: unknown }>;
  live(session: string, pid: number, entry?: Parameters<typeof writeEntry>[1]): void;
  filesOf(): string[];
  lines(session: string): HookLine[];
  ids(): string[];
}

async function rig(deps: SessionsDeps = {}): Promise<Rig> {
  const home = tmp('maitre-hook-api-');
  const registry = join(home, 'claude-sessions');
  const env = { HOME: home, MAITRE_HOME: join(home, '.maitre'), XDG_CONFIG_HOME: join(home, '.config'), CLAUDE_CONFIG_DIR: join(home, '.claude') };
  const clock = { t: 1_000_000 };
  const procs: Record<number, ProcInfo> = {};
  const scanDeps: ScanDeps = { sessionsDir: registry, projectsDir: join(home, '.claude', 'projects'), proc: { read: (pid) => fakeProc(procs).read(pid) }, uid: UID, home };
  const rooms = new LiveRooms(env, { now: () => clock.t, warn: () => {} });
  const sessions = new LiveSessions(env, {
    now: () => clock.t,
    place: async () => ({}),
    lastReply: () => undefined,
    isRoomSession: (s) => rooms.knowsSession(s),
    interactive: (s) => interactive(s, scanDeps),
    ...deps,
  });
  rooms.attach(sessions);
  const opened: [string, string][] = [];
  const hook = sessionRoutes({ sessions, env, now: () => clock.t, scan: scanDeps, isRoomSession: (s) => rooms.knowsSession(s), board: { open: (s, p) => opened.push([s, p]) } });
  const live = liveRoutes(rooms);
  const root = tmp('maitre-hook-root-');
  writeFileSync(join(root, 'index.html'), '<!doctype html><title>x</title>');
  const server = await startLoungeServer({ root, port: 0, token: TOKEN, routes: (req, res, url, auth) => hook(req, res, url, auth) || live(req, res, url, auth) });
  servers.push(server);
  const dir = join(env.MAITRE_HOME, 'state', 'sessions');
  return {
    port: server.port,
    home,
    registry,
    rooms,
    sessions,
    clock,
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
    ids: () => rooms.snapshot().map((r) => r.room),
  };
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
  assert.deepEqual(lines[0], { v: 1, ts: r.clock.t, room: sessionKey(SESSION), session: SESSION, event: 'SessionStart', entrypoint: 'cli', cwd: CWD, model: 'claude-x-1' });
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
  assert.ok(Date.now() - t0 < 300, `answered in ${Date.now() - t0} ms`);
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
  assert.ok((line.message?.length ?? 0) <= HOOK_CAPS.message.chars);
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
