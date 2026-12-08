// TEMPORARY: where a lounge's start goes on Windows. Removed once read.
import { test } from 'node:test';
import { spawn } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

test('diag: what maitre serve spawns, and when', { skip: process.platform !== 'win32', timeout: 90_000 }, async () => {
  const home = mkdtempSync(join(tmpdir(), 'maitre-diag-'));
  const preload = join(home, 'trace.cjs');
  writeFileSync(preload, `const cp = require('child_process'); const t0 = Date.now(); const log = (s) => process.stdout.write('TRACE +' + (Date.now() - t0) + 'ms ' + s + '\\n');
for (const n of ['execFileSync', 'spawnSync', 'execSync']) { const f = cp[n]; cp[n] = function (...a) { const s = Date.now(); log(n + ' ' + String(a[0]).slice(0, 80)); try { return f.apply(this, a); } finally { log(n + ' took ' + (Date.now() - s)); } }; }
require('module').syncBuiltinESMExports();`);
  const MAITRE = fileURLToPath(new URL('../../bin/maitre', import.meta.url));
  const child = spawn(process.execPath, ['--require', preload, MAITRE, 'serve', '--port', '0'], { env: { PATH: process.env.PATH ?? '', MAITRE_HOME: home, CLAUDE_CONFIG_DIR: join(home, 'claude') } });
  const t0 = Date.now();
  let out = '';
  child.stdout.on('data', (d) => (out += d));
  child.stderr.on('data', (d) => (out += d));
  while (!out.includes('maitre serve:') && Date.now() - t0 < 60_000) await new Promise((r) => setTimeout(r, 100));
  console.log(`diag: first line after ${Date.now() - t0} ms\n${out}`);
  child.kill('SIGKILL');
});
