import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { RUNTIME_V, runtimeContent, runtimeFile } from '../src/runtime-pointer.js';

const ROOT = fileURLToPath(new URL('../../', import.meta.url));
const SED = "s/^  \"node\": \"\\(.*\\)\",$/\\1/p";

test('runtimeFile honours XDG_CONFIG_HOME, falls back to HOME/.config, ignores a relative XDG_CONFIG_HOME', () => {
  assert.equal(runtimeFile({ XDG_CONFIG_HOME: '/x/cfg', HOME: '/h' }), join('/x/cfg', 'maitre', 'runtime.json'));
  assert.equal(runtimeFile({ HOME: '/h' }), join('/h', '.config', 'maitre', 'runtime.json'));
  assert.equal(runtimeFile({ XDG_CONFIG_HOME: '', HOME: '/h' }), join('/h', '.config', 'maitre', 'runtime.json'));
  assert.equal(runtimeFile({ XDG_CONFIG_HOME: 'rel/cfg', HOME: '/h' }), join('/h', '.config', 'maitre', 'runtime.json'));
  assert.equal(runtimeFile({}), join(homedir(), '.config', 'maitre', 'runtime.json'));
});

test('runtimeContent is pretty JSON with v, node, maitreHome in that order', () => {
  const text = runtimeContent('/usr/bin/node', '/h/.maitre');
  assert.equal(text, JSON.stringify({ v: RUNTIME_V, node: '/usr/bin/node', maitreHome: '/h/.maitre' }, null, 2));
  assert.deepEqual(Object.keys(JSON.parse(text)), ['v', 'node', 'maitreHome']);
  assert.equal(RUNTIME_V, 1);
});

test('runtimeContent refuses a quote, a backslash, a newline, a control character and a relative path', () => {
  const bad = ['/a"b', '/a\\b', '/a\nb', '/a\rb', '/a\tb', '/a\x00b', '/a\x7fb', 'node', './node', ''];
  // On Windows a backslash is a separator, written as a forward slash.
  for (const b of bad.filter((p) => process.platform !== 'win32' || p !== '/a\\b')) {
    assert.throws(() => runtimeContent(b, '/h/.maitre'), /cannot write the runtime pointer: /, `node ${JSON.stringify(b)}`);
    assert.throws(() => runtimeContent('/usr/bin/node', b), /cannot write the runtime pointer: /, `home ${JSON.stringify(b)}`);
  }
  assert.doesNotThrow(() => runtimeContent('/opt/my node/bin/node', '/h/a b/.maitre'));
});

test("the wrapper's sed reads node back, spaces included", () => {
  const dir = mkdtempSync(join(tmpdir(), 'mt-rp-'));
  try {
    const file = join(dir, 'runtime.json');
    for (const node of ['/usr/bin/node', '/opt/my node/bin/node', '/home/a b/.nvm/versions/v20.1.0/bin/node']) {
      writeFileSync(file, runtimeContent(node, '/h/a b/.maitre') + '\n');
      const r = spawnSync('sh', ['-c', `sed -n '${SED}' "$1" 2>/dev/null`, 'sh', file], { encoding: 'utf8' });
      assert.equal(r.stdout, `${node}\n`);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('the sed in this test is the one run.sh uses', () => {
  const run = readFileSync(join(ROOT, 'plugin', 'hooks', 'run.sh'), 'utf8');
  assert.ok(run.includes(`sed -n '${SED}' "$ptr" 2>/dev/null`), 'run.sh no longer reads node with this sed');
});

test("the hook's POINTER_V equals RUNTIME_V", () => {
  const hook = readFileSync(join(ROOT, 'plugin', 'hooks', 'session-hook.mjs'), 'utf8');
  const m = /const POINTER_V = (\d+);/.exec(hook);
  assert.ok(m, 'POINTER_V not found in the hook');
  assert.equal(Number(m[1]), RUNTIME_V);
});

test('on win32 the pointer holds a backslash path as forward slashes', () => {
  const made = JSON.parse(runtimeContent('/n\\node.exe', '/h\\.maitre', 'win32')) as { node: string; maitreHome: string };
  assert.deepEqual([made.node, made.maitreHome], ['/n/node.exe', '/h/.maitre']);
  assert.throws(() => runtimeContent('/n\\node.exe', '/h', 'linux'), /cannot write the runtime pointer/);
});
