import { after } from 'node:test';
import { testOn } from './win32.js';
import assert from 'node:assert/strict';
import { writeExe } from './fake-exe.js';
import { spawn, type ChildProcess } from 'node:child_process';
import { createServer as createHttp, type IncomingHttpHeaders } from 'node:http';
import { createServer as createTcp, type Server as TcpServer, type Socket } from 'node:net';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHmac } from 'node:crypto';
import { readLoungeInfo } from '../src/lounge-file.js';
import { runtimeContent, runtimeFile } from '../src/runtime-pointer.js';

const test = testOn(import.meta.url);

const ROOT = fileURLToPath(new URL('../../', import.meta.url));
const RUN_SH = join(ROOT, 'plugin', 'hooks', 'run.sh');
const TOKEN = 'ab'.repeat(32);
const SESSION = '0a1b2c3d-0000-4000-8000-000000000001';
const PERF = process.env.MAITRE_PERF === '1';
// Loose enough for a loaded machine, and far under the 590 s a hook that hangs would take.
const BOUND_MS = 8000;

type Env = Record<string, string | undefined>;

const cleanups: (() => void)[] = [];
after(() => {
  for (const c of cleanups.splice(0)) {
    try {
      c();
    } catch {
      // best effort
    }
  }
});

interface Req {
  port: number;
  method: string;
  path: string;
  query: URLSearchParams;
  headers: IncomingHttpHeaders;
  body: string;
}

interface Reply {
  status?: number;
  body?: unknown;
  hang?: boolean;
  destroy?: boolean;
}

interface Handlers {
  ping?: (r: Req) => Reply;
  hook?: (r: Req) => Reply;
  decision?: (r: Req, n: number) => Reply;
}

interface Lounge {
  port: number;
  requests: Req[];
  at(path: string): Req[];
}

const proofFor = (token: string, port: unknown, nonce: string): string => createHmac('sha256', token).update(`${port}:${nonce}`).digest('hex');

async function fakeLounge(h: Handlers = {}): Promise<Lounge> {
  const requests: Req[] = [];
  let polls = 0;
  const server = createHttp((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      const url = new URL(req.url ?? '/', 'http://x');
      const rec: Req = { method: req.method ?? '', path: url.pathname, query: url.searchParams, headers: req.headers, port: req.socket.localPort!, body: Buffer.concat(chunks).toString('utf8') };
      requests.push(rec);
      let reply: Reply;
      if (rec.path === '/api/ping') reply = h.ping?.(rec) ?? { body: { app: 'maitre', pid: process.pid, proof: proofFor(TOKEN, rec.port, rec.query.get('nonce') ?? '') } };
      else if (rec.path === '/api/hook') reply = h.hook?.(rec) ?? { body: { kind: 'ok' } };
      else if (rec.path === '/api/hook/decision') reply = h.decision?.(rec, polls++) ?? { body: { kind: 'wait' } };
      else reply = { status: 404, body: {} };
      if (reply.hang) return;
      if (reply.destroy) return req.socket.destroy();
      res.writeHead(reply.status ?? 200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(reply.body ?? {}));
    });
  });
  await new Promise<void>((ok) => server.listen(0, '127.0.0.1', ok));
  cleanups.push(() => {
    server.closeAllConnections();
    server.close();
  });
  return { port: (server.address() as { port: number }).port, requests, at: (p) => requests.filter((r) => r.path === p) };
}

async function freePort(): Promise<number> {
  const s = createTcp();
  await new Promise<void>((ok) => s.listen(0, '127.0.0.1', ok));
  const port = (s.address() as { port: number }).port;
  await new Promise<void>((ok) => s.close(() => ok()));
  return port;
}

async function mute(): Promise<number> {
  const sockets: Socket[] = [];
  const s: TcpServer = createTcp((c) => sockets.push(c));
  await new Promise<void>((ok) => s.listen(0, '127.0.0.1', ok));
  cleanups.push(() => {
    for (const c of sockets) c.destroy();
    s.close();
  });
  return (s.address() as { port: number }).port;
}

interface Box {
  tmp: string;
  maitreHome: string;
}

function box(): Box {
  const tmp = mkdtempSync(join(tmpdir(), 'mt-sh-'));
  cleanups.push(() => rmSync(tmp, { recursive: true, force: true }));
  const maitreHome = join(tmp, 'mh');
  mkdirSync(maitreHome, { recursive: true });
  return { tmp, maitreHome };
}

function writePointer(dir: string, maitreHome: string, node = process.execPath, v = 1): void {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'runtime.json'), JSON.stringify({ v, node, maitreHome }, null, 2) + '\n', { mode: 0o600 });
}

function writeLoungeJson(maitreHome: string, port: number, pid = process.pid): void {
  mkdirSync(maitreHome, { recursive: true });
  writeFileSync(join(maitreHome, 'lounge.json'), JSON.stringify({ port, token: TOKEN, pid }), { mode: 0o600 });
}

// A box wired to a lounge on `port`, with the pointer where the harness's own XDG_CONFIG_HOME points.
function wired(port: number, pid = process.pid): Box {
  const b = box();
  writePointer(join(b.tmp, 'cfg', 'maitre'), b.maitreHome);
  writeLoungeJson(b.maitreHome, port, pid);
  return b;
}

interface Run {
  status: number | null;
  stdout: string;
  stderr: string;
  ms: number;
}

function startHook(b: Box, payload: unknown, env: Env = {}): { child: ChildProcess; result: Promise<Run> } {
  const input = typeof payload === 'string' ? payload : JSON.stringify(payload);
  const merged: Env = { PATH: process.env.PATH ?? '', HOME: b.tmp, XDG_CONFIG_HOME: join(b.tmp, 'cfg'), CLAUDE_CODE_ENTRYPOINT: 'cli', MAITRE_SESSION_HOOK_POST_MS: '10000', ...env };
  const childEnv: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(merged)) if (v !== undefined) childEnv[k] = v;
  const t0 = performance.now();
  const child = spawn('sh', [RUN_SH], { cwd: b.tmp, env: childEnv, stdio: ['pipe', 'pipe', 'pipe'] });
  let stdout = '';
  let stderr = '';
  child.stdout!.setEncoding('utf8').on('data', (c: string) => (stdout += c));
  child.stderr!.setEncoding('utf8').on('data', (c: string) => (stderr += c));
  child.stdin!.on('error', () => undefined);
  child.stdin!.end(input);
  const result = new Promise<Run>((ok) => child.on('close', (status) => ok({ status, stdout, stderr, ms: performance.now() - t0 })));
  cleanups.push(() => child.kill('SIGKILL'));
  return { child, result };
}

function runHook(b: Box, payload: unknown, env: Env = {}): Promise<Run> {
  return startHook(b, payload, env).result;
}

function assertQuiet(r: Run): void {
  assert.equal(r.status, 0);
  assert.equal(r.stdout, '');
  assert.equal(r.stderr, '');
  assert.ok(r.ms < BOUND_MS, `took ${r.ms.toFixed(0)} ms`);
}

const stop = { session_id: SESSION, hook_event_name: 'Stop', cwd: '/work/proj', permission_mode: 'default', last_assistant_message: 'z'.repeat(2000) };
const askPermission = { session_id: SESSION, hook_event_name: 'PermissionRequest', tool_name: 'Bash', tool_input: { command: 'ls' }, cwd: '/work/proj', permission_mode: 'default' };
const question = 'Qual cor?';
const askInput = {
  questions: [{ question, header: 'Cor', multiSelect: false, options: [{ label: 'Verde', description: 'v'.repeat(5000) }, { label: 'Azul', description: 'a' }] }],
};
const askQuestion = { ...askPermission, tool_name: 'AskUserQuestion', tool_input: askInput };

const ALLOW = { hookSpecificOutput: { hookEventName: 'PermissionRequest', decision: { behavior: 'allow' } } };

function decide(decision: unknown): Handlers {
  return { hook: () => ({ body: { kind: 'ok', prompt: 'p1' } }), decision: () => ({ body: { kind: 'decision', decision } }) };
}

function tokens(l: Lounge): Req[] {
  return l.requests.filter((r) => r.headers['x-maitre-token'] !== undefined);
}

// Anti-goals

test('lounge down: PermissionRequest exits at once', async () => {
  const b = wired(await freePort());
  assertQuiet(await runHook(b, askPermission));
});

test('lounge accepts but never answers: exits within the 300 ms budget', async () => {
  const b = wired(await mute());
  const r = await runHook(b, askPermission, { MAITRE_SESSION_HOOK_POST_MS: undefined });
  assertQuiet(r);
});

test('released lounge (pid 0), port 0, dead pid: no request is sent and no token leaves', async () => {
  const dead = spawn(process.execPath, ['-e', '0']);
  await new Promise((ok) => dead.on('close', ok));
  const rows: [string, (port: number) => Box][] = [
    ['pid 0', (port) => wired(port, 0)],
    ['dead pid', (port) => wired(port, dead.pid!)],
    ['port 0', () => wired(0)],
  ];
  for (const [name, make] of rows) {
    const l = await fakeLounge();
    assertQuiet(await runHook(make(l.port), askPermission));
    assert.equal(l.requests.length, 0, name);
  }
});

test('a port held by another program: ping fails and the token is never sent', async () => {
  const l = await fakeLounge({ ping: () => ({ body: { app: 'other', pid: process.pid } }) });
  assertQuiet(await runHook(wired(l.port), askPermission));
  assert.equal(tokens(l).length, 0);
  assert.equal(l.at('/api/hook').length, 0);
  const wrongPid = await fakeLounge({ ping: () => ({ body: { app: 'maitre', pid: process.pid + 1 } }) });
  assertQuiet(await runHook(wired(wrongPid.port), askPermission));
  assert.equal(wrongPid.at('/api/hook').length, 0);
});

test('a port held by a program that does not know the token: no POST, no token, no output', async () => {
  const replies: [string, (r: Req) => Reply][] = [
    ['no proof', () => ({ body: { app: 'maitre', pid: process.pid } })],
    ['proof from another token', (r) => ({ body: { app: 'maitre', pid: process.pid, proof: proofFor('cd'.repeat(32), r.port, r.query.get('nonce') ?? '') } })],
    ['proof for another nonce', (r) => ({ body: { app: 'maitre', pid: process.pid, proof: proofFor(TOKEN, r.port, '0'.repeat(32)) } })],
    ['proof for another port', (r) => ({ body: { app: 'maitre', pid: process.pid, proof: proofFor(TOKEN, r.port + 1, r.query.get('nonce') ?? '') } })],
    ['short proof', () => ({ body: { app: 'maitre', pid: process.pid, proof: 'ab' } })],
    ['proof not a string', () => ({ body: { app: 'maitre', pid: process.pid, proof: 1 } })],
  ];
  for (const [name, ping] of replies) {
    const l = await fakeLounge({ ...decide({ behavior: 'allow' }), ping });
    assertQuiet(await runHook(wired(l.port), askPermission));
    assert.equal(tokens(l).length, 0, name);
    assert.deepEqual(l.requests.map((r) => r.path), ['/api/ping'], name);
  }
});

test('each ping carries a fresh nonce', async () => {
  const l = await fakeLounge();
  const b = wired(l.port);
  assertQuiet(await runHook(b, stop));
  assertQuiet(await runHook(b, stop));
  const nonces = l.at('/api/ping').map((r) => r.query.get('nonce'));
  assert.equal(nonces.length, 2);
  for (const n of nonces) assert.match(n ?? '', /^[0-9a-f]{32}$/);
  assert.notEqual(nonces[0], nonces[1]);
});

test('run.sh never starts a node named by a pointer others may write, nor a node others may write', async () => {
  const plant = (b: Box): string => {
    const node = join(b.tmp, 'fake-node');
    writeExe(node, `#!/bin/sh\ntouch "${join(b.tmp, 'node-ran')}"\nexec "${process.execPath}" "$@"\n`);
    chmodSync(node, 0o755);
    writePointer(join(b.tmp, 'cfg', 'maitre'), b.maitreHome, node);
    return node;
  };
  const l = await fakeLounge();
  const ok = wired(l.port);
  plant(ok);
  assertQuiet(await runHook(ok, stop));
  assert.equal(existsSync(join(ok.tmp, 'node-ran')), true, 'a private pointer and node run');
  for (const [name, f] of [
    ['pointer group-writable', (b: Box) => chmodSync(join(b.tmp, 'cfg', 'maitre', 'runtime.json'), 0o620)],
    ['pointer other-writable', (b: Box) => chmodSync(join(b.tmp, 'cfg', 'maitre', 'runtime.json'), 0o602)],
    ['node group-writable', (b: Box) => chmodSync(join(b.tmp, 'fake-node'), 0o775)],
    ['node other-writable', (b: Box) => chmodSync(join(b.tmp, 'fake-node'), 0o757)],
  ] as const) {
    const b = wired(l.port);
    plant(b);
    f(b);
    assertQuiet(await runHook(b, stop));
    assert.equal(existsSync(join(b.tmp, 'node-ran')), false, name);
  }
});

test('a lounge.json or runtime.json that group or others may write is never read', async () => {
  for (const [name, file, mode] of [
    ['lounge.json group-writable', 'lounge', 0o620],
    ['lounge.json other-writable', 'lounge', 0o602],
    ['runtime.json group-writable', 'pointer', 0o620],
    ['runtime.json other-writable', 'pointer', 0o602],
  ] as const) {
    const l = await fakeLounge();
    const b = wired(l.port);
    chmodSync(file === 'lounge' ? join(b.maitreHome, 'lounge.json') : join(b.tmp, 'cfg', 'maitre', 'runtime.json'), mode);
    assertQuiet(await runHook(b, stop));
    assert.equal(l.requests.length, 0, name);
  }
  const l = await fakeLounge();
  const ok = wired(l.port);
  chmodSync(join(ok.maitreHome, 'lounge.json'), 0o644);
  assertQuiet(await runHook(ok, stop));
  assert.equal(l.at('/api/hook').length, 1, 'readable by others is fine: the token is the secret only against writers');
});

test("a file of another owner is refused (the hook's own predicate)", async () => {
  const { privateFile } = (await import(join(ROOT, 'plugin', 'hooks', 'files.mjs'))) as { privateFile: (st: unknown, uid: number) => boolean };
  const st = (uid: number, mode: number, file = true) => ({ uid, mode, isFile: () => file });
  assert.equal(privateFile(st(1000, 0o100600), 1000), true);
  assert.equal(privateFile(st(1001, 0o100600), 1000), false, 'another owner');
  assert.equal(privateFile(st(0, 0o100600), 1000), false, 'root-owned');
  assert.equal(privateFile(st(1000, 0o100620), 1000), false);
  assert.equal(privateFile(st(1000, 0o100602), 1000), false);
  assert.equal(privateFile(st(1000, 0o010600, false), 1000), false, 'a FIFO');
});

test("maître's own processes never reach the lounge", async () => {
  for (const env of [{ MAITRE_ROOM: 'r1' }, { MAITRE_RECEPTION: '1' }, { MAITRE_ROUTER: '1' }]) {
    const l = await fakeLounge();
    assertQuiet(await runHook(wired(l.port), stop, env));
    assert.equal(l.requests.length, 0, JSON.stringify(env));
  }
});

test('headless entrypoints are never held', async () => {
  for (const entry of ['sdk-cli', 'sdk-ts', 'claude-vscode', '', undefined]) {
    const l = await fakeLounge();
    assertQuiet(await runHook(wired(l.port), askPermission, { CLAUDE_CODE_ENTRYPOINT: entry }));
    assert.equal(l.requests.length, 0, String(entry));
  }
});

test('claude-desktop is shown, and its entrypoint travels', async () => {
  const l = await fakeLounge();
  assertQuiet(await runHook(wired(l.port), stop, { CLAUDE_CODE_ENTRYPOINT: 'claude-desktop' }));
  assert.equal((JSON.parse(l.at('/api/hook')[0]!.body) as { line: { entrypoint: string } }).line.entrypoint, 'claude-desktop');
});

test('no pointer, or a pointer whose node is missing: exits without Node', async () => {
  const l = await fakeLounge();
  const none = box();
  writeLoungeJson(none.maitreHome, l.port);
  assertQuiet(await runHook(none, askPermission));

  const marker = (b: Box) => join(b.tmp, 'node-ran');
  const fakeNode = (b: Box, mode: number) => {
    const file = join(b.tmp, 'fake-node');
    writeFileSync(file, `#!/bin/sh\ntouch "${marker(b)}"\n`);
    chmodSync(file, mode);
    return file;
  };
  const absent = box();
  writeLoungeJson(absent.maitreHome, l.port);
  writePointer(join(absent.tmp, 'cfg', 'maitre'), absent.maitreHome, join(absent.tmp, 'nowhere', 'node'));
  assertQuiet(await runHook(absent, askPermission));

  const notExecutable = box();
  writeLoungeJson(notExecutable.maitreHome, l.port);
  writePointer(join(notExecutable.tmp, 'cfg', 'maitre'), notExecutable.maitreHome, fakeNode(notExecutable, 0o644));
  assertQuiet(await runHook(notExecutable, askPermission));
  assert.equal(existsSync(marker(notExecutable)), false);
  assert.equal(l.requests.length, 0);
});

test('an unreadable pointer stays silent', { skip: process.getuid?.() === 0 ? 'root reads any file' : false }, async () => {
  const l = await fakeLounge();
  const b = wired(l.port);
  chmodSync(join(b.tmp, 'cfg', 'maitre', 'runtime.json'), 0o000);
  assertQuiet(await runHook(b, stop));
  assert.equal(l.requests.length, 0);
});

test('run.sh starts the node the pointer names', async () => {
  const l = await fakeLounge();
  const b = wired(l.port);
  const wrapper = join(b.tmp, 'node-wrapper');
  writeExe(wrapper, `#!/bin/sh\ntouch "${join(b.tmp, 'node-ran')}"\nexec "${process.execPath}" "$@"\n`);
  writePointer(join(b.tmp, 'cfg', 'maitre'), b.maitreHome, wrapper);
  assertQuiet(await runHook(b, stop));
  assert.equal(existsSync(join(b.tmp, 'node-ran')), true);
  assert.equal(l.at('/api/hook').length, 1);
});

test('a pointer of another version or with a relative maitreHome is refused', async () => {
  const l = await fakeLounge();
  const wrongV = wired(l.port);
  writePointer(join(wrongV.tmp, 'cfg', 'maitre'), wrongV.maitreHome, process.execPath, 2);
  assertQuiet(await runHook(wrongV, stop));
  const relative = wired(l.port);
  writeLoungeJson(join(relative.tmp, 'rel'), l.port);
  writePointer(join(relative.tmp, 'cfg', 'maitre'), 'rel');
  assertQuiet(await runHook(relative, stop));
  assert.equal(l.requests.length, 0);
});

test('garbage degrades: invalid JSON on stdin, a payload with no session_id, and HOME unset all exit 0 silently', async () => {
  const l = await fakeLounge();
  const b = wired(l.port);
  assertQuiet(await runHook(b, '{not json'));
  assertQuiet(await runHook(b, ''));
  assertQuiet(await runHook(b, '[1,2]'));
  assertQuiet(await runHook(b, { hook_event_name: 'Stop' }));
  assertQuiet(await runHook(b, { ...stop, session_id: 42 }));
  assert.equal(l.requests.length, 0);
  assertQuiet(await runHook(b, stop, { HOME: undefined, XDG_CONFIG_HOME: undefined }));
  assert.equal(l.requests.length, 0);
});

// Pointer path and parity

test('run.sh and the hook ignore a relative XDG_CONFIG_HOME', async () => {
  const cases: [string, string | undefined, (b: Box) => string][] = [
    ['absolute', undefined, (b) => join(b.tmp, 'xdg', 'maitre')],
    ['relative', 'cfg', (b) => join(b.tmp, '.config', 'maitre')],
    ['empty', '', (b) => join(b.tmp, '.config', 'maitre')],
    ['unset', undefined, (b) => join(b.tmp, '.config', 'maitre')],
  ];
  for (const [name, xdg, expected] of cases) {
    const real = await fakeLounge();
    const decoy = await fakeLounge();
    const b = box();
    const want = expected(b);
    const xdgValue = name === 'absolute' ? join(b.tmp, 'xdg') : xdg;
    const decoyHome = join(b.tmp, 'decoy-mh');
    writeLoungeJson(b.maitreHome, real.port);
    writeLoungeJson(decoyHome, decoy.port);
    for (const dir of [join(b.tmp, 'xdg', 'maitre'), join(b.tmp, '.config', 'maitre'), join(b.tmp, 'cfg', 'maitre')]) {
      writePointer(dir, dir === want ? b.maitreHome : decoyHome);
    }
    assertQuiet(await runHook(b, stop, { XDG_CONFIG_HOME: xdgValue }));
    assert.equal(real.at('/api/hook').length, 1, name);
    assert.equal(decoy.requests.length, 0, name);
  }
});

test('runtimeFile names the path run.sh and the hook read', async () => {
  for (const name of ['absolute', 'relative', 'empty', 'unset']) {
    const l = await fakeLounge();
    const b = box();
    const xdg: Record<string, string | undefined> = { absolute: join(b.tmp, 'xdg'), relative: 'cfg', empty: '', unset: undefined };
    const env: NodeJS.ProcessEnv = { HOME: b.tmp };
    if (xdg[name] !== undefined) env.XDG_CONFIG_HOME = xdg[name];
    const file = runtimeFile(env);
    mkdirSync(join(file, '..'), { recursive: true });
    writeFileSync(file, runtimeContent(process.execPath, b.maitreHome) + '\n', { mode: 0o600 });
    writeLoungeJson(b.maitreHome, l.port);
    assertQuiet(await runHook(b, stop, { XDG_CONFIG_HOME: xdg[name] }));
    assert.equal(l.at('/api/hook').length, 1, name);
  }
});

test("the hook's lounge.json checks agree with readLoungeInfo", async () => {
  const l = await fakeLounge();
  const valid = (over: Record<string, unknown> = {}) => JSON.stringify({ port: l.port, token: TOKEN, pid: process.pid, ...over });
  const rows: [string, string, boolean][] = [
    ['valid', valid(), true],
    ['extra field', valid({ extra: 'x' }), true],
    ['missing token', JSON.stringify({ port: l.port, pid: process.pid }), false],
    ['short token', valid({ token: 'ab' }), false],
    ['port as string', valid({ port: String(l.port) }), false],
    ['port 0', valid({ port: 0 }), false],
    ['port above 65535', valid({ port: 70000 }), false],
    ['negative port', valid({ port: -1 }), false],
    ['pid 0', valid({ pid: 0 }), false],
    ['pid as string', valid({ pid: String(process.pid) }), false],
    ['not JSON', '{nope', false],
  ];
  for (const [name, content, sends] of rows) {
    const b = wired(l.port);
    writeFileSync(join(b.maitreHome, 'lounge.json'), content);
    const info = readLoungeInfo({ MAITRE_HOME: b.maitreHome });
    assert.equal(Boolean(info && info.port > 0 && info.pid > 0), sends, `readLoungeInfo: ${name}`);
    const before = l.requests.length;
    assertQuiet(await runHook(b, stop));
    assert.equal(l.requests.length > before, sends, name);
  }
});

// Behaviour

test('every event POSTs the trimmed line with cwd, permission_mode and entrypoint, and v 1', async () => {
  const l = await fakeLounge();
  assertQuiet(await runHook(wired(l.port), stop));
  assert.deepEqual(l.requests.map((r) => `${r.method} ${r.path}`), ['GET /api/ping', 'POST /api/hook']);
  assert.equal(l.at('/api/ping')[0]!.headers['x-maitre-token'], undefined);
  const post = l.at('/api/hook')[0]!;
  assert.equal(post.headers['x-maitre-token'], TOKEN);
  assert.equal(post.headers['content-type'], 'application/json');
  const body = JSON.parse(post.body) as { v: number; line: Record<string, unknown> };
  assert.equal(body.v, 1);
  assert.equal(body.line.event, 'Stop');
  assert.equal(body.line.session, SESSION);
  assert.equal(body.line.cwd, '/work/proj');
  assert.equal(body.line.permission_mode, 'default');
  assert.equal(body.line.entrypoint, 'cli');
  assert.ok((body.line.last_message as string).length <= 500);
  assert.ok((body.line.last_message as string).length > 100);
  for (const k of ['room', 'ts', 'outside', 'v']) assert.equal(k in body.line, false, k);
});

test('a prompt is never sent; synthetic is', async () => {
  const l = await fakeLounge();
  const b = wired(l.port);
  const submit = { session_id: SESSION, hook_event_name: 'UserPromptSubmit' };
  assertQuiet(await runHook(b, { ...submit, prompt: 'secret plans' }));
  assertQuiet(await runHook(b, { ...submit, prompt: '<task-notification>done</task-notification>' }));
  const lines = l.at('/api/hook').map((r) => (JSON.parse(r.body) as { line: Record<string, unknown> }).line);
  assert.equal(lines.length, 2);
  for (const line of lines) assert.equal('prompt' in line, false);
  assert.deepEqual(lines.map((x) => x.synthetic), [false, true]);
  assert.equal(l.requests.some((r) => r.body.includes('secret plans')), false);
});

test('allow prints the exact allow JSON', async () => {
  const l = await fakeLounge(decide({ behavior: 'allow' }));
  const r = await runHook(wired(l.port), askPermission);
  assert.equal(r.status, 0);
  assert.equal(r.stderr, '');
  assert.equal(r.stdout.trim(), JSON.stringify(ALLOW));
  const poll = l.at('/api/hook/decision')[0]!;
  assert.equal(poll.query.get('session'), SESSION);
  assert.equal(poll.query.get('prompt'), 'p1');
  assert.equal(poll.headers['x-maitre-token'], TOKEN);
});

test('deny prints the exact deny JSON with the message', async () => {
  const l = await fakeLounge(decide({ behavior: 'deny', message: 'no, not that "one"' }));
  const r = await runHook(wired(l.port), askPermission);
  assert.equal(r.stdout.trim(), JSON.stringify({ hookSpecificOutput: { hookEventName: 'PermissionRequest', decision: { behavior: 'deny', message: 'no, not that "one"' } } }));
});

test('answer echoes the raw questions and adds answers', async () => {
  const l = await fakeLounge(decide({ behavior: 'answer', label: 'Verde' }));
  const r = await runHook(wired(l.port), askQuestion);
  assert.equal(r.status, 0);
  const out = JSON.parse(r.stdout) as { hookSpecificOutput: { hookEventName: string; decision: { behavior: string; updatedInput: unknown } } };
  assert.equal(out.hookSpecificOutput.hookEventName, 'PermissionRequest');
  assert.equal(out.hookSpecificOutput.decision.behavior, 'allow');
  assert.deepEqual(out.hookSpecificOutput.decision.updatedInput, { ...askInput, answers: { [question]: 'Verde' } });
  assert.ok(r.stdout.length > 5000, 'the raw input is longer than the trimmed line');
  const posted = (JSON.parse(l.at('/api/hook')[0]!.body) as { line: { input: unknown } }).line.input;
  assert.notDeepEqual(posted, askInput);
});

test('answer with a label not among the raw options prints nothing', async () => {
  const unlabeled = { ...askQuestion, tool_input: { questions: [{ question, options: [{ description: 'has no label' }, { label: 'Verde' }] }] } };
  const two = { ...askQuestion, tool_input: { questions: [...askInput.questions, { question: 'Outra?', options: [{ label: 'x' }] }] } };
  const rows: [string, unknown, unknown][] = [
    ['unknown label', askQuestion, { behavior: 'answer', label: 'Roxo' }],
    ['label that differs by a trailing space', askQuestion, { behavior: 'answer', label: 'Verde ' }],
    ['no label', askQuestion, { behavior: 'answer' }],
    ['no label, and a raw option with none either', unlabeled, { behavior: 'answer' }],
    ['a label that is not a string', unlabeled, { behavior: 'answer', label: null }],
    ['two questions', two, { behavior: 'answer', label: 'Verde' }],
    ['no questions', { ...askQuestion, tool_input: {} }, { behavior: 'answer', label: 'Verde' }],
  ];
  for (const [name, payload, decision] of rows) {
    const l = await fakeLounge(decide(decision));
    const r = await runHook(wired(l.port), payload);
    assertQuiet(r);
    assert.equal(l.at('/api/hook/decision').length, 1, name);
  }
});

test('allow for AskUserQuestion, or answer for Bash, prints nothing', async () => {
  const rows: [string, unknown, unknown][] = [
    ['allow on a question', askQuestion, { behavior: 'allow' }],
    ['deny on a question', askQuestion, { behavior: 'deny', message: 'x' }],
    ['answer on Bash', askPermission, { behavior: 'answer', label: 'Verde' }],
    ['deny without a message', askPermission, { behavior: 'deny' }],
    ['unknown behavior', askPermission, { behavior: 'maybe' }],
  ];
  for (const [name, payload, decision] of rows) {
    const l = await fakeLounge(decide(decision));
    assertQuiet(await runHook(wired(l.port), payload));
    assert.equal(l.at('/api/hook/decision').length, 1, name);
  }
});

test('a session id the line would clip is dropped; the longest one it keeps is polled under the same id', async () => {
  const l = await fakeLounge(decide({ behavior: 'allow' }));
  const b = wired(l.port);
  assertQuiet(await runHook(b, { ...askPermission, session_id: 'a'.repeat(47) }));
  assert.equal(l.requests.length, 0);
  const id = 'b'.repeat(46);
  const r = await runHook(b, { ...askPermission, session_id: id });
  assert.equal(r.stdout.trim(), JSON.stringify(ALLOW));
  assert.equal((JSON.parse(l.at('/api/hook')[0]!.body) as { line: { session: string } }).line.session, id);
  assert.equal(l.at('/api/hook/decision')[0]!.query.get('session'), id);
});

test('gone prints nothing and stops polling', async () => {
  const l = await fakeLounge({ hook: () => ({ body: { kind: 'ok', prompt: 'p1' } }), decision: () => ({ body: { kind: 'gone' } }) });
  assertQuiet(await runHook(wired(l.port), askPermission));
  assert.equal(l.at('/api/hook/decision').length, 1);
});

test('wait keeps polling until a decision', async () => {
  const l = await fakeLounge({
    hook: () => ({ body: { kind: 'ok', prompt: 'p1' } }),
    decision: (_r, n) => ({ body: n < 2 ? { kind: 'wait' } : { kind: 'decision', decision: { behavior: 'allow' } } }),
  });
  const r = await runHook(wired(l.port), askPermission);
  assert.equal(r.stdout.trim(), JSON.stringify(ALLOW));
  assert.equal(l.at('/api/hook/decision').length, 3);
});

test('a lounge that answers wait at once is not hammered', async () => {
  const l = await fakeLounge({
    hook: () => ({ body: { kind: 'ok', prompt: 'p1' } }),
    decision: (_r, n) => ({ body: n < 3 ? { kind: 'wait' } : { kind: 'decision', decision: { behavior: 'allow' } } }),
  });
  const r = await runHook(wired(l.port), askPermission);
  assert.equal(r.stdout.trim(), JSON.stringify(ALLOW));
  assert.equal(l.at('/api/hook/decision').length, 4);
  // Three gaps of 250 ms: load only makes this longer.
  assert.ok(r.ms >= 750, `4 polls in ${r.ms.toFixed(0)} ms`);
});

test('a reply over 64 KiB is a failure', async () => {
  const pad = 'x'.repeat(70_000);
  const big = await fakeLounge({ hook: () => ({ body: { kind: 'ok', prompt: 'p1', pad } }) });
  assertQuiet(await runHook(wired(big.port), askPermission, { MAITRE_SESSION_HOOK_WAIT_MS: '30000' }));
  assert.equal(big.at('/api/hook/decision').length, 0);
  const huge = await fakeLounge({ ...decide({ behavior: 'allow' }), decision: () => ({ body: { kind: 'decision', decision: { behavior: 'allow' }, pad } }) });
  assertQuiet(await runHook(wired(huge.port), askPermission, { MAITRE_SESSION_HOOK_WAIT_MS: '30000' }));
  assert.equal(huge.at('/api/hook/decision').length, 1);
  const edge = await fakeLounge({ ...decide({ behavior: 'allow' }), decision: () => ({ body: { kind: 'decision', decision: { behavior: 'allow' }, pad: 'x'.repeat(60_000) } }) });
  assert.equal((await runHook(wired(edge.port), askPermission, { MAITRE_SESSION_HOOK_WAIT_MS: '30000' })).stdout.trim(), JSON.stringify(ALLOW));
});

test('only a PermissionRequest with a prompt id polls', async () => {
  const l = await fakeLounge({ hook: () => ({ body: { kind: 'ok', prompt: 'p1' } }) });
  const b = wired(l.port);
  assertQuiet(await runHook(b, { ...askPermission, hook_event_name: 'PreToolUse' }));
  assertQuiet(await runHook(b, stop));
  assert.equal(l.at('/api/hook/decision').length, 0);
  const none = await fakeLounge();
  assertQuiet(await runHook(wired(none.port), askPermission));
  assert.equal(none.at('/api/hook/decision').length, 0);
  const ignored = await fakeLounge({ hook: () => ({ body: { kind: 'ignored' } }) });
  assertQuiet(await runHook(wired(ignored.port), askPermission));
  assert.equal(ignored.at('/api/hook/decision').length, 0);
});

test('poll refused (lounge gone mid-wait) exits silently', async () => {
  const l = await fakeLounge({ hook: () => ({ body: { kind: 'ok', prompt: 'p1' } }), decision: () => ({ destroy: true }) });
  assertQuiet(await runHook(wired(l.port), askPermission));
  assert.equal(l.at('/api/hook/decision').length, 1);
  const refusing = await fakeLounge({ hook: () => ({ body: { kind: 'ok', prompt: 'p1' } }), decision: () => ({ status: 500, body: { kind: 'decision', decision: { behavior: 'allow' } } }) });
  assertQuiet(await runHook(wired(refusing.port), askPermission));
  assert.equal(refusing.at('/api/hook/decision').length, 1);
});

test('the wait ends silently at its deadline', async () => {
  const l = await fakeLounge({ hook: () => ({ body: { kind: 'ok', prompt: 'p1' } }) });
  assertQuiet(await runHook(wired(l.port), askPermission, { MAITRE_SESSION_HOOK_WAIT_MS: '3000' }));
  assert.ok(l.at('/api/hook/decision').length >= 1);
});

test('SIGTERM while polling exits 0 with no output', async () => {
  const l = await fakeLounge({ hook: () => ({ body: { kind: 'ok', prompt: 'p1' } }), decision: () => ({ hang: true }) });
  const { child, result } = startHook(wired(l.port), askPermission);
  const t0 = Date.now();
  while (l.at('/api/hook/decision').length === 0) {
    assert.ok(Date.now() - t0 < 10_000, 'the hook never polled');
    await new Promise((ok) => setTimeout(ok, 10));
  }
  child.kill('SIGTERM');
  assertQuiet(await result);
});

test('outdated (409) exits at once without polling', async () => {
  const l = await fakeLounge({ hook: () => ({ status: 409, body: { kind: 'outdated', want: 2 } }) });
  assertQuiet(await runHook(wired(l.port), askPermission));
  assert.equal(l.at('/api/hook').length, 1);
  assert.equal(l.at('/api/hook/decision').length, 0);
});

test('ping + POST start fast', { skip: PERF ? false : 'wall-time ceiling: set MAITRE_PERF=1 to time the hook' }, async () => {
  const l = await fakeLounge();
  const b = wired(l.port);
  const times: number[] = [];
  for (let i = 0; i < 10; i++) times.push((await runHook(b, stop)).ms);
  times.sort((a, c) => a - c);
  assert.ok(times[5]! < 100, `median ${times[5]!.toFixed(0)} ms`);
});

