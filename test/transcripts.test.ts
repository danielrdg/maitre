import { testOn } from './win32.js';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { appendFileSync, mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { claudeProjectsDir, findTranscripts, TranscriptSkip, transcriptLines } from '../src/transcripts.js';
import { user, writeTranscript } from './transcript-fixtures.js';

const test = testOn(import.meta.url);

const DAY = 24 * 60 * 60 * 1000;

function withDir(fn: (d: string) => void): void {
  const d = mkdtempSync(join(tmpdir(), 'maitre-transcripts-'));
  try {
    fn(d);
  } finally {
    rmSync(d, { recursive: true, force: true });
  }
}

test("findTranscripts lists each project folder's top-level jsonl files within the window", () => {
  withDir((d) => {
    const now = Date.now();
    const a = writeTranscript(d, '-code-shop', 'a1b2-c3', [user('add a cart')], now - DAY);
    const b = writeTranscript(d, '-code-web', 'B9', [user('fix the menu')], now - 89 * DAY);
    writeTranscript(join(d, '-code-shop'), 'a1b2-c3', 'subagents', [user('a subagent')], now);
    writeFileSync(join(d, '-code-shop', 'notes.txt'), 'x');
    writeTranscript(d, '-code-shop', 'bad name', [user('x')], now);
    writeTranscript(d, '-code-shop', '-leading', [user('x')], now);
    writeTranscript(d, '-code-shop', 'old', [user('x')], now - 91 * DAY);
    symlinkSync(a, join(d, '-code-web', 'linked.jsonl'));
    execFileSync('mkfifo', [join(d, '-code-web', 'piped.jsonl')]);
    writeFileSync(join(d, 'top.jsonl'), 'x');
    mkdirSync(join(d, '-code-web', 'dir.jsonl'));

    const found = findTranscripts(d, { now, days: 90 }).sort((x, y) => x.path.localeCompare(y.path));
    assert.deepEqual(found.map((f) => [f.path, f.id]), [[a, 'a1b2-c3'], [b, 'B9']]);
    assert.ok(Math.abs(found[0].mtimeMs - (now - DAY)) < 1000);
    assert.deepEqual(findTranscripts(join(d, 'missing'), { now, days: 90 }), []);
  });
});

test('claudeProjectsDir follows an absolute CLAUDE_CONFIG_DIR, else HOME/.claude', () => {
  assert.equal(claudeProjectsDir({ CLAUDE_CONFIG_DIR: '/cfg', HOME: '/home/x' }), join('/cfg', 'projects'));
  assert.equal(claudeProjectsDir({ CLAUDE_CONFIG_DIR: 'cfg', HOME: '/home/x' }), join('/home/x', '.claude', 'projects'));
  assert.equal(claudeProjectsDir({ HOME: '/home/x' }), join('/home/x', '.claude', 'projects'));
  assert.equal(claudeProjectsDir({}), join(homedir(), '.claude', 'projects'));
});

test('transcriptLines drops a line over the cap and still yields the head', () => {
  withDir((d) => {
    const head = JSON.stringify(user('add a cart é\u{1F600}'));
    const tail = JSON.stringify(user('and a checkout'));
    const path = writeTranscript(d, 'p', 's', [head, 'x'.repeat(1.1 * 1024 * 1024), '', tail]);
    assert.deepEqual([...transcriptLines(path)], [head, tail]);
    writeFileSync(path, `${head}\n${tail}`);
    assert.deepEqual([...transcriptLines(path)], [head, tail], 'a last line without a newline');
  });
});

test('transcriptLines decodes a character split across reads', () => {
  withDir((d) => {
    const pad = 'a'.repeat(64 * 1024 - 1);
    const line = `${pad}é${pad}\u{1F600}`;
    const path = writeTranscript(d, 'p', 's', [line, 'end']);
    assert.deepEqual([...transcriptLines(path, { maxLineBytes: 1024 * 1024 })], [line, 'end']);
    assert.deepEqual([...transcriptLines(path, { maxLineBytes: 1000 })], ['end']);
  });
});

test('transcriptLines stops at the size it checked, while the file grows', () => {
  withDir((d) => {
    const path = writeTranscript(d, 'p', 's', ['one', 'two']);
    const lines = transcriptLines(path);
    assert.equal(lines.next().value, 'one');
    appendFileSync(path, 'three\n');
    assert.deepEqual([...lines], ['two']);
  });
});

test('a file over maxFileBytes is too big before any line', () => {
  withDir((d) => {
    const path = writeTranscript(d, 'p', 's', [JSON.stringify(user('a'.repeat(2000)))]);
    const lines = transcriptLines(path, { maxFileBytes: 1024 });
    assert.throws(() => lines.next(), (e: unknown) => e instanceof TranscriptSkip && e.reason === 'too big');
  });
});

test('an early break by the consumer closes the file', { skip: process.platform === 'win32' && 'Windows lists no open descriptors' }, () => {
  const fds = process.platform === 'linux' ? '/proc/self/fd' : '/dev/fd';
  withDir((d) => {
    const path = writeTranscript(d, 'p', 's', ['one', 'two', 'three']);
    const before = readdirSync(fds).length;
    for (let i = 0; i < 50; i++) {
      for (const l of transcriptLines(path)) {
        assert.equal(l, 'one');
        break;
      }
    }
    const after = readdirSync(fds).length;
    assert.ok(after - before < 5, `fds leaked: ${before} -> ${after}`);
  });
});

test('a symlink or a FIFO in place of a transcript is unreadable at once, never waited on', { timeout: 5000 }, () => {
  withDir((d) => {
    const real = writeTranscript(d, 'p', 'real', ['one']);
    const link = join(d, 'p', 'link.jsonl');
    symlinkSync(real, link);
    const fifo = join(d, 'p', 'fifo.jsonl');
    execFileSync('mkfifo', [fifo]);
    const code = `import { transcriptLines } from ${JSON.stringify(new URL('../src/transcripts.js', import.meta.url).href)};
for (const p of process.argv.slice(1)) { try { console.log([...transcriptLines(p)].length); } catch (e) { console.log(e.name + ' ' + e.reason); } }`;
    const r = spawnSync(process.execPath, ['--input-type=module', '-e', code, link, fifo, join(d, 'p', 'missing.jsonl')], { encoding: 'utf8', timeout: 4000 });
    assert.equal(r.signal, null);
    assert.deepEqual(r.stdout.trim().split('\n'), ['TranscriptSkip unreadable', 'TranscriptSkip unreadable', 'TranscriptSkip unreadable']);
  });
});
