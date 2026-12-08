import { testOn, mode } from './win32.js';
import assert from 'node:assert/strict';
import { basePath } from './herdr-sandbox.js';
import { writeExe } from './fake-exe.js';
import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { historyFile, historyLine, readHistory, saltFile, sessionHash, summarizeSession, type HistorySession } from '../src/history.js';
import { importHistory, type ImportDeps, type ImportOptions } from '../src/history-import.js';
import { CheckError } from '../src/pending.js';
import type { Gh } from '../src/pr-watch.js';
import { readIndex, writeIndex } from '../src/projects.js';
import { transcriptLines } from '../src/transcripts.js';
import type { TaskType } from '../src/task-types.js';
import { assistant, at, meta, user, writeTranscript } from './transcript-fixtures.js';

const test = testOn(import.meta.url);

const ROOT = fileURLToPath(new URL('../../', import.meta.url));
const MAITRE = join(ROOT, 'bin', 'maitre');
const FAKE_CLAUDE = join(ROOT, 'test', 'fixtures', 'fake-claude-router.mjs');
const FAKE_GH = join(ROOT, 'test', 'fixtures', 'fake-gh.mjs');

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;
const T = Date.UTC(2026, 9, 1, 12);
const YES: ImportOptions = { days: 90, dryRun: false, yes: true };
const SALT = '5a'.repeat(32);

interface Box {
  home: string;
  claude: string;
  projects: string;
  env: NodeJS.ProcessEnv;
  root: string;
}

function withBox(fn: (b: Box) => Promise<void>): () => Promise<void> {
  return async () => {
    const root = mkdtempSync(join(tmpdir(), 'maitre-import-'));
    const b: Box = { root, home: join(root, 'home'), claude: join(root, 'claude'), projects: join(root, 'claude', 'projects'), env: {} };
    for (const d of [b.home, b.claude, join(root, 'user'), join(root, 'bin')]) mkdirSync(d);
    b.env = { MAITRE_HOME: b.home, CLAUDE_CONFIG_DIR: b.claude, HOME: join(root, 'user'), DISABLE_AUTOUPDATER: '1', PATH: join(root, 'bin') };
    writeIndex([{ name: 'shop', path: '/code/shop', base: 'main', branchPrefix: 'feat/' }], b.env);
    try {
      await fn(b);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  };
}

interface Sess {
  id: string;
  prompt?: string;
  last: number;
  branch?: string;
  cwd?: string;
  entrypoint?: string;
  urls?: string[];
  prUrl?: string;
  model?: string;
  uuid?: string;
  folder?: string;
}

const PROMPT = (id: string): string => `please work on the ${id} task`;
const LATER = (id: string): string => `and then a second thought about ${id}`;

function sess(b: Box, s: Sess): string {
  const head = { type: 'attachment', isSidechain: false, entrypoint: s.entrypoint ?? 'cli', cwd: s.cwd ?? '/code/shop', gitBranch: s.branch ?? 'main' };
  const lines: object[] = [{ ...head, ...at(s.last - HOUR) }];
  lines.push(s.prompt === undefined ? meta('a hook note') : user(s.prompt, { ...at(s.last - HOUR), ...(s.uuid !== undefined ? { uuid: s.uuid } : {}) }));
  lines.push(assistant(s.model ?? 'claude-sonnet-4-5', at(s.last - HOUR / 2)));
  if (s.prUrl !== undefined) lines.push({ type: 'system', prUrl: s.prUrl, ...at(s.last - HOUR / 2) });
  for (const url of s.urls ?? []) {
    lines.push({ type: 'assistant', isSidechain: false, message: { role: 'assistant', model: s.model ?? 'claude-sonnet-4-5', content: [{ type: 'text', text: `opened ${url}` }] } });
  }
  if (s.prompt !== undefined) lines.push(user(LATER(s.id), at(s.last)));
  return writeTranscript(b.projects, s.folder ?? '-code-shop', s.id, lines, s.last);
}

interface Stubs {
  deps: ImportDeps;
  out: string[];
  warns: string[];
  classified: string[];
  gh: string[][];
  asked: string[];
}

function stubs(o: { now?: number; classify?: (r: string) => Promise<{ taskType: TaskType; typeGuessed?: true }>; gh?: Gh; confirm?: boolean | 'throw'; maxFileBytes?: number } = {}): Stubs {
  const s: Stubs = { deps: {}, out: [], warns: [], classified: [], gh: [], asked: [] };
  s.deps = {
    now: () => o.now ?? T,
    out: (l) => s.out.push(l),
    warn: (l) => s.warns.push(l),
    classify: async (r) => {
      s.classified.push(r);
      return o.classify === undefined ? { taskType: 'change' } : o.classify(r);
    },
    gh: async (args, cwd) => {
      s.gh.push(args);
      if (o.gh === undefined) throw new Error('gh was not expected');
      return o.gh(args, cwd);
    },
    confirm: async (q) => {
      s.asked.push(q);
      if (o.confirm === 'throw' || o.confirm === undefined) throw new Error('confirm was not expected');
      return o.confirm;
    },
    ...(o.maxFileBytes !== undefined ? { maxFileBytes: o.maxFileBytes } : {}),
  };
  return s;
}

const view = (headRefName: string, number: number, state: string): string => JSON.stringify({ state, headRefName, number });
const lines = (b: Box): Record<string, unknown>[] =>
  readFileSync(historyFile(b.env), 'utf8').trim().split('\n').map((l) => JSON.parse(l) as Record<string, unknown>);
const salt = (b: Box): string => readFileSync(saltFile(b.env), 'utf8');

function seed(b: Box, sessions: Partial<HistorySession>[], s = SALT): void {
  mkdirSync(dirname(saltFile(b.env)), { recursive: true });
  writeFileSync(saltFile(b.env), s, { mode: 0o600 });
  const text = sessions.map((h) =>
    JSON.stringify(historyLine({ session: '', kind: 'scratch', project: null, taskType: 'change', typeGuessed: false, model: null, startedAt: null, lastEventAt: T - DAY, pr: null, ...h })),
  );
  writeFileSync(historyFile(b.env), text.join('\n') + '\n', { mode: 0o600 });
}

test(
  'the counts come before any call, and --dry-run stops there writing nothing',
  withBox(async (b) => {
    sess(b, { id: 'sess-open-1', prompt: PROMPT('open'), last: T - 2 * DAY, branch: 'feat/open', urls: ['https://github.com/o/r/pull/1'] });
    sess(b, { id: 'sess-new-1', prompt: PROMPT('new'), last: T - DAY });
    seed(b, [{ session: sessionHash(SALT, 'sess-open-1'), kind: 'code', project: 'shop', pr: 'OPEN', lastEventAt: T - 2 * DAY }]);
    const before = [readFileSync(historyFile(b.env)), readFileSync(saltFile(b.env))];
    const s = stubs();
    const r = await importHistory({ days: 90, dryRun: true, yes: false }, b.env, s.deps);
    assert.deepEqual(s.out, [
      'found 2 transcripts changed in the last 90 days; 0 skipped',
      '1 sessions to classify (one Haiku call each), 1 already imported',
      '1 conversations to check again for a PR (gh only)',
      'dry run: nothing classified or written',
    ]);
    assert.deepEqual([readFileSync(historyFile(b.env)), readFileSync(saltFile(b.env))], before);
    assert.equal(existsSync(`${historyFile(b.env)}.1`), false);
    assert.deepEqual([s.classified, s.gh, s.asked, s.warns], [[], [], [], []]);
    assert.equal(r.toClassify, 1);
    assert.equal(r.already, 1);
    assert.equal(r.toFollow, 1);

    rmSync(historyFile(b.env));
    rmSync(saltFile(b.env));
    const fresh = stubs();
    await importHistory({ days: 30, dryRun: true, yes: false }, b.env, fresh.deps);
    assert.deepEqual(fresh.out, [
      'found 2 transcripts changed in the last 30 days; 0 skipped',
      '2 sessions to classify (one Haiku call each), 0 already imported',
      'dry run: nothing classified or written',
    ]);
    assert.equal(existsSync(historyFile(b.env)), false);
    assert.equal(existsSync(saltFile(b.env)), false);
    assert.deepEqual([fresh.classified, fresh.gh, fresh.asked], [[], [], []]);
  }),
);

test(
  'a declined confirmation classifies nothing and writes nothing',
  withBox(async (b) => {
    sess(b, { id: 'sess-cart-1', prompt: PROMPT('cart'), last: T - DAY });
    const s = stubs({ confirm: false });
    const r = await importHistory({ days: 90, dryRun: false, yes: false }, b.env, s.deps);
    assert.equal(r.declined, true);
    assert.deepEqual(s.asked, ['import them? [y/N] ']);
    assert.equal(s.out.at(-1), 'nothing imported');
    assert.deepEqual(s.classified, []);
    assert.equal(existsSync(historyFile(b.env)), false);
    assert.equal(existsSync(saltFile(b.env)), false);
  }),
);

test(
  '--yes never asks, and each classification gets only its session\'s first prompt',
  withBox(async (b) => {
    sess(b, { id: 'sess-cart-1', prompt: PROMPT('cart'), last: T - DAY });
    sess(b, { id: 'sess-menu-1', prompt: PROMPT('menu'), last: T - 2 * DAY });
    rmSync(join(b.home, 'state'), { recursive: true });
    const s = stubs({ confirm: 'throw' });
    const r = await importHistory(YES, b.env, s.deps);
    assert.match(salt(b), /^[0-9a-f]{64}$/, 'a fresh home gets its state folder and salt');
    assert.deepEqual(s.asked, []);
    assert.deepEqual(s.classified.sort(), [PROMPT('cart'), PROMPT('menu')]);
    assert.ok(!s.out.some((l) => l.includes('import them?')));
    assert.equal(r.imported, 2);
    assert.equal(s.out.at(-1), 'imported 2 sessions; 0 left for the next run; 0 PR updates');
  }),
);

test(
  'one line per kept session, with no text, branch, URL, cwd or raw id',
  withBox(async (b) => {
    const url = 'https://github.com/o/r/pull/41';
    const fixtures: Sess[] = [
      { id: 'sess-cart-1', prompt: PROMPT('cart'), last: T - DAY, branch: 'feat/cart-secret', urls: [url], model: 'claude-opus-4-1' },
      { id: 'sess-menu-1', prompt: PROMPT('menu'), last: T - 3 * DAY, branch: 'main' },
    ];
    for (const f of fixtures) sess(b, f);
    const s = stubs({ gh: async () => view('feat/cart-secret', 41, 'MERGED'), classify: async (r) => (r === PROMPT('cart') ? { taskType: 'build' } : { taskType: 'change', typeGuessed: true }) });
    await importHistory(YES, b.env, s.deps);
    const key = salt(b);
    assert.match(key, /^[0-9a-f]{64}$/);
    const got = lines(b);
    assert.equal(got.length, 2);
    const cart = got.find((l) => l.session === sessionHash(key, 'sess-cart-1'));
    const menu = got.find((l) => l.session === sessionHash(key, 'sess-menu-1'));
    assert.deepEqual(cart, {
      v: 1,
      source: 'claude-code',
      session: sessionHash(key, 'sess-cart-1'),
      kind: 'code',
      project: 'shop',
      taskType: 'build',
      model: 'opus',
      startedAt: T - DAY - HOUR,
      lastEventAt: T - DAY,
      pr: 'MERGED',
    });
    assert.deepEqual(menu, {
      v: 1,
      source: 'claude-code',
      session: sessionHash(key, 'sess-menu-1'),
      kind: 'scratch',
      project: 'shop',
      taskType: 'change',
      typeGuessed: true,
      model: 'sonnet',
      startedAt: T - 3 * DAY - HOUR,
      lastEventAt: T - 3 * DAY,
      pr: null,
    });
    const raw = readFileSync(historyFile(b.env), 'utf8');
    for (const f of fixtures) {
      for (const bad of [f.prompt!, LATER(f.id), f.id]) assert.ok(!raw.includes(bad), bad);
    }
    for (const bad of ['feat/cart', url, 'github.com', '/code/', 'pull/41']) assert.ok(!raw.includes(bad), bad);
    assert.equal(statSync(historyFile(b.env)).mode & 0o777, mode(0o600));
    assert.equal(statSync(saltFile(b.env)).mode & 0o777, mode(0o600));
  }),
);

test(
  'the skips count by reason',
  withBox(async (b) => {
    sess(b, { id: 'sess-sdk-1', prompt: PROMPT('sdk'), last: T - DAY, entrypoint: 'sdk-cli' });
    sess(b, { id: 'sess-meta-1', last: T - DAY });
    sess(b, { id: 'sess-room-1', prompt: PROMPT('room'), last: T - DAY, cwd: join(b.home, 'rooms', 'cart') });
    sess(b, { id: 'sess-tmp-1', prompt: PROMPT('tmp'), last: T - DAY, cwd: join(tmpdir(), 'scratch-run') });
    sess(b, { id: 'sess-busy-1', prompt: PROMPT('busy'), last: T - HOUR });
    const s = stubs();
    const r = await importHistory(YES, b.env, s.deps);
    assert.deepEqual(r.skipped, { 'not interactive': 1, 'no prompt': 1, 'maitre room': 1, 'temp dir': 1, 'in progress': 1 });
    assert.equal(s.out[0], 'found 5 transcripts changed in the last 90 days; 5 skipped (1 not interactive, 1 no prompt, 1 maitre room, 1 temp dir, 1 in progress)');
    assert.equal(s.out[1], '0 sessions to classify (one Haiku call each), 0 already imported');
    assert.deepEqual(s.classified, []);
    assert.equal(existsSync(saltFile(b.env)), false, 'nothing to classify makes no salt');
  }),
);

test(
  'a session under 6 hours old is imported by a later run',
  withBox(async (b) => {
    sess(b, { id: 'sess-busy-1', prompt: PROMPT('busy'), last: T - HOUR });
    const first = await importHistory(YES, b.env, stubs().deps);
    assert.equal(first.imported, 0);
    assert.deepEqual(first.skipped, { 'in progress': 1 });
    const later = await importHistory(YES, b.env, stubs({ now: T + 7 * HOUR }).deps);
    assert.equal(later.imported, 1);
    assert.equal(lines(b).length, 1);
  }),
);

test(
  'a re-run classifies only new sessions',
  withBox(async (b) => {
    sess(b, { id: 'sess-cart-1', prompt: PROMPT('cart'), last: T - DAY });
    sess(b, { id: 'sess-menu-1', prompt: PROMPT('menu'), last: T - 2 * DAY });
    const first = await importHistory(YES, b.env, stubs().deps);
    assert.equal(first.imported, 2);
    const again = stubs({ confirm: 'throw' });
    const second = await importHistory({ days: 90, dryRun: false, yes: false }, b.env, again.deps);
    assert.equal(again.classified.length, 0);
    assert.equal(second.already, first.imported);
    assert.equal(second.imported, 0);
    assert.deepEqual(again.asked, [], 'nothing to classify asks nothing');
    assert.equal(lines(b).length, 2);
  }),
);

test(
  'a failed classification or gh call leaves the session for the next run',
  withBox(async (b) => {
    const bad = 'https://github.com/o/r/pull/502';
    sess(b, { id: 'sess-fail-1', prompt: PROMPT('fail'), last: T - DAY });
    sess(b, { id: 'sess-ghfail-1', prompt: PROMPT('ghfail'), last: T - DAY, branch: 'feat/x', urls: [bad] });
    sess(b, { id: 'sess-fine-1', prompt: PROMPT('fine'), last: T - DAY });
    const s = stubs({
      classify: async (r) => {
        if (r === PROMPT('fail')) throw new Error('the router failed (exit 1): overloaded\nmore');
        return { taskType: 'simple' };
      },
      gh: async (args) => {
        if (args[2] === bad) throw new CheckError('gh pr: HTTP 502');
        return view('feat/x', 1, 'OPEN');
      },
    });
    const r = await importHistory(YES, b.env, s.deps);
    assert.equal(r.left, 2);
    assert.equal(r.imported, 1);
    assert.equal(s.warns.length, 2);
    assert.ok(s.warns.includes('a session was left for the next run: the router failed (exit 1): overloaded'), s.warns.join('|'));
    assert.ok(s.warns.includes('a session was left for the next run: gh pr: HTTP 502'), s.warns.join('|'));
    for (const w of s.warns) assert.ok(!/sess-/.test(w), w);
    assert.ok(!s.classified.includes(PROMPT('ghfail')), 'gh runs before the classification');
    assert.equal(s.out.at(-1), 'imported 1 sessions; 2 left for the next run; 0 PR updates');

    const next = stubs({ gh: async () => view('feat/x', 1, 'MERGED') });
    const r2 = await importHistory(YES, b.env, next.deps);
    assert.equal(r2.imported, 2);
    assert.equal(r2.already, 1);
    assert.equal(readHistory(b.env).sessions.length, 3);
  }),
);

test(
  "a code session's PR is the one on its branch; a gone URL doesn't hold it back",
  withBox(async (b) => {
    const [goneP, goneR, mine, other] = [7, 8, 9, 10].map((n) => `https://github.com/o/r/pull/${n}`) as [string, string, string, string];
    const path = sess(b, { id: 'sess-cart-1', prompt: PROMPT('cart'), last: T - DAY, branch: 'feat/cart', prUrl: other, urls: [goneP, mine, goneR, other] });
    const lone = 'https://github.com/o/r/pull/6';
    sess(b, { id: 'sess-lone-1', prompt: PROMPT('lone'), last: T - DAY, branch: 'feat/lone', urls: [lone] });
    const s = stubs({
      gh: async (args) => {
        if (args[2] === goneP || args[2] === lone) throw new CheckError('gh pr: GraphQL: Could not resolve to a PullRequest with the number of 7. (repository.pullRequest)');
        if (args[2] === goneR) throw new CheckError("gh pr: GraphQL: Could not resolve to a Repository with the name 'o/r'. (repository)");
        if (args[2] === mine) return view('feat/cart', 9, 'CLOSED');
        return view('feat/other', 10, 'MERGED');
      },
    });
    const r = await importHistory(YES, b.env, s.deps);
    assert.equal(r.imported, 2);
    assert.equal(r.left, 0);
    const key = salt(b);
    const prOf = (id: string) => readHistory(b.env).sessions.find((h) => h.session === sessionHash(key, id))?.pr;
    assert.equal(prOf('sess-cart-1'), 'CLOSED');
    assert.equal(prOf('sess-lone-1'), null, 'a session whose only URL is gone imports with no PR');
    const summary = summarizeSession(transcriptLines(path), { maitreHome: b.home, tmp: tmpdir(), projects: readIndex(b.env) });
    assert.ok('session' in summary);
    assert.deepEqual(s.gh.map((a) => a[2]).filter((u) => u !== lone), summary.session.prUrls, 'the URLs go to gh in the summary\'s order, unchanged');
    assert.deepEqual(summary.session.prUrls, [other, goneR, mine, goneP]);
  }),
);

test(
  'an OPEN PR under 14 days is checked again and a change appends an update',
  withBox(async (b) => {
    const url = (n: number): string => `https://github.com/o/r/pull/${n}`;
    sess(b, { id: 'sess-flip-1', prompt: PROMPT('flip'), last: T - 2 * DAY, branch: 'feat/flip', urls: [url(1)] });
    sess(b, { id: 'sess-same-1', prompt: PROMPT('same'), last: T - 3 * DAY, branch: 'feat/same', urls: [url(2)] });
    sess(b, { id: 'sess-old-1', prompt: PROMPT('old'), last: T - 15 * DAY, branch: 'feat/old', urls: [url(3)] });
    const gonePath = sess(b, { id: 'sess-gone-1', prompt: PROMPT('gone'), last: T - DAY, branch: 'feat/gone', urls: [url(4)] });
    const branches: Record<string, string> = { [url(1)]: 'feat/flip', [url(2)]: 'feat/same', [url(3)]: 'feat/old', [url(4)]: 'feat/gone' };
    const first = await importHistory(YES, b.env, stubs({ gh: async (a) => view(branches[a[2]!]!, 1, 'OPEN') }).deps);
    assert.equal(first.imported, 4);
    rmSync(gonePath);

    const s = stubs({ gh: async (a) => view(branches[a[2]!]!, 1, a[2] === url(2) ? 'OPEN' : 'MERGED') });
    const r = await importHistory(YES, b.env, s.deps);
    assert.deepEqual(s.out, [
      'found 3 transcripts changed in the last 90 days; 0 skipped',
      '0 sessions to classify (one Haiku call each), 3 already imported',
      '2 conversations to check again for a PR (gh only)',
      'imported 0 sessions; 0 left for the next run; 1 PR updates',
    ]);
    assert.deepEqual(s.gh.map((a) => a[2]).sort(), [url(1), url(2)]);
    assert.deepEqual(s.classified, [], 'a follow-up costs no Haiku call');
    assert.equal(r.updates, 1);
    const key = salt(b);
    const prOf = (id: string) => readHistory(b.env).sessions.find((h) => h.session === sessionHash(key, id))?.pr;
    assert.equal(prOf('sess-flip-1'), 'MERGED');
    assert.equal(prOf('sess-same-1'), 'OPEN');
    assert.equal(prOf('sess-old-1'), 'OPEN');
    assert.equal(prOf('sess-gone-1'), 'OPEN');
    const update = lines(b).at(-1);
    assert.deepEqual(update, { v: 1, update: 'pr', session: sessionHash(key, 'sess-flip-1'), pr: 'MERGED', prSeenAt: T });

    const failing = stubs({ gh: async () => { throw new CheckError('gh pr: HTTP 502'); } });
    const r3 = await importHistory(YES, b.env, failing.deps);
    assert.equal(r3.updates, 0);
    assert.equal(failing.warns.length, 1);
    assert.ok(!/sess-/.test(failing.warns[0]!));
  }),
);

const RESUMED = '7d1c0a52-3b4e-4f60-9a81-2c3d4e5f6a7b';

test(
  'a resumed conversation is one line: the copy with the latest last event wins, keyed by its first prompt uuid',
  withBox(async (b) => {
    const url = (n: number): string => `https://github.com/o/r/pull/${n}`;
    sess(b, { id: 'sess-orig-1', prompt: PROMPT('resume'), uuid: RESUMED, last: T - 3 * DAY, branch: 'feat/resume', urls: [url(1)], model: 'claude-opus-4-5' });
    sess(b, { id: 'sess-copy-1', prompt: PROMPT('resume'), uuid: RESUMED, last: T - DAY, branch: 'feat/resume', urls: [url(1), url(2)] });
    sess(b, { id: 'sess-alone-1', prompt: PROMPT('alone'), last: T - DAY });
    const s = stubs({ gh: async (a) => view('feat/resume', Number(a[2]!.split('/').at(-1)), a[2] === url(2) ? 'MERGED' : 'CLOSED') });
    const r = await importHistory(YES, b.env, s.deps);
    assert.deepEqual(s.out, [
      'found 3 transcripts changed in the last 90 days; 1 skipped (1 resumed)',
      '2 sessions to classify (one Haiku call each), 0 already imported',
      'imported 2 sessions; 0 left for the next run; 0 PR updates',
    ]);
    assert.deepEqual(s.classified.sort(), [PROMPT('alone'), PROMPT('resume')]);
    assert.deepEqual(s.gh.map((a) => a[2]).sort(), [url(1), url(2)], 'only the winning copy goes to gh');
    const key = salt(b);
    const all = readHistory(b.env).sessions;
    assert.equal(all.length, 2);
    const conv = all.find((h) => h.session === sessionHash(key, RESUMED))!;
    assert.deepEqual([conv.lastEventAt, conv.model, conv.pr], [T - DAY, 'sonnet', 'MERGED']);
    assert.ok(all.some((h) => h.session === sessionHash(key, 'sess-alone-1')), 'no uuid: keyed by the file name');
    assert.ok(!all.some((h) => [sessionHash(key, 'sess-orig-1'), sessionHash(key, 'sess-copy-1')].includes(h.session)));
    assert.ok(!readFileSync(historyFile(b.env), 'utf8').includes(RESUMED));

    sess(b, { id: 'sess-copy-2', prompt: PROMPT('resume'), uuid: RESUMED, last: T, branch: 'feat/resume', urls: [url(1), url(2), url(3)] });
    const again = stubs({ now: T + DAY });
    const r2 = await importHistory(YES, b.env, again.deps);
    assert.deepEqual(again.out.slice(0, 2), ['found 4 transcripts changed in the last 90 days; 0 skipped', '0 sessions to classify (one Haiku call each), 2 already imported']);
    assert.deepEqual([again.classified, r2.imported, readHistory(b.env).sessions.length], [[], 0, 2], 'a later copy of an imported conversation adds no line');
    assert.equal(r.skipped.resumed, 1);
  }),
);

test(
  'a resumed conversation whose newest copy is still in progress waits whole',
  withBox(async (b) => {
    sess(b, { id: 'sess-orig-1', prompt: PROMPT('resume'), uuid: RESUMED, last: T - 3 * DAY });
    sess(b, { id: 'sess-copy-1', prompt: PROMPT('resume'), uuid: RESUMED, last: T - HOUR });
    const s = stubs();
    const r = await importHistory(YES, b.env, s.deps);
    assert.equal(s.out[0], 'found 2 transcripts changed in the last 90 days; 2 skipped (1 in progress, 1 resumed)');
    assert.deepEqual([s.classified, r.imported, existsSync(historyFile(b.env))], [[], 0, false]);

    const later = stubs({ now: T + 6 * HOUR });
    await importHistory(YES, b.env, later.deps);
    const [h] = readHistory(b.env).sessions;
    assert.deepEqual([readHistory(b.env).sessions.length, h!.session, h!.lastEventAt], [1, sessionHash(salt(b), RESUMED), T - HOUR]);
  }),
);

test(
  'the same transcript in two project folders is classified once',
  withBox(async (b) => {
    sess(b, { id: 'sess-twin-1', prompt: PROMPT('twin'), last: T - 2 * DAY });
    sess(b, { id: 'sess-twin-1', prompt: PROMPT('twin'), last: T - DAY, folder: '-code-shop-other' });
    const s = stubs();
    const r = await importHistory(YES, b.env, s.deps);
    assert.deepEqual([s.classified, r.imported, r.skipped.resumed], [[PROMPT('twin')], 1, 1]);
    assert.equal(readHistory(b.env).sessions[0]!.lastEventAt, T - DAY);
  }),
);

test(
  "an OPEN conversation's follow-up reads its copy with the latest last event, once",
  withBox(async (b) => {
    const url = (n: number): string => `https://github.com/o/r/pull/${n}`;
    sess(b, { id: 'sess-orig-1', prompt: PROMPT('resume'), uuid: RESUMED, last: T - 3 * DAY, branch: 'feat/resume', urls: [url(1)] });
    sess(b, { id: 'sess-copy-2', prompt: PROMPT('resume'), uuid: RESUMED, last: T - DAY, branch: 'feat/resume', urls: [url(1), url(5)] });
    sess(b, { id: 'sess-copy-1', prompt: PROMPT('resume'), uuid: RESUMED, last: T - 2 * DAY, branch: 'feat/resume', urls: [url(1), url(4)] });
    seed(b, [{ session: sessionHash(SALT, RESUMED), kind: 'code', project: 'shop', pr: 'OPEN', lastEventAt: T - 3 * DAY }]);
    const s = stubs({ gh: async (a) => view('feat/resume', Number(a[2]!.split('/').at(-1)), a[2] === url(5) ? 'MERGED' : 'OPEN') });
    const r = await importHistory(YES, b.env, s.deps);
    assert.deepEqual(s.out, [
      'found 3 transcripts changed in the last 90 days; 0 skipped',
      '0 sessions to classify (one Haiku call each), 1 already imported',
      '1 conversations to check again for a PR (gh only)',
      'imported 0 sessions; 0 left for the next run; 1 PR updates',
    ]);
    assert.deepEqual(s.gh.map((a) => a[2]).sort(), [url(1), url(5)]);
    assert.deepEqual([r.toFollow, r.updates], [1, 1]);
    assert.deepEqual(lines(b).at(-1), { v: 1, update: 'pr', session: sessionHash(SALT, RESUMED), pr: 'MERGED', prSeenAt: T });
  }),
);

test(
  'a scratch line with no PR gains one on a later run, and an unchanged one is not rewritten',
  withBox(async (b) => {
    const url = 'https://github.com/o/r/pull/1';
    sess(b, { id: 'sess-late-1', prompt: PROMPT('late'), uuid: RESUMED, last: T - DAY, branch: 'feat/late', cwd: '/code/other', urls: [url] });
    seed(b, [{ session: sessionHash(SALT, RESUMED), kind: 'scratch', lastEventAt: T - DAY }]);
    const before = readFileSync(historyFile(b.env));
    const none = stubs({ gh: async () => view('feat/elsewhere', 1, 'OPEN') });
    const r1 = await importHistory(YES, b.env, none.deps);
    assert.deepEqual([r1.toFollow, r1.updates, none.gh.length], [1, 0, 1]);
    assert.deepEqual(readFileSync(historyFile(b.env)), before);

    const gained = stubs({ gh: async () => view('feat/late', 1, 'OPEN') });
    assert.equal((await importHistory(YES, b.env, gained.deps)).updates, 1);
    assert.deepEqual(lines(b).at(-1), { v: 1, update: 'pr', session: sessionHash(SALT, RESUMED), pr: 'OPEN', prSeenAt: T });

    const after = readFileSync(historyFile(b.env));
    const same = stubs({ gh: async () => view('feat/late', 1, 'OPEN') });
    const r3 = await importHistory(YES, b.env, same.deps);
    assert.deepEqual([r3.toFollow, r3.updates, same.gh.length], [1, 0, 1], 'a scratch line that is now OPEN is still followed');
    assert.deepEqual(readFileSync(historyFile(b.env)), after);
  }),
);

test(
  "the follow-up window runs from the newest copy's last event, not the stored one",
  withBox(async (b) => {
    const url = (n: number): string => `https://github.com/o/r/pull/${n}`;
    sess(b, { id: 'sess-old-1', prompt: PROMPT('old'), last: T - 14 * DAY, branch: 'feat/old', urls: [url(1)] });
    sess(b, { id: 'sess-orig-1', prompt: PROMPT('resume'), uuid: RESUMED, last: T - 20 * DAY, branch: 'feat/resume', urls: [url(2)] });
    sess(b, { id: 'sess-copy-1', prompt: PROMPT('resume'), uuid: RESUMED, last: T - DAY, branch: 'feat/resume', urls: [url(2)] });
    // Recent stored time, old transcript: only the transcript counts.
    seed(b, [
      { session: sessionHash(SALT, 'sess-old-1'), lastEventAt: T - DAY },
      { session: sessionHash(SALT, RESUMED), kind: 'code', project: 'shop', pr: 'OPEN', lastEventAt: T - 20 * DAY },
    ]);
    const s = stubs({ gh: async () => view('feat/resume', 2, 'MERGED') });
    const r = await importHistory(YES, b.env, s.deps);
    assert.deepEqual(s.gh.map((a) => a[2]), [url(2)]);
    assert.deepEqual([r.toFollow, r.updates], [1, 1]);
  }),
);

const OPEN_CODE: Partial<HistorySession> = { session: sessionHash(SALT, RESUMED), kind: 'code', project: 'shop', pr: 'OPEN', lastEventAt: T - 3 * DAY };

test(
  'an imported conversation that grew past the size cap keeps its follow-up',
  withBox(async (b) => {
    const url = 'https://github.com/o/r/pull/1';
    sess(b, { id: 'sess-big-1', prompt: `${PROMPT('big')} ${'x'.repeat(2000)}`, uuid: RESUMED, last: T - DAY, branch: 'feat/big', urls: [url] });
    seed(b, [OPEN_CODE]);
    const s = stubs({ maxFileBytes: 1024, gh: async () => view('feat/big', 1, 'MERGED') });
    const r = await importHistory(YES, b.env, s.deps);
    assert.deepEqual([r.skipped, s.warns, r.already, r.updates], [{}, [], 1, 1]);
  }),
);

test(
  'a copy that stops reading does not hold back the follow-up; with none left it waits',
  withBox(async (b) => {
    const url = 'https://github.com/o/r/pull/1';
    const copy = (id: string): string => sess(b, { id, prompt: PROMPT('resume'), uuid: RESUMED, last: T - DAY, branch: 'feat/resume', urls: [url] });
    const paths = [copy('sess-orig-1'), copy('sess-copy-1')];
    seed(b, [OPEN_CODE]);
    // Removes copies between the scan and the follow-up.
    const removing = (gone: string[]): Stubs => {
      const s = stubs({ gh: async () => view('feat/resume', 1, 'MERGED') });
      s.deps.out = (l) => {
        if (l.startsWith('found ')) for (const p of gone) rmSync(p);
      };
      return s;
    };
    const none = removing(paths);
    assert.equal((await importHistory(YES, b.env, none.deps)).updates, 0);
    assert.deepEqual(none.warns, ['a PR check was left for the next run: transcript unreadable']);

    const both = [copy('sess-orig-1'), copy('sess-copy-1')];
    for (const gone of both) {
      seed(b, [OPEN_CODE]);
      const one = removing([gone]);
      assert.equal((await importHistory(YES, b.env, one.deps)).updates, 1);
      assert.deepEqual(one.warns, []);
      copy('sess-orig-1');
      copy('sess-copy-1');
    }
  }),
);

test(
  "the follow-up matches a PR on any branch the conversation's copies used, never on a base branch",
  withBox(async (b) => {
    const url = (n: number): string => `https://github.com/o/r/pull/${n}`;
    sess(b, { id: 'sess-orig-1', prompt: PROMPT('resume'), uuid: RESUMED, last: T - 3 * DAY, branch: 'feat/first', urls: [url(1)] });
    sess(b, { id: 'sess-copy-1', prompt: PROMPT('resume'), uuid: RESUMED, last: T - DAY, branch: 'main', urls: [url(1), url(9)] });
    seed(b, [OPEN_CODE]);
    const s = stubs({ gh: async (a) => (a[2] === url(9) ? view('main', 9, 'CLOSED') : view('feat/first', 1, 'MERGED')) });
    await importHistory(YES, b.env, s.deps);
    assert.equal(readHistory(b.env).sessions[0]!.pr, 'MERGED');
  }),
);

test(
  'a missing salt with sessions on file stops the import before any call',
  withBox(async (b) => {
    sess(b, { id: 'sess-cart-1', prompt: PROMPT('cart'), last: T - DAY });
    seed(b, [{ session: 'c'.repeat(64) }]);
    rmSync(saltFile(b.env));
    const s = stubs();
    await assert.rejects(importHistory(YES, b.env, s.deps), /history\.salt is missing/);
    assert.deepEqual([s.classified, s.out], [[], []]);
    assert.equal(existsSync(saltFile(b.env)), false);
  }),
);

test(
  'a history.salt that is not 64 hex characters, or not a regular file, stops the import',
  withBox(async (b) => {
    sess(b, { id: 'sess-cart-1', prompt: PROMPT('cart'), last: T - DAY });
    for (const bad of ['abc', `${SALT}\n`, 'Z'.repeat(64)]) {
      seed(b, [], bad);
      const s = stubs();
      await assert.rejects(importHistory(YES, b.env, s.deps), /history\.salt.*delete history\.salt, history\.jsonl and history\.jsonl\.1/, JSON.stringify(bad));
      assert.deepEqual(s.classified, []);
    }
    rmSync(saltFile(b.env));
    mkdirSync(saltFile(b.env));
    await assert.rejects(importHistory(YES, b.env, stubs().deps), /history\.salt/);
  }),
);

test(
  'an unreadable history.jsonl stops the import before any call',
  { timeout: 5000 },
  withBox(async (b) => {
    sess(b, { id: 'sess-cart-1', prompt: PROMPT('cart'), last: T - DAY });
    mkdirSync(dirname(historyFile(b.env)), { recursive: true });
    execFileSync('mkfifo', [historyFile(b.env)]);
    const s = stubs();
    await assert.rejects(importHistory(YES, b.env, s.deps), /history unreadable: .*; nothing imported/);
    assert.deepEqual([s.classified, s.out], [[], []]);
  }),
);

test(
  'a transcript over the size cap is skipped with a warning',
  withBox(async (b) => {
    const path = sess(b, { id: 'sess-big-1', prompt: `${PROMPT('big')} ${'x'.repeat(2000)}`, last: T - DAY });
    sess(b, { id: 'sess-small-1', prompt: 'hi', last: T - DAY });
    const s = stubs({ maxFileBytes: 1024 });
    const r = await importHistory(YES, b.env, s.deps);
    assert.deepEqual(r.skipped, { 'too big': 1 });
    assert.deepEqual(s.warns, [`skipped a transcript over 256 MiB: ${path}`]);
    assert.equal(r.imported, 1);
  }),
);

test(
  'the pool runs at most 4 at a time',
  withBox(async (b) => {
    for (let i = 0; i < 10; i++) sess(b, { id: `sess-pool-${i}`, prompt: PROMPT(`pool ${i}`), last: T - DAY - i * HOUR });
    let now = 0;
    let most = 0;
    const s = stubs({
      classify: async () => {
        now++;
        most = Math.max(most, now);
        await new Promise((r) => setTimeout(r, 20));
        now--;
        return { taskType: 'explore' };
      },
    });
    const r = await importHistory(YES, b.env, s.deps);
    assert.equal(r.imported, 10);
    assert.ok(most <= 4, `at most 4, saw ${most}`);
    assert.ok(most > 1, `more than 1, saw ${most}`);
  }),
);

function snapshot(dir: string): string[] {
  const out: string[] = [];
  const walk = (d: string): void => {
    for (const name of readdirSync(d).sort()) {
      const p = join(d, name);
      const st = lstatSync(p);
      out.push(`${p} ${st.size} ${st.mtimeMs}`);
      if (st.isDirectory()) walk(p);
    }
  };
  walk(dir);
  return out;
}

test(
  'nothing is written under the Claude config dir',
  withBox(async (b) => {
    sess(b, { id: 'sess-cart-1', prompt: PROMPT('cart'), last: T - DAY, branch: 'feat/cart', urls: ['https://github.com/o/r/pull/1'] });
    sess(b, { id: 'sess-menu-1', prompt: PROMPT('menu'), last: T - 2 * DAY });
    const before = snapshot(b.claude);
    await importHistory(YES, b.env, stubs({ gh: async () => view('feat/cart', 1, 'OPEN') }).deps);
    await importHistory(YES, b.env, stubs({ gh: async () => view('feat/cart', 1, 'MERGED') }).deps);
    assert.deepEqual(snapshot(b.claude), before);
    assert.equal(readHistory(b.env).sessions.length, 2);
  }),
);

const envelope = (inner: unknown): string => JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: JSON.stringify(inner) });

test(
  'maitre history import reads its answer from stdin; EOF is no',
  withBox(async (b) => {
    const bin = join(b.root, 'fakes');
    mkdirSync(bin);
    for (const [name, script] of [['claude', FAKE_CLAUDE], ['gh', FAKE_GH]] as const) {
      writeExe(join(bin, name), `#!/bin/sh\nexec "${process.execPath}" "${script}" "$@"\n`);
    }
    const ghData = join(b.root, 'gh-data.json');
    writeFileSync(ghData, '{}');
    const claudeLog = join(b.root, 'claude.log');
    const ghLog = join(b.root, 'gh.log');
    const env: NodeJS.ProcessEnv = {
      ...b.env,
      PATH: [bin, ...basePath()].join(delimiter),
      FAKE_CLAUDE_STDOUT: envelope({ taskType: 'build' }),
      FAKE_CLAUDE_LOG: claudeLog,
      FAKE_GH_DATA: ghData,
      FAKE_GH_LOG: ghLog,
    };
    const now = Date.now();
    sess(b, { id: 'sess-cart-1', prompt: PROMPT('cart'), last: now - DAY, branch: 'feat/cart' });
    sess(b, { id: 'sess-menu-1', prompt: PROMPT('menu'), last: now - 2 * DAY });
    const logged = (p: string): string[][] => (existsSync(p) ? readFileSync(p, 'utf8').trim().split('\n').filter((l) => l !== '').map((l) => (JSON.parse(l) as { argv: string[] }).argv) : []);

    const no = spawnSync(process.execPath, [MAITRE, 'history', 'import'], { env, input: '', encoding: 'utf8' });
    assert.equal(no.status, 0, no.stderr);
    assert.match(no.stdout, /import them\? \[y\/N\] \nnothing imported\n$/);
    assert.equal(no.stderr, '');
    assert.equal(existsSync(historyFile(b.env)), false);
    assert.equal(existsSync(saltFile(b.env)), false);
    assert.deepEqual([logged(claudeLog), logged(ghLog)], [[], []]);

    const yes = spawnSync(process.execPath, [MAITRE, 'history', 'import'], { env, input: 'y\n', encoding: 'utf8' });
    assert.equal(yes.status, 0, yes.stderr);
    assert.match(yes.stdout, /imported 2 sessions; 0 left for the next run; 0 PR updates\n$/);
    const calls = logged(claudeLog);
    assert.equal(calls.length, 2);
    for (const argv of calls) assert.ok(argv.includes('--no-session-persistence'), argv.join(' '));
    assert.deepEqual(logged(ghLog), []);
    assert.deepEqual(readHistory(b.env).sessions.map((h) => h.taskType), ['build', 'build']);
  }),
);
