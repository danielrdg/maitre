import './as-linux.js';
import { beforeEach, afterEach } from 'node:test';
import { testOn } from './win32.js';
import assert from 'node:assert/strict';
import { writeExe } from './fake-exe.js';
import { execFileSync } from 'node:child_process';
import { appendFileSync, chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { request } from 'node:http';
import { delimiter, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { LiveRooms, liveRoutes } from '../src/live-api.js';
import { herdrBackend } from '../src/backends/herdr.js';
import {
  answerBlock,
  BusyError,
  RECEPTION_TIMEOUT_MS,
  RECEPTION_WAIT_MS,
  ReceptionQueue,
  TimeoutError,
  displayEnv,
  handleReception,
  receptionRoutes,
  terminalCommand,
  type AnswerFn,
  type DeliverFn,
  type TrustFn,
  type ReceptionDeps,
  type TerminalCommand,
  type WakeFn,
} from '../src/lounge-reception.js';
import { startLoungeServer, type LoungeServer } from '../src/lounge-server.js';
import { writeIndex, type Project } from '../src/projects.js';
import { closeRoom } from '../src/janitor.js';
import { DeliveryBusy, DraftInBox, STARTING_TEXT, StaleDelivery, TRUST_BLOCKED_TEXT, UNSENT_TEXT, noteStarting, openRoom, roomEventsFile, type Delivered } from '../src/room-open.js';
import { NO_MATCH, type Answer, type AnswerResult } from '../src/answer.js';
import { appendRoomLine } from '../src/status.js';
import { readRoom, writeRoom } from '../src/rooms.js';
import { openFloors } from '../src/floors.js';
import { claimLounge, loungeFile } from '../src/lounge-file.js';
import { QUEUE_HINT } from '../src/router.js';
import { LOUNGE_DELIVERY_WORST_MS, WORST_DELIVERY_MS } from '../src/room-open.js';
import { ROUTER_TIMEOUT_MS } from '../src/router.js';
import { WORST_WAKE_MS } from '../src/wake.js';
import { herdrSandbox, type HerdrSandbox } from './herdr-sandbox.js';

const test = testOn(import.meta.url);

const ROOT = fileURLToPath(new URL('../../', import.meta.url));
const FAKE_CLAUDE = join(ROOT, 'test', 'fixtures', 'fake-claude-router.mjs');
const FAKE_GH = join(ROOT, 'test', 'fixtures', 'fake-gh.mjs');
const TOKEN = 'b'.repeat(64);
const FAST = { trustTimeoutMs: 120_000, pollMs: 10 };
const GIT_ENV = { GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' };
const SCRATCH_ROUTE = { project: null, room: { kind: 'new', name: 'monads' }, taskType: 'simple', hasCode: false, confidence: 0.8 };
const CODE_ROUTE = { project: 'backend', room: { kind: 'new', name: 'NF Bug' }, taskType: 'build', hasCode: true, confidence: 0.9 };
const QUESTION_ROUTE = { ...SCRATCH_ROUTE, question: 'Which project: backend?' };

let sb: HerdrSandbox;
let claudeLog: string;
let server: LoungeServer | undefined;
let live: LiveRooms;

beforeEach(() => {
  sb = herdrSandbox();
  claudeLog = join(sb.dir, 'claude.log');
  writeExe(join(sb.bin, 'claude'), `#!/bin/sh\nexec "${process.execPath}" "${FAKE_CLAUDE}" "$@"\n`);
  // A close by hand may ask `gh` about a PR: never the machine's own.
  writeExe(join(sb.bin, 'gh'), `#!/bin/sh\nexec "${process.execPath}" "${FAKE_GH}" "$@"\n`);
  Object.assign(process.env, { FAKE_CLAUDE_LOG: claudeLog, FAKE_CLAUDE_EXIT: '0', FAKE_CLAUDE_SLEEP_MS: '0', FAKE_GH_LOG: join(sb.dir, 'gh.log') });
});

afterEach(async () => {
  await server?.close();
  server = undefined;
  sb.restore();
});

const envelope = (inner: unknown) => JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: JSON.stringify(inner) });
const routerSays = (route: unknown) => (process.env.FAKE_CLAUDE_STDOUT = envelope(route));
const claudeCalls = () => (existsSync(claudeLog) ? readFileSync(claudeLog, 'utf8').trim().split('\n').filter((l) => l !== '').length : 0);
const requestsDir = () => join(sb.home, 'reception', 'requests');
const requestFiles = () => (existsSync(requestsDir()) ? readdirSync(requestsDir()).sort() : []);
const routesDir = () => join(sb.home, 'reception', 'routes');
const herdrCalls = (a: string, b: string) => sb.calls().filter((c) => c[0] === a && c[1] === b);

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8', env: { ...process.env, ...GIT_ENV }, stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

function realProject(): Project {
  const remote = join(sb.dir, 'remote.git');
  const clone = join(sb.dir, 'clone');
  git(sb.dir, 'init', '-q', '--bare', '-b', 'main', remote);
  git(sb.dir, 'clone', '-q', remote, clone);
  git(clone, 'commit', '-q', '--allow-empty', '-m', 'init');
  git(clone, 'push', '-q', 'origin', 'main');
  const p: Project = { name: 'backend', path: clone, base: 'main', branchPrefix: 'maitre/' };
  writeIndex([p]);
  return p;
}

// A fake on PATH that logs its argv and prints $FAKE_<NAME>_OUT.
function fakeBin(dir: string, name: string): string {
  mkdirSync(dir, { recursive: true });
  const log = join(dir, `${name}.log`);
  const v = `FAKE_${name.toUpperCase().replace(/-/g, '_')}_OUT`;
  writeExe(join(dir, name), `#!/bin/sh\necho "$@" >> '${log}'\nprintf '%s' "$${v}"\n`);
  return log;
}

interface Spawned {
  c: TerminalCommand;
  env: NodeJS.ProcessEnv;
}

async function start(
  opts: { env?: NodeJS.ProcessEnv; queue?: ReceptionQueue; deps?: ReceptionDeps; spawned?: Spawned[]; reception?: boolean; wake?: WakeFn } = {},
): Promise<number> {
  const env = opts.env ?? process.env;
  const spawned = opts.spawned ?? [];
  live = new LiveRooms(env, { warn: () => {} });
  const reception =
    opts.reception === false
      ? undefined
      : receptionRoutes({
          queue: opts.queue ?? new ReceptionQueue(),
          env,
          spawnTerminal: (c, e) => void spawned.push({ c, env: e }),
          ...(opts.deps ? { deps: opts.deps } : {}),
          ...(opts.wake ? { wake: opts.wake } : {}),
          floorsChanged: () => live.refresh(),
        });
  const root = join(sb.dir, 'www');
  mkdirSync(root, { recursive: true });
  writeFileSync(join(root, 'index.html'), '<!doctype html>');
  server = await startLoungeServer({ root, port: 0, token: TOKEN, routes: liveRoutes(live, { reception }) });
  return server.port;
}

interface Res {
  status: number;
  headers: Record<string, string | string[] | undefined>;
  body: string;
  json?: any;
}

function call(
  port: number,
  path: string,
  opts: { method?: string; body?: string | Buffer; headers?: Record<string, string>; auth?: 'header' | 'cookie' } = {},
): Promise<Res> {
  const headers: Record<string, string> = {};
  if ((opts.auth ?? 'header') === 'header') headers['x-maitre-token'] = TOKEN;
  else headers.cookie = `maitre_key_${port}=${TOKEN}`;
  if (opts.body !== undefined) headers['content-type'] = 'application/json';
  Object.assign(headers, opts.headers ?? {});
  return new Promise((resolve, reject) => {
    // No keep-alive: a pooled socket to a port a closed test server used can be reset by the next one.
    const r = request({ host: '127.0.0.1', port, path, method: opts.method ?? 'POST', headers, agent: false }, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (c: string) => (body += c));
      res.on('end', () => {
        let json: unknown;
        try {
          json = JSON.parse(body);
        } catch {
          json = undefined;
        }
        resolve({ status: res.statusCode ?? 0, headers: res.headers, body, json });
      });
    });
    r.on('error', reject);
    r.end(opts.body);
  });
}

const post = (port: number, payload: unknown, extra: Parameters<typeof call>[2] = {}) =>
  call(port, '/api/reception', { body: typeof payload === 'string' ? payload : JSON.stringify(payload), ...extra });

function gate(): { wait: Promise<void>; open: () => void } {
  let open!: () => void;
  const wait = new Promise<void>((r) => (open = r));
  return { wait, open };
}

const tick = (ms = 0) => new Promise((r) => setTimeout(r, ms));

// --- ReceptionQueue

test("the lounge reception's ceiling covers a follow-up's worst case (route, wake, delivery) with a margin", () => {
  const worst = ROUTER_TIMEOUT_MS + WORST_WAKE_MS + WORST_DELIVERY_MS;
  assert.ok(RECEPTION_TIMEOUT_MS >= worst + 30_000, `${RECEPTION_TIMEOUT_MS} < ${worst} + 30 s`);
  assert.ok(RECEPTION_WAIT_MS > 0);
});

test('ReceptionQueue runs one job at a time, lets 3 wait and refuses the next with BusyError', async () => {
  const q = new ReceptionQueue({ timeoutMs: 10_000 });
  const g = gate();
  const order: string[] = [];
  const job = (name: string) => async () => {
    order.push(`start ${name}`);
    await g.wait;
    order.push(`end ${name}`);
    return name;
  };
  const runs = ['a', 'b', 'c', 'd'].map((n) => q.run(job(n)));
  await assert.rejects(q.run(job('e')), BusyError);
  await tick();
  assert.deepEqual(order, ['start a']);
  g.open();
  assert.deepEqual(await Promise.all(runs), ['a', 'b', 'c', 'd']);
  assert.deepEqual(order, ['start a', 'end a', 'start b', 'end b', 'start c', 'end c', 'start d', 'end d']);
  assert.equal(await q.run(async () => 'later'), 'later');
});

test('ReceptionQueue: a job that fails rejects its caller and frees the slot', async () => {
  const q = new ReceptionQueue({ timeoutMs: 10_000 });
  await assert.rejects(q.run(async () => Promise.reject(new Error('boom'))), /boom/);
  await assert.rejects(q.run(() => { throw new Error('sync boom'); }), /sync boom/);
  assert.equal(await q.run(async () => 1), 1);
});

test('ReceptionQueue: a timed-out job rejects with TimeoutError but keeps the slot until it settles', async () => {
  const q = new ReceptionQueue({ timeoutMs: 50 });
  const g = gate();
  const order: string[] = [];
  const a = q.run(async () => {
    order.push('start a');
    await g.wait;
    order.push('end a');
    throw new Error('late failure');
  });
  await assert.rejects(a, TimeoutError);
  const b = q.run(async () => {
    order.push('start b');
    return 'b';
  });
  await tick(30);
  assert.deepEqual(order, ['start a']);
  g.open();
  assert.equal(await b, 'b');
  assert.deepEqual(order, ['start a', 'end a', 'start b']);
});

test('ReceptionQueue: a job that waits in the queue past its wait cap is refused as busy, never run, and frees its waiting place', async () => {
  const q = new ReceptionQueue({ timeoutMs: 10_000, waitMs: 100 });
  const g = gate();
  const ran: string[] = [];
  const a = q.run(async () => {
    ran.push('a');
    await g.wait;
  });
  const b = q.run(async () => void ran.push('b'));
  await assert.rejects(b, BusyError);
  const later = ['c', 'd', 'e'].map((n) => q.run(async () => void ran.push(n)));
  g.open();
  await a;
  for (const r of await Promise.allSettled(later)) assert.equal(r.status, 'fulfilled');
  assert.deepEqual(ran, ['a', 'c', 'd', 'e']);
});

test('ReceptionQueue: the ceiling counts from when a job starts, not from when it joined the queue', async () => {
  const q = new ReceptionQueue({ timeoutMs: 1_000, waitMs: 5_000 });
  const slow = (name: string) => async () => {
    await tick(700);
    return name;
  };
  const [a, b] = [q.run(slow('a')), q.run(slow('b'))];
  assert.equal(await a, 'a');
  assert.equal(await b, 'b', 'b waited 700 ms and ran 700 ms: over 1 s in all, within its own ceiling');
});

test('ReceptionQueue: a job that started inside its wait cap is never refused as busy afterwards', async () => {
  const q = new ReceptionQueue({ timeoutMs: 10_000, waitMs: 100 });
  const a = q.run(async () => {
    await tick(50);
    return 'a';
  });
  const b = q.run(async () => {
    await tick(300);
    return 'b';
  });
  assert.equal(await a, 'a');
  assert.equal(await b, 'b', 'b started at 50 ms and was still running when its wait cap passed');
});

// --- /api/reception

test('reception: a request is stored verbatim, routed and dispatched to a new scratch room', async () => {
  writeIndex([]);
  routerSays(SCRATCH_ROUTE);
  const port = await start();
  const res = await post(port, { text: 'what is a monad?\n' });
  assert.equal(res.status, 200, res.body);
  assert.match(String(res.headers['content-type']), /application\/json/);
  assert.equal(res.headers['cache-control'], 'no-store');
  assert.deepEqual(res.json, { kind: 'dispatched', id: '1', room: 'monads', lines: ['opened monads in scratch on haiku'], needsYou: false });
  assert.deepEqual(requestFiles(), ['1.md']);
  assert.equal(readFileSync(join(requestsDir(), '1.md'), 'utf8'), 'what is a monad?\n');
  assert.equal(readRoom('monads')?.kind, 'scratch');
  assert.equal(herdrCalls('workspace', 'create').length, 1);
});

test('reception: a follow-up whose wake fails (its new tab closed by hand) answers 200, says the request was not sent, and needs you', async () => {
  writeIndex([]);
  await openRoom({ name: 'monads', model: 'sonnet', taskType: 'change', brief: 'x' }, process.env, FAST);
  writeRoom({ ...readRoom('monads')!, seat: { releasedAt: Date.now(), session: 's1' }, closedAt: Date.now() });
  sb.setState({ ...sb.state(), workspaces: {}, panes: {} });
  routerSays({ project: null, room: { kind: 'existing', name: 'monads' }, taskType: 'change', hasCode: false, confidence: 0.9 });
  process.env.FAKE_HERDR_RESUME = 'closed';
  const port = await start();
  const res = await post(port, { text: 'and the functor laws?' });
  assert.equal(res.status, 200, res.body);
  assert.deepEqual(res.json, { kind: 'dispatched', id: '1', room: 'monads', lines: ['monads: you closed its tab; wake it again when you want', 'the request was not sent'], needsYou: true });
});

test('reception: past capacity the new room is queued; with the lounge live there is no hint', async () => {
  writeIndex([]);
  writeFileSync(join(sb.home, 'config.json'), JSON.stringify({ roots: [], projects: {}, capacity: 1 }));
  await openRoom({ name: 'busy', model: 'sonnet', taskType: 'change', brief: 'x' }, process.env, FAST);
  routerSays(SCRATCH_ROUTE);
  const port = await start();
  const res = await post(port, { text: 'what is a monad?' });
  assert.equal(res.status, 200, res.body);
  assert.deepEqual(res.json, {
    kind: 'dispatched',
    id: '1',
    room: 'monads',
    lines: ['queued: monads waits for a seat (position 1)', QUEUE_HINT],
    needsYou: false,
    queued: true,
  });
  // The server of this test holds TOKEN; port 0 means never bound, so the claim keeps it.
  writeFileSync(loungeFile(), JSON.stringify({ port: 0, token: TOKEN, pid: 0 }));
  claimLounge(port);
  const again = await post(port, { text: 'and functors?' });
  assert.deepEqual(again.json, { kind: 'dispatched', id: '2', room: 'monads', lines: ['queued: monads waits for a seat (position 1)'], needsYou: false, queued: true });
  assert.equal(herdrCalls('workspace', 'create').length, 1);
  assert.equal(readRoom('monads'), undefined);
});

test('reception: a router question comes back with the id, and the reply with answers routes both ids', async () => {
  writeIndex([]);
  routerSays(QUESTION_ROUTE);
  const port = await start();
  const q = await post(port, { text: 'fix the login' });
  assert.equal(q.status, 200, q.body);
  assert.deepEqual(q.json, { kind: 'question', id: '1', text: 'Which project: backend?' });
  assert.equal(herdrCalls('workspace', 'create').length, 0);

  routerSays(SCRATCH_ROUTE);
  const d = await post(port, { text: 'none, just explain it', answers: '1' });
  assert.equal(d.status, 200, d.body);
  assert.equal(d.json.kind, 'dispatched');
  assert.equal(d.json.id, '2');
  const stored = JSON.parse(readFileSync(join(routesDir(), '2.json'), 'utf8'));
  assert.deepEqual(stored.requestIds, ['1', '2']);
  assert.match(readFileSync(join(sb.home, 'state', 'rooms', 'monads', 'brief.md'), 'utf8'), /fix the login\n---\nnone, just explain it$/);
});

test('reception: a second router question keeps the whole conversation in the route', async () => {
  writeIndex([]);
  routerSays(QUESTION_ROUTE);
  const port = await start();
  assert.deepEqual((await post(port, { text: 'fix the login' })).json, { kind: 'question', id: '1', text: 'Which project: backend?' });
  const second = await post(port, { text: 'the web one', answers: '1' });
  assert.deepEqual(second.json, { kind: 'question', id: '2', text: 'Which project: backend?' });
  assert.deepEqual(JSON.parse(readFileSync(join(routesDir(), '2.json'), 'utf8')).requestIds, ['1', '2']);
  routerSays(SCRATCH_ROUTE);
  const done = await post(port, { text: 'no project, just explain', answers: '2' });
  assert.equal(done.status, 200, done.body);
  assert.equal(done.json.kind, 'dispatched');
  assert.equal(done.json.id, '3');
  assert.deepEqual(JSON.parse(readFileSync(join(routesDir(), '3.json'), 'utf8')).requestIds, ['1', '2', '3']);
  assert.match(readFileSync(join(sb.home, 'state', 'rooms', 'monads', 'brief.md'), 'utf8'), /fix the login\n---\nthe web one\n---\nno project, just explain$/);
});

test('reception: an answer to a request with no usable stored route falls back to [answers, new]', async () => {
  writeIndex([]);
  mkdirSync(requestsDir(), { recursive: true });
  writeFileSync(join(requestsDir(), '5.md'), 'typed in the terminal');
  mkdirSync(routesDir(), { recursive: true });
  writeFileSync(join(routesDir(), '5.json'), JSON.stringify({ route: QUESTION_ROUTE, requestIds: ['../x', '5'] }));
  routerSays(QUESTION_ROUTE);
  const port = await start();
  const res = await post(port, { text: 'more', answers: '5' });
  assert.equal(res.status, 200, res.body);
  assert.deepEqual(JSON.parse(readFileSync(join(routesDir(), `${res.json.id}.json`), 'utf8')).requestIds, ['5', res.json.id]);
});

test('reception: an answer to a request that was never routed is accepted', async () => {
  writeIndex([]);
  mkdirSync(requestsDir(), { recursive: true });
  writeFileSync(join(requestsDir(), '5.md'), 'typed in the terminal');
  routerSays(QUESTION_ROUTE);
  const port = await start();
  assert.equal((await post(port, { text: 'more', answers: '5' })).status, 200);
});

test('reception: answering a route that was not a question is refused with 400 before anything is stored', async () => {
  writeIndex([]);
  routerSays(SCRATCH_ROUTE);
  const port = await start();
  assert.equal((await post(port, { text: 'what is a monad?' })).json.kind, 'dispatched');
  const res = await post(port, { text: 'again', answers: '1' });
  assert.equal(res.status, 400, res.body);
  assert.equal(res.json.message, 'request 1 is not a question waiting for an answer');
  assert.deepEqual(requestFiles(), ['1.md']);
  assert.equal(claudeCalls(), 1);
});

test('reception: a conversation past the brief limit is refused with 400 before anything is stored; one at the limit dispatches', async () => {
  writeIndex([]);
  mkdirSync(requestsDir(), { recursive: true });
  const max = 100_000 - 1024;
  writeFileSync(join(requestsDir(), '5.md'), 'x'.repeat(max - 5 - 10));
  routerSays(SCRATCH_ROUTE);
  const port = await start();
  const over = await post(port, { text: 'y'.repeat(11), answers: '5' });
  assert.equal(over.status, 400, over.body);
  assert.match(over.json.message, /^the conversation is too long/);
  assert.deepEqual(requestFiles(), ['5.md']);
  assert.equal(claudeCalls(), 0);
  const fits = await post(port, { text: 'y'.repeat(10), answers: '5' });
  assert.equal(fits.status, 200, fits.body);
  assert.equal(fits.json.kind, 'dispatched');
});

test('reception: the router warning rides on a question and on a dispatch', async () => {
  for (const found of [QUESTION_ROUTE, SCRATCH_ROUTE]) {
    const warning = 'could not check open rooms (x) — routed as if none were open';
    const r = await handleReception({ text: 'x' }, process.env, {
      store: async () => '1',
      route: async () => ({ id: '1', route: found as never, warning }),
      dispatch: async () => ({ room: 'monads', lines: ['sent'], needsYou: false }),
    });
    assert.equal((r.json as { warning?: string }).warning, warning);
  }
});

test('reception: hostile or odd text is stored byte for byte and never reaches a shell', async () => {
  writeIndex([]);
  routerSays(QUESTION_ROUTE);
  const port = await start();
  const texts = ['$(rm -rf ~/.maitre-test-canary)', '`id` && echo pwned; x=\'y\'', 'line one\nline two\r\n\tindented', '--model opus', '  padded  '];
  for (const [i, text] of texts.entries()) {
    const res = await post(port, { text });
    assert.equal(res.status, 200, res.body);
    assert.equal(res.json.id, String(i + 1));
    assert.equal(readFileSync(join(requestsDir(), `${i + 1}.md`), 'utf8'), text);
  }
});

test('reception: invalid input is refused with 400 (or 413 when too big) before anything is stored', async () => {
  writeIndex([]);
  routerSays(SCRATCH_ROUTE);
  const port = await start();
  const cases: [string, Parameters<typeof call>[2], number, RegExp][] = [
    ['whitespace only', { body: JSON.stringify({ text: ' \n\t ' }) }, 400, /empty/],
    ['not JSON', { body: 'text=hello' }, 400, /JSON/],
    ['a JSON array', { body: '["hello"]' }, 400, /text/],
    ['text a number', { body: JSON.stringify({ text: 42 }) }, 400, /text/],
    ['no text', { body: JSON.stringify({}) }, 400, /text/],
    ['NUL in text', { body: JSON.stringify({ text: 'a\u0000b' }) }, 400, /NUL/],
    ['answers not an id', { body: JSON.stringify({ text: 'x', answers: '../1' }) }, 400, /^invalid request id "\.\.\/1"$/],
    ['answers a number', { body: JSON.stringify({ text: 'x', answers: 1 }) }, 400, /^invalid request id 1$/],
    ['answers unknown', { body: JSON.stringify({ text: 'x', answers: '99' }) }, 400, /^request 99 not found$/],
    ['form body', { body: 'text=hello', headers: { 'content-type': 'application/x-www-form-urlencoded' } }, 400, /JSON/],
    ['text/plain body', { body: JSON.stringify({ text: 'hello' }), headers: { 'content-type': 'text/plain' } }, 400, /JSON/],
    ['16 KiB + 1', { body: JSON.stringify({ text: 'x'.repeat(16 * 1024 - 11 + 1) }) }, 413, /too long|16 KiB/],
  ];
  for (const [name, opts, status, message] of cases) {
    const res = await call(port, '/api/reception', opts);
    assert.equal(res.status, status, `${name}: ${res.body}`);
    assert.equal(res.json?.kind, 'error', name);
    assert.match(res.json?.message ?? '', message, name);
    assert.deepEqual(requestFiles(), [], name);
  }
  assert.equal(claudeCalls(), 0);
  assert.equal(existsSync(routesDir()), false);
});

test('reception: a body of exactly 16 KiB is accepted', async () => {
  writeIndex([]);
  routerSays(QUESTION_ROUTE);
  const port = await start();
  const body = JSON.stringify({ text: 'x'.repeat(16 * 1024 - 11) });
  assert.equal(Buffer.byteLength(body), 16 * 1024);
  const res = await call(port, '/api/reception', { body });
  assert.equal(res.status, 200, res.body);
  assert.deepEqual(requestFiles(), ['1.md']);
});

test('reception: router and dispatch failures answer 500 with the CLI wording', async () => {
  writeIndex([]);
  process.env.FAKE_CLAUDE_STDOUT = 'garbage';
  const port = await start();
  const res = await post(port, { text: 'do it' });
  assert.equal(res.status, 500);
  assert.equal(res.json.kind, 'error');
  assert.match(res.json.message, /^the router returned an unusable answer: /);
  assert.deepEqual(requestFiles(), ['1.md']);
});

test('reception: a new worktree room blocked on the trust question answers needsYou with the trust line', async () => {
  realProject();
  routerSays(CODE_ROUTE);
  process.env.FAKE_HERDR_ON_RUN = 'trust';
  const port = await start();
  const res = await post(port, { text: 'fix the NF bug' });
  assert.equal(res.status, 200, res.body);
  assert.deepEqual(res.json, {
    kind: 'dispatched',
    id: '1',
    room: 'nf-bug',
    lines: ['opened nf-bug in backend on opus — answer the folder-trust question in the lounge or its tab'],
    needsYou: true,
  });
  assert.equal(herdrCalls('agent', 'send-keys').length, 0);
});

test('reception: reopening a worktree warns, and the warning alone sets needsYou', async () => {
  realProject();
  routerSays(CODE_ROUTE);
  const port = await start();
  const first = await post(port, { text: 'fix the NF bug' });
  assert.equal(first.json.needsYou, false, first.body);
  await closeRoom('nf-bug');
  const again = await post(port, { text: 'fix it again' });
  assert.equal(again.status, 200, again.body);
  assert.deepEqual(again.json.lines, ['opened nf-bug in backend on opus', 'warning: reopened existing worktree on maitre/nf-bug']);
  assert.equal(again.json.needsYou, true);
});

test('reception: an injected dispatch reply is passed through', async () => {
  writeIndex([]);
  const port = await start({
    deps: {
      route: async (ids) => ({ id: ids[ids.length - 1], route: { project: null, room: { kind: 'new', name: 'x' }, taskType: 'simple', model: 'haiku', hasCode: false, confidence: 1 } }),
      dispatch: async () => ({ room: 'x', lines: ['opened x in scratch on haiku', 'warning: something'], needsYou: true }),
    },
  });
  const res = await post(port, { text: 'go' });
  assert.equal(res.json.needsYou, true);
  assert.deepEqual(res.json.lines, ['opened x in scratch on haiku', 'warning: something']);
});

// run() queues synchronously: with the slot taken, every later call is already waiting.
class CountingQueue extends ReceptionQueue {
  runs = 0;
  override run<T>(job: () => Promise<T>): Promise<T> {
    this.runs++;
    return super.run(job);
  }
}

test('reception: with one running and 3 waiting, the next request gets 429 and is not stored', async () => {
  writeIndex([]);
  const g = gate();
  let routed = 0;
  const deps: ReceptionDeps = {
    route: async (ids) => {
      routed++;
      await g.wait;
      return { id: ids[ids.length - 1], route: { ...SCRATCH_ROUTE, model: 'haiku', question: 'which?' } as any };
    },
  };
  const queue = new CountingQueue({ timeoutMs: 10_000 });
  const port = await start({ deps, queue });
  const first = post(port, { text: 'r1' });
  for (let i = 0; routed === 0 && i < 400; i++) await tick(5);
  assert.equal(routed, 1);
  const waiting = [post(port, { text: 'r2' }), post(port, { text: 'r3' }), post(port, { text: 'r4' })];
  for (let i = 0; queue.runs < 4 && i < 400; i++) await tick(5);
  assert.equal(queue.runs, 4);
  const busy = await post(port, { text: 'r5' });
  assert.equal(busy.status, 429);
  assert.deepEqual(busy.json, { kind: 'error', message: 'the maître is busy, try again' });
  g.open();
  const done = await Promise.all([first, ...waiting]);
  assert.deepEqual(done.map((r) => r.status), [200, 200, 200, 200]);
  assert.deepEqual(requestFiles(), ['1.md', '2.md', '3.md', '4.md']);
});

test('reception: past the ceiling the caller gets 504, and the next request runs only after the slow one ends', { timeout: 30_000 }, async (t) => {
  writeIndex([]);
  const g = gate();
  const order: string[] = [];
  const deps: ReceptionDeps = {
    route: async (ids) => {
      const id = ids[ids.length - 1];
      order.push(`start ${id}`);
      if (id === '1') await g.wait;
      order.push(`end ${id}`);
      return { id, route: { ...SCRATCH_ROUTE, model: 'haiku', question: 'which?' } as any };
    },
  };
  const queue = new CountingQueue({ timeoutMs: 300 });
  const port = await start({ deps, queue });
  // The queue's timers fire only on tick(), so a loaded machine cannot expire the second request.
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const until = async (done: () => boolean) => {
    while (!done()) await new Promise((r) => setImmediate(r));
  };
  const slowRes = post(port, { text: 'slow' });
  await until(() => order.length === 1);
  t.mock.timers.tick(300);
  const slow = await slowRes;
  assert.equal(slow.status, 504);
  assert.equal(slow.json.kind, 'error');
  const next = post(port, { text: 'next' });
  await until(() => queue.runs === 2);
  assert.deepEqual(order, ['start 1']);
  g.open();
  // The next request waits for the slot within its wait cap, and its own ceiling starts when it runs.
  const res = await next;
  assert.equal(res.status, 200, res.body);
  assert.deepEqual(order, ['start 1', 'end 1', 'start 2', 'end 2']);
});

test('reception and terminal act on POST only: GET and HEAD get 405 with allow: POST and do nothing', async () => {
  writeIndex([]);
  routerSays(SCRATCH_ROUTE);
  const port = await start();
  for (const path of ['/api/reception', '/api/rooms/x/terminal']) {
    for (const method of ['GET', 'HEAD', 'PUT', 'DELETE']) {
      const res = await call(port, path, { method });
      assert.equal(res.status, 405, `${method} ${path}`);
      assert.equal(res.headers.allow, 'POST', `${method} ${path}`);
    }
  }
  assert.deepEqual(requestFiles(), []);
  assert.equal(claudeCalls(), 0);
});

test('reception: a cookie POST without the same Origin or x-maitre-request is refused, nothing stored or routed', async () => {
  writeIndex([]);
  routerSays(SCRATCH_ROUTE);
  const port = await start();
  const self = `http://127.0.0.1:${port}`;
  const body = JSON.stringify({ text: 'hello' });
  const cases: Record<string, string>[] = [
    { 'x-maitre-request': '1' },
    { origin: 'http://evil.example', 'x-maitre-request': '1' },
    { origin: self },
    { origin: self, 'x-maitre-request': '0' },
    { 'content-type': 'text/plain' },
  ];
  for (const headers of cases) {
    const res = await call(port, '/api/reception', { auth: 'cookie', body, headers });
    assert.equal(res.status, 403, JSON.stringify(headers));
  }
  assert.deepEqual(requestFiles(), []);
  assert.equal(existsSync(routesDir()), false);
  assert.equal(claudeCalls(), 0);
  const ok = await call(port, '/api/reception', { auth: 'cookie', body, headers: { origin: self, 'x-maitre-request': '1' } });
  assert.equal(ok.status, 200, ok.body);
});

test('a lounge without the reception routes (demo) never answers them', async () => {
  writeIndex([]);
  routerSays(SCRATCH_ROUTE);
  const port = await start({ reception: false });
  assert.equal((await post(port, { text: 'hello' })).status, 403);
  assert.equal((await call(port, '/api/rooms/x/terminal')).status, 403);
  assert.deepEqual(requestFiles(), []);
});

// --- terminal

function displayless(): NodeJS.ProcessEnv {
  const env = { ...process.env };
  delete env.DISPLAY;
  delete env.WAYLAND_DISPLAY;
  delete env.XAUTHORITY;
  return env;
}

test('terminal: an unknown, invalid or stopped room is refused before anything is focused or spawned', async () => {
  const spawned: Spawned[] = [];
  const env: NodeJS.ProcessEnv = { ...process.env, DISPLAY: ':0' };
  const port = await start({ env, spawned });
  const unknown = await call(port, '/api/rooms/ghost/terminal');
  assert.equal(unknown.status, 409);
  assert.deepEqual(unknown.json, { kind: 'error', message: 'ghost is not running' });
  for (const bad of ['a%2Fb', 'a/b', 'Bad', 'a%00b', '%zz', 'a_b']) {
    const res = await call(port, `/api/rooms/${bad}/terminal`);
    assert.equal(res.status, 400, bad);
    assert.equal(res.json?.kind, 'error', bad);
  }
  // The URL parser folds dot segments, so these never name a room.
  for (const dots of ['..', '%2e%2e']) assert.notEqual((await call(port, `/api/rooms/${dots}/terminal`)).status, 200, dots);
  await openRoom({ name: 'gone', model: 'sonnet', taskType: 'simple', brief: 'x' }, process.env, FAST);
  const st = sb.state();
  st.workspaces = {};
  st.panes = {};
  sb.setState(st);
  const stopped = await call(port, '/api/rooms/gone/terminal');
  assert.equal(stopped.status, 409);
  assert.deepEqual(stopped.json, { kind: 'error', message: 'gone is not running' });
  await openRoom({ name: 'down', model: 'sonnet', taskType: 'simple', brief: 'x' }, process.env, FAST);
  env.FAKE_HERDR_FAIL_workspace_list = 'server_not_running';
  const down = await call(port, '/api/rooms/down/terminal');
  delete env.FAKE_HERDR_FAIL_workspace_list;
  assert.equal(down.status, 409);
  assert.deepEqual(down.json, { kind: 'error', message: 'down is not running' });
  assert.deepEqual(spawned, []);
  assert.deepEqual(herdrCalls('workspace', 'focus'), []);
});

test('terminal: a running room gets its workspace focused and a terminal attached to the session', async () => {
  const term = join(sb.dir, 'term');
  fakeBin(term, 'x-terminal-emulator');
  const rec = await openRoom({ name: 'work', model: 'sonnet', taskType: 'simple', brief: 'x' }, process.env, FAST);
  const spawned: Spawned[] = [];
  // A lounge in a tmux window carries TMUX, and `tmux attach` refuses to run with it set.
  const env = { ...process.env, DISPLAY: ':0', PATH: `${term}${delimiter}${process.env.PATH}`, CLAUDECODE: '1', TMUX: '/tmp/x,1,0', TMUX_PANE: '%0' };
  const port = await start({ env, spawned });
  const res = await call(port, '/api/rooms/work/terminal');
  assert.equal(res.status, 200, res.body);
  assert.deepEqual(res.json, { kind: 'ok' });
  assert.deepEqual(herdrCalls('workspace', 'focus'), [['workspace', 'focus', rec.herdr!.workspaceId]]);
  assert.equal(spawned.length, 1);
  assert.equal(spawned[0].c.cmd, join(term, 'x-terminal-emulator'));
  assert.deepEqual(spawned[0].c.args, ['-e', join(sb.bin, 'herdr'), '--session', 'maitre-test']);
  assert.equal(spawned[0].env.DISPLAY, ':0');
  assert.equal(spawned[0].env.CLAUDECODE, undefined);
  assert.equal(spawned[0].env.TMUX, undefined);
  assert.equal(spawned[0].env.TMUX_PANE, undefined);
});

test('terminal: a room blocked on the trust question can be opened', async () => {
  realProject();
  process.env.FAKE_HERDR_ON_RUN = 'trust';
  const term = join(sb.dir, 'term');
  fakeBin(term, 'gnome-terminal');
  const rec = await openRoom({ name: 'nf-bug', project: 'backend', model: 'opus', taskType: 'build', brief: 'x' }, process.env, FAST);
  assert.equal(rec.needsTrust, true);
  const spawned: Spawned[] = [];
  const env: NodeJS.ProcessEnv = { ...process.env, WAYLAND_DISPLAY: 'wayland-0', PATH: [term, sb.bin].join(delimiter) };
  delete env.DISPLAY;
  const port = await start({ env, spawned });
  const res = await call(port, '/api/rooms/nf-bug/terminal');
  assert.equal(res.status, 200, res.body);
  assert.deepEqual(spawned[0].c.args, ['--', join(sb.bin, 'herdr'), '--session', 'maitre-test']);
});

test('terminal: with no display in the env or the user manager, 503 and nothing is focused or spawned', async () => {
  await openRoom({ name: 'work', model: 'sonnet', taskType: 'simple', brief: 'x' }, process.env, FAST);
  const term = join(sb.dir, 'term');
  fakeBin(term, 'x-terminal-emulator');
  const systemctlLog = fakeBin(sb.bin, 'systemctl');
  const spawned: Spawned[] = [];
  const env = { ...displayless(), PATH: `${term}${delimiter}${process.env.PATH}`, FAKE_SYSTEMCTL_OUT: 'HOME=/home/x\nLANG=C.UTF-8\nPATH=/usr/bin\n' };
  const port = await start({ env, spawned });
  const res = await call(port, '/api/rooms/work/terminal');
  assert.equal(res.status, 503);
  assert.deepEqual(res.json, { kind: 'error', message: 'no display; run maitre in a terminal' });
  assert.equal(readFileSync(systemctlLog, 'utf8'), '--user show-environment\n');
  assert.deepEqual(spawned, []);
  assert.deepEqual(herdrCalls('workspace', 'focus'), []);
});

test('terminal: display variables missing from the service env come from systemctl --user show-environment', async () => {
  await openRoom({ name: 'work', model: 'sonnet', taskType: 'simple', brief: 'x' }, process.env, FAST);
  const term = join(sb.dir, 'term');
  fakeBin(term, 'x-terminal-emulator');
  const systemctlLog = fakeBin(sb.bin, 'systemctl');
  const spawned: Spawned[] = [];
  const out = 'DISPLAY=:1\nXAUTHORITY=/run/user/1000/gdm/Xauthority\nPATH=/elsewhere\nODD=$\'a\\nb\'\n';
  const env = { ...displayless(), PATH: `${term}${delimiter}${process.env.PATH}`, FAKE_SYSTEMCTL_OUT: out };
  const port = await start({ env, spawned });
  const res = await call(port, '/api/rooms/work/terminal');
  assert.equal(res.status, 200, res.body);
  assert.equal(readFileSync(systemctlLog, 'utf8'), '--user show-environment\n');
  assert.equal(spawned[0].env.DISPLAY, ':1');
  assert.equal(spawned[0].env.XAUTHORITY, '/run/user/1000/gdm/Xauthority');
  assert.equal(spawned[0].env.PATH, env.PATH);
  assert.equal(spawned[0].env.ODD, undefined);
});

test('terminal: no terminal emulator on PATH answers 503 and spawns nothing', async () => {
  await openRoom({ name: 'work', model: 'sonnet', taskType: 'simple', brief: 'x' }, process.env, FAST);
  const spawned: Spawned[] = [];
  const port = await start({ env: { ...process.env, DISPLAY: ':0', PATH: [sb.bin, '/nonexistent'].join(delimiter) }, spawned });
  const res = await call(port, '/api/rooms/work/terminal');
  assert.equal(res.status, 503);
  assert.match(res.json.message, /terminal/);
  assert.deepEqual(spawned, []);
});

test('terminalCommand prefers x-terminal-emulator, falls back to gnome-terminal, else undefined; absolute PATH entries only', () => {
  const a = join(sb.dir, 'a');
  const b = join(sb.dir, 'b');
  fakeBin(a, 'x-terminal-emulator');
  fakeBin(b, 'gnome-terminal');
  fakeBin(b, 'herdr');
  const env = (path: string[]) => ({ PATH: path.join(delimiter), MAITRE_HERDR_SESSION: 's1' });
  assert.deepEqual(terminalCommand(env([a, b])), { cmd: join(a, 'x-terminal-emulator'), args: ['-e', join(b, 'herdr'), '--session', 's1'] });
  assert.deepEqual(terminalCommand(env([b])), { cmd: join(b, 'gnome-terminal'), args: ['--', join(b, 'herdr'), '--session', 's1'] });
  assert.equal(terminalCommand(env(['/nonexistent'])), undefined);
  assert.equal(terminalCommand({ PATH: '' }), undefined);
  const cwd = process.cwd();
  try {
    process.chdir(b);
    assert.equal(terminalCommand(env(['.', ''])), undefined);
  } finally {
    process.chdir(cwd);
  }
  assert.deepEqual(terminalCommand({ PATH: a })?.args, ['-e', 'herdr', '--session', 'maitre']);
});

test('displayEnv keeps an env that has a display and asks the user manager only when it has none', async () => {
  const log = fakeBin(sb.bin, 'systemctl');
  const own = { PATH: sb.bin, DISPLAY: ':5', FAKE_SYSTEMCTL_OUT: 'DISPLAY=:1\n' };
  assert.equal((await displayEnv(own))?.DISPLAY, ':5');
  assert.equal(existsSync(log), false);
  assert.equal((await displayEnv({ PATH: sb.bin, FAKE_SYSTEMCTL_OUT: 'WAYLAND_DISPLAY=wayland-0\n' }))?.WAYLAND_DISPLAY, 'wayland-0');
  assert.equal(await displayEnv({ PATH: sb.bin, FAKE_SYSTEMCTL_OUT: 'DISPLAY=\n' }), undefined);
  assert.equal(await displayEnv({ PATH: join(sb.dir, 'nothing-here') }), undefined);
});

test('displayEnv defaults XDG_RUNTIME_DIR so systemctl --user can reach the user manager', async () => {
  const dir = join(sb.dir, 'xdg');
  mkdirSync(dir, { recursive: true });
  writeExe(join(dir, 'systemctl'), `#!${process.execPath}\nconsole.log('DISPLAY=' + process.env.XDG_RUNTIME_DIR);\n`);
  assert.equal((await displayEnv({ PATH: dir }))?.DISPLAY, `/run/user/${process.getuid!()}`);
  assert.equal((await displayEnv({ PATH: dir, XDG_RUNTIME_DIR: '/tmp/own' }))?.DISPLAY, '/tmp/own');
});

test('displayEnv asks no user manager on macOS or Windows', async () => {
  const dir = join(sb.dir, 'other-os');
  mkdirSync(dir, { recursive: true });
  writeExe(join(dir, 'systemctl'), `#!${process.execPath}\nconsole.log('DISPLAY=:1');\n`);
  for (const platform of ['darwin', 'win32'] as const) assert.equal(await displayEnv({ PATH: dir }, platform), undefined);
  assert.equal((await displayEnv({ PATH: dir }, 'linux'))?.DISPLAY, ':1');
});

// --- wake

function wakeSpy(reply: { resumed: boolean; lines: string[]; needsYou: boolean } | Error = { resumed: true, lines: ['woke p: resumed its session'], needsYou: false }) {
  const calls: string[] = [];
  const wake: WakeFn = async (room) => {
    calls.push(room);
    if (reply instanceof Error) throw reply;
    return reply;
  };
  return { calls, wake };
}

test('wake: POST only; GET, HEAD, PUT and DELETE get 405 with allow: POST and wake nothing', async () => {
  const w = wakeSpy();
  const port = await start({ wake: w.wake });
  for (const method of ['GET', 'HEAD', 'PUT', 'DELETE']) {
    const res = await call(port, '/api/rooms/p/wake', { method });
    assert.equal(res.status, 405, method);
    assert.equal(res.headers.allow, 'POST', method);
  }
  assert.deepEqual(w.calls, []);
});

test('wake: a cookie POST without the same Origin and x-maitre-request is refused before anything wakes', async () => {
  const w = wakeSpy();
  const port = await start({ wake: w.wake });
  await openRoom({ name: 'p', model: 'sonnet', taskType: 'simple', brief: 'x' }, process.env, FAST);
  const self = `http://127.0.0.1:${port}`;
  const cases: Record<string, string>[] = [{ 'x-maitre-request': '1' }, { origin: 'http://evil.example', 'x-maitre-request': '1' }, { origin: self }];
  for (const headers of cases) {
    assert.equal((await call(port, '/api/rooms/p/wake', { auth: 'cookie', headers })).status, 403, JSON.stringify(headers));
  }
  assert.deepEqual(w.calls, []);
  const ok = await call(port, '/api/rooms/p/wake', { auth: 'cookie', headers: { origin: self, 'x-maitre-request': '1' } });
  assert.equal(ok.status, 200, ok.body);
  assert.deepEqual(w.calls, ['p']);
});

test('wake: an invalid or unknown room name is refused and nothing wakes', async () => {
  const w = wakeSpy();
  const port = await start({ wake: w.wake });
  for (const bad of ['a%2Fb', 'Bad', 'a%00b', '%zz', 'a_b', 'NF%20Bug']) {
    const res = await call(port, `/api/rooms/${bad}/wake`);
    assert.equal(res.status, 400, bad);
    assert.equal(res.json?.kind, 'error', bad);
  }
  const ghost = await call(port, '/api/rooms/ghost/wake');
  assert.equal(ghost.status, 404);
  assert.deepEqual(ghost.json, { kind: 'error', message: 'no room named ghost' });
  assert.deepEqual(w.calls, []);
});

test('wake: a registered room is woken; the reply carries the wake lines; a refusal is a 409 with its message', async () => {
  await openRoom({ name: 'p', model: 'sonnet', taskType: 'simple', brief: 'x' }, process.env, FAST);
  const w = wakeSpy({ resumed: false, lines: ['woke p with a fresh Claude: its session could not be resumed'], needsYou: true });
  let port = await start({ wake: w.wake });
  const res = await call(port, '/api/rooms/p/wake');
  assert.equal(res.status, 200, res.body);
  assert.deepEqual(res.json, { kind: 'woken', room: 'p', lines: ['woke p with a fresh Claude: its session could not be resumed'], needsYou: true });
  assert.deepEqual(w.calls, ['p']);
  await server?.close();
  const refused = wakeSpy(new Error('p is closing'));
  port = await start({ wake: refused.wake });
  const no = await call(port, '/api/rooms/p/wake');
  assert.equal(no.status, 409);
  assert.deepEqual(no.json, { kind: 'error', message: 'p is closing' });
});

test('wake: the demo lounge (no reception routes) never answers it', async () => {
  const port = await start({ reception: false });
  assert.equal((await call(port, '/api/rooms/p/wake')).status, 403);
});

// --- floor themes

const floorsFile = () => join(sb.home, 'state', 'floors.json');
const themePath = (project: string) => `/api/floors/${project}/theme`;
const setTheme = (port: number, project: string, payload: unknown, extra: Parameters<typeof call>[2] = {}) =>
  call(port, themePath(project), { body: typeof payload === 'string' ? payload : JSON.stringify(payload), ...extra });

function floorsFixture(): void {
  writeFileSync(join(sb.home, 'config.json'), JSON.stringify({ projects: { api: { theme: 'garden' } } }));
  openFloors(['webshop', 'api'], process.env, () => {});
}

test('floor theme: a valid change is saved to floors.json only, answered with the floor, and told to the lounge at once', async () => {
  floorsFixture();
  writeRoom({ room: 'w1', project: 'webshop', kind: 'code', dir: '/w', model: 'sonnet', taskType: 'build', createdAt: 1 });
  const port = await start();
  live.apply({ v: 1, ts: 1, room: 'w1', session: 's', event: 'SessionStart' });
  live.snapshot();
  const told: unknown[] = [];
  live.onFloors((f) => told.push(f));
  const cfg = readFileSync(join(sb.home, 'config.json'), 'utf8');
  const res = await setTheme(port, 'webshop', { theme: 'tiki' });
  assert.equal(res.status, 200, res.body);
  assert.deepEqual(res.json, { kind: 'ok', floor: { project: 'webshop', floor: 1, theme: 'tiki', locked: false } });
  assert.deepEqual(JSON.parse(readFileSync(floorsFile(), 'utf8')).webshop, { floor: 1, theme: 'tiki' });
  assert.equal(readFileSync(join(sb.home, 'config.json'), 'utf8'), cfg);
  assert.deepEqual(told, [[{ project: 'webshop', floor: 1, theme: 'tiki', locked: false }]]);
});

test('floor theme: an unknown project or theme is a 400; a theme set in config is a 409; nothing is written', async () => {
  floorsFixture();
  const before = readFileSync(floorsFile(), 'utf8');
  const port = await start();
  for (const project of ['ghost', 'constructor', '__proto__', '%zz', 'web%2Fshop', 'a%00b', 'WEBSHOP']) {
    const res = await setTheme(port, project, { theme: 'tiki' });
    assert.equal(res.status, 400, project);
    assert.equal(res.json?.kind, 'error', project);
  }
  for (const payload of [{ theme: 'disco' }, { theme: 'Hall' }, {}, { theme: 3 }, [], 'null', '{bad']) {
    const res = await setTheme(port, 'webshop', payload);
    assert.equal(res.status, 400, JSON.stringify(payload));
    assert.equal(res.json?.kind, 'error', JSON.stringify(payload));
  }
  const notJson = await setTheme(port, 'webshop', { theme: 'tiki' }, { headers: { 'content-type': 'text/plain' } });
  assert.equal(notJson.status, 400);
  for (const [project, theme] of [['api', 'tiki'], ['scratch', 'tiki'], ['scratch', 'hall']]) {
    const locked = await setTheme(port, project!, { theme });
    assert.equal(locked.status, 409, project);
    assert.equal(locked.json?.kind, 'error', project);
  }
  assert.equal(readFileSync(floorsFile(), 'utf8'), before);
});

test('floor theme: POST only (405 with allow: POST); a cookie POST without Origin and x-maitre-request is a 403', async () => {
  floorsFixture();
  const before = readFileSync(floorsFile(), 'utf8');
  const port = await start();
  for (const method of ['GET', 'HEAD', 'PUT', 'DELETE']) {
    const res = await call(port, themePath('webshop'), { method });
    assert.equal(res.status, 405, method);
    assert.equal(res.headers.allow, 'POST', method);
  }
  const self = `http://127.0.0.1:${port}`;
  const body = JSON.stringify({ theme: 'tiki' });
  for (const headers of [{ 'x-maitre-request': '1' }, { origin: 'http://evil.example', 'x-maitre-request': '1' }, { origin: self }] as Record<string, string>[]) {
    assert.equal((await call(port, themePath('webshop'), { auth: 'cookie', body, headers })).status, 403, JSON.stringify(headers));
  }
  assert.equal(readFileSync(floorsFile(), 'utf8'), before);
  const ok = await call(port, themePath('webshop'), { auth: 'cookie', body, headers: { origin: self, 'x-maitre-request': '1' } });
  assert.equal(ok.status, 200, ok.body);
});

test('floor theme: the demo lounge (no reception routes) answers 403', async () => {
  floorsFixture();
  const before = readFileSync(floorsFile(), 'utf8');
  const port = await start({ reception: false });
  assert.equal((await setTheme(port, 'webshop', { theme: 'tiki' })).status, 403);
  assert.equal(readFileSync(floorsFile(), 'utf8'), before);
});

// --- answer

const ANSWER_ID = 'toolu_01Answer';

function answerSpy(reply: AnswerResult = { ok: true, lines: ['p: answered "Green"'] }) {
  const calls: { room: string; answer: Answer }[] = [];
  let hold: Promise<void> | undefined;
  const answer: AnswerFn = async (room, a) => {
    calls.push({ room, answer: a });
    await hold;
    return reply;
  };
  return { calls, answer, holdOn: (p: Promise<void>) => (hold = p) };
}

// typed: whether deliverToRoom got as far as typing (a result always did; a throw may have, or not).
function deliverSpy(reply: Delivered | Error = { result: 'delivered', busy: false }, typed = !(reply instanceof Error)) {
  const calls: { room: string; text: string }[] = [];
  let hold: Promise<void> | undefined;
  const deliver: DeliverFn = async (room, text, _env, opts) => {
    calls.push({ room, text });
    await hold;
    if (typed) opts.typed?.();
    if (reply instanceof Error) throw reply;
    return reply;
  };
  return { calls, deliver, holdOn: (p: Promise<void>) => (hold = p) };
}

function answerRoomFixture(room = 'p'): void {
  writeRoom({ room, kind: 'scratch', dir: `/tmp/${room}`, model: 'sonnet', taskType: 'simple', createdAt: 1, herdr: { session: 'maitre-test', workspaceId: 'w1', paneId: 'p1' } });
}

function hookLines(room: string, ...lines: Record<string, unknown>[]): void {
  const file = roomEventsFile(room);
  mkdirSync(dirname(file), { recursive: true });
  appendFileSync(file, lines.map((l, i) => JSON.stringify({ v: 1, ts: 1000 + i, room, session: 's1', ...l }) + '\n').join(''));
}

function questionBlock(room = 'p'): void {
  const input = { questions: [{ question: 'Which colour?', options: [{ label: 'Green' }, { label: 'Blue' }] }] };
  hookLines(room, { event: 'SessionStart' }, { event: 'PreToolUse', tool: 'AskUserQuestion', tool_use_id: ANSWER_ID, input }, { event: 'PermissionRequest', tool: 'AskUserQuestion', input });
}

const SINCE = 2000;

// A declared block posted at `ts`, which is its identity (blockSince).
function declaredBlock(room = 'p', options = ['Ship it', 'Wait'], ts = SINCE): number {
  hookLines(room, { event: 'SessionStart' }, { event: 'Stop' });
  declare(room, options, ts);
  return ts;
}

function declare(room: string, options: string[], ts: number): void {
  hookLines(room, { event: 'MaitreStatus', status: 'blocked', text: 'Ready to ship?', options, session: '', ts });
}

async function startAnswer(o: { answer?: AnswerFn; deliver?: DeliverFn; trust?: TrustFn; queue?: ReceptionQueue; reception?: boolean } = {}): Promise<number> {
  const env = process.env;
  live = new LiveRooms(env, { warn: () => {} });
  const reception =
    o.reception === false
      ? undefined
      : receptionRoutes({
          queue: o.queue ?? new ReceptionQueue(),
          env,
          answer: o.answer ?? answerSpy().answer,
          deliver: o.deliver ?? deliverSpy().deliver,
          ...(o.trust !== undefined ? { trust: o.trust } : {}),
        });
  const root = join(sb.dir, 'www');
  mkdirSync(root, { recursive: true });
  writeFileSync(join(root, 'index.html'), '<!doctype html>');
  server = await startLoungeServer({ root, port: 0, token: TOKEN, routes: liveRoutes(live, { reception }) });
  return server.port;
}

const answerPost = (port: number, room: string, payload: unknown, extra: Parameters<typeof call>[2] = {}) =>
  call(port, `/api/rooms/${room}/answer`, { body: typeof payload === 'string' ? payload : JSON.stringify(payload), ...extra });

test('answer: POST only; GET, HEAD, PUT and DELETE get 405 with allow: POST and answer nothing', async () => {
  answerRoomFixture();
  questionBlock();
  const a = answerSpy();
  const d = deliverSpy();
  const port = await startAnswer({ answer: a.answer, deliver: d.deliver });
  for (const method of ['GET', 'HEAD', 'PUT', 'DELETE']) {
    const res = await call(port, '/api/rooms/p/answer', { method });
    assert.equal(res.status, 405, method);
    assert.equal(res.headers.allow, 'POST', method);
  }
  assert.deepEqual(a.calls, []);
  assert.deepEqual(d.calls, []);
});

test('answer: a cookie POST without the same Origin and x-maitre-request is refused before anything is answered', async () => {
  answerRoomFixture();
  questionBlock();
  const a = answerSpy();
  const port = await startAnswer({ answer: a.answer });
  const self = `http://127.0.0.1:${port}`;
  const body = JSON.stringify({ toolUseId: ANSWER_ID, choice: 'Green' });
  for (const headers of [{ 'x-maitre-request': '1' }, { origin: 'http://evil.example', 'x-maitre-request': '1' }, { origin: self }, { origin: self, 'x-maitre-request': '0' }] as Record<string, string>[]) {
    assert.equal((await call(port, '/api/rooms/p/answer', { auth: 'cookie', body, headers })).status, 403, JSON.stringify(headers));
  }
  assert.deepEqual(a.calls, []);
  const ok = await call(port, '/api/rooms/p/answer', { auth: 'cookie', body, headers: { origin: self, 'x-maitre-request': '1' } });
  assert.equal(ok.status, 200, ok.body);
  assert.equal(a.calls.length, 1);
});

test('answer: the demo lounge (no reception routes) answers 403', async () => {
  answerRoomFixture();
  questionBlock();
  const port = await startAnswer({ reception: false });
  assert.equal((await answerPost(port, 'p', { toolUseId: ANSWER_ID, choice: 'Green' })).status, 403);
});

test('answer: an invalid room name is a 400, an unknown room a 404, and nothing is answered', async () => {
  const a = answerSpy();
  const d = deliverSpy();
  const port = await startAnswer({ answer: a.answer, deliver: d.deliver });
  for (const bad of ['a%2Fb', 'Bad', 'a%00b', '%zz', 'a_b', 'NF%20Bug']) {
    const res = await answerPost(port, bad, { toolUseId: ANSWER_ID, choice: 'Green' });
    assert.equal(res.status, 400, bad);
    assert.equal(res.json?.kind, 'error', bad);
  }
  const ghost = await answerPost(port, 'ghost', { toolUseId: ANSWER_ID, choice: 'Green' });
  assert.equal(ghost.status, 404);
  assert.deepEqual(ghost.json, { kind: 'error', message: 'no room named ghost' });
  assert.deepEqual(a.calls, []);
  assert.deepEqual(d.calls, []);
});

test('answer: a bad body is a 400 that never echoes the text, and nothing is answered', async () => {
  answerRoomFixture();
  questionBlock();
  const a = answerSpy();
  const port = await startAnswer({ answer: a.answer });
  const secret = 'SECRET-free-text';
  const bodies: unknown[] = [
    '{bad',
    'null',
    [],
    'x',
    {},
    { toolUseId: ANSWER_ID },
    { toolUseId: ANSWER_ID, choice: 'Green', text: secret },
    { toolUseId: ANSWER_ID, choice: 3 },
    { toolUseId: ANSWER_ID, text: null },
    { toolUseId: 7, choice: 'Green' },
    { toolUseId: 'x'.repeat(201), choice: 'Green' },
    { toolUseId: ANSWER_ID, choice: 'g'.repeat(201) },
    { toolUseId: ANSWER_ID, text: secret + 's'.repeat(2001 - secret.length) },
    { toolUseId: ANSWER_ID, text: '   ' },
    { toolUseId: ANSWER_ID, text: `${secret}\0` },
    { toolUseId: ANSWER_ID, choice: 'Gr\0een' },
    { toolUseId: ANSWER_ID, choice: 'Green', kind: 'permission' },
    { toolUseId: ANSWER_ID, choice: 'Green', declared: false },
    { choice: 'Green', blockSince: '2000' },
    { choice: 'Green', blockSince: null },
  ];
  for (const payload of bodies) {
    const res = await answerPost(port, 'p', payload);
    assert.equal(res.status, 400, JSON.stringify(payload));
    assert.equal(res.json?.kind, 'error', JSON.stringify(payload));
    assert.ok(!res.body.includes(secret), res.body);
  }
  const notJson = await answerPost(port, 'p', { toolUseId: ANSWER_ID, choice: 'Green' }, { headers: { 'content-type': 'text/plain' } });
  assert.equal(notJson.status, 400);
  assert.deepEqual(a.calls, []);
  const atCap = await answerPost(port, 'p', { toolUseId: ANSWER_ID, text: 't'.repeat(2000) });
  assert.equal(atCap.status, 200, atCap.body);
});

test('answer: a body over 16 KiB is a 413 and nothing is answered', async () => {
  answerRoomFixture();
  questionBlock();
  const a = answerSpy();
  const port = await startAnswer({ answer: a.answer });
  const res = await answerPost(port, 'p', JSON.stringify({ toolUseId: ANSWER_ID, choice: 'Green', pad: 'x'.repeat(17 * 1024) }));
  assert.equal(res.status, 413);
  assert.equal(res.json?.kind, 'error');
  assert.deepEqual(a.calls, []);
});

test('answer: a hook block goes to answerRoom with the body as given, and its lines come back', async () => {
  answerRoomFixture();
  questionBlock();
  const a = answerSpy({ ok: true, lines: ['p: answered "Green"'] });
  const d = deliverSpy();
  const port = await startAnswer({ answer: a.answer, deliver: d.deliver });
  const res = await answerPost(port, 'p', { toolUseId: ANSWER_ID, choice: 'Green' });
  assert.equal(res.status, 200, res.body);
  assert.deepEqual(res.json, { kind: 'ok', lines: ['p: answered "Green"'] });
  assert.deepEqual(a.calls, [{ room: 'p', answer: { toolUseId: ANSWER_ID, choice: 'Green' } }]);
  const text = await answerPost(port, 'p', { toolUseId: ANSWER_ID, text: 'a teal one', declared: true });
  assert.equal(text.status, 200, text.body);
  assert.deepEqual(a.calls[1], { room: 'p', answer: { toolUseId: ANSWER_ID, text: 'a teal one' } });
  assert.deepEqual(d.calls, []);
});

test("answer: answerRoom's refusal is a 200 notSent with its reason, needsYou and the open-in-terminal hint", async () => {
  answerRoomFixture();
  questionBlock();
  const a = answerSpy({ ok: false, reason: NO_MATCH, needsYou: true });
  const port = await startAnswer({ answer: a.answer });
  const res = await answerPost(port, 'p', { toolUseId: ANSWER_ID, text: 'SECRET-free-text' });
  assert.equal(res.status, 200, res.body);
  assert.deepEqual(res.json, { kind: 'notSent', lines: [NO_MATCH], needsYou: true, open: true });
  assert.ok(!res.body.includes('SECRET'));
});

test('answer: a stale panel (no toolUseId, or another one) gets 409 "the room moved on" and answerRoom is never called', async () => {
  answerRoomFixture();
  questionBlock();
  const a = answerSpy();
  const port = await startAnswer({ answer: a.answer });
  for (const payload of [{ choice: 'Green' }, { toolUseId: 'toolu_older', choice: 'Green' }, { toolUseId: '', choice: 'Green' }]) {
    const res = await answerPost(port, 'p', payload);
    assert.equal(res.status, 409, JSON.stringify(payload));
    assert.deepEqual(res.json, { kind: 'error', message: 'the room moved on; look again' });
  }
  assert.deepEqual(a.calls, []);
});

test('answer: a room with no block, or one the hook could not pair, is never answered', async () => {
  answerRoomFixture();
  hookLines('p', { event: 'SessionStart' }, { event: 'Stop' });
  const a = answerSpy();
  const d = deliverSpy();
  const port = await startAnswer({ answer: a.answer, deliver: d.deliver });
  const none = await answerPost(port, 'p', { toolUseId: ANSWER_ID, choice: 'Green' });
  assert.equal(none.status, 409);
  assert.deepEqual(none.json, { kind: 'error', message: 'the room moved on; look again' });
  hookLines('p', { event: 'PermissionRequest', tool: 'Bash', input: { command: 'ls' } });
  const unpaired = await answerPost(port, 'p', { choice: 'yes-once' });
  assert.equal(unpaired.status, 200, unpaired.body);
  assert.deepEqual(unpaired.json, { kind: 'notSent', lines: [NO_MATCH], needsYou: true, open: true });
  assert.deepEqual(a.calls, []);
  assert.deepEqual(d.calls, []);
});

test("answer: a declared block's option is delivered as a message, its exact label only", async () => {
  answerRoomFixture();
  declaredBlock();
  const a = answerSpy();
  const d = deliverSpy();
  const port = await startAnswer({ answer: a.answer, deliver: d.deliver });
  for (const payload of [{ choice: 'ship it' }, { choice: 'Ship it ' }, { choice: 'Green' }, { toolUseId: ANSWER_ID, choice: 'Ship it' }]) {
    const no = await answerPost(port, 'p', { ...payload, blockSince: SINCE });
    assert.equal(no.status, 409, JSON.stringify(payload));
    assert.deepEqual(no.json, { kind: 'error', message: 'the room moved on; look again' });
  }
  const res = await answerPost(port, 'p', { choice: 'Ship it', blockSince: SINCE });
  assert.equal(res.status, 200, res.body);
  assert.deepEqual(res.json, { kind: 'ok', lines: ['sent to p'] });
  assert.deepEqual(d.calls, [{ room: 'p', text: 'Ship it' }]);
  declare('p', ['Ship it', 'Wait'], SINCE + 1);
  const text = await answerPost(port, 'p', { text: 'ship it on Monday', blockSince: SINCE + 1 });
  assert.equal(text.status, 200, text.body);
  assert.deepEqual(d.calls[1], { room: 'p', text: 'ship it on Monday' });
  assert.equal(d.calls.length, 2);
  assert.deepEqual(a.calls, []);
});

test("answer: a declared block's delivery that is refused, uncertain or would land on a draft is a notSent with needsYou", async () => {
  answerRoomFixture();
  declaredBlock();
  // deliverToRoom refuses a draft (or a box it cannot read) and a busy room before typing.
  const cases: { deliver: Delivered | Error; lines: string[]; typed?: false }[] = [
    { deliver: { result: 'unsent', busy: false }, lines: ["not confirmed: the request may be typed in p's input — check its tab and press Enter there"] },
    { deliver: new Error('room p is waiting on you — answer it in its tab\nmore'), lines: ['room p is waiting on you — answer it in its tab'] },
    { deliver: new DraftInBox('p', UNSENT_TEXT), lines: ['p: a draft sits in its input box; send or clear it in its tab'], typed: false },
    { deliver: new DraftInBox('p', 'could not find its input line'), lines: ['p: could not find its input line'], typed: false },
    { deliver: new DeliveryBusy('p'), lines: ['p: another message to it is on its way; try again in a moment'], typed: false },
  ];
  for (const [i, c] of cases.entries()) {
    // A new block for each case: an outcome that may have typed answers its block.
    declare('p', ['Ship it', 'Wait'], SINCE + 10 + i);
    const d = deliverSpy(c.deliver, c.typed);
    const port = await startAnswer({ deliver: d.deliver });
    const res = await answerPost(port, 'p', { text: 'SECRET-free-text', blockSince: SINCE + 10 + i });
    assert.equal(res.status, 200, res.body);
    assert.deepEqual(res.json, { kind: 'notSent', lines: c.lines, needsYou: true, open: true });
    assert.ok(!res.body.includes('SECRET'));
    assert.equal(d.calls.length, 1, JSON.stringify(c));
    if (c.typed === false) assert.ok(!readFileSync(roomEventsFile('p'), 'utf8').includes(`"declared_since":${SINCE + 10 + i}`), 'refused before typing: still answerable');
    await server?.close();
    server = undefined;
  }
});

test('answer: the folder-trust note takes trust yes or no through the same checks, and only then reaches the trust answer', async () => {
  answerRoomFixture();
  hookLines('p', { event: 'SessionStart' }, { event: 'Stop' });
  noteStarting('p', TRUST_BLOCKED_TEXT, process.env, undefined, undefined, '/tmp/p');
  const since = JSON.parse(readFileSync(roomEventsFile('p'), 'utf8').trim().split('\n').at(-1)!).ts as number;
  const calls: unknown[][] = [];
  const trust: TrustFn = async (room, choice, s) => {
    calls.push([room, choice, s]);
    return { ok: true, lines: [`${room}: trusted its folder`] };
  };
  const a = answerSpy();
  const d = deliverSpy();
  const port = await startAnswer({ answer: a.answer, deliver: d.deliver, trust });
  const self = `http://127.0.0.1:${port}`;
  const body = JSON.stringify({ blockSince: since, trust: 'yes' });
  assert.equal((await call(port, '/api/rooms/p/answer', { auth: 'cookie', body, headers: { origin: 'http://evil.example', 'x-maitre-request': '1' } })).status, 403);
  assert.equal((await call(port, '/api/rooms/p/answer', { auth: 'cookie', body, headers: { origin: self } })).status, 403);
  assert.deepEqual(calls, []);
  for (const payload of [{ text: 'yes' }, { choice: 'yes', blockSince: since }, { trust: 'yes', blockSince: since + 1 }, { trust: 'yes' }]) {
    assert.equal((await answerPost(port, 'p', payload)).status, 409, JSON.stringify(payload));
  }
  assert.equal((await answerPost(port, 'p', { trust: 'always', blockSince: since })).status, 400);
  assert.deepEqual(calls, []);
  const ok = await call(port, '/api/rooms/p/answer', { auth: 'cookie', body, headers: { origin: self, 'x-maitre-request': '1' } });
  assert.equal(ok.status, 200);
  assert.deepEqual(ok.json, { kind: 'ok', lines: ['p: trusted its folder'] });
  assert.deepEqual(calls, [['p', 'yes', since]]);
  assert.deepEqual(a.calls, []);
  assert.deepEqual(d.calls, []);
});

test("answer: maître's own starting and trust notes are refused with 409, nothing answered or delivered", async () => {
  for (const note of [STARTING_TEXT, TRUST_BLOCKED_TEXT]) {
    answerRoomFixture();
    hookLines('p', { event: 'SessionStart' }, { event: 'Stop' });
    noteStarting('p', note, process.env);
    const a = answerSpy();
    const d = deliverSpy();
    const port = await startAnswer({ answer: a.answer, deliver: d.deliver });
    for (const payload of [{ text: 'yes' }, { choice: 'yes' }, { text: 'yes', blockSince: 1003 }]) {
      const res = await answerPost(port, 'p', payload);
      assert.equal(res.status, 409, `${note} ${JSON.stringify(payload)}`);
      assert.equal(res.json?.kind, 'error');
    }
    assert.deepEqual(a.calls, []);
    assert.deepEqual(d.calls, []);
    await server?.close();
    server = undefined;
  }
});

test('answer: it never waits on the reception queue, and a second declared answer while one is on its way is refused', async () => {
  answerRoomFixture();
  declaredBlock();
  const queue = new ReceptionQueue();
  const held = gate();
  const job = queue.run(() => held.wait);
  const d = deliverSpy();
  const slow = gate();
  d.holdOn(slow.wait);
  const port = await startAnswer({ deliver: d.deliver, queue });
  const first = answerPost(port, 'p', { choice: 'Ship it', blockSince: SINCE });
  for (let i = 0; d.calls.length === 0 && i < 400; i++) await tick(5);
  assert.equal(d.calls.length, 1);
  let answered: Res | undefined;
  const pending = answerPost(port, 'p', { choice: 'Wait', blockSince: SINCE }).then((r) => (answered = r));
  for (let i = 0; answered === undefined && d.calls.length < 2 && i < 400; i++) await tick(5);
  assert.deepEqual(d.calls, [{ room: 'p', text: 'Ship it' }]);
  slow.open();
  const second = await pending;
  assert.equal(second.status, 200, second.body);
  assert.deepEqual(second.json, { kind: 'notSent', lines: ['an answer to this room is already on its way'], needsYou: true, open: true });
  const res = await first;
  assert.deepEqual(res.json, { kind: 'ok', lines: ['sent to p'] });
  assert.deepEqual(d.calls, [{ room: 'p', text: 'Ship it' }]);
  held.open();
  await job;
});

test("answer: with the real wiring, a declared block's label reaches the room's Claude as a prompt and the block clears", async () => {
  await openRoom({ name: 'p', model: 'sonnet', taskType: 'simple', brief: 'x' }, process.env, FAST);
  appendRoomLine('p', 'MaitreStatus', { status: 'blocked', text: 'Ready to ship?', options: ['Ship it', 'Wait'] });
  const blockSince = JSON.parse(readFileSync(roomEventsFile('p'), 'utf8').trim().split('\n').at(-1)!).ts as number;
  const port = await start();
  const res = await answerPost(port, 'p', { choice: 'Ship it', blockSince });
  assert.equal(res.status, 200, res.body);
  assert.deepEqual(res.json, { kind: 'ok', lines: ['sent to p'] });
  assert.deepEqual(herdrCalls('agent', 'prompt').at(-1)?.slice(3), ['Ship it']);
  const again = await answerPost(port, 'p', { choice: 'Ship it', blockSince });
  assert.equal(again.status, 409, again.body);
  assert.equal(herdrCalls('agent', 'prompt').filter((c) => c[3] === 'Ship it').length, 1);
});

test('answer: a declared block is answered only with its own blockSince; a hook block refuses one', async () => {
  answerRoomFixture();
  declaredBlock('p', ['Ship it', 'Wait'], SINCE);
  declare('p', ['Ship it', 'Wait'], SINCE + 5);
  const d = deliverSpy();
  const port = await startAnswer({ deliver: d.deliver });
  for (const payload of [{ choice: 'Ship it' }, { choice: 'Ship it', blockSince: SINCE }, { text: 'go', blockSince: SINCE }]) {
    const res = await answerPost(port, 'p', payload);
    assert.equal(res.status, 409, JSON.stringify(payload));
    assert.deepEqual(res.json, { kind: 'error', message: 'the room moved on; look again' });
  }
  assert.deepEqual(d.calls, []);
  const ok = await answerPost(port, 'p', { choice: 'Ship it', blockSince: SINCE + 5 });
  assert.deepEqual(ok.json, { kind: 'ok', lines: ['sent to p'] });
  await server?.close();
  server = undefined;
  answerRoomFixture('q');
  questionBlock('q');
  const a = answerSpy();
  const port2 = await startAnswer({ answer: a.answer });
  const hook = await answerPost(port2, 'q', { toolUseId: ANSWER_ID, choice: 'Green', blockSince: SINCE });
  assert.equal(hook.status, 409);
  assert.deepEqual(a.calls, []);
});

test('answer: a declared answer that may have gone out is never sent again for the same block', async () => {
  const outcomes: (Delivered | Error)[] = [
    { result: 'delivered', busy: false },
    { result: 'unconfirmed', busy: true },
    { result: 'unsent', busy: false },
    new Error('p: herdr timed out — the request may not have been sent; check the room'),
  ];
  for (const [i, outcome] of outcomes.entries()) {
    const result = outcome instanceof Error ? 'thrown after typing' : outcome.result;
    const room = `r${i}`;
    answerRoomFixture(room);
    declaredBlock(room);
    const d = deliverSpy(outcome, true);
    const port = await startAnswer({ deliver: d.deliver });
    await answerPost(port, room, { choice: 'Ship it', blockSince: SINCE });
    for (const payload of [{ choice: 'Ship it' }, { choice: 'Wait' }, { text: 'again' }]) {
      const twice = await answerPost(port, room, { ...payload, blockSince: SINCE });
      assert.equal(twice.status, 200, twice.body);
      assert.deepEqual(twice.json, { kind: 'notSent', lines: ['already sent'], needsYou: true, open: true }, result);
    }
    assert.equal(d.calls.length, 1, result);
    const lines = readFileSync(roomEventsFile(room), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    assert.deepEqual(lines.filter((l) => l.event === 'MaitreAnswered').map((l) => [l.declared_since, l.kind, l.choice]), [[SINCE, 'declared', 'option']], result);
    declare(room, ['Ship it', 'Wait'], SINCE + 1);
    const next = await answerPost(port, room, { choice: 'Wait', blockSince: SINCE + 1 });
    assert.equal(d.calls.length, 2, result);
    assert.equal(next.status, 200);
    await server?.close();
    server = undefined;
  }
});

test('answer: a declared option that would run as a command is never delivered; free text the user typed is', async () => {
  answerRoomFixture();
  const labels = ['/clear', '  !rm -rf x', '#remember', '@file.txt', 'Ship it'];
  declaredBlock('p', labels);
  const d = deliverSpy();
  const port = await startAnswer({ deliver: d.deliver });
  for (const choice of labels.slice(0, 4)) {
    const res = await answerPost(port, 'p', { choice, blockSince: SINCE });
    assert.equal(res.status, 200, res.body);
    assert.deepEqual(res.json, { kind: 'notSent', lines: ['this option would run as a command; answer in the tab'], needsYou: true, open: true }, choice);
  }
  assert.deepEqual(d.calls, []);
  const typed = await answerPost(port, 'p', { text: '/clear', blockSince: SINCE });
  assert.deepEqual(typed.json, { kind: 'ok', lines: ['sent to p'] });
  assert.deepEqual(d.calls, [{ room: 'p', text: '/clear' }]);
});

test('answer: a delivery refused before typing (waiting on you, closing, not running) leaves the block answerable', async () => {
  answerRoomFixture();
  declaredBlock();
  const d = deliverSpy(new Error('room p is waiting on you — answer it in its tab'), false);
  const port = await startAnswer({ deliver: d.deliver });
  for (let i = 0; i < 2; i++) {
    const res = await answerPost(port, 'p', { choice: 'Ship it', blockSince: SINCE });
    assert.deepEqual(res.json, { kind: 'notSent', lines: ['room p is waiting on you — answer it in its tab'], needsYou: true, open: true });
  }
  assert.equal(d.calls.length, 2);
  assert.ok(!readFileSync(roomEventsFile('p'), 'utf8').includes('MaitreAnswered'));
});

test("answer: a declared delivery to a busy room is ok but still needs you; the record names text, never holds it", async () => {
  answerRoomFixture();
  declaredBlock();
  const d = deliverSpy({ result: 'unconfirmed', busy: true });
  const port = await startAnswer({ deliver: d.deliver });
  const res = await answerPost(port, 'p', { text: 'SECRET-free-text', blockSince: SINCE });
  assert.equal(res.status, 200, res.body);
  assert.deepEqual(res.json, { kind: 'ok', lines: ["sent to p — it's busy and will see it during this turn"], needsYou: true, open: true });
  const file = readFileSync(roomEventsFile('p'), 'utf8');
  assert.ok(!file.includes('SECRET'));
  const answered = file.trim().split('\n').map((l) => JSON.parse(l)).filter((l) => l.event === 'MaitreAnswered');
  assert.deepEqual(answered.map((l) => [l.declared_since, l.kind, l.choice]), [[SINCE, 'declared', 'text']]);
});

test('answer: after a restart (or from another process) a declared block already answered is refused from its events alone', async () => {
  answerRoomFixture();
  declaredBlock('p', ['Ship it', 'Wait'], SINCE + 77);
  hookLines('p', { event: 'MaitreAnswered', session: '', declared_since: SINCE + 77, kind: 'declared', choice: 'option', ts: SINCE + 78 });
  const d = deliverSpy();
  const port = await startAnswer({ deliver: d.deliver });
  const res = await answerPost(port, 'p', { choice: 'Ship it', blockSince: SINCE + 77 });
  assert.deepEqual(res.json, { kind: 'notSent', lines: ['already sent'], needsYou: true, open: true });
  assert.deepEqual(d.calls, []);
});

test('answer: a declared block replaced while deliverToRoom looks is never answered: its last check before typing fails', async () => {
  answerRoomFixture();
  declaredBlock();
  const checks: boolean[] = [];
  const deliver: DeliverFn = async (room, _text, _env, opts) => {
    checks.push(opts.beforeTyping?.() ?? true);
    declare('p', ['Ship it', 'Wait'], SINCE + 9);
    const still = opts.beforeTyping?.() ?? true;
    checks.push(still);
    if (!still) throw new StaleDelivery(room);
    opts.typed?.();
    return { result: 'delivered', busy: false };
  };
  const port = await startAnswer({ deliver });
  const res = await answerPost(port, 'p', { choice: 'Ship it', blockSince: SINCE });
  assert.equal(res.status, 409, res.body);
  assert.deepEqual(res.json, { kind: 'error', message: 'the room moved on; look again' });
  assert.deepEqual(checks, [true, false]);
  assert.ok(!readFileSync(roomEventsFile('p'), 'utf8').includes('MaitreAnswered'));
});

test('answer: a declared label, or declared free text, holding hidden, control, bidi characters or a newline is never delivered', async () => {
  answerRoomFixture();
  const labels = ['\u200b/clear', '\u007f/clear', '\u202e/clear', 'Ship\nit', 'Ship it'];
  declaredBlock('p', labels);
  const d = deliverSpy();
  const port = await startAnswer({ deliver: d.deliver });
  for (const choice of labels.slice(0, 4)) {
    const res = await answerPost(port, 'p', { choice, blockSince: SINCE });
    assert.equal(res.status, 200, res.body);
    assert.deepEqual(res.json, { kind: 'notSent', lines: ['this option holds hidden or control characters; answer in the tab'], needsYou: true, open: true }, JSON.stringify(choice));
  }
  for (const text of ['ok\u200b', 'two\nlines', '\u202eok', 'ok\u007f']) {
    const res = await answerPost(port, 'p', { text, blockSince: SINCE });
    assert.deepEqual(res.json, { kind: 'notSent', lines: ['the text holds hidden or control characters, or a newline; answer in the tab'], needsYou: true, open: true }, JSON.stringify(text));
  }
  assert.deepEqual(d.calls, []);
});

test('answer: a declared block whose question or another option holds hidden characters takes no answer, even a plain one', async () => {
  answerRoomFixture();
  const d = deliverSpy();
  const port = await startAnswer({ deliver: d.deliver });
  const cases: [string, string, string[]][] = [
    ['the question', 'Ready to \u202epihs?', ['Ship it', 'Wait']],
    ['the question', 'Ready\u200b to ship?', ['Ship it', 'Wait']],
    ['another option', 'Ready to ship?', ['Ship it', 'Wa\u200bit']],
  ];
  let ts = SINCE;
  for (const [name, text, options] of cases) {
    ts += 1000;
    hookLines('p', { event: 'SessionStart' }, { event: 'Stop' });
    hookLines('p', { event: 'MaitreStatus', status: 'blocked', text, options, session: '', ts });
    for (const body of [{ choice: 'Ship it', blockSince: ts }, { text: 'ok', blockSince: ts }]) {
      const res = await answerPost(port, 'p', body);
      assert.equal(res.status, 200, res.body);
      assert.deepEqual(res.json, { kind: 'notSent', lines: ['this question holds hidden or control characters; answer in the tab'], needsYou: true, open: true }, `${name}: ${JSON.stringify(body)}`);
    }
  }
  assert.deepEqual(d.calls, []);
  assert.ok(!readFileSync(roomEventsFile('p'), 'utf8').includes('MaitreAnswered'));
});

// --- conversation and message

const convoGet = (port: number, room: string, extra: Parameters<typeof call>[2] = {}) =>
  call(port, `/api/rooms/${room}/conversation`, { method: 'GET', headers: { 'x-maitre-request': '1' }, ...extra });

const messagePost = (port: number, room: string, payload: unknown, extra: Parameters<typeof call>[2] = {}) =>
  call(port, `/api/rooms/${room}/message`, { body: typeof payload === 'string' ? payload : JSON.stringify(payload), ...extra });

const said = (who: 'user' | 'assistant', content: unknown, extra: Record<string, unknown> = {}) => ({ type: who, message: { role: who, content }, ...extra });

// Claude Code's projects folder for the test: transcripts are read only from there, as <session>.jsonl.
function projectsDir(room: string): string {
  process.env.CLAUDE_CONFIG_DIR = join(sb.dir, 'claude');
  const dir = join(sb.dir, 'claude', 'projects', `-tmp-${room}`);
  mkdirSync(dir, { recursive: true });
  return dir;
}

function transcriptFor(room: string, lines: unknown[]): string {
  const file = join(projectsDir(room), 's1.jsonl');
  writeFileSync(file, lines.map((l) => (typeof l === 'string' ? l : JSON.stringify(l))).join('\n') + '\n');
  hookLines(room, { event: 'SessionStart', transcript: file });
  return file;
}

test('conversation: an unchanged transcript is not read again; a changed one is', async () => {
  answerRoomFixture();
  const file = transcriptFor('p', [said('user', 'aaaa')]);
  utimesSync(file, 1_000_000, 1_000_000);
  const port = await startAnswer();
  const turns = async () => ((await convoGet(port, 'p')).json as { turns: { text: string }[] }).turns.map((x) => x.text);
  assert.deepEqual(await turns(), ['aaaa']);
  // Same size and time: the cached turns stand, so the file was not read again.
  writeFileSync(file, JSON.stringify(said('user', 'bbbb')) + '\n');
  utimesSync(file, 1_000_000, 1_000_000);
  assert.deepEqual(await turns(), ['aaaa']);
  appendFileSync(file, JSON.stringify(said('assistant', 'more')) + '\n');
  assert.deepEqual(await turns(), ['bbbb', 'more']);
});

test('conversation: the last turns of the transcript, newest last, filtered, each clipped and 8 KB in all', async () => {
  answerRoomFixture();
  const many = Array.from({ length: 40 }, (_, i) => said(i % 2 ? 'assistant' : 'user', `turn ${i} ${'é'.repeat(300)}`));
  transcriptFor('p', [
    said('user', 'the very first ask'),
    'not json',
    ...many,
    said('user', 'a command caveat', { isMeta: true }),
    said('assistant', 'a subagent turn', { isSidechain: true }),
    said('user', [{ type: 'tool_result', content: 'file contents' }]),
    said('assistant', [{ type: 'text', text: 'all <b>done</b>‮ here\u0007' }, { type: 'tool_use', name: 'Bash', input: { command: 'npm test\n--bail' } }]),
    said('user', `${'x'.repeat(5000)} the end`),
  ]);
  const port = await startAnswer();
  const res = await convoGet(port, 'p', { auth: 'cookie' });
  assert.equal(res.status, 200, res.body);
  assert.equal(res.headers['cache-control'], 'no-store');
  assert.deepEqual(Object.keys(res.json), ['turns']);
  const turns: { who: string; text: string }[] = res.json.turns;
  assert.ok(turns.every((t) => Object.keys(t).join() === 'who,text' && (t.who === 'user' || t.who === 'assistant' || t.who === 'tool')));
  const last = turns.at(-1)!;
  assert.equal(last.who, 'user');
  assert.ok(last.text.startsWith('…') && last.text.endsWith(' the end'), 'a long turn keeps its newest part');
  assert.ok(Buffer.byteLength(last.text) <= 2048);
  assert.deepEqual(turns.at(-2), { who: 'tool', text: 'Bash npm test' }, 'a tool call is one line after the turn that made it, a command only its program and first word');
  assert.deepEqual(turns.at(-3), { who: 'assistant', text: 'all <b>done</b>? here?' });
  assert.ok(turns.at(-4)!.text.startsWith('turn 39 '));
  const total = turns.reduce((n, t) => n + Buffer.byteLength(t.text), 0);
  assert.ok(total <= 8192 && total > 6000, `${total} bytes`);
  assert.ok(!turns.some((t) => /first ask|caveat|subagent|file contents/.test(t.text)));
});

test('conversation: a room without a transcript, or with one that is gone, has no turns; an unknown room is a 404', async () => {
  answerRoomFixture();
  hookLines('p', { event: 'SessionStart' });
  answerRoomFixture('q');
  hookLines('q', { event: 'SessionStart', transcript: join(sb.dir, 'gone.jsonl') });
  answerRoomFixture('r');
  const port = await startAnswer();
  for (const room of ['p', 'q', 'r']) {
    const res = await convoGet(port, room);
    assert.equal(res.status, 200, res.body);
    assert.deepEqual(res.json, { turns: [] }, room);
  }
  assert.equal((await convoGet(port, 'nope')).status, 404);
  for (const bad of ['a%2Fb', 'Bad', '%zz', 'a_b']) assert.equal((await convoGet(port, bad)).status, 400, bad);
});

test('conversation: only a regular <session>.jsonl inside Claude Code\'s projects folder is read; a FIFO never hangs the lounge', async () => {
  const lines = [said('user', 'SECRET hello')].map((l) => JSON.stringify(l)).join('\n') + '\n';
  answerRoomFixture('fifo');
  const fifo = join(projectsDir('fifo'), 's1.jsonl');
  execFileSync('mkfifo', [fifo]);
  hookLines('fifo', { event: 'SessionStart', transcript: fifo });
  answerRoomFixture('link');
  const outside = join(sb.dir, 'outside.jsonl');
  writeFileSync(outside, lines);
  const link = join(projectsDir('link'), 's1.jsonl');
  symlinkSync(outside, link);
  hookLines('link', { event: 'SessionStart', transcript: link });
  answerRoomFixture('named');
  const other = join(projectsDir('named'), 'another-session.jsonl');
  writeFileSync(other, lines);
  hookLines('named', { event: 'SessionStart', transcript: other });
  answerRoomFixture('away');
  writeFileSync(join(sb.dir, 's1.jsonl'), lines);
  hookLines('away', { event: 'SessionStart', transcript: join(sb.dir, 's1.jsonl') });
  answerRoomFixture('dots');
  hookLines('dots', { event: 'SessionStart', transcript: join(projectsDir('dots'), '..', '..', '..', 's1.jsonl') });
  const port = await startAnswer();
  for (const room of ['fifo', 'link', 'named', 'away', 'dots']) {
    const res = await convoGet(port, room);
    assert.equal(res.status, 200, `${room}: ${res.body}`);
    assert.deepEqual(res.json, { turns: [] }, room);
  }
  answerRoomFixture('real');
  transcriptFor('real', [said('user', 'hello')]);
  assert.deepEqual((await convoGet(port, 'real')).json, { turns: [{ who: 'user', text: 'hello' }] });
});

test('conversation: read like the other lounge reads (the cookie), with x-maitre-request; GET only', async () => {
  answerRoomFixture();
  transcriptFor('p', [said('user', 'hello'), said('assistant', 'hi there')]);
  const port = await startAnswer();
  const want = { turns: [{ who: 'user', text: 'hello' }, { who: 'assistant', text: 'hi there' }] };
  assert.deepEqual((await convoGet(port, 'p', { auth: 'cookie' })).json, want);
  assert.deepEqual((await convoGet(port, 'p')).json, want, 'the token header');
  const bare = await call(port, '/api/rooms/p/conversation', { method: 'GET', auth: 'cookie', headers: { cookie: 'other=1' } });
  assert.equal(bare.status, 403, 'no key at all');
  assert.equal((await call(port, '/api/rooms/p/conversation', { method: 'GET', auth: 'cookie' })).status, 403, 'no x-maitre-request');
  assert.equal((await convoGet(port, 'p', { auth: 'cookie', headers: { 'x-maitre-request': '1', origin: 'http://evil.example' } })).status, 403);
  const posted = await call(port, '/api/rooms/p/conversation', { body: '{}' });
  assert.equal(posted.status, 405);
  assert.equal(posted.headers.allow, 'GET');
});

test('conversation and message: the demo lounge (no reception routes) answers 403', async () => {
  answerRoomFixture();
  transcriptFor('p', [said('user', 'hello')]);
  const port = await startAnswer({ reception: false });
  assert.equal((await convoGet(port, 'p')).status, 403);
  assert.equal((await messagePost(port, 'p', { text: 'hi' })).status, 403);
});

test('message: delivered through deliverToRoom, several lines kept, and the text never comes back', async () => {
  answerRoomFixture();
  hookLines('p', { event: 'SessionStart' }, { event: 'Stop' });
  const d = deliverSpy();
  const port = await startAnswer({ deliver: d.deliver });
  const text = 'SECRET first line\nsecond line';
  const res = await messagePost(port, 'p', { text });
  assert.equal(res.status, 200, res.body);
  assert.deepEqual(res.json, { kind: 'ok', lines: ['sent to p'] });
  assert.deepEqual(d.calls, [{ room: 'p', text }]);
  const busy = deliverSpy({ result: 'unconfirmed', busy: true });
  await server?.close();
  const port2 = await startAnswer({ deliver: busy.deliver });
  assert.deepEqual((await messagePost(port2, 'p', { text: 'later' })).json, { kind: 'ok', lines: ["sent to p — it's busy and will see it during this turn"], needsYou: true, open: true });
});

test('message and declared answer wait for the room\'s delivery lock longer than one confirm window', async () => {
  answerRoomFixture();
  declaredBlock();
  const waits: (number | undefined)[] = [];
  const deliver: DeliverFn = async (_room, _text, _env, opts) => {
    waits.push(opts.lockWaitMs);
    opts.typed?.();
    return { result: 'delivered', busy: false };
  };
  const port = await startAnswer({ deliver });
  assert.deepEqual((await messagePost(port, 'p', { text: 'hi' })).json, { kind: 'ok', lines: ['sent to p'] });
  assert.deepEqual((await answerPost(port, 'p', { choice: 'Ship it', blockSince: SINCE })).json, { kind: 'ok', lines: ['sent to p'] });
  assert.deepEqual(waits, [12_000, 12_000]);
});

test('message: a second message, or a declared answer, while one is on its way is refused at once, never delivered', async () => {
  answerRoomFixture();
  declaredBlock();
  const d = deliverSpy();
  const slow = gate();
  d.holdOn(slow.wait);
  const port = await startAnswer({ deliver: d.deliver });
  const first = messagePost(port, 'p', { text: 'hi' });
  for (let i = 0; d.calls.length === 0 && i < 400; i++) await tick(5);
  // The page gave up on the first and the user pressed Enter again: the same text, or an option.
  const again = await messagePost(port, 'p', { text: 'hi' });
  assert.deepEqual(again.json, { kind: 'notSent', lines: ['a message to this room is already on its way'], needsYou: true, open: true });
  const option = await answerPost(port, 'p', { choice: 'Ship it', blockSince: SINCE });
  assert.deepEqual(option.json, { kind: 'notSent', lines: ['a message to this room is already on its way'], needsYou: true, open: true }, 'it was a message');
  slow.open();
  assert.deepEqual((await first).json, { kind: 'ok', lines: ['sent to p'] });
  assert.deepEqual(d.calls, [{ room: 'p', text: 'hi' }]);
});

test('message: one sent while a declared answer is on its way is refused, and says it was an answer', async () => {
  answerRoomFixture();
  declaredBlock();
  const d = deliverSpy();
  const slow = gate();
  d.holdOn(slow.wait);
  const port = await startAnswer({ deliver: d.deliver });
  const first = answerPost(port, 'p', { choice: 'Ship it', blockSince: SINCE });
  for (let i = 0; d.calls.length === 0 && i < 400; i++) await tick(5);
  const msg = await messagePost(port, 'p', { text: 'hi' });
  assert.deepEqual(msg.json, { kind: 'notSent', lines: ['an answer to this room is already on its way'], needsYou: true, open: true });
  slow.open();
  assert.deepEqual((await first).json, { kind: 'ok', lines: ['sent to p'] });
  assert.deepEqual(d.calls, [{ room: 'p', text: 'Ship it' }]);
});

test("the page waits for a message longer than the lounge's worst case for one", async () => {
  const page = (await import(new URL('../../lounge/js/reception.js', import.meta.url).href)) as { MESSAGE_TIMEOUT_MS: number };
  assert.ok(LOUNGE_DELIVERY_WORST_MS >= WORST_DELIVERY_MS);
  assert.ok(page.MESSAGE_TIMEOUT_MS >= LOUNGE_DELIVERY_WORST_MS + 10_000, `${page.MESSAGE_TIMEOUT_MS} vs ${LOUNGE_DELIVERY_WORST_MS}`);
});

test('message: refused unless it is 1 to 2000 plain characters (newlines allowed), with nothing delivered or echoed', async () => {
  answerRoomFixture();
  hookLines('p', { event: 'SessionStart' }, { event: 'Stop' });
  const d = deliverSpy();
  const port = await startAnswer({ deliver: d.deliver });
  const bad: unknown[] = [
    {}, { text: '' }, { text: '  \n ' }, { text: 7 }, { text: 'SECRET', extra: 1 }, [], 'null',
    { text: 'x'.repeat(2001) }, { text: 'SECRET‮' }, { text: 'SECRET​' }, { text: 'SECRET\r\nx' }, { text: 'SECRET\tx' }, { text: 'SECRET\u0000' },
  ];
  for (const payload of bad) {
    const res = await messagePost(port, 'p', payload);
    assert.equal(res.status, 400, JSON.stringify(payload));
    assert.equal(res.json?.kind, 'error');
    assert.ok(!res.body.includes('SECRET'), res.body);
  }
  assert.equal((await messagePost(port, 'p', 'not json')).status, 400);
  assert.deepEqual(d.calls, []);
  assert.equal((await messagePost(port, 'p', { text: 'y'.repeat(2000) })).status, 200);
  assert.equal((await messagePost(port, 'nope', { text: 'hi' })).status, 404);
});

test('message: a draft in the box, a delivery that may be typed, or a refusal is notSent with needsYou', async () => {
  answerRoomFixture();
  hookLines('p', { event: 'SessionStart' }, { event: 'Stop' });
  const cases: { deliver: Delivered | Error; lines: string[] }[] = [
    { deliver: new DraftInBox('p', UNSENT_TEXT), lines: ['p: a draft sits in its input box; send or clear it in its tab'] },
    { deliver: new DraftInBox('p', 'could not find its input line'), lines: ['p: could not find its input line'] },
    { deliver: new DeliveryBusy('p'), lines: ['p: another message to it is on its way; try again in a moment'] },
    { deliver: { result: 'unsent', busy: false }, lines: ["not confirmed: the request may be typed in p's input — check its tab and press Enter there"] },
    { deliver: new Error('room p is waiting on you — answer it in its tab\nmore'), lines: ['room p is waiting on you — answer it in its tab'] },
  ];
  for (const c of cases) {
    const d = deliverSpy(c.deliver, false);
    const port = await startAnswer({ deliver: d.deliver });
    const res = await messagePost(port, 'p', { text: 'SECRET-message' });
    assert.equal(res.status, 200, res.body);
    assert.deepEqual(res.json, { kind: 'notSent', lines: c.lines, needsYou: true, open: true });
    assert.ok(!res.body.includes('SECRET'));
    assert.equal(d.calls.length, 1);
    await server?.close();
    server = undefined;
  }
});

test('message: a room waiting on a prompt is answered through /answer, never sent a message', async () => {
  answerRoomFixture();
  questionBlock();
  const d = deliverSpy();
  const port = await startAnswer({ deliver: d.deliver });
  const res = await messagePost(port, 'p', { text: 'hello' });
  assert.equal(res.status, 200, res.body);
  assert.deepEqual(res.json, { kind: 'notSent', lines: ['p is waiting on a prompt: answer it in the panel or its tab'], needsYou: true, open: true });
  assert.deepEqual(d.calls, []);
});

test('message: a cookie POST without the same Origin and x-maitre-request is refused; GET is a 405', async () => {
  answerRoomFixture();
  hookLines('p', { event: 'SessionStart' }, { event: 'Stop' });
  const d = deliverSpy();
  const port = await startAnswer({ deliver: d.deliver });
  const self = `http://127.0.0.1:${port}`;
  const body = JSON.stringify({ text: 'hi' });
  for (const headers of [{ 'x-maitre-request': '1' }, { origin: 'http://evil.example', 'x-maitre-request': '1' }, { origin: self }] as Record<string, string>[]) {
    assert.equal((await call(port, '/api/rooms/p/message', { auth: 'cookie', body, headers })).status, 403, JSON.stringify(headers));
  }
  assert.deepEqual(d.calls, []);
  assert.equal((await call(port, '/api/rooms/p/message', { auth: 'cookie', body, headers: { origin: self, 'x-maitre-request': '1' } })).status, 200);
  const get = await call(port, '/api/rooms/p/message', { method: 'GET' });
  assert.equal(get.status, 405);
  assert.equal(get.headers.allow, 'POST');
});

test('message: with the real wiring, the text reaches the room as a prompt, and a draft in its box stops it', async () => {
  await openRoom({ name: 'p', model: 'sonnet', taskType: 'simple', brief: 'x' }, process.env, FAST);
  const port = await start();
  const res = await messagePost(port, 'p', { text: 'two\nlines' });
  assert.equal(res.status, 200, res.body);
  assert.deepEqual(res.json, { kind: 'ok', lines: ['sent to p'] });
  assert.deepEqual(herdrCalls('agent', 'prompt').at(-1)?.slice(3), ['two\nlines']);
  const st = sb.state();
  st.panes['w1:p1']!.screen = `${'─'.repeat(40)}\n❯ my own draft\n${'─'.repeat(40)}\n`;
  sb.setState(st);
  const prompts = herdrCalls('agent', 'prompt').length;
  const draft = await messagePost(port, 'p', { text: 'again' });
  assert.deepEqual(draft.json, { kind: 'notSent', lines: ['p: a draft sits in its input box; send or clear it in its tab'], needsYou: true, open: true });
  assert.equal(herdrCalls('agent', 'prompt').length, prompts, 'nothing typed over the draft');
});

test('a room that cannot be typed into: the message field and a declared block say so, and nothing is typed', async () => {
  await openRoom({ name: 'work', model: 'sonnet', taskType: 'simple', brief: 'x' }, process.env, FAST);
  Object.assign(herdrBackend, { canType: false });
  const port = await start();
  const sent = await call(port, '/api/rooms/work/message', { body: JSON.stringify({ text: 'hello' }) });
  assert.deepEqual(sent.json, { kind: 'notSent', lines: ['work: needs you: type it in its window'], needsYou: true, open: true });
  const since = Date.now() + 1_000;
  hookLines('work', { event: 'MaitreStatus', status: 'blocked', text: 'which one?', options: ['a', 'b'], session: '', ts: since });
  assert.deepEqual(await answerBlock('work', { blockSince: since, choice: 'a' }, process.env), { ok: false, lines: ['answer it in its window'] });
  assert.deepEqual(herdrCalls('agent', 'prompt'), []);
});

test("terminal: a backend that cannot type gives focus()'s note to the panel, with no display or terminal needed", async () => {
  await openRoom({ name: 'work', model: 'sonnet', taskType: 'simple', brief: 'x' }, process.env, FAST);
  Object.assign(herdrBackend, { canType: false, focus: async () => ({ note: 'look for the window titled scratch / work' }) });
  const spawned: Spawned[] = [];
  const port = await start({ env: displayless(), spawned });
  const res = await call(port, '/api/rooms/work/terminal');
  assert.deepEqual(res.json, { kind: 'ok', note: 'look for the window titled scratch / work' });
  assert.deepEqual(spawned, []);
});
