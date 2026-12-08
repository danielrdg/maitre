import { existsSync, readFileSync } from 'node:fs';
import { basename, sep } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

// Windows keeps no POSIX permission bits: node reports 0o666 for whatever is writable.
export const mode = (bits: number): number => (process.platform === 'win32' ? 0o666 : bits);

// How a child ends when the test stops it with a signal: Windows has none and just ends it.
export const STOPPED = process.platform === 'win32' ? null : 0;

// A path as hook commands and the runtime pointer write it.
export const slash = (path: string): string => path.split(sep).join('/');

// The tests that cannot run on Windows yet, as reason → test file → names (test/fixtures/win32-skips.json).
// Delete a name once what it needs is ported. Elsewhere this is node's own test.
export function testOn(url: string): typeof test {
  if (process.platform !== 'win32') return test;
  const file = basename(fileURLToPath(url)).replace(/\.js$/, '');
  const list = fileURLToPath(new URL('../../test/fixtures/win32-skips.json', import.meta.url));
  const skips = new Map<string, string>();
  if (existsSync(list)) {
    for (const [reason, files] of Object.entries(JSON.parse(readFileSync(list, 'utf8')) as Record<string, Record<string, string[]>>)) {
      for (const name of files[file] ?? []) skips.set(name, reason);
    }
  }
  return ((name: string, options?: never, fn?: never) => {
    const skip = skips.get(name);
    return skip === undefined ? test(name, options, fn) : test(name, { skip });
  }) as typeof test;
}
