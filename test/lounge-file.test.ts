import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { mode } from './win32.js';
import { spawnSync } from 'node:child_process';
import { createHmac } from 'node:crypto';
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  LoungeTaken,
  claimLounge,
  liveLounge,
  loungeFile,
  probeLounge,
  readLoungeInfo,
  releaseLounge,
  type LoungeInfo,
} from '../src/lounge-file.js';

const made: string[] = [];
after(() => {
  for (const d of made) rmSync(d, { recursive: true, force: true });
});

function home(): NodeJS.ProcessEnv {
  const d = mkdtempSync(join(tmpdir(), 'maitre-lounge-file-'));
  made.push(d);
  return { MAITRE_HOME: d };
}

const TOKEN = 'ab'.repeat(32);
// The probe first checks that the recorded pid is a live process of ours.
const PID = process.pid;

function deadPid(): number {
  const r = spawnSync(process.execPath, ['-e', 'process.stdout.write(String(process.pid))'], { encoding: 'utf8' });
  return Number(r.stdout);
}

async function fakeServer(handler: (req: IncomingMessage, res: ServerResponse) => void): Promise<{ port: number; seen: IncomingMessage[]; close(): Promise<void> }> {
  const seen: IncomingMessage[] = [];
  const server: Server = createServer((req, res) => {
    seen.push(req);
    handler(req, res);
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  return {
    port: (server.address() as AddressInfo).port,
    seen,
    close: () =>
      new Promise<void>((r) => {
        server.close(() => r());
        server.closeAllConnections();
      }),
  };
}

// Answers the ping as the lounge does: with a proof when the request carries a nonce.
function ping(req: IncomingMessage, res: ServerResponse, pid = PID): void {
  const nonce = new URL(req.url ?? '/', 'http://x').searchParams.get('nonce');
  const proof = createHmac('sha256', TOKEN).update(`${req.socket.localPort}:${nonce}`).digest('hex');
  res.writeHead(200, { 'content-type': 'application/json' });
  res.end(JSON.stringify({ app: 'maitre', pid, proof }));
}

function assertNoToken(seen: IncomingMessage[]): void {
  assert.ok(seen.length > 0, 'the probe reached the server');
  for (const req of seen) {
    assert.ok(!(req.url ?? '').includes(TOKEN), `token in ${req.url}`);
    for (const v of Object.values(req.headers)) assert.ok(!String(v).includes(TOKEN), 'token in a header');
  }
}

test('readLoungeInfo is undefined for a missing, corrupt or malformed file', () => {
  const env = home();
  assert.equal(readLoungeInfo(env), undefined);
  writeFileSync(loungeFile(env), '{ not json');
  assert.equal(readLoungeInfo(env), undefined);
  for (const bad of [
    { port: 8737, token: 'short', pid: 1 },
    { port: -1, token: TOKEN, pid: 1 },
    { port: 8737, token: TOKEN, pid: -1 },
    { port: '8737', token: TOKEN, pid: 1 },
    [8737, TOKEN, 1],
  ]) {
    writeFileSync(loungeFile(env), JSON.stringify(bad));
    assert.equal(readLoungeInfo(env), undefined, JSON.stringify(bad));
  }
  writeFileSync(loungeFile(env), JSON.stringify({ port: 8737, token: TOKEN, pid: 42 }));
  assert.deepEqual(readLoungeInfo(env), { port: 8737, token: TOKEN, pid: 42 });
});

test('claimLounge makes one token in a 0600 file, and replaces a corrupt file', () => {
  const env = home();
  const first = claimLounge(8737, env);
  assert.match(first, /^[0-9a-f]{64}$/);
  assert.deepEqual(readLoungeInfo(env), { port: 8737, token: first, pid: process.pid });
  assert.equal(statSync(loungeFile(env)).mode & 0o777, mode(0o600));
  assert.equal(loungeFile(env), join(env.MAITRE_HOME!, 'lounge.json'));
  writeFileSync(loungeFile(env), '{ not json');
  const second = claimLounge(8737, env);
  assert.notEqual(second, first);
  assert.equal(readLoungeInfo(env)?.token, second);
});

test('claimLounge keeps the token on the same port; releaseLounge keeps the token with pid 0', async () => {
  const env = home();
  writeFileSync(loungeFile(env), JSON.stringify({ port: 8740, token: TOKEN, pid: deadPid() }));
  assert.equal(claimLounge(8740, env), TOKEN);
  assert.deepEqual(readLoungeInfo(env), { port: 8740, token: TOKEN, pid: process.pid });
  releaseLounge(env);
  assert.deepEqual(readLoungeInfo(env), { port: 8740, token: TOKEN, pid: 0 });
  assert.equal(statSync(loungeFile(env)).mode & 0o777, mode(0o600));
  assert.equal(await liveLounge(env), undefined);
  releaseLounge(env);
  assert.deepEqual(readLoungeInfo(env), { port: 8740, token: TOKEN, pid: 0 });
});

test('claimLounge rotates the token when the recorded port changes, and keeps one never bound to a port', () => {
  const env = home();
  writeFileSync(loungeFile(env), JSON.stringify({ port: 8737, token: TOKEN, pid: 0 }));
  const rotated = claimLounge(8738, env);
  assert.match(rotated, /^[0-9a-f]{64}$/);
  assert.notEqual(rotated, TOKEN);
  assert.deepEqual(readLoungeInfo(env), { port: 8738, token: rotated, pid: process.pid });
  writeFileSync(loungeFile(env), JSON.stringify({ port: 0, token: TOKEN, pid: 0 }));
  assert.equal(claimLounge(8738, env), TOKEN);
});

test('claimLounge refuses a live owner the caller never judged, and takes over the one it judged stale', () => {
  const env = home();
  const winner = { port: 8737, token: TOKEN, pid: process.ppid };
  writeFileSync(loungeFile(env), JSON.stringify(winner));
  assert.throws(() => claimLounge(8738, env), (err) => err instanceof LoungeTaken && err.port === 8737);
  assert.deepEqual(readLoungeInfo(env), winner);
  claimLounge(8737, env, process.ppid);
  assert.equal(readLoungeInfo(env)?.pid, process.pid);
});

test('claimLounge creates a missing home and leaves no lock behind', () => {
  const env = { MAITRE_HOME: join(home().MAITRE_HOME!, 'new') };
  claimLounge(8737, env);
  assert.deepEqual(readdirSync(env.MAITRE_HOME), ['lounge.json']);
});

test('releaseLounge keeps a file whose pid is not ours', () => {
  const env = home();
  const other = { port: 8737, token: TOKEN, pid: process.pid + 1 };
  writeFileSync(loungeFile(env), JSON.stringify(other));
  releaseLounge(env);
  assert.deepEqual(readLoungeInfo(env), other);
});

test('probeLounge is true for a maitre ping with the recorded pid and a proof for its port', async () => {
  const s = await fakeServer((req, res) => ping(req, res));
  try {
    assert.equal(await probeLounge({ port: s.port, token: TOKEN, pid: PID }), true);
    assert.match(s.seen[0]?.url ?? '', /^\/api\/ping\?nonce=[0-9a-f]{32}$/);
    assert.equal(s.seen[0]?.headers.host, `127.0.0.1:${s.port}`);
    assertNoToken(s.seen);
  } finally {
    await s.close();
  }
});

test('probeLounge is false for a server answering 403, and sends no token', async () => {
  const s = await fakeServer((_req, res) => {
    res.writeHead(403);
    res.end(JSON.stringify({ app: 'maitre', pid: PID }));
  });
  try {
    assert.equal(await probeLounge({ port: s.port, token: TOKEN, pid: PID }), false);
    assertNoToken(s.seen);
  } finally {
    await s.close();
  }
});

test('probeLounge is false for a maitre ping with another pid', async () => {
  const s = await fakeServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ app: 'maitre', pid: PID + 1 }));
  });
  try {
    assert.equal(await probeLounge({ port: s.port, token: TOKEN, pid: PID }), false);
    assertNoToken(s.seen);
  } finally {
    await s.close();
  }
});

test('probeLounge is false for a non-JSON or foreign answer', async () => {
  for (const body of ['<html>hi</html>', JSON.stringify({ app: 'other', pid: PID }), 'null']) {
    const s = await fakeServer((_req, res) => {
      res.writeHead(200);
      res.end(body);
    });
    try {
      assert.equal(await probeLounge({ port: s.port, token: TOKEN, pid: PID }), false, body);
    } finally {
      await s.close();
    }
  }
});

test('probeLounge is false for the right app and pid without a proof for this nonce and port, and sends no token', async () => {
  const hmac = (token: string, input: string) => createHmac('sha256', token).update(input).digest('hex');
  const proofs: [string, (port: number, nonce: string) => unknown][] = [
    ['none', () => undefined],
    ['not a string', () => 1],
    ['short', () => 'ab'],
    ['another token', (port, n) => hmac('cd'.repeat(32), `${port}:${n}`)],
    ['another nonce', (port) => hmac(TOKEN, `${port}:${'0'.repeat(32)}`)],
    ['another port', (port, n) => hmac(TOKEN, `${port + 1}:${n}`)],
  ];
  for (const [name, proof] of proofs) {
    const s = await fakeServer((req, res) => {
      const nonce = new URL(req.url ?? '/', 'http://x').searchParams.get('nonce') ?? '';
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ app: 'maitre', pid: PID, proof: proof(req.socket.localPort!, nonce) }));
    });
    try {
      assert.equal(await probeLounge({ port: s.port, token: TOKEN, pid: PID }), false, name);
      assertNoToken(s.seen);
    } finally {
      await s.close();
    }
  }
});

test('probeLounge is false for a slow server', async () => {
  const s = await fakeServer((_req, res) => {
    setTimeout(() => {
      if (res.destroyed) return;
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ app: 'maitre', pid: PID }));
    }, 1000);
  });
  try {
    const t0 = Date.now();
    assert.equal(await probeLounge({ port: s.port, token: TOKEN, pid: PID }, 150), false);
    assert.ok(Date.now() - t0 < 900, 'the probe gave up at its timeout');
    assertNoToken(s.seen);
  } finally {
    await s.close();
  }
});

test('probeLounge is false for a slow body after fast headers', async () => {
  const s = await fakeServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.write('{"app":"maitre",');
    setTimeout(() => {
      if (!res.destroyed) res.end(`"pid":${PID}}`);
    }, 1000);
  });
  try {
    assert.equal(await probeLounge({ port: s.port, token: TOKEN, pid: PID }, 150), false);
  } finally {
    await s.close();
  }
});

test('probeLounge is false for a closed port and for port 0', async () => {
  const s = await fakeServer(() => {});
  const port = s.port;
  await s.close();
  assert.equal(await probeLounge({ port, token: TOKEN, pid: PID }), false);
  assert.equal(await probeLounge({ port: 0, token: TOKEN, pid: PID }), false);
});

test('probeLounge is false for a released file (pid 0) without contacting the port', async () => {
  const s = await fakeServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ app: 'maitre', pid: 0 }));
  });
  try {
    assert.equal(await probeLounge({ port: s.port, token: TOKEN, pid: 0 }), false);
    assert.equal(s.seen.length, 0);
  } finally {
    await s.close();
  }
});

test('probeLounge never contacts the port of a dead pid or of another user\'s process', async () => {
  const s = await fakeServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ app: 'maitre', pid: 1 }));
  });
  try {
    const dead = deadPid();
    assert.equal(await probeLounge({ port: s.port, token: TOKEN, pid: dead }), false);
    if (process.getuid?.() !== 0) assert.equal(await probeLounge({ port: s.port, token: TOKEN, pid: 1 }), false, 'EPERM: not ours');
    assert.equal(s.seen.length, 0);
  } finally {
    await s.close();
  }
});

test('liveLounge returns the file only when its lounge answers the ping', async () => {
  const env = home();
  assert.equal(await liveLounge(env), undefined);
  const s = await fakeServer((req, res) => ping(req, res));
  try {
    const info: LoungeInfo = { port: s.port, token: TOKEN, pid: PID };
    writeFileSync(loungeFile(env), JSON.stringify(info));
    assert.deepEqual(await liveLounge(env), info);
    writeFileSync(loungeFile(env), JSON.stringify({ ...info, pid: process.ppid }));
    assert.equal(await liveLounge(env), undefined);
    assertNoToken(s.seen);
  } finally {
    await s.close();
  }
});
