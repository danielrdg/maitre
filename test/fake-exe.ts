import { chmodSync, copyFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { findBinary } from '../src/open-app.js';

// Not from the environment: the sandboxes clear and rebuild it. scripts/run-tests.mjs builds the launcher.
const LAUNCHER = fileURLToPath(new URL('../win32-shim.exe', import.meta.url));
const SH = 'C:\\Program Files\\Git\\bin\\sh.exe';

// A stand-in program at `path`, written as a #! script (sh or node). On Windows it becomes <path>.exe (see
// test/fixtures/win32-shim.cs): a node script and a plain `exec "program" args "$@"` runs that program directly, anything
// else runs under Git's sh.
export function writeExe(path: string, script: string): void {
  if (process.platform !== 'win32') {
    writeFileSync(path, script);
    chmodSync(path, 0o755);
    return;
  }
  const node = /^#!([^\n]*node(?:\.exe)?)\n/.exec(script);
  if (node) {
    writeFileSync(`${path}.js`, script);
    return shim(path, node[1]!, `"${path}.js" `);
  }
  const direct = /^#!\/bin\/sh\nexec ["']([^"'\n]+)["'] ((?:(?:"[^"\n]*"|'[^'\n]*') )*)"\$@"\n$/.exec(script);
  if (direct) return shim(path, direct[1]!, direct[2]!.replaceAll("'", '"'));
  writeFileSync(path, script);
  shim(path, SH, `"${path}" `);
}

function shim(path: string, program: string, args: string): void {
  const base = path.replace(/\.exe$/i, '');
  copyFileSync(LAUNCHER, `${base}.exe`);
  writeFileSync(`${base}.shim`, `${program}\n${args}\n`);
}

// The real program of that name, for a sandbox whose PATH is `dir` alone.
export function linkBinary(name: string, dir: string): void {
  const real = findBinary(name, process.env)!;
  if (process.platform === 'win32') shim(`${dir}\\${name}`, real, '');
  else symlinkSync(real, `${dir}/${name}`);
}
