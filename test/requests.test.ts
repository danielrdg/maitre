import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mode } from './win32.js';
import { spawn, spawnSync } from 'node:child_process';
import fs, { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { storeRequest } from '../src/requests.js';

function tmpHome(): string {
  return mkdtempSync(join(tmpdir(), 'maitre-requests-'));
}

test('20 concurrent storeRequest calls get 20 distinct ids and 0600 files', async () => {
  const home = tmpHome();
  try {
    const env = { MAITRE_HOME: home };
    const ids = await Promise.all(Array.from({ length: 20 }, (_, i) => storeRequest(`request ${i}`, env)));
    assert.equal(new Set(ids).size, 20);
    const dir = join(home, 'reception', 'requests');
    assert.equal(readdirSync(dir).length, 20);
    for (const id of ids) {
      assert.match(id, /^[0-9]+$/);
      assert.equal(statSync(join(dir, `${id}.md`)).mode & 0o777, mode(0o600));
    }
    assert.equal(statSync(dir).mode & 0o777, mode(0o700));
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('storeRequest keeps the text byte for byte', async () => {
  const home = tmpHome();
  try {
    const text = 'run $(rm -rf ~) and `id`\nsecond line\r\n  indented ünï\n';
    const id = await storeRequest(text, { MAITRE_HOME: home });
    assert.equal(readFileSync(join(home, 'reception', 'requests', `${id}.md`), 'utf8'), text);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

// The folder scan misses every file, as when other processes create them after it.
test('storeRequest still stores when the first 60 ids are taken behind its back', async (t) => {
  const home = tmpHome();
  try {
    const dir = join(home, 'reception', 'requests');
    mkdirSync(dir, { recursive: true });
    for (let i = 1; i <= 60; i++) writeFileSync(join(dir, `${i}.md`), 'taken');
    const scan = t.mock.method(fs, 'readdirSync', () => []);
    syncBuiltinESMExports();
    const id = await storeRequest('mine', { MAITRE_HOME: home });
    assert.equal(id, '61');
    assert.equal(scan.mock.callCount(), 1);
    assert.equal(readFileSync(join(dir, '61.md'), 'utf8'), 'mine');
    assert.equal(statSync(join(dir, '61.md')).mode & 0o777, mode(0o600));
  } finally {
    t.mock.restoreAll();
    syncBuiltinESMExports();
    rmSync(home, { recursive: true, force: true });
  }
});

test('storeRequest throws, naming the folder, when no id can be created', async (t) => {
  const home = tmpHome();
  try {
    t.mock.method(fs, 'openSync', () => {
      throw Object.assign(new Error('exists'), { code: 'EEXIST' });
    });
    syncBuiltinESMExports();
    await assert.rejects(storeRequest('mine', { MAITRE_HOME: home }), /no free request id in .*requests after 10000 tries/);
  } finally {
    t.mock.restoreAll();
    syncBuiltinESMExports();
    rmSync(home, { recursive: true, force: true });
  }
});

// Each child says it is ready, then all allocate at once when told to go.
const ALLOCATOR = `
const { storeRequest } = await import(process.argv[1]);
const [, , home, tag, n] = process.argv;
process.stdin.once('data', () => {
  const ids = Array.from({ length: Number(n) }, (_, i) => storeRequest(home, tag + '-' + i));
  process.stdout.write(JSON.stringify(ids));
  process.stdin.destroy();
});
process.stdout.write('ready\\n');
`;

test('four processes allocating at once never get the same id', async () => {
  const home = tmpHome();
  const module = new URL('../../hooks/requests.mjs', import.meta.url).href;
  const n = 400;
  const children = ['a', 'b', 'c', 'd'].map((tag) => {
    const child = spawn(process.execPath, ['--input-type=module', '-e', ALLOCATOR, module, home, tag, String(n)], { stdio: ['pipe', 'pipe', 'inherit'] });
    let out = '';
    child.stdout.setEncoding('utf8').on('data', (c: string) => (out += c));
    const ready = new Promise((r) => child.stdout.once('data', r));
    const done = new Promise<(number | null)[]>((res, rej) => child.on('close', (code) => (code === 0 ? res(JSON.parse(out.slice('ready\n'.length))) : rej(new Error(`allocator exited ${code}`)))));
    return { tag, child, ready, done };
  });
  try {
    await Promise.all(children.map((c) => c.ready));
    for (const c of children) c.child.stdin.write('go\n');
    const results = await Promise.all(children.map((c) => c.done));
    assert.ok(results.flat().every((id) => Number.isInteger(id)));
    assert.equal(new Set(results.flat()).size, 4 * n);
    const dir = join(home, 'reception', 'requests');
    assert.equal(readdirSync(dir).length, 4 * n);
    results.forEach((ids, k) => ids.forEach((id, i) => assert.equal(readFileSync(join(dir, `${id}.md`), 'utf8'), `${children[k]!.tag}-${i}`)));
  } finally {
    for (const c of children) c.child.kill('SIGKILL');
    rmSync(home, { recursive: true, force: true });
  }
});

test('the reception hook stores nothing for a paste that is only its wrapper', () => {
  const home = tmpHome();
  try {
    const hook = fileURLToPath(new URL('../../hooks/reception-request.mjs', import.meta.url));
    const prompt = '<pasted_content id="a1">\n  \n</pasted_content id="a1">';
    const r = spawnSync(process.execPath, [hook], { input: JSON.stringify({ prompt }), env: { MAITRE_HOME: home }, encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
    assert.equal(r.stdout, '');
    assert.equal(existsSync(join(home, 'reception', 'requests')), false);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});
