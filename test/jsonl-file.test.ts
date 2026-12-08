import { testOn, mode } from './win32.js';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { closeSync, constants, existsSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { appendJsonLine, openRegular, readJsonLines, type SkipReason } from '../src/jsonl-file.js';

const test = testOn(import.meta.url);

const NAMES = { line: 'x', file: 'x' };

function dir(): { d: string; file: string; done: () => void } {
  const d = mkdtempSync(join(tmpdir(), 'maitre-jsonl-'));
  return { d, file: join(d, 'x.jsonl'), done: () => rmSync(d, { recursive: true, force: true }) };
}

test('a second file gets its own line cap', () => {
  const h = dir();
  try {
    const o = { names: NAMES, writeLineBytes: 1024, rotateBytes: 1024 * 1024 };
    assert.throws(() => appendJsonLine(h.file, { s: 'a'.repeat(1100) }, o), /x line over 1 KB/);
    assert.equal(existsSync(h.file), false);
    appendJsonLine(h.file, { ok: 1 }, o);
    assert.equal(statSync(h.file).mode & 0o777, mode(0o600));
    assert.equal(readFileSync(h.file, 'utf8'), '{"ok":1}\n');
  } finally {
    h.done();
  }
});

test('a second file rotates to its own .1', () => {
  const h = dir();
  try {
    const o = { names: NAMES, writeLineBytes: 1024, rotateBytes: 100 };
    appendJsonLine(h.file, { s: 'a'.repeat(120) }, o);
    appendJsonLine(h.file, { s: 'b' }, o);
    assert.match(readFileSync(`${h.file}.1`, 'utf8'), /^\{"s":"a+"\}\n$/);
    assert.equal(readFileSync(h.file, 'utf8'), '{"s":"b"}\n');
  } finally {
    h.done();
  }
});

test('a symlink or a FIFO in place of a second file is refused, never waited on', { timeout: 5000 }, () => {
  const h = dir();
  try {
    const o = { names: NAMES, writeLineBytes: 1024, rotateBytes: 1024 };
    writeFileSync(join(h.d, 'target'), '');
    symlinkSync(join(h.d, 'target'), h.file);
    assert.throws(() => appendJsonLine(h.file, { a: 1 }, o), { code: 'ELOOP' });
    assert.equal(readFileSync(join(h.d, 'target'), 'utf8'), '');
    rmSync(h.file);
    execFileSync('mkfifo', [h.file]);
    const code = `import { appendJsonLine } from ${JSON.stringify(new URL('../src/jsonl-file.js', import.meta.url).href)};
try { appendJsonLine(process.argv[1], { a: 1 }, { names: { line: 'x', file: 'x' }, writeLineBytes: 1024, rotateBytes: 1024 }); console.log('written'); } catch (e) { console.log('refused ' + e.code); }`;
    const r = spawnSync(process.execPath, ['--input-type=module', '-e', code, h.file], { encoding: 'utf8', timeout: 4000 });
    assert.equal(r.signal, null);
    assert.equal(r.stdout.trim(), 'refused ENXIO');
  } finally {
    h.done();
  }
});

test('openRegular refuses a symlink and a FIFO, and opens a regular file', { timeout: 5000 }, () => {
  const h = dir();
  try {
    const plain = join(h.d, 'plain');
    writeFileSync(plain, 'hi');
    closeSync(openRegular(plain, constants.O_RDONLY));
    const link = join(h.d, 'link');
    symlinkSync(plain, link);
    assert.throws(() => openRegular(link, constants.O_RDONLY), { code: 'ELOOP' });
    const fifo = join(h.d, 'fifo');
    execFileSync('mkfifo', [fifo]);
    assert.throws(() => openRegular(fifo, constants.O_RDONLY), /fifo is not a regular file/);
  } finally {
    h.done();
  }
});

type Line = { ok: number };
const parse = (text: string): Line | { skip: SkipReason } => {
  try {
    const v = JSON.parse(text) as { ok?: number };
    return typeof v.ok === 'number' ? { ok: v.ok } : { skip: 'fields' };
  } catch {
    return { skip: 'not JSON' };
  }
};

test('readJsonLines reads .1 then the file through the given parser, counting skips', () => {
  const h = dir();
  try {
    writeFileSync(`${h.file}.1`, '{"ok":1}\n{"no":2}\n');
    writeFileSync(h.file, '{"ok":3}\nnot json\n\n{"ok":4}\n');
    const r = readJsonLines(h.file, parse, { names: NAMES, capBytes: 1024 });
    assert.deepEqual(r, { parsed: [{ ok: 1 }, { ok: 3 }, { ok: 4 }], read: 5, skipped: { fields: 1, 'not JSON': 1 }, rotated: true });
  } finally {
    h.done();
  }
});

test('readJsonLines names the file in its warning', { timeout: 5000 }, () => {
  const h = dir();
  try {
    execFileSync('mkfifo', [h.file]);
    const r = readJsonLines(h.file, parse, { names: NAMES, capBytes: 1024 });
    assert.match(r.warning ?? '', /^x unreadable: /);
    assert.doesNotMatch(r.warning ?? '', /\n/);
    assert.deepEqual([r.parsed, r.read, r.rotated], [[], 0, false]);
  } finally {
    h.done();
  }
});
