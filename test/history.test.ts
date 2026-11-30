import { test } from 'node:test';
import assert from 'node:assert/strict';
import { HISTORY, projectOf, sessionKind, summarizeSession, type SessionSummary, type SummaryContext } from '../src/history.js';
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
