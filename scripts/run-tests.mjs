import { readdirSync, realpathSync, statSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';

function collect(dir, suffix) {
  if (!existsSync(dir)) return [];
  const out = [];
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) out.push(...collect(p, suffix));
    else if (name.endsWith(suffix)) out.push(p);
  }
  return out.sort();
}

const suites = [
  ['dist/test', '.test.js'],
  ['dist/src', '.test.js'],
  ['test', '.test.mjs'],
];

const files = [];
for (const [dir, suffix] of suites) {
  const found = collect(dir, suffix);
  console.log(`${dir}/**/*${suffix}: ${found.length} file(s)`);
  files.push(...found);
}

if (files.length === 0) {
  console.error('no test files found');
  process.exit(1);
}

// macOS's temp folder is behind a symlink (/var) and Windows' may be a short 8.3 name: tests compare the
// paths git and the shell print, which are the real ones.
const env = { ...process.env };
if (process.platform === 'darwin') env.TMPDIR = realpathSync(tmpdir());
if (process.platform === 'win32') {
  env.TEMP = env.TMP = realpathSync.native(tmpdir());
  // Git for Windows' system config turns on core.autocrlf; the sandboxes run git without it.
  env.GIT_CONFIG_NOSYSTEM = '1';
  // The variable is `Path` there, and tests copy the environment into plain objects and read PATH.
  const { Path } = env;
  if (Path !== undefined) {
    delete env.Path;
    env.PATH = Path;
  }
  // The stand-in programs of the tests (test/fake-exe.ts).
  const csc = join(env.SystemRoot, 'Microsoft.NET', 'Framework64', 'v4.0.30319', 'csc.exe');
  const built = spawnSync(csc, ['/nologo', '/out:dist\\win32-shim.exe', 'test\\fixtures\\win32-shim.cs'], { stdio: 'inherit' });
  if (built.status !== 0) console.error('could not build the stand-in launcher: tests that fake a program will fail');
}
// A hang on a new platform fails by name instead of running into the job's limit.
const limit = process.platform === 'linux' ? [] : ['--test-timeout=600000'];
const res = spawnSync(process.execPath, ['--test', ...limit, ...files], { stdio: 'inherit', env });
process.exit(res.status ?? 1);
