import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ALWAYS_HOLD, evaluateGate, globMatch, mergePr, readGateFacts, type GateFacts } from '../src/gate.js';
import type { Gh } from '../src/pr-watch.js';

const SHA = 'a1b2c3d4e5f60718293a4b5c6d7e8f9012345678';
const URL_ = 'https://github.com/acme/app/pull/7';

const GOOD: GateFacts = {
  url: URL_, headSha: SHA, state: 'OPEN', isDraft: false, mergeable: 'MERGEABLE',
  baseRef: 'main', projectBase: 'main',
  verdict: { verdict: 'PASS', sha: SHA },
  requiredChecks: ['build'], checks: [{ name: 'build', status: 'COMPLETED', conclusion: 'SUCCESS' }, { name: 'lint', status: 'COMPLETED', conclusion: 'NEUTRAL' }],
  unresolvedThreads: 0, files: ['src/a.ts'], holdPaths: ['deploy/**'],
  onHold: false, enabled: true, readErrors: [], baseChecks: [],
};

function only(f: Partial<GateFacts>): { fact: string; hard: boolean }[] {
  const r = evaluateGate({ ...GOOD, ...f });
  assert.equal(r.ok, r.failures.length === 0);
  return r.failures.map(({ fact, hard }) => ({ fact, hard }));
}

test('evaluateGate passes when every fact holds', () => {
  assert.deepEqual(evaluateGate(GOOD), { ok: true, failures: [] });
});

test('evaluateGate fact 1: a PASS verdict for the head SHA (hard)', () => {
  assert.deepEqual(only({ verdict: undefined }), [{ fact: 'verdict', hard: true }]);
  assert.deepEqual(only({ verdict: { verdict: 'PASS', sha: 'other' } }), [{ fact: 'verdict', hard: true }]);
  assert.deepEqual(only({ verdict: { verdict: 'ISSUES', sha: SHA } }), [{ fact: 'verdict', hard: true }]);
});

test('evaluateGate fact 2: a closed PR is hard; draft, base, mergeable (conflicts too) are soft', () => {
  assert.deepEqual(only({ state: 'CLOSED' }), [{ fact: 'state', hard: true }]);
  assert.deepEqual(only({ isDraft: true }), [{ fact: 'draft', hard: false }]);
  assert.deepEqual(only({ baseRef: 'dev' }), [{ fact: 'base', hard: false }]);
  assert.deepEqual(only({ mergeable: 'UNKNOWN' }), [{ fact: 'mergeable', hard: false }]);
  assert.deepEqual(only({ mergeable: 'CONFLICTING' }), [{ fact: 'mergeable', hard: false }]);
});

const done = (name: string, conclusion: string) => ({ name, status: 'COMPLETED', conclusion });

test('evaluateGate: the base branch must be green at its tip; red or still running is soft, no checks there is fine', () => {
  assert.deepEqual(only({ baseChecks: [done('test', 'FAILURE')] }), [{ fact: 'baseChecks', hard: false }]);
  assert.deepEqual(only({ baseChecks: [{ name: 'test', status: 'IN_PROGRESS', conclusion: null }] }), [{ fact: 'baseChecks', hard: false }]);
  assert.deepEqual(only({ baseChecks: [done('test', 'SUCCESS'), done('deploy', 'SKIPPED')] }), []);
  assert.deepEqual(only({ baseChecks: [] }), []);
  assert.match(evaluateGate({ ...GOOD, baseChecks: [done('test', 'FAILURE')] }).failures[0]!.reason, /main is not green: test \(FAILURE\)/);
});

test('evaluateGate fact 3: every check must be completed and passing; anything else is soft', () => {
  assert.deepEqual(only({ checks: [] }), [{ fact: 'checks', hard: false }]);
  assert.deepEqual(only({ checks: [{ name: 'build', status: 'IN_PROGRESS', conclusion: null }] }), [{ fact: 'checks', hard: false }]);
  assert.deepEqual(only({ checks: [done('build', 'SKIPPED')] }), []);
  for (const c of ['FAILURE', 'ERROR', 'TIMED_OUT', 'CANCELLED', 'ACTION_REQUIRED', 'STARTUP_FAILURE', 'STALE', 'EXPECTED', 'PENDING'])
    assert.deepEqual(only({ checks: [done('build', c)] }), [{ fact: 'checks', hard: false }], c);
  assert.deepEqual(only({ checks: [...GOOD.checks, done('optional', 'FAILURE')] }), [{ fact: 'checks', hard: false }]);
  assert.deepEqual(only({ checks: [...GOOD.checks, { name: 'optional', status: 'QUEUED', conclusion: null }] }), [{ fact: 'checks', hard: false }]);
  assert.deepEqual(only({ checks: [...GOOD.checks, { name: 'ctx', status: 'EXPECTED', conclusion: null }] }), [{ fact: 'checks', hard: false }]);
});

test('evaluateGate fact 3: no checks and no required checks never passes (a project without CI)', () => {
  assert.deepEqual(only({ checks: [], requiredChecks: [] }), [{ fact: 'checks', hard: false }]);
  assert.deepEqual(only({ checks: [done('lint', 'SUCCESS')], requiredChecks: [] }), []);
});

test('evaluateGate fact 4: an unresolved thread is soft', () => {
  assert.deepEqual(only({ unresolvedThreads: 2 }), [{ fact: 'threads', hard: false }]);
});

test('evaluateGate fact 5: files Claude Code loads are held at any depth, plus holdPaths (hard)', () => {
  assert.deepEqual([...ALWAYS_HOLD], ['**/.claude/**', '**/CLAUDE.md', '**/CLAUDE.local.md', '**/AGENTS.md', '.mcp.json']);
  for (const file of ['deploy/k8s/app.yaml', '.claude/skills/verify/SKILL.md', 'web/.claude/settings.json', 'CLAUDE.md', 'a/b/CLAUDE.md', 'CLAUDE.local.md', 'x/AGENTS.md', '.mcp.json'])
    assert.deepEqual(only({ files: [file] }), [{ fact: 'holdPaths', hard: true }], file);
  assert.deepEqual(only({ files: ['src/deploy.ts'] }), []);
  assert.deepEqual(only({ files: ['docs/claude.md'] }), []);
  assert.deepEqual(only({ files: ['a/.mcp.json'] }), []);
});

test('evaluateGate: configured globs ignore a leading slash, a trailing slash means the folder', () => {
  assert.deepEqual(only({ holdPaths: ['/deploy/**'], files: ['deploy/a.yaml'] }), [{ fact: 'holdPaths', hard: true }]);
  assert.deepEqual(only({ holdPaths: ['infra/'], files: ['infra/a/b.tf'] }), [{ fact: 'holdPaths', hard: true }]);
  assert.deepEqual(only({ holdPaths: ['Infra/'], files: ['infra/a.tf'] }), []);
});

test('evaluateGate fact 6 is hard; read errors are soft', () => {
  assert.deepEqual(only({ onHold: true }), [{ fact: 'hold', hard: true }]);
  assert.deepEqual(only({ enabled: false }), [{ fact: 'enabled', hard: true }]);
  assert.deepEqual(only({ readErrors: ['required checks: boom'] }), [{ fact: 'read', hard: false }]);
});

test('evaluateGate: when pr view failed, only the read failure is reported', () => {
  const empty: GateFacts = { ...GOOD, headSha: '', state: '', mergeable: '', baseRef: '', checks: [], files: [], readErrors: ['pr view: boom'] };
  assert.deepEqual(evaluateGate(empty), { ok: false, failures: [{ fact: 'read', reason: 'pr view: boom', hard: false }] });
});

test('globMatch: * within a segment, ** across segments, literal otherwise', () => {
  assert.ok(globMatch('deploy/**', 'deploy/a/b.yaml'));
  assert.ok(globMatch('deploy/**', 'deploy/x'));
  assert.ok(!globMatch('deploy/**', 'deployx/a'));
  assert.ok(globMatch('backend/**/migrations/**', 'backend/migrations/1.sql'));
  assert.ok(globMatch('backend/**/migrations/**', 'backend/a/b/migrations/1.sql'));
  assert.ok(!globMatch('backend/**/migrations/**', 'backend/a/migration/1.sql'));
  assert.ok(globMatch('src/*.ts', 'src/a.ts'));
  assert.ok(!globMatch('src/*.ts', 'src/a/b.ts'));
  assert.ok(globMatch('a.b', 'a.b'));
  assert.ok(!globMatch('a.b', 'axb'));
  assert.ok(globMatch('**/auth/*', 'x/y/auth/login.ts'));
  assert.ok(globMatch('**/auth/*', 'auth/login.ts'));
  assert.ok(globMatch('(x)+', '(x)+'));
  assert.ok(!globMatch('Deploy/**', 'deploy/a'));
});

type Route = (args: string[]) => string | Error;
function fakeGh(route: Route): { gh: Gh; calls: string[][] } {
  const calls: string[][] = [];
  return {
    calls,
    gh: async (args) => {
      calls.push(args);
      const r = route(args);
      if (r instanceof Error) throw r;
      return r;
    },
  };
}

const VIEW = JSON.stringify({
  url: URL_, state: 'OPEN', isDraft: false, mergeable: 'MERGEABLE', baseRefName: 'main', headRefOid: SHA, changedFiles: 3,
  statusCheckRollup: [
    { __typename: 'CheckRun', name: 'build', status: 'COMPLETED', conclusion: 'FAILURE', workflowName: 'ci', completedAt: '2026-01-01T00:00:00Z' },
    { __typename: 'CheckRun', name: 'build', status: 'COMPLETED', conclusion: 'SUCCESS', workflowName: 'ci', completedAt: '2026-01-02T00:00:00Z' },
    { __typename: 'StatusContext', context: 'ci/legacy', state: 'PENDING' },
    { __typename: 'StatusContext', context: 'ci/ok', state: 'SUCCESS' },
    { __typename: 'StatusContext', context: 'ci/bad', state: 'ERROR' },
  ],
});
const FILES = JSON.stringify([
  [{ filename: 'src/a.ts', previous_filename: null, status: 'modified' }, { filename: 'src/b.ts', status: 'added' }],
  [{ filename: 'docs/x.md', previous_filename: '.claude/x.md', status: 'renamed' }],
]);
const THREADS = JSON.stringify({ data: { repository: { pullRequest: { reviewThreads: { pageInfo: { hasNextPage: false }, nodes: [{ isResolved: true }, { isResolved: false }] } } } } });
const RULES = JSON.stringify([
  { type: 'pull_request', parameters: {} },
  { type: 'required_status_checks', parameters: { required_status_checks: [{ context: 'build' }, { context: 'ci/ok' }] } },
]);
const BASE_RUNS = JSON.stringify([
  { total_count: 2, check_runs: [{ name: 'test', status: 'completed', conclusion: 'success' }] },
  { total_count: 2, check_runs: [{ name: 'deploy', status: 'in_progress', conclusion: null }] },
]);
const INPUT = { url: URL_, repo: 'acme/app', projectBase: 'main', holdPaths: ['deploy/**'], verdict: { verdict: 'PASS' as const, sha: SHA }, onHold: false, enabled: true };

function routes(over: Partial<Record<'view' | 'files' | 'rules' | 'classic' | 'graphql' | 'baseRuns', string | Error>> = {}): Route {
  return (args) => {
    if (args[0] === 'api' && args.some((a) => a.includes('/commits/'))) return over.baseRuns ?? BASE_RUNS;
    if (args[0] === 'pr' && args[1] === 'view') return over.view ?? VIEW;
    if (args[0] === 'api' && args[1] === 'graphql') return over.graphql ?? THREADS;
    if (args[0] === 'api' && args.some((a) => a.includes('/pulls/7/files'))) return over.files ?? FILES;
    if (args[0] === 'api' && args[1]?.endsWith('/protection/required_status_checks')) return over.classic ?? new Error('gh api: Not Found (HTTP 404)');
    if (args[0] === 'api' && args[1]?.includes('/rules/branches/')) return over.rules ?? RULES;
    return new Error(`unexpected ${args.join(' ')}`);
  };
}

test('readGateFacts reads the PR, its files, the required checks and the threads through gh', async () => {
  const { gh, calls } = fakeGh(routes());
  const f = await readGateFacts(INPUT, gh);
  assert.deepEqual(f.readErrors, []);
  assert.equal(f.url, URL_);
  assert.equal(f.headSha, SHA);
  assert.equal(f.state, 'OPEN');
  assert.equal(f.isDraft, false);
  assert.equal(f.mergeable, 'MERGEABLE');
  assert.equal(f.baseRef, 'main');
  assert.equal(f.projectBase, 'main');
  assert.deepEqual(f.verdict, INPUT.verdict);
  assert.deepEqual(f.files, ['src/a.ts', 'src/b.ts', 'docs/x.md', '.claude/x.md']);
  assert.deepEqual(f.holdPaths, ['deploy/**']);
  assert.deepEqual(f.requiredChecks, ['build', 'ci/ok']);
  assert.equal(f.unresolvedThreads, 1);
  assert.equal(f.onHold, false);
  assert.equal(f.enabled, true);
  const byName = Object.fromEntries(f.checks.map((c) => [c.name, c]));
  assert.deepEqual(byName.build, { name: 'build', status: 'COMPLETED', conclusion: 'SUCCESS' });
  assert.equal(byName['ci/legacy'].conclusion, null);
  assert.equal(byName['ci/ok'].conclusion, 'SUCCESS');
  assert.equal(byName['ci/bad'].conclusion, 'ERROR');
  assert.equal(f.checks.length, 4);
  assert.deepEqual(f.baseChecks, [{ name: 'test', status: 'COMPLETED', conclusion: 'SUCCESS' }, { name: 'deploy', status: 'IN_PROGRESS', conclusion: null }]);
  assert.deepEqual(calls.find((c) => c.some((a) => a.includes('/commits/'))), ['api', '--paginate', '--slurp', 'repos/acme/app/commits/main/check-runs?per_page=100']);
  assert.deepEqual(calls.find((c) => c[1] === 'view'), ['pr', 'view', URL_, '--json', 'url,state,isDraft,mergeable,baseRefName,headRefOid,changedFiles,statusCheckRollup']);
  assert.deepEqual(calls.find((c) => c.some((a) => a.includes('/files'))), ['api', '--paginate', '--slurp', 'repos/acme/app/pulls/7/files?per_page=100']);
  assert.ok(calls.some((c) => c[0] === 'api' && c[1] === 'repos/acme/app/rules/branches/main'));
  const gql = calls.find((c) => c[1] === 'graphql');
  assert.ok(gql);
  assert.ok(gql.some((a) => a.includes('reviewThreads(first:100)') && a.includes('pageInfo{hasNextPage}')));
  assert.ok(gql.includes('owner=acme') && gql.includes('name=app') && gql.includes('number=7'));
  const r = evaluateGate(f);
  assert.deepEqual(r.failures.map((x) => [x.fact, x.hard]).sort(), [['baseChecks', false], ['checks', false], ['holdPaths', true], ['threads', false]]);
});

test('readGateFacts: a file count other than changedFiles is a read error', async () => {
  const { gh } = fakeGh(routes({ files: JSON.stringify([[{ filename: 'src/a.ts' }]]) }));
  const f = await readGateFacts(INPUT, gh);
  assert.equal(f.readErrors.length, 1);
  assert.match(f.readErrors[0], /files/);
});

test('readGateFacts: more review threads than one page is a read error', async () => {
  const more = JSON.stringify({ data: { repository: { pullRequest: { reviewThreads: { pageInfo: { hasNextPage: true }, nodes: [] } } } } });
  const { gh } = fakeGh(routes({ graphql: more }));
  const f = await readGateFacts(INPUT, gh);
  assert.equal(f.readErrors.length, 1);
  assert.match(f.readErrors[0], /threads/);
});

test('readGateFacts: of same-name checks the newest wins only with timestamps and a workflow name, else the non-passing one', async () => {
  const view = (rollup: unknown[]) => JSON.stringify({ ...JSON.parse(VIEW), statusCheckRollup: rollup });
  const run = (conclusion: string, extra: Record<string, unknown>) => ({ __typename: 'CheckRun', name: 't', status: 'COMPLETED', conclusion, ...extra });
  const read = async (rollup: unknown[]) => (await readGateFacts(INPUT, fakeGh(routes({ view: view(rollup) })).gh)).checks;
  assert.deepEqual(await read([run('FAILURE', { workflowName: 'w', completedAt: '2026-01-01T00:00:00Z' }), run('SUCCESS', { workflowName: 'w', completedAt: '2026-01-02T00:00:00Z' })]), [{ name: 't', status: 'COMPLETED', conclusion: 'SUCCESS' }]);
  assert.deepEqual(await read([run('SUCCESS', { workflowName: 'w', completedAt: '2026-01-02T00:00:00Z' }), run('FAILURE', { workflowName: 'w', completedAt: '2026-01-01T00:00:00Z' })]), [{ name: 't', status: 'COMPLETED', conclusion: 'SUCCESS' }]);
  assert.deepEqual(await read([run('FAILURE', { completedAt: '2026-01-01T00:00:00Z' }), run('SUCCESS', { completedAt: '2026-01-02T00:00:00Z' })]), [{ name: 't', status: 'COMPLETED', conclusion: 'FAILURE' }]);
  assert.deepEqual(await read([run('FAILURE', { workflowName: 'w' }), run('SUCCESS', { workflowName: 'w', completedAt: '2026-01-02T00:00:00Z' })]), [{ name: 't', status: 'COMPLETED', conclusion: 'FAILURE' }]);
  const ctx = (state: string) => ({ __typename: 'StatusContext', context: 'c', state });
  assert.deepEqual(await read([ctx('SUCCESS'), ctx('PENDING')]), [{ name: 'c', status: 'PENDING', conclusion: null }]);
});

test('readGateFacts falls back to classic protection when the rules list has none, 404 meaning none', async () => {
  const classic = fakeGh(routes({ rules: '[]', classic: JSON.stringify({ contexts: ['legacy'], checks: [{ context: 'legacy' }, { context: 'other' }] }) }));
  assert.deepEqual((await readGateFacts(INPUT, classic.gh)).requiredChecks, ['legacy', 'other']);
  assert.ok(classic.calls.some((c) => c[1] === 'repos/acme/app/branches/main/protection/required_status_checks'));
  const none = fakeGh(routes({ rules: '[]' }));
  const f = await readGateFacts(INPUT, none.gh);
  assert.deepEqual(f.requiredChecks, []);
  assert.deepEqual(f.readErrors, []);
});

test('readGateFacts records each failed read instead of throwing', async () => {
  const { gh } = fakeGh(routes({ view: new Error('gh pr view: boom'), rules: 'nope', graphql: new Error('gh api: scopes'), files: new Error('gh api: files down') }));
  const f = await readGateFacts(INPUT, gh);
  assert.equal(f.readErrors.length, 4);
  assert.ok(f.readErrors.some((e) => e.includes('boom')));
  assert.ok(f.readErrors.some((e) => e.includes('scopes')));
  const r = evaluateGate(f);
  assert.equal(r.ok, false);
  assert.ok(r.failures.every((x) => x.fact === 'read' && !x.hard));
  const classic = fakeGh(routes({ rules: '[]', classic: new Error('gh api: Forbidden (HTTP 403)') }));
  assert.equal((await readGateFacts(INPUT, classic.gh)).readErrors.length, 1);
});

test('readGateFacts asks for the project base rules', async () => {
  const { gh, calls } = fakeGh(routes({ view: new Error('x') }));
  await readGateFacts({ ...INPUT, projectBase: 'dev' }, gh);
  assert.ok(calls.some((c) => c[1] === 'repos/acme/app/rules/branches/dev'));
});

function mergeGh(repo: Record<string, boolean>, rules: unknown[] = [], fail?: Error) {
  return fakeGh((args) => {
    if (args[0] === 'api' && args[1] === 'repos/acme/app') return JSON.stringify({ allow_squash_merge: false, allow_merge_commit: false, allow_rebase_merge: false, ...repo });
    if (args[0] === 'api' && args[1] === 'repos/acme/app/rules/branches/main') return JSON.stringify(rules);
    if (args[0] === 'pr' && args[1] === 'merge') return fail ?? '';
    return new Error(`unexpected ${args.join(' ')}`);
  });
}
const merges = (calls: string[][]) => calls.filter((c) => c[0] === 'pr');
const prRule = (methods?: string[]) => ({ type: 'pull_request', parameters: methods === undefined ? {} : { allowed_merge_methods: methods } });

test('mergePr takes the first method the repository and the base rules allow: squash, merge, rebase', async () => {
  const all = mergeGh({ allow_squash_merge: true, allow_merge_commit: true, allow_rebase_merge: true });
  assert.deepEqual(await mergePr(URL_, SHA, all.gh, 'main'), { merged: true });
  assert.deepEqual(merges(all.calls), [['pr', 'merge', URL_, '--squash', '--match-head-commit', SHA]]);
  // The repository allows squash, but a ruleset on the base allows only merge commits.
  const ruled = mergeGh({ allow_squash_merge: true, allow_merge_commit: true, allow_rebase_merge: true }, [prRule(['merge'])]);
  assert.deepEqual(await mergePr(URL_, SHA, ruled.gh, 'main'), { merged: true });
  assert.deepEqual(merges(ruled.calls), [['pr', 'merge', URL_, '--merge', '--match-head-commit', SHA]]);
  // Two rulesets: the methods both allow.
  const two = mergeGh({ allow_squash_merge: true, allow_merge_commit: true, allow_rebase_merge: true }, [prRule(['squash', 'rebase']), prRule(['merge', 'rebase']), prRule()]);
  await mergePr(URL_, SHA, two.gh, 'main');
  assert.deepEqual(merges(two.calls), [['pr', 'merge', URL_, '--rebase', '--match-head-commit', SHA]]);
  const repoOnly = mergeGh({ allow_merge_commit: true });
  await mergePr(URL_, SHA, repoOnly.gh, 'main');
  assert.deepEqual(merges(repoOnly.calls), [['pr', 'merge', URL_, '--merge', '--match-head-commit', SHA]]);
});

test('mergePr does not merge when no method is allowed or the settings cannot be read, and reports a gh failure', async () => {
  const none = mergeGh({ allow_squash_merge: true }, [prRule(['rebase'])]);
  const r = await mergePr(URL_, SHA, none.gh, 'main');
  assert.equal(r.merged, false);
  assert.match(r.error ?? '', /no merge method/);
  assert.deepEqual(merges(none.calls), []);
  const unread = fakeGh((args) => (args[1] === 'repos/acme/app' ? '{}' : '[]'));
  assert.equal((await mergePr(URL_, SHA, unread.gh, 'main')).merged, false);
  assert.deepEqual(merges(unread.calls), []);
  const bad = mergeGh({ allow_squash_merge: true }, [], new Error('gh pr: head changed'));
  const b = await mergePr(URL_, SHA, bad.gh, 'main');
  assert.equal(b.merged, false);
  assert.match(b.error ?? '', /head changed/);
});
