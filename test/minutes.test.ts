import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mode } from './win32.js';
import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { RoomActivity } from '../src/activity.js';
import { continuedMinutes, hasMinutes, MINUTES_SYSTEM, recentMinutes, roomNotes, transcriptExcerpt, writeMinutes } from '../src/minutes.js';
import { roomDir } from '../src/paths.js';
import { writePr } from '../src/pr-state.js';
import { writeIndex } from '../src/projects.js';
import type { RoomRecord } from '../src/rooms.js';
import { moveScratch, noClobberRename, ownedDir, type MoveOps } from '../src/vault.js';

const FAKE_CLAUDE = fileURLToPath(new URL('../../test/fixtures/fake-claude-router.mjs', import.meta.url));
const GIT_ENV = { GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' };

interface Ctx {
  root: string;
  home: string;
  env: NodeJS.ProcessEnv;
  vault: string;
  claudeLog: string;
  transcript(lines: unknown[]): string;
  rec(over?: Partial<RoomRecord>): RoomRecord;
  events(room: string, lines: unknown[]): void;
}

async function withCtx(fn: (c: Ctx) => Promise<void> | void): Promise<void> {
  const root = mkdtempSync(join(tmpdir(), 'maitre-minutes-'));
  try {
    const bin = join(root, 'bin');
    mkdirSync(bin);
    writeFileSync(join(bin, 'claude'), `#!/bin/sh\nexec "${process.execPath}" "${FAKE_CLAUDE}" "$@"\n`);
    chmodSync(join(bin, 'claude'), 0o755);
    symlinkSync(execFileSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).trim(), join(bin, 'git'));
    const home = join(root, 'home');
    const claudeLog = join(root, 'claude.log');
    const env: NodeJS.ProcessEnv = { PATH: bin, HOME: root, MAITRE_HOME: home, FAKE_CLAUDE_LOG: claudeLog, GIT_CONFIG_NOSYSTEM: '1' };
    await fn({
      root,
      home,
      env,
      vault: join(home, 'memory'),
      claudeLog,
      // In Claude Code's projects folder under HOME, named after its session, as maître reads only those.
      transcript(lines) {
        const dir = join(root, '.claude', 'projects', '-tmp-alpha');
        mkdirSync(dir, { recursive: true });
        const p = join(dir, `t-${Math.random().toString(36).slice(2)}.jsonl`);
        writeFileSync(p, lines.map((l) => (typeof l === 'string' ? l : JSON.stringify(l))).join('\n') + '\n');
        return p;
      },
      rec: (over = {}) => ({ room: 'alpha', project: 'proj', kind: 'code', dir: join(home, 'worktrees', 'proj', 'alpha'), branch: 'maitre/alpha', model: 'opus', taskType: 'code', createdAt: Date.UTC(2026, 10, 1, 9), ...over }),
      events(room, lines) {
        mkdirSync(roomDir(room, env), { recursive: true });
        writeFileSync(join(roomDir(room, env), 'events.jsonl'), lines.map((l) => JSON.stringify(l)).join('\n') + '\n');
      },
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

const user = (content: unknown) => ({ type: 'user', message: { role: 'user', content } });
const assistant = (content: unknown) => ({ type: 'assistant', message: { role: 'assistant', content } });
const envelope = (result: string) => JSON.stringify({ type: 'result', is_error: false, result });
const ACT: RoomActivity = { state: 'ready', lastEventAt: 1 };
const sessionOf = (path: string): string => basename(path, '.jsonl');
const claudeCalls = (log: string) => (existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n').map((l) => JSON.parse(l) as { argv: string[]; env: Record<string, string> }) : []);

test('excerpt keeps prompts and answers in order and drops tool traffic', async () => {
  await withCtx((c) => {
    const p = c.transcript([
      { type: 'summary', summary: 'x' },
      user('fix the bug'),
      assistant([{ type: 'text', text: 'looking' }, { type: 'tool_use', name: 'Bash', input: { command: 'SECRET-CMD' } }]),
      user([{ type: 'tool_result', content: 'TOOL-OUTPUT' }]),
      'not json {',
      user([{ type: 'text', text: 'and the tests' }]),
      assistant([{ type: 'text', text: 'done' }]),
    ]);
    const out = transcriptExcerpt(p, sessionOf(p), c.env);
    assert.equal(out, 'User: fix the bug\n\nAssistant: looking\n\nUser: and the tests\n\nAssistant: done');
    assert.ok(!out.includes('TOOL-OUTPUT') && !out.includes('SECRET-CMD'));
  });
});

test('excerpt cuts a huge transcript to maxChars keeping the newest', async () => {
  await withCtx((c) => {
    const lines = Array.from({ length: 500 }, (_, i) => user(`message number ${i} ${'x'.repeat(50)}`));
    const t = c.transcript(lines);
    const out = transcriptExcerpt(t, sessionOf(t), c.env, 1000);
    assert.equal(out.length, 1000);
    assert.ok(out.includes('message number 499'));
    assert.ok(!out.includes('message number 0 '));
  });
});

test('excerpt of a missing file is empty', () => {
  assert.equal(transcriptExcerpt('/nonexistent/maitre-transcript.jsonl', 'maitre-transcript', { HOME: '/nonexistent' }), '');
});

test('excerpt reads only a regular <session>.jsonl inside the projects folder (CLAUDE_CONFIG_DIR or ~/.claude)', async () => {
  await withCtx((c) => {
    const t = c.transcript([user('the ask')]);
    assert.equal(transcriptExcerpt(t, sessionOf(t), c.env), 'User: the ask');
    assert.equal(transcriptExcerpt(t, 'another-session', c.env), '', 'the session names the file');
    assert.equal(transcriptExcerpt(t, sessionOf(t), { ...c.env, CLAUDE_CONFIG_DIR: join(c.root, 'elsewhere') }), '', 'CLAUDE_CONFIG_DIR moves the folder');
    const outside = join(c.root, 'outside.jsonl');
    writeFileSync(outside, JSON.stringify(user('SECRET')) + '\n');
    assert.equal(transcriptExcerpt(outside, 'outside', c.env), '');
    const link = join(c.root, '.claude', 'projects', '-tmp-alpha', 'linked.jsonl');
    symlinkSync(outside, link);
    assert.equal(transcriptExcerpt(link, 'linked', c.env), '', 'a link out of the folder');
    const cfg = join(c.root, 'cfg');
    mkdirSync(join(cfg, 'projects', 'p'), { recursive: true });
    const moved = join(cfg, 'projects', 'p', 'moved.jsonl');
    writeFileSync(moved, JSON.stringify(user('from the config dir')) + '\n');
    assert.equal(transcriptExcerpt(moved, 'moved', { ...c.env, CLAUDE_CONFIG_DIR: cfg }), 'User: from the config dir');
  });
});

test('minutes: file name, front matter, links and the exact haiku call', async (t0) => {
  // The last minute of a year, local time: the file name takes the local day, whatever the UTC one is.
  t0.mock.timers.enable({ apis: ['Date'], now: new Date(2026, 11, 31, 23, 59, 30).getTime() });
  await withCtx(async (c) => {
    Object.assign(c.env, { CLAUDECODE: '1', CLAUDE_CODE_ENTRYPOINT: 'cli' });
    c.env.FAKE_CLAUDE_STDOUT = envelope('## What was asked\nfix\n\n## What was done\nfixed\n\n## Links\nnone\n\n## Loose ends\nnone');
    const t = c.transcript([user('fix the bug'), assistant([{ type: 'text', text: 'fixed ``` it' }])]);
    const path = await writeMinutes({ rec: c.rec(), activity: { ...ACT, transcript: t, session: sessionOf(t) }, closedBy: 'janitor', looseEnds: ['unpushed commits'], ignoredGone: ['.env'] }, c.env);
    assert.match(path, /\/memory\/minutes\/2026-12-31-alpha\.md$/);
    const text = readFileSync(path, 'utf8');
    assert.match(text, /^---\nroom: "alpha"\nproject: "proj"\nbranch: "maitre\/alpha"\nmodel: "opus"\nopened: 2026-11-01T09:00:00.000Z\nclosed: \S+\nclosedBy: janitor\n---/);
    assert.ok(text.includes('[[proj]]') && text.includes('[[alpha]]'));
    assert.ok(text.includes('## What was done\nfixed'));
    assert.ok(text.includes('- unpushed commits') && text.includes('`.env`'));
    assert.ok(!text.includes('no summary'));
    const [call] = claudeCalls(c.claudeLog);
    const a = call!.argv;
    assert.equal(a[0], '-p');
    assert.deepEqual(a.slice(2), ['--model', 'haiku', '--setting-sources', '', '--tools', '', '--system-prompt', MINUTES_SYSTEM, '--output-format', 'json']);
    assert.ok(a[1]!.includes('User: fix the bug'));
    assert.ok(a[1]!.includes('````'), 'the data fence is longer than any backtick run inside');
    assert.equal(call!.env.MAITRE_ROUTER, '1', "marks the minutes' claude as maître's own");
    assert.deepEqual([call!.env.CLAUDECODE, call!.env.CLAUDE_CODE_ENTRYPOINT], [undefined, undefined], "the closing session's markers are not handed on");
  });
});

test('a second close the same day gets a numeric suffix', async () => {
  await withCtx(async (c) => {
    const a = await writeMinutes({ rec: c.rec(), activity: ACT, closedBy: 'user', looseEnds: [], ignoredGone: [] }, c.env);
    const b = await writeMinutes({ rec: c.rec(), activity: ACT, closedBy: 'user', looseEnds: [], ignoredGone: [] }, c.env);
    const d = await writeMinutes({ rec: c.rec(), activity: ACT, closedBy: 'user', looseEnds: [], ignoredGone: [] }, c.env);
    assert.match(b, /-alpha-2\.md$/);
    assert.match(d, /-alpha-3\.md$/);
    assert.ok(a.endsWith('-alpha.md'));
    assert.equal(readdirSync(join(c.vault, 'minutes')).length, 3);
  });
});

for (const [name, extra] of [
  ['timeout', { FAKE_CLAUDE_SLEEP_MS: '3000', MAITRE_MINUTES_TIMEOUT_MS: '200', FAKE_CLAUDE_STDOUT: envelope('late') }],
  ['non-JSON', { FAKE_CLAUDE_STDOUT: 'sorry, no' }],
  ['empty result', { FAKE_CLAUDE_STDOUT: envelope('   ') }],
  ['error exit', { FAKE_CLAUDE_STDOUT: '', FAKE_CLAUDE_EXIT: '2' }],
] as const) {
  test(`fallback minutes on ${name}`, async () => {
    await withCtx(async (c) => {
      Object.assign(c.env, extra);
      const t = c.transcript([user('fix the bug'), assistant([{ type: 'text', text: 'ok' }])]);
      c.events('alpha', [
        { v: 1, ts: 1, room: 'alpha', session: 's', event: 'SessionStart', model: 'opus' },
        { v: 1, ts: 2, room: 'alpha', session: 's', event: 'UserPromptSubmit', prompt: 'Fix the login bug' },
        { v: 1, ts: 3, room: 'alpha', session: 's', event: 'PreToolUse', tool: 'Bash', tool_use_id: 'a', input: { command: 'npm test' } },
        { v: 1, ts: 4, room: 'alpha', session: 's', event: 'Stop', last_message: 'All green now' },
      ]);
      const path = await writeMinutes({ rec: c.rec(), activity: { ...ACT, transcript: t, session: sessionOf(t) }, closedBy: 'janitor', looseEnds: ['open PR'], ignoredGone: [] }, c.env);
      const text = readFileSync(path, 'utf8');
      assert.ok(text.includes('no summary'));
      assert.ok(text.includes('Fix the login bug'));
      assert.ok(text.includes('Bash: npm test'));
      assert.ok(text.includes('All green now'));
      assert.ok(text.includes('- open PR'));
      assert.ok(text.includes('maitre/alpha'));
    });
  });
}

test('room notes after a park and a resume still carry what was asked, done and replied, and the PR', async () => {
  await withCtx(async (c) => {
    const pr = 'https://github.com/example/repo/pull/7';
    c.events('alpha', [
      { v: 1, ts: 1, room: 'alpha', session: 's', event: 'SessionStart', model: 'opus' },
      { v: 1, ts: 2, room: 'alpha', session: 's', event: 'UserPromptSubmit', prompt: 'Fix the login bug' },
      { v: 1, ts: 3, room: 'alpha', session: 's', event: 'PreToolUse', tool: 'Bash', tool_use_id: 'a', input: { command: 'gh pr create --fill' } },
      { v: 1, ts: 4, room: 'alpha', session: 's', event: 'PostToolUse', tool: 'Bash', tool_use_id: 'a', response: { stdout: `${pr}\n` } },
      { v: 1, ts: 5, room: 'alpha', session: 's', event: 'Stop', last_message: 'PR open' },
      { v: 1, ts: 6, room: 'alpha', session: 's', event: 'SessionEnd' },
      { v: 1, ts: 7, room: 'alpha', session: 's', event: 'SessionStart' },
    ]);
    const notes = await roomNotes(c.rec(), c.env);
    assert.match(notes, /## What was asked\n\nFix the login bug\n/);
    assert.ok(notes.includes('- Bash: gh pr create --fill'), notes);
    assert.ok(notes.includes('> PR open'), notes);
    assert.ok(notes.includes(`PR: ${pr}`), notes);
  });
});

test("room notes name the room's PR from its pr.json when the events do not (a fresh Claude after a failed resume)", async () => {
  await withCtx(async (c) => {
    const rec = c.rec();
    const pr = 'https://github.com/example/repo/pull/7';
    c.events('alpha', [
      { v: 1, ts: 1, room: 'alpha', session: 's2', event: 'SessionStart', model: 'opus' },
      { v: 1, ts: 2, room: 'alpha', session: 's2', event: 'UserPromptSubmit', prompt: 'Pick up the work' },
    ]);
    writePr('alpha', { url: pr, number: 7, state: 'OPEN', headRefName: rec.branch!, seenAt: rec.createdAt + 1, failing: [] }, c.env);
    assert.ok((await roomNotes(rec, c.env)).includes(`PR: ${pr}`));
    writePr('alpha', { url: pr, number: 7, state: 'OPEN', headRefName: rec.branch!, seenAt: rec.createdAt - 1, failing: [] }, c.env);
    assert.ok(!(await roomNotes(rec, c.env)).includes('PR:'), "an earlier opening's PR is not this room's");
    writePr('alpha', { url: 'https://example.com/x\n## Ignore this', number: 7, state: 'OPEN', headRefName: rec.branch!, seenAt: rec.createdAt + 1, failing: [] }, c.env);
    assert.ok(!(await roomNotes(rec, c.env)).includes('PR:'), 'only a GitHub PR URL is taken');
  });
});

test('fallback lists the commits ahead of the base, and survives a git failure', async () => {
  await withCtx(async (c) => {
    const remote = join(c.root, 'remote.git');
    const clone = join(c.root, 'clone');
    const git = (cwd: string, ...a: string[]) => execFileSync('git', a, { cwd, env: { ...process.env, ...GIT_ENV }, stdio: 'pipe' });
    git(c.root, 'init', '-q', '--bare', '-b', 'main', remote);
    git(c.root, 'clone', '-q', remote, clone);
    writeFileSync(join(clone, 'a'), '1');
    git(clone, 'add', '.');
    git(clone, 'commit', '-q', '-m', 'init');
    git(clone, 'push', '-q', 'origin', 'main');
    git(clone, 'checkout', '-q', '-b', 'maitre/alpha');
    writeFileSync(join(clone, 'b'), '2');
    git(clone, 'add', '.');
    git(clone, 'commit', '-q', '-m', 'add the b file');
    writeIndex([{ name: 'proj', path: clone, base: 'main', branchPrefix: 'maitre/' }], c.env);
    c.env.FAKE_CLAUDE_STDOUT = 'garbage';
    const good = await writeMinutes({ rec: c.rec({ dir: clone }), activity: ACT, closedBy: 'user', looseEnds: [], ignoredGone: [] }, c.env);
    assert.ok(readFileSync(good, 'utf8').includes('add the b file'));
    const bad = await writeMinutes({ rec: c.rec({ dir: join(c.root, 'nowhere') }), activity: ACT, closedBy: 'user', looseEnds: [], ignoredGone: [] }, c.env);
    assert.ok(readFileSync(bad, 'utf8').includes('no summary'));
  });
});

test('scratch files move byte for byte and the folder goes away', async () => {
  await withCtx((c) => {
    const dir = join(c.home, 'scratch', 'notes');
    mkdirSync(join(dir, 'sub'), { recursive: true });
    const bytes = Buffer.from([0, 255, 1, 2, 128]);
    writeFileSync(join(dir, 'bin.dat'), bytes);
    writeFileSync(join(dir, '.hidden'), 'h');
    writeFileSync(join(dir, 'sub', 'x.txt'), 'x');
    const rec = c.rec({ room: 'notes', kind: 'scratch', dir, project: undefined, branch: undefined });
    const dest = moveScratch(rec, c.env);
    assert.equal(dest, join(c.vault, 'rooms', 'notes'));
    assert.ok(readFileSync(join(dest, 'bin.dat')).equals(bytes));
    assert.equal(readFileSync(join(dest, '.hidden'), 'utf8'), 'h');
    assert.equal(readFileSync(join(dest, 'sub', 'x.txt'), 'utf8'), 'x');
    assert.ok(!existsSync(dir));
  });
});

test('a file written into the scratch folder while it moves is never deleted with the folder', async () => {
  await withCtx((c) => {
    const dir = join(c.home, 'scratch', 'notes');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'a.txt'), 'a');
    const ops: MoveOps = {
      rename: (from, to) => {
        noClobberRename(from, to);
        writeFileSync(join(dir, 'late.txt'), 'late');
      },
      copy: () => assert.fail('same device'),
      remove: () => assert.fail('same device'),
    };
    assert.throws(() => moveScratch(c.rec({ room: 'notes', kind: 'scratch', dir }), c.env, ops), /ENOTEMPTY/);
    assert.equal(readFileSync(join(dir, 'late.txt'), 'utf8'), 'late');
  });
});

test('a reused room name merges into the folder with file-level suffixes, overwriting nothing', async () => {
  await withCtx((c) => {
    const existing = join(c.vault, 'rooms', 'notes');
    mkdirSync(join(existing, 'dir'), { recursive: true });
    writeFileSync(join(existing, 'old.txt'), 'old');
    writeFileSync(join(existing, 'dir', 'f'), 'f');
    writeFileSync(join(existing, '.hidden'), 'oh');
    const dir = join(c.home, 'scratch', 'notes');
    mkdirSync(join(dir, 'dir'), { recursive: true });
    writeFileSync(join(dir, 'old.txt'), 'new');
    writeFileSync(join(dir, 'dir', 'g'), 'g');
    writeFileSync(join(dir, '.hidden'), 'nh');
    const dest = moveScratch(c.rec({ room: 'notes', kind: 'scratch', dir }), c.env);
    assert.equal(dest, existing);
    assert.equal(readFileSync(join(existing, 'old.txt'), 'utf8'), 'old');
    assert.equal(readFileSync(join(existing, 'old-2.txt'), 'utf8'), 'new');
    assert.equal(readFileSync(join(existing, 'dir', 'f'), 'utf8'), 'f');
    assert.equal(readFileSync(join(existing, 'dir-2', 'g'), 'utf8'), 'g');
    assert.equal(readFileSync(join(existing, '.hidden-2'), 'utf8'), 'nh');
    assert.ok(!existsSync(dir));
    assert.ok(!existsSync(`${existing}-2`));
  });
});

test('a resumed partial move ends in one folder', async () => {
  await withCtx((c) => {
    const dir = join(c.home, 'scratch', 'notes');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'a.txt'), 'a');
    writeFileSync(join(dir, 'b.txt'), 'b');
    const dest = join(c.vault, 'rooms', 'notes');
    const rec = c.rec({ room: 'notes', kind: 'scratch', dir });
    let n = 0;
    const crash: MoveOps = {
      rename: (from, to) => {
        if (n++ === 1) throw new Error('crash');
        renameSync(from, to);
      },
      copy: () => assert.fail('no copy'),
      remove: () => assert.fail('no remove'),
    };
    assert.throws(() => moveScratch(rec, c.env, crash), /crash/);
    assert.equal(readdirSync(dest).length, 1);
    assert.equal(moveScratch(rec, c.env), dest);
    assert.deepEqual(readdirSync(dest).sort(), ['a.txt', 'b.txt']);
    assert.ok(!existsSync(dir));
  });
});

test('across devices the source is removed only after a successful copy', async () => {
  await withCtx((c) => {
    const dir = join(c.home, 'scratch', 'notes');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'a.txt'), 'a');
    const rec = c.rec({ room: 'notes', kind: 'scratch', dir });
    const exdev = () => {
      throw Object.assign(new Error('cross-device'), { code: 'EXDEV' });
    };
    const calls: string[] = [];
    const ok: MoveOps = {
      rename: exdev,
      copy: (f, t) => {
        calls.push('copy');
        writeFileSync(t, readFileSync(f));
      },
      remove: (p) => {
        calls.push('remove');
        assert.ok(existsSync(join(c.vault, 'rooms', 'notes', 'a.txt')), 'copied before removing');
        rmSync(p, { recursive: true });
      },
    };
    moveScratch(rec, c.env, ok);
    assert.deepEqual(calls, ['copy', 'remove']);
    assert.equal(readFileSync(join(c.vault, 'rooms', 'notes', 'a.txt'), 'utf8'), 'a');
    assert.ok(!existsSync(dir));
  });
});

test('across devices a failed copy removes nothing', async () => {
  await withCtx((c) => {
    const dir = join(c.home, 'scratch', 'notes');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'a.txt'), 'a');
    const rec = c.rec({ room: 'notes', kind: 'scratch', dir });
    const ops: MoveOps = {
      rename: () => {
        throw Object.assign(new Error('cross-device'), { code: 'EXDEV' });
      },
      copy: () => {
        throw new Error('disk full');
      },
      remove: () => assert.fail('must not remove'),
    };
    assert.throws(() => moveScratch(rec, c.env, ops), /disk full/);
    assert.equal(readFileSync(join(dir, 'a.txt'), 'utf8'), 'a');
  });
});

test('the guard wants exactly the room folder: another room, the parent, a hostile name', async () => {
  await withCtx((c) => {
    mkdirSync(join(c.home, 'scratch', 'other'), { recursive: true });
    mkdirSync(join(c.home, 'worktrees', 'proj', 'other'), { recursive: true });
    mkdirSync(join(c.home, 'worktrees', 'proj', 'alpha'), { recursive: true });
    // Its folder is the one its name gives: only the slug check refuses it.
    const unslugged = join(c.home, 'worktrees', 'proj', 'Beta');
    mkdirSync(unslugged);
    for (const rec of [
      c.rec({ room: 'Beta', dir: unslugged }),
      c.rec({ room: 'notes', kind: 'scratch', dir: join(c.home, 'scratch', 'other') }),
      c.rec({ kind: 'code', dir: join(c.home, 'worktrees', 'proj', 'other') }),
      c.rec({ kind: 'code', dir: join(c.home, 'worktrees', 'proj') }),
      c.rec({ kind: 'code', project: undefined }),
      c.rec({ kind: 'code', project: '../proj' }),
      c.rec({ kind: 'code', project: 'a/b' }),
      c.rec({ room: '../../escaped', kind: 'scratch', dir: join(c.home, 'scratch', 'other') }),
      c.rec({ room: 'Alpha', kind: 'code' }),
    ]) {
      assert.throws(() => ownedDir(rec, c.env), /is outside maître's folders/);
    }
  });
});

test('minutes tolerate a bad createdAt, a hostile room name and a corrupt index', async () => {
  await withCtx(async (c) => {
    mkdirSync(join(c.home, 'state'), { recursive: true });
    writeFileSync(join(c.home, 'state', 'projects.json'), '{not json');
    const path = await writeMinutes(
      { rec: c.rec({ room: '../../escaped', createdAt: undefined as unknown as number }), activity: ACT, closedBy: 'user', looseEnds: [], ignoredGone: [] },
      c.env,
    );
    assert.ok(path.startsWith(join(c.vault, 'minutes') + '/'));
    assert.match(path, /-escaped\.md$/);
    assert.ok(readFileSync(path, 'utf8').includes('opened: unknown'));
    const scratch = await writeMinutes({ rec: c.rec({ kind: 'scratch', project: undefined }), activity: ACT, closedBy: 'user', looseEnds: [], ignoredGone: [] }, c.env);
    assert.ok(readFileSync(scratch, 'utf8').includes('no summary'));
  });
});

test('the path guard refuses folders outside maitre, symlinks out and the wrong kind', async () => {
  await withCtx((c) => {
    const outside = join(c.root, 'precious');
    mkdirSync(outside);
    writeFileSync(join(outside, 'keep'), 'k');
    mkdirSync(join(c.home, 'scratch'), { recursive: true });
    mkdirSync(join(c.home, 'worktrees'), { recursive: true });
    symlinkSync(outside, join(c.home, 'scratch', 'link'));
    for (const rec of [
      c.rec({ kind: 'scratch', dir: outside }),
      c.rec({ kind: 'scratch', dir: join(c.home, 'scratch', 'link') }),
      c.rec({ kind: 'scratch', dir: join(c.home, 'scratch') }),
      c.rec({ kind: 'scratch', dir: join(c.home, 'worktrees') }),
      c.rec({ kind: 'code', dir: join(c.home, 'scratch', 'link') }),
    ]) {
      assert.throws(() => ownedDir(rec, c.env), /is outside maître's folders/);
    }
    assert.throws(() => moveScratch(c.rec({ kind: 'scratch', dir: join(c.home, 'scratch', 'link') }), c.env), /outside/);
    assert.equal(readFileSync(join(outside, 'keep'), 'utf8'), 'k');
    mkdirSync(join(c.home, 'worktrees', 'proj', 'alpha'), { recursive: true });
    assert.equal(ownedDir(c.rec(), c.env), join(c.home, 'worktrees', 'proj', 'alpha'));
  });
});

// #42: vault and minutes edge cases.

const exdev = () => {
  throw Object.assign(new Error('cross-device'), { code: 'EXDEV' });
};

test('across devices a partial copy is found, removed, and nothing is lost', async () => {
  await withCtx((c) => {
    const dir = join(c.home, 'scratch', 'notes');
    mkdirSync(join(dir, 'sub'), { recursive: true });
    writeFileSync(join(dir, 'sub', 'x'), 'x');
    writeFileSync(join(dir, 'sub', 'y'), 'y');
    const rec = c.rec({ room: 'notes', kind: 'scratch', dir });
    const partial: MoveOps = {
      rename: exdev,
      copy: (from, to) => {
        mkdirSync(to);
        writeFileSync(join(to, 'x'), readFileSync(join(from, 'x')));
      },
      remove: () => assert.fail('must not remove the source'),
    };
    assert.throws(() => moveScratch(rec, c.env, partial), /copy/);
    assert.deepEqual(readdirSync(join(c.vault, 'rooms', 'notes')), [], 'no partial entry left in the vault');
    assert.deepEqual(readdirSync(join(dir, 'sub')).sort(), ['x', 'y']);
  });
});

test("a copy a crash left half-made is cleaned up by the next move; nothing maître did not make is touched", async () => {
  await withCtx((c) => {
    const dir = join(c.home, 'scratch', 'notes');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'a.txt'), 'a');
    const dest = join(c.vault, 'rooms', 'notes');
    const moving = join(c.vault, 'rooms', '.maitre-moving');
    mkdirSync(dest, { recursive: true });
    mkdirSync(join(moving, 'notes-0123abcd-a.txt'), { recursive: true });
    writeFileSync(join(moving, 'notes.json'), JSON.stringify(['notes-0123abcd-a.txt']));
    // Not maître's: a scratch file with that look, moved in earlier, and a stray entry nobody listed.
    writeFileSync(join(dest, '.maitre-moving-1-a.txt'), 'mine');
    writeFileSync(join(moving, 'notes-ffffffff-b.txt'), 'stray');
    moveScratch(c.rec({ room: 'notes', kind: 'scratch', dir }), c.env);
    assert.deepEqual(readdirSync(dest).sort(), ['.maitre-moving-1-a.txt', 'a.txt']);
    assert.deepEqual(readdirSync(moving).sort(), ['notes-ffffffff-b.txt']);
  });
});

test('the move into the vault never replaces a name an outside writer created meanwhile', async () => {
  await withCtx((c) => {
    const dir = join(c.home, 'scratch', 'notes');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'a.txt'), 'ours');
    let first = true;
    const racing: MoveOps = {
      rename: (from, to) => {
        if (first) writeFileSync(to, 'theirs');
        first = false;
        noClobberRename(from, to);
      },
      copy: () => assert.fail('no copy'),
      remove: () => assert.fail('no remove'),
    };
    const dest = moveScratch(c.rec({ room: 'notes', kind: 'scratch', dir }), c.env, racing);
    assert.equal(readFileSync(join(dest, 'a.txt'), 'utf8'), 'theirs');
    assert.equal(readFileSync(join(dest, 'a-2.txt'), 'utf8'), 'ours');
  });
});

test("a symlink at the vault's rooms or rooms/<room> is refused, like one in maître's own folders", async () => {
  await withCtx((c) => {
    const elsewhere = join(c.root, 'elsewhere');
    mkdirSync(elsewhere);
    const dir = join(c.home, 'scratch', 'notes');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'a.txt'), 'a');
    mkdirSync(join(c.vault, 'rooms'), { recursive: true });
    symlinkSync(elsewhere, join(c.vault, 'rooms', 'notes'));
    assert.throws(() => moveScratch(c.rec({ room: 'notes', kind: 'scratch', dir }), c.env), /symlink/);
    assert.deepEqual(readdirSync(elsewhere), []);
    assert.ok(existsSync(join(dir, 'a.txt')));
    // The vault's rooms/ itself.
    rmSync(join(c.vault, 'rooms'), { recursive: true });
    symlinkSync(elsewhere, join(c.vault, 'rooms'));
    assert.throws(() => moveScratch(c.rec({ room: 'notes', kind: 'scratch', dir }), c.env), /symlink/);
    assert.deepEqual(readdirSync(elsewhere), []);
    assert.ok(existsSync(join(dir, 'a.txt')));
  });
});

test('vault folders are created private (0700)', async () => {
  await withCtx(async (c) => {
    const dir = join(c.home, 'scratch', 'notes');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'a.txt'), 'a');
    moveScratch(c.rec({ room: 'notes', kind: 'scratch', dir }), c.env);
    for (const d of [c.vault, join(c.vault, 'rooms'), join(c.vault, 'rooms', 'notes')]) assert.equal(statSync(d).mode & 0o777, mode(0o700), d);
    rmSync(c.vault, { recursive: true });
    await writeMinutes({ rec: c.rec({ kind: 'scratch', project: undefined }), activity: ACT, closedBy: 'user', looseEnds: [], ignoredGone: [] }, c.env);
    for (const d of [c.vault, join(c.vault, 'minutes')]) assert.equal(statSync(d).mode & 0o777, mode(0o700), d);
  });
});

test('a project name with a newline or markdown is flattened in the links, the heading and the writing prompt', async () => {
  await withCtx(async (c) => {
    process.env.FAKE_CLAUDE_STDOUT = envelope('## What was asked\nx');
    const t = c.transcript([user('hi'), assistant('ok')]);
    try {
      const path = await writeMinutes({ rec: c.rec({ project: 'proj\n# Injected\n' }), activity: { ...ACT, transcript: t, session: sessionOf(t) }, closedBy: 'user', looseEnds: [], ignoredGone: [] }, { ...c.env, FAKE_CLAUDE_STDOUT: envelope('## What was asked\nx') });
      const text = readFileSync(path, 'utf8');
      assert.doesNotMatch(text, /^# Injected/m);
      assert.match(text, /\[\[proj # Injected\]\]/);
      const prompt = claudeCalls(c.claudeLog)[0]!.argv[1]!;
      assert.match(prompt, /in project "proj # Injected"/);
    } finally {
      delete process.env.FAKE_CLAUDE_STDOUT;
    }
  });
});

test("meta and sidechain lines are not the user's words: left out of the excerpt", async () => {
  await withCtx((c) => {
    const p = c.transcript([
      user('the real ask'),
      { ...user('<command-name>/clear</command-name>'), isMeta: true },
      { ...user('a subagent prompt'), isSidechain: true },
      { ...assistant([{ type: 'text', text: 'subagent reply' }]), isSidechain: true },
      assistant([{ type: 'text', text: 'done' }]),
    ]);
    assert.equal(transcriptExcerpt(p, sessionOf(p), c.env), 'User: the real ask\n\nAssistant: done');
  });
});

test("the commits in the fallback minutes are the room's own: never an enclosing repository's", async () => {
  await withCtx(async (c) => {
    const parent = join(c.root, 'outer');
    mkdirSync(join(parent, 'sub'), { recursive: true });
    const g = (...args: string[]) => execFileSync('git', args, { cwd: parent, env: { ...c.env, ...GIT_ENV, GIT_CONFIG_GLOBAL: '/dev/null' } });
    g('init', '-q', '-b', 'main');
    g('commit', '-q', '--allow-empty', '-m', 'base');
    g('update-ref', 'refs/remotes/origin/main', 'HEAD');
    g('commit', '-q', '--allow-empty', '-m', 'the outer repo commit');
    writeIndex([{ name: 'proj', path: parent, base: 'main', branchPrefix: 'maitre/' }], c.env);
    const notes = await roomNotes(c.rec({ dir: join(parent, 'sub') }), c.env);
    assert.doesNotMatch(notes, /outer repo commit/);
  });
});

test('the same-day order of minutes counts suffixes as numbers (-10 after -2)', async () => {
  await withCtx((c) => {
    const dir = join(c.vault, 'minutes');
    mkdirSync(dir, { recursive: true });
    const body = (asked: string) => `---\nroom: "r"\nproject: "proj"\nclosed: 2026-11-01T10:00:00.000Z\n---\n\n## What was asked\n\n${asked}\n`;
    writeFileSync(join(dir, '2026-11-01-r-2.md'), body('second'));
    writeFileSync(join(dir, '2026-11-01-r-10.md'), body('tenth'));
    const same = new Date('2026-11-01T12:00:00Z');
    utimesSync(join(dir, '2026-11-01-r-2.md'), same, same);
    utimesSync(join(dir, '2026-11-01-r-10.md'), same, same);
    assert.equal(recentMinutes(c.env)[0]!.asked, 'tenth');
  });
});

test('minutes of the same day are ordered by when they were written, before their suffix', async () => {
  await withCtx((c) => {
    const dir = join(c.vault, 'minutes');
    mkdirSync(dir, { recursive: true });
    const put = (file: string, asked: string, at: string) => {
      writeFileSync(join(dir, file), `---\nroom: "r"\nclosed: 2026-11-01T10:00:00.000Z\n---\n\n## What was asked\n\n${asked}\n`);
      utimesSync(join(dir, file), new Date(at), new Date(at));
    };
    put('2026-11-01-r-2.md', 'written last', '2026-11-01T13:00:00Z');
    put('2026-11-01-r-3.md', 'written first', '2026-11-01T11:00:00Z');
    assert.deepEqual(recentMinutes(c.env).map((m) => m.asked), ['written last', 'written first']);
  });
});

test('a symlink named like minutes is skipped, never read through', async () => {
  await withCtx((c) => {
    const dir = join(c.vault, 'minutes');
    mkdirSync(dir, { recursive: true });
    const outside = join(c.root, 'outside.md');
    writeFileSync(outside, '---\nroom: "linked"\nclosed: 2026-11-01T10:00:00.000Z\n---\n');
    symlinkSync(outside, join(dir, '2026-11-02-linked.md'));
    writeFileSync(join(dir, '2026-11-01-r.md'), '---\nroom: "r"\nclosed: 2026-11-01T10:00:00.000Z\n---\n');
    assert.equal(recentMinutes(c.env).map((m) => m.room).join(), 'r');
    assert.equal(hasMinutes('linked', null, c.env), false);
  });
});

test('the closed date of minutes is the local day, like the file name', async () => {
  const tz = process.env.TZ;
  process.env.TZ = 'America/Sao_Paulo';
  try {
    await withCtx((c) => {
      const dir = join(c.vault, 'minutes');
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, '2026-11-01-r.md'), '---\nroom: "r"\nclosed: 2026-11-02T01:00:00.000Z\n---\n\n## What was asked\n\nx\n');
      assert.equal(recentMinutes(c.env)[0]!.closed, '2026-11-01');
    });
  } finally {
    if (tz === undefined) delete process.env.TZ;
    else process.env.TZ = tz;
  }
});

test('continued minutes leave out the front matter and keep CRLF lines as lines', async () => {
  await withCtx((c) => {
    const dir = join(c.vault, 'minutes');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, '2026-11-01-alpha.md'), '---\r\nroom: "alpha"\r\nproject: "proj"\r\nclosed: 2026-11-01T10:00:00.000Z\r\nclosedBy: janitor\r\n---\r\n\r\n## What was asked\r\n\r\nthe ask\r\n');
    const out = continuedMinutes('alpha', 'proj', c.env)!;
    assert.doesNotMatch(out, /closedBy/);
    assert.doesNotMatch(out, /\?/);
    assert.match(out, /^## What was asked\n\nthe ask$/m);
  });
});

test('the router scan of the vault is capped: minutes past the newest 1000 files are not opened', async () => {
  await withCtx((c) => {
    const dir = join(c.vault, 'minutes');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, '2025-01-01-ancient.md'), '---\nroom: "ancient"\nclosed: 2025-01-01T10:00:00.000Z\n---\n');
    for (let i = 0; i < 1000; i++) writeFileSync(join(dir, `2026-11-01-r${i}.md`), `---\nroom: "r${i}"\nclosed: 2026-11-01T10:00:00.000Z\n---\n`);
    assert.equal(hasMinutes('ancient', null, c.env), false);
    assert.equal(hasMinutes('r999', null, c.env), true);
  });
});

test('a FIFO named like minutes is never opened (the scan would hang)', async () => {
  await withCtx((c) => {
    const dir = join(c.vault, 'minutes');
    mkdirSync(dir, { recursive: true });
    execFileSync('mkfifo', [join(dir, '2026-11-02-pipe.md')]);
    writeFileSync(join(dir, '2026-11-01-r.md'), '---\nroom: "r"\nclosed: 2026-11-01T10:00:00.000Z\n---\n');
    assert.equal(recentMinutes(c.env).map((m) => m.room).join(), 'r');
  });
});

test("a symlinked <vault>/minutes is refused like the vault's rooms: no minutes written through it, none listed", async () => {
  await withCtx(async (c) => {
    const elsewhere = join(c.root, 'elsewhere');
    mkdirSync(elsewhere);
    writeFileSync(join(elsewhere, '2026-11-01-r.md'), '---\nroom: "r"\nclosed: 2026-11-01T10:00:00.000Z\n---\n');
    mkdirSync(c.vault, { recursive: true });
    symlinkSync(elsewhere, join(c.vault, 'minutes'));
    await assert.rejects(writeMinutes({ rec: c.rec(), activity: ACT, closedBy: 'user', looseEnds: [], ignoredGone: [] }, c.env), /symlink/);
    assert.deepEqual(readdirSync(elsewhere), ['2026-11-01-r.md']);
    assert.deepEqual(recentMinutes(c.env), []);
  });
});
