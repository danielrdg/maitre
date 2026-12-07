import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  firstPromptUuid,
  HISTORY,
  historyFile,
  historyLine,
  historyUpdateLine,
  joinHistory,
  parseHistoryLine,
  parsePrView,
  pickPr,
  projectOf,
  readHistory,
  resolvePr,
  saltFile,
  sessionHash,
  sessionKind,
  summarizeSession,
  type HistorySession,
  type PrView,
  type SessionSummary,
  type SummaryContext,
} from '../src/history.js';
import { CheckError } from '../src/pending.js';
import type { Gh } from '../src/pr-watch.js';
import { OUTCOMES } from '../src/outcomes.js';
import type { Project } from '../src/projects.js';
import { assistant, at, meta, user } from './transcript-fixtures.js';

const project = (name: string, path: string): Project => ({ name, path, base: 'main', branchPrefix: 'feat/' });
const SHOP = project('shop', '/code/shop');
const ctx: SummaryContext = { maitreHome: '/m', tmp: '/t', projects: [SHOP] };

const place = (extra: object = {}): object => ({ type: 'attachment', isSidechain: false, entrypoint: 'cli', cwd: '/code/shop', gitBranch: 'feat/cart', ...extra });
const encode = (lines: (object | string)[]): string[] => lines.map((l) => (typeof l === 'string' ? l : JSON.stringify(l)));
const run = (lines: (object | string)[], c: SummaryContext = ctx) => summarizeSession(encode(lines), c);

function session(lines: (object | string)[], c: SummaryContext = ctx): SessionSummary {
  const r = run(lines, c);
  assert.ok('session' in r, `expected a session, got ${JSON.stringify(r)}`);
  return r.session;
}

const skipOf = (lines: (object | string)[], c: SummaryContext = ctx) => {
  const r = run(lines, c);
  return 'skip' in r ? r.skip : undefined;
};

test('the follow-up window is the outcomes one', () => {
  assert.equal(HISTORY.followMs, OUTCOMES.followMs);
});

test('only claude-desktop and cli sessions are kept, by the first line that carries an entrypoint', () => {
  assert.equal(skipOf([place({ entrypoint: 'sdk-cli' }), place({ entrypoint: 'cli' }), user('add a cart')]), 'not interactive');
  assert.equal(session([place({ entrypoint: 'claude-desktop' }), user('add a cart')]).prompt, 'add a cart');
  assert.equal(session([place({ entrypoint: 'cli' }), user('add a cart')]).prompt, 'add a cart');
  assert.equal(skipOf([{ type: 'attachment', cwd: '/code/shop' }, user('add a cart')]), 'not interactive');
  assert.equal(skipOf([{ type: 'mode', mode: 'x' }, place({ entrypoint: 'sdk-cli' }), user('add a cart')]), 'not interactive', 'a line without one does not decide');

  function* stopsEarly(): Generator<string> {
    yield JSON.stringify(place({ entrypoint: 'sdk-cli' }));
    throw new Error('read past the deciding line');
  }
  assert.deepEqual(summarizeSession(stopsEarly(), ctx), { skip: 'not interactive' });
});

test('meta, sidechain, tool results, compact summaries, slash commands and hook output are not the first prompt', () => {
  const s = session([
    place(),
    meta('a caveat from the client'),
    user('a subagent brief', { isSidechain: true }),
    user([{ type: 'tool_result', tool_use_id: 't1', content: 'listing' }]),
    user([{ type: 'text', text: 'see this' }, { type: 'tool_result', tool_use_id: 't2', content: 'x' }]),
    user('the summary so far', { isCompactSummary: true }),
    user('<command-name>/clear</command-name>'),
    user('<command-message>review</command-message>'),
    user('<local-command-stdout>done</local-command-stdout>'),
    user('<bash-input>ls</bash-input>'),
    user('<user-prompt-submit-hook>blocked</user-prompt-submit-hook>'),
    user('<task-notification>a task ended</task-notification>'),
    user('[Request interrupted by user]'),
    user('a background task finished', { promptSource: 'system' }),
    user('<system-reminder>only a reminder</system-reminder>'),
    user('   '),
    { type: 'user', message: 'not an object' },
    user('add a cart'),
    user('and a checkout'),
  ]);
  assert.equal(s.prompt, 'add a cart');
});

test('a prompt behind a system reminder is the text after it', () => {
  const s = session([place(), user('<system-reminder>context</system-reminder>\n<system-reminder>more</system-reminder>\n  add a cart ', { promptSource: 'sdk' })]);
  assert.equal(s.prompt, 'add a cart');
  assert.equal(session([place(), user([{ type: 'text', text: '<system-reminder>context</system-reminder>' }, { type: 'text', text: 'add a cart' }])]).prompt, 'add a cart');
});

test('a session with no real prompt is skipped as no prompt', () => {
  assert.equal(skipOf([place(), meta('a caveat'), user('<command-name>/model</command-name>'), assistant('claude-opus-4')]), 'no prompt');
});

test("a conversation's key is the uuid of its first real prompt line, and the cheap reader agrees", () => {
  const U = '0f1e2d3c-4b5a-4968-8776-655443322110';
  const lines = [place({ uuid: 'aaaa-place' }), meta('a caveat'), { ...meta('a note'), uuid: 'bbbb-meta' }, user('add a cart', { uuid: U }), user('and more', { uuid: 'cccc-later' })];
  assert.equal(session(lines).uuid, U);
  assert.equal(firstPromptUuid(encode(lines)), U);
  for (const bad of [undefined, '', 42, 'x'.repeat(129), 'not a uuid!', '../x']) {
    const l = [place(), user('add a cart', bad === undefined ? {} : { uuid: bad })];
    assert.equal(session(l).uuid, null, String(bad));
    assert.equal(firstPromptUuid(encode(l)), null, String(bad));
  }
  assert.equal(firstPromptUuid(encode([place(), meta('a caveat')])), null);
});

test('firstPromptUuid stops at the entrypoint line of a transcript that is not interactive', () => {
  function* lines(): Generator<string> {
    yield JSON.stringify({ type: 'attachment', entrypoint: 'sdk-cli' });
    throw new Error('read past the entrypoint line');
  }
  assert.equal(firstPromptUuid(lines()), null);
});

test('summarizeSession keeps every branch used, base branches left out', () => {
  const on = (gitBranch: string) => ({ type: 'system', gitBranch });
  const s = session([place({ gitBranch: 'feat/a' }), user('add a cart'), on('main'), on('feat/b'), on('feat/a'), on('HEAD')]);
  assert.deepEqual(s.branches, ['feat/a', 'feat/b']);
});

test('firstPromptUuid stops reading at the first prompt line', () => {
  function* lines(): Generator<string> {
    yield JSON.stringify(place());
    yield JSON.stringify(user('add a cart', { uuid: 'abc-1' }));
    throw new Error('read past the first prompt');
  }
  assert.equal(firstPromptUuid(lines()), 'abc-1');
});

test('the first prompt is clipped to 6000 characters', () => {
  assert.equal(HISTORY.promptChars, 6000);
  assert.equal(session([place(), user('a'.repeat(7000))]).prompt, 'a'.repeat(6000));
  const p = session([place(), user('a'.repeat(5999) + '\u{1F600}b')]).prompt;
  assert.equal(p, 'a'.repeat(5999), 'a pair is never split');
});

test('the main model is the most frequent through modelKey', () => {
  const side = Array.from({ length: 5 }, () => assistant('claude-haiku-4', { isSidechain: true }));
  const opus = (n: number) => Array.from({ length: n }, () => assistant('claude-opus-4'));
  const sonnet = (n: number) => Array.from({ length: n }, () => assistant('claude-sonnet-4'));
  assert.equal(session([place(), user('add a cart'), ...side, ...sonnet(2), ...opus(3)]).model, 'opus');
  assert.equal(session([place(), user('add a cart'), assistant('<synthetic>')]).model, null);
  assert.equal(session([place(), user('add a cart')]).model, null);
  assert.equal(session([place(), user('add a cart'), assistant('claude-fable-1'), assistant('claude-sonnet-4'), assistant('claude-fable-1')]).model, 'fable');
  assert.equal(session([place(), user('add a cart'), assistant('claude-sonnet-4'), assistant('claude-opus-4')]).model, 'sonnet');
  assert.equal(session([place(), user('add a cart'), assistant('claude-opus-4'), assistant('claude-sonnet-4')]).model, 'opus');
});

test('start and last timestamps come from the lines that have one', () => {
  const t0 = Date.parse('2026-10-01T10:00:00.000Z');
  const s = session([place({ timestamp: 'garbage' }), user('add a cart', at(t0)), { type: 'mode', mode: 'x' }, assistant('claude-opus-4', at(t0 + 60_000)), { type: 'x', timestamp: 42 }, { type: 'x', timestamp: 'later' }]);
  assert.deepEqual([s.startedAt, s.lastTimestamp], [t0, t0 + 60_000]);
  const none = session([place(), user('add a cart')]);
  assert.deepEqual([none.startedAt, none.lastTimestamp], [null, null]);
});

test('the first cwd and the last non-empty branch count', () => {
  const s = session([
    { type: 'x', cwd: '' },
    place({ cwd: '/code/shop/src', gitBranch: 'feat/a' }),
    user('add a cart', { cwd: '/elsewhere', gitBranch: 'feat/b' }),
    assistant('claude-opus-4', { gitBranch: '' }),
    { type: 'x', gitBranch: 7 },
  ]);
  assert.equal(s.cwd, '/code/shop/src');
  assert.equal(s.project, SHOP);
  assert.equal(s.branch, 'feat/b');
  const bare = session([{ type: 'x', entrypoint: 'cli' }, user('add a cart')]);
  assert.deepEqual([bare.cwd, bare.project, bare.branch], [null, null, null]);
});

test('a cwd under the maître home or the temp dir is skipped', () => {
  assert.equal(skipOf([place({ cwd: '/m/worktrees/x' }), user('add a cart')]), 'maitre room');
  assert.equal(skipOf([place({ cwd: '/m' }), user('add a cart')]), 'maitre room');
  assert.equal(skipOf([place({ cwd: '/t/x' }), user('add a cart')]), 'temp dir');
  assert.equal(session([place({ cwd: '/mx/y' }), user('add a cart')]).cwd, '/mx/y');
  assert.equal(skipOf([place({ cwd: '/t/m/x' }), user('add a cart')], { ...ctx, maitreHome: '/t/m' }), 'maitre room', 'the maître home is checked first');
  assert.equal(skipOf([place({ cwd: '/m/x' }), user('add a cart')], { ...ctx, maitreHome: '/m/' }), 'maitre room');
});

test('the entrypoint is judged before the cwd, whatever the line order', () => {
  const cwdFirst = { type: 'attachment', cwd: '/m/worktrees/x' };
  assert.equal(skipOf([cwdFirst, place({ entrypoint: 'sdk-cli' }), user('add a cart')]), 'not interactive');
  assert.equal(skipOf([cwdFirst, user('add a cart')]), 'not interactive');
  assert.equal(skipOf([cwdFirst, user('add a cart'), { type: 'x', entrypoint: 'cli' }]), 'maitre room');
});

test('malformed lines are skipped', () => {
  const s = session(['not json', place(), '[]', '42', '{"type":', 'null', user('add a cart'), '"a string"', assistant('claude-opus-4')]);
  assert.equal(s.prompt, 'add a cart');
  assert.equal(s.model, 'opus');
});

test('PR URLs: structured first, then text, newest first, deduplicated, strict', () => {
  const pr = (n: number | string) => `https://github.com/acme/shop/pull/${n}`;
  const said = (text: string) => assistant('claude-opus-4', { message: { role: 'assistant', model: 'claude-opus-4', content: [{ type: 'text', text }] } });
  const s = session([
    place(),
    user('add a cart'),
    said(`opened ${pr(1)}.`),
    said(`and ${pr(2)}`),
    { type: 'pr-link', prUrl: pr(3), prNumber: 3, prRepository: 'acme/shop' },
    user(`look at ${pr(1)} again`),
    { type: 'pr-link', prUrl: '-x' },
    { type: 'pr-link', prUrl: 'https://example.com/o/r/pull/4' },
    { type: 'pr-link', prUrl: 7 },
  ]);
  assert.deepEqual(s.prUrls, [pr(3), pr(2), pr(1)], 'a URL keeps its first appearance');

  const copied = session([
    place(),
    user('add a cart'),
    said(`opened ${pr(10)}`),
    said(`opened ${pr(11)}`),
    { type: 'last-prompt', lastPrompt: `about ${pr(10)}` },
    { type: 'pr-link', prUrl: pr(20) },
    { type: 'pr-link', prUrl: pr(21) },
    { type: 'pr-link', prUrl: pr(20) },
  ]).prUrls;
  assert.deepEqual(copied, [pr(21), pr(20), pr(11), pr(10)], 'a later copy does not move an early URL');

  const many = Array.from({ length: 60 }, (_, i) => said(`see ${pr(i + 1)}`));
  const kept = session([place(), user('add a cart'), ...many]).prUrls;
  assert.equal(HISTORY.urlsKept, 50);
  assert.deepEqual(kept, Array.from({ length: 50 }, (_, i) => pr(60 - i)));

  const links = Array.from({ length: 50 }, (_, i) => ({ type: 'pr-link', prUrl: pr(100 + i) }));
  const mixed = session([place(), user('add a cart'), said(`old ${pr(1)}`), ...links]).prUrls;
  assert.equal(mixed.length, 50);
  assert.equal(mixed[0], pr(149));
  assert.equal(mixed.includes(pr(1)), false, 'structured fills the list first');
});

test('projectOf matches on a path boundary, worktrees included, longest first', () => {
  const web = project('web', '/code/web');
  const webshop = project('webshop', '/code/webshop');
  const shop = project('shop', '/code/shop');
  const sub = project('sub', '/code/shop/sub');
  const all = [web, webshop, shop, sub];
  assert.equal(projectOf('/code/web/src', all), web);
  assert.equal(projectOf('/code/web', all), web);
  assert.equal(projectOf('/code/webshop', all), webshop);
  assert.equal(projectOf('/code/shop/.claude/worktrees/x', all), shop);
  assert.equal(projectOf('/code/shop--worktrees/x', all), shop);
  assert.equal(projectOf('/code/shop--worktrees', all), shop);
  assert.equal(projectOf('/code/shop/sub/a', all), sub);
  assert.equal(projectOf('/code/shop/sub/a', [sub, shop]), sub, 'order does not matter');
  assert.equal(projectOf('/code/shopping', all), null);
  assert.equal(projectOf('/code/shop--worktreesx', all), null);
  assert.equal(projectOf('/elsewhere', all), null);
  assert.equal(projectOf('/nowhere/at/all/x', [project('gone', '/nowhere/at/all')])?.name, 'gone', 'a path that exists nowhere still maps');
});

test('sessionKind: a project and a feature branch is code', () => {
  assert.equal(sessionKind({ project: SHOP, branch: 'feat/cart' }), 'code');
  for (const branch of ['main', 'master', 'dev', 'develop', 'HEAD', null]) assert.equal(sessionKind({ project: SHOP, branch }), 'scratch', String(branch));
  assert.equal(sessionKind({ project: null, branch: 'feat/cart' }), 'scratch');
});

const view = (headRefName: string, number: number, state: string) => JSON.stringify({ state, headRefName, number });

test('pickPr picks the highest-numbered PR on the session\'s branch, ignoring others', () => {
  const views: PrView[] = [
    { headRefName: 'feat', number: 3, state: 'OPEN' },
    { headRefName: 'feat', number: 7, state: 'MERGED' },
    { headRefName: 'other', number: 9, state: 'CLOSED' },
  ];
  assert.equal(pickPr(['feat'], views), 'MERGED');
  assert.equal(pickPr(['none'], views), null);
});

test('parsePrView accepts only state, headRefName and a number', () => {
  assert.deepEqual(parsePrView(view('feat', 7, 'MERGED')), { state: 'MERGED', headRefName: 'feat', number: 7 });
  for (const bad of [
    'not json',
    '[]',
    view('feat', 7, 'DRAFT'),
    JSON.stringify({ state: 'OPEN', number: 7 }),
    JSON.stringify({ state: 'OPEN', headRefName: 'feat' }),
    view('feat', 1.5, 'OPEN'),
    JSON.stringify({ state: 'OPEN', headRefName: 'feat', number: '7' }),
  ]) assert.throws(() => parsePrView(bad), CheckError, bad);
});

const urls = (n: number): string[] => Array.from({ length: n }, (_, i) => `https://github.com/o/r/pull/${i + 1}`);

test('resolvePr makes at most 10 gh calls, in the summary\'s order', async () => {
  const calls: string[][] = [];
  const gh: Gh = async (args) => {
    calls.push(args);
    return view('feat', 1, 'OPEN');
  };
  assert.equal(await resolvePr({ branches: ['feat'], prUrls: urls(12) }, gh), 'OPEN');
  assert.equal(calls.length, 10);
  assert.deepEqual(calls.map((c) => c[2]), urls(12).slice(0, 10));
  assert.deepEqual(calls[0]!.slice(0, 2), ['pr', 'view']);
});

test('resolvePr drops a URL gh cannot resolve, and rejects on any other failure', async () => {
  const [a, b, c] = urls(3) as [string, string, string];
  const gone = (why: string): Gh => async (args) => {
    if (args[2] === a) throw new CheckError("gh pr: GraphQL: Could not resolve to a PullRequest with the number of 7. (repository.pullRequest)");
    if (args[2] === b) throw new CheckError("gh pr: GraphQL: Could not resolve to a Repository with the name 'o/r'. (repository)");
    if (why !== '') throw new CheckError(why);
    return view('feat', 5, 'CLOSED');
  };
  assert.equal(await resolvePr({ branches: ['feat'], prUrls: [a, b, c] }, gone('')), 'CLOSED');
  await assert.rejects(resolvePr({ branches: ['feat'], prUrls: [a, b, c] }, gone('gh pr: HTTP 502')), /HTTP 502/);
});

test('resolvePr with no branch or no URLs makes no call and gives null', async () => {
  let n = 0;
  const gh: Gh = async () => {
    n++;
    return '';
  };
  assert.equal(await resolvePr({ branches: [], prUrls: urls(2) }, gh), null);
  assert.equal(await resolvePr({ branches: ['feat'], prUrls: [] }, gh), null);
  assert.equal(n, 0);
});

const H1 = 'a'.repeat(64);
const H2 = 'b'.repeat(64);

const hist = (extra: Partial<HistorySession> = {}): HistorySession => ({
  session: H1,
  kind: 'code',
  project: 'shop',
  taskType: 'build',
  typeGuessed: false,
  model: 'sonnet',
  startedAt: 1000,
  lastEventAt: 2000,
  pr: 'OPEN',
  ...extra,
});

test('historyLine has exactly the v1 fields, in order, and typeGuessed only when true', () => {
  const plain = ['v', 'source', 'session', 'kind', 'project', 'taskType', 'model', 'startedAt', 'lastEventAt', 'pr'];
  assert.deepEqual(Object.keys(historyLine(hist())), plain);
  assert.deepEqual(Object.keys(historyLine(hist({ typeGuessed: true }))), [...plain.slice(0, 6), 'typeGuessed', ...plain.slice(6)]);
  assert.deepEqual(historyLine(hist({ typeGuessed: true })), {
    v: 1,
    source: 'claude-code',
    session: H1,
    kind: 'code',
    project: 'shop',
    taskType: 'build',
    typeGuessed: true,
    model: 'sonnet',
    startedAt: 1000,
    lastEventAt: 2000,
    pr: 'OPEN',
  });
  assert.deepEqual(historyUpdateLine({ session: H1, pr: 'MERGED', prSeenAt: 3000 }), { v: 1, update: 'pr', session: H1, pr: 'MERGED', prSeenAt: 3000 });
});

test('historyLine clips the project to 100 characters and drops a model that fails MODEL', () => {
  const line = historyLine(hist({ project: 'p'.repeat(150), model: 'bad model\\n' })) as Record<string, unknown>;
  assert.equal(line.project, 'p'.repeat(HISTORY.projectChars));
  assert.equal(line.model, null);
  assert.equal((historyLine(hist({ project: null, model: null })) as Record<string, unknown>).project, null);
});

test('parseHistoryLine skips too long, wrong version and bad fields, and normalizes hostile values', () => {
  const good = historyLine(hist()) as Record<string, unknown>;
  const line = (patch: Record<string, unknown>): string => JSON.stringify({ ...good, ...patch });
  assert.deepEqual(parseHistoryLine(JSON.stringify(good)), { close: hist() });
  assert.deepEqual(parseHistoryLine(line({ project: 'x'.repeat(HISTORY.readLineBytes) })), { skip: 'too long' });
  assert.deepEqual(parseHistoryLine('{nope'), { skip: 'not JSON' });
  assert.deepEqual(parseHistoryLine('[1]'), { skip: 'not JSON' });
  for (const v of [2, undefined, '1']) assert.deepEqual(parseHistoryLine(line({ v })), { skip: 'version' }, String(v));
  for (const patch of [
    { source: 'other' },
    { session: 'A'.repeat(64) },
    { session: 'a'.repeat(63) },
    { session: 7 },
    { kind: 'room' },
    { taskType: 'other' },
    { taskType: undefined },
    { lastEventAt: 'soon' },
    { lastEventAt: undefined },
  ]) assert.deepEqual(parseHistoryLine(line(patch)), { skip: 'fields' }, JSON.stringify(patch));
  const odd = parseHistoryLine(line({ model: 'x y', pr: 'DRAFT', project: 'q'.repeat(150), startedAt: 'then', typeGuessed: 'yes' }));
  assert.ok('close' in odd);
  assert.equal(odd.close.model, null);
  assert.equal(odd.close.pr, null);
  assert.equal(odd.close.project, 'q'.repeat(HISTORY.projectChars));
  assert.equal(odd.close.startedAt, null);
  assert.equal(odd.close.typeGuessed, false);
  assert.equal((parseHistoryLine(line({ typeGuessed: true })) as { close: HistorySession }).close.typeGuessed, true);
  assert.equal((parseHistoryLine(line({ project: 42 })) as { close: HistorySession }).close.project, null);

  const up = historyUpdateLine({ session: H1, pr: 'CLOSED', prSeenAt: 5 }) as Record<string, unknown>;
  assert.deepEqual(parseHistoryLine(JSON.stringify(up)), { update: { session: H1, pr: 'CLOSED', prSeenAt: 5 } });
  for (const patch of [{ pr: 'DRAFT' }, { pr: null }, { prSeenAt: 'x' }, { session: 'nope' }, { update: 'other' }])
    assert.deepEqual(parseHistoryLine(JSON.stringify({ ...up, ...patch })), { skip: 'fields' }, JSON.stringify(patch));
});

test('joinHistory keeps the last close per session and the newest update, and counts orphans', () => {
  const r = joinHistory([
    { close: hist({ taskType: 'simple' }) },
    { update: { session: H1, pr: 'MERGED', prSeenAt: 20 } },
    { update: { session: H1, pr: 'CLOSED', prSeenAt: 10 } },
    { close: hist({ taskType: 'build' }) },
    { close: hist({ session: H2, pr: null }) },
    { update: { session: 'c'.repeat(64), pr: 'MERGED', prSeenAt: 5 } },
    { skip: 'fields' },
  ]);
  assert.equal(r.orphans, 1);
  assert.equal(r.sessions.length, 2);
  const one = r.sessions.find((s) => s.session === H1);
  assert.equal(one?.taskType, 'build');
  assert.equal(one?.pr, 'MERGED');
  assert.equal(r.sessions.find((s) => s.session === H2)?.pr, null);
});

test('readHistory reads history.jsonl.1 before history.jsonl', () => {
  const home = mkdtempSync(join(tmpdir(), 'maitre-history-'));
  try {
    const env = { MAITRE_HOME: home };
    assert.equal(historyFile(env), join(home, 'state', 'history.jsonl'));
    assert.equal(saltFile(env), join(home, 'state', 'history.salt'));
    assert.deepEqual(readHistory(env), { sessions: [], read: 0, skipped: {}, orphans: 0, rotated: false });
    mkdirSync(join(home, 'state'));
    writeFileSync(`${historyFile(env)}.1`, JSON.stringify(historyLine(hist({ taskType: 'simple' }))) + '\n');
    writeFileSync(historyFile(env), [JSON.stringify(historyLine(hist({ taskType: 'decide' }))), 'junk'].join('\n') + '\n');
    const r = readHistory(env);
    assert.equal(r.rotated, true);
    assert.equal(r.read, 3);
    assert.deepEqual(r.skipped, { 'not JSON': 1 });
    assert.deepEqual(r.sessions.map((s) => s.taskType), ['decide']);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('sessionHash is 64 hex, stable for one salt, different for another, and never contains the id', () => {
  const id = 'sess-cart-1';
  const a = sessionHash('11'.repeat(32), id);
  assert.match(a, /^[0-9a-f]{64}$/);
  assert.equal(sessionHash('11'.repeat(32), id), a);
  assert.notEqual(sessionHash('22'.repeat(32), id), a);
  assert.notEqual(sessionHash('11'.repeat(32), 'sess-cart-2'), a);
  assert.ok(!a.includes(id));
});
