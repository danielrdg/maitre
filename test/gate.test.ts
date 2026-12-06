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
  onHold: false, enabled: true, readErrors: [],
};

function only(f: Partial<GateFacts>): { fact: string; hard: boolean }[] {
  const r = evaluateGate({ ...GOOD, ...f });
  assert.equal(r.ok, r.failures.length === 0);
  return r.failures.map(({ fact, hard }) => ({ fact, hard }));
}

test('evaluateGate passes when every fact holds', () => {
  assert.deepEqual(evaluateGate(GOOD), { ok: true, failures: [] });
});

test('evaluateGate fact 1: a PASS verdict for the head SHA', () => {
  assert.deepEqual(only({ verdict: undefined }), [{ fact: 'verdict', hard: true }]);
  assert.deepEqual(only({ verdict: { verdict: 'PASS', sha: 'other' } }), [{ fact: 'verdict', hard: true }]);
  assert.deepEqual(only({ verdict: { verdict: 'ISSUES', sha: SHA } }), [{ fact: 'verdict', hard: true }]);
});

test('evaluateGate fact 2: open, not draft, right base, mergeable', () => {
  assert.deepEqual(only({ state: 'CLOSED' }), [{ fact: 'state', hard: true }]);
  assert.deepEqual(only({ isDraft: true }), [{ fact: 'draft', hard: true }]);
  assert.deepEqual(only({ baseRef: 'dev' }), [{ fact: 'base', hard: true }]);
  assert.deepEqual(only({ mergeable: 'UNKNOWN' }), [{ fact: 'mergeable', hard: false }]);
  assert.deepEqual(only({ mergeable: 'CONFLICTING' }), [{ fact: 'mergeable', hard: true }]);
});

test('evaluateGate fact 3: required checks green, missing or running is soft, any failing check is hard', () => {
  assert.deepEqual(only({ checks: [] }), [{ fact: 'checks', hard: false }]);
  assert.deepEqual(only({ checks: [{ name: 'build', status: 'IN_PROGRESS', conclusion: null }] }), [{ fact: 'checks', hard: false }]);
  assert.deepEqual(only({ checks: [{ name: 'build', status: 'COMPLETED', conclusion: 'SKIPPED' }] }), []);
  for (const c of ['FAILURE', 'ERROR', 'TIMED_OUT', 'CANCELLED', 'ACTION_REQUIRED', 'STARTUP_FAILURE'])
    assert.deepEqual(only({ checks: [{ name: 'build', status: 'COMPLETED', conclusion: c }] }), [{ fact: 'checks', hard: true }], c);
  assert.deepEqual(only({ checks: [...GOOD.checks, { name: 'optional', status: 'COMPLETED', conclusion: 'FAILURE' }] }), [{ fact: 'checks', hard: true }]);
});

test('evaluateGate fact 4: no unresolved thread', () => {
  assert.deepEqual(only({ unresolvedThreads: 2 }), [{ fact: 'threads', hard: true }]);
});

test('evaluateGate fact 5: no file on a hold path, .claude always held', () => {
  assert.deepEqual([...ALWAYS_HOLD], ['.claude/**']);
  assert.deepEqual(only({ files: ['deploy/k8s/app.yaml'] }), [{ fact: 'holdPaths', hard: true }]);
  assert.deepEqual(only({ files: ['.claude/skills/verify/SKILL.md'] }), [{ fact: 'holdPaths', hard: true }]);
  assert.deepEqual(only({ files: ['src/deploy.ts'] }), []);
});

test('evaluateGate fact 6 and read errors are hard', () => {
  assert.deepEqual(only({ onHold: true }), [{ fact: 'hold', hard: true }]);
  assert.deepEqual(only({ enabled: false }), [{ fact: 'enabled', hard: true }]);
  assert.deepEqual(only({ readErrors: ['rules: boom'] }), [{ fact: 'read', hard: true }]);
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
  url: URL_, state: 'OPEN', isDraft: false, mergeable: 'MERGEABLE', baseRefName: 'main', headRefOid: SHA,
  files: [{ path: 'src/a.ts', additions: 1, deletions: 0 }, { path: '.claude/x.md' }],
  statusCheckRollup: [
    { __typename: 'CheckRun', name: 'build', status: 'COMPLETED', conclusion: 'FAILURE', completedAt: '2026-01-01T00:00:00Z' },
    { __typename: 'CheckRun', name: 'build', status: 'COMPLETED', conclusion: 'SUCCESS', completedAt: '2026-01-02T00:00:00Z' },
    { __typename: 'StatusContext', context: 'ci/legacy', state: 'PENDING' },
    { __typename: 'StatusContext', context: 'ci/ok', state: 'SUCCESS' },
    { __typename: 'StatusContext', context: 'ci/bad', state: 'ERROR' },
  ],
});
const THREADS = JSON.stringify({ data: { repository: { pullRequest: { reviewThreads: { nodes: [{ isResolved: true }, { isResolved: false }] } } } } });
const RULES = JSON.stringify([
  { type: 'pull_request', parameters: {} },
  { type: 'required_status_checks', parameters: { required_status_checks: [{ context: 'build' }, { context: 'ci/ok' }] } },
]);
const INPUT = { url: URL_, repo: 'acme/app', projectBase: 'main', holdPaths: ['deploy/**'], verdict: { verdict: 'PASS' as const, sha: SHA }, onHold: false, enabled: true };

function routes(over: Partial<Record<'view' | 'rules' | 'classic' | 'graphql', string | Error>> = {}): Route {
  return (args) => {
    if (args[0] === 'pr' && args[1] === 'view') return over.view ?? VIEW;
    if (args[0] === 'api' && args[1] === 'graphql') return over.graphql ?? THREADS;
    if (args[0] === 'api' && args[1]?.endsWith('/protection/required_status_checks')) return over.classic ?? new Error('gh api: Not Found (HTTP 404)');
    if (args[0] === 'api' && args[1]?.includes('/rules/branches/')) return over.rules ?? RULES;
    return new Error(`unexpected ${args.join(' ')}`);
  };
}

test('readGateFacts reads the PR, the required checks and the threads through gh', async () => {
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
  assert.deepEqual(f.files, ['src/a.ts', '.claude/x.md']);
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
  assert.deepEqual(calls.find((c) => c[1] === 'view'), ['pr', 'view', URL_, '--json', 'url,state,isDraft,mergeable,baseRefName,headRefOid,files,statusCheckRollup']);
  assert.ok(calls.some((c) => c[0] === 'api' && c[1] === 'repos/acme/app/rules/branches/main'));
  const gql = calls.find((c) => c[1] === 'graphql');
  assert.ok(gql);
  assert.ok(gql.some((a) => a.includes('reviewThreads(first:100)')));
  assert.ok(gql.includes('owner=acme') && gql.includes('name=app') && gql.includes('number=7'));
  const r = evaluateGate(f);
  assert.deepEqual(r.failures.map((x) => [x.fact, x.hard]).sort(), [['checks', true], ['holdPaths', true], ['threads', true]]);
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
  const { gh } = fakeGh(routes({ view: new Error('gh pr view: boom'), rules: 'nope', graphql: new Error('gh api: scopes') }));
  const f = await readGateFacts(INPUT, gh);
  assert.equal(f.readErrors.length, 3);
  assert.ok(f.readErrors.some((e) => e.includes('boom')));
  assert.ok(f.readErrors.some((e) => e.includes('scopes')));
  const r = evaluateGate(f);
  assert.equal(r.ok, false);
  assert.ok(r.failures.some((x) => x.fact === 'read' && x.hard));
  const classic = fakeGh(routes({ rules: '[]', classic: new Error('gh api: Forbidden (HTTP 403)') }));
  assert.equal((await readGateFacts(INPUT, classic.gh)).readErrors.length, 1);
});

test('readGateFacts reads the base from the PR when the view fails, using the project base', async () => {
  const { gh, calls } = fakeGh(routes({ view: new Error('x') }));
  await readGateFacts({ ...INPUT, projectBase: 'dev' }, gh);
  assert.ok(calls.some((c) => c[1] === 'repos/acme/app/rules/branches/dev'));
});

test('mergePr squashes with the head SHA pinned and reports a gh failure', async () => {
  const ok = fakeGh(() => '');
  assert.deepEqual(await mergePr(URL_, SHA, ok.gh), { merged: true });
  assert.deepEqual(ok.calls, [['pr', 'merge', URL_, '--squash', '--match-head-commit', SHA]]);
  const bad = fakeGh(() => new Error('gh pr: head changed'));
  const r = await mergePr(URL_, SHA, bad.gh);
  assert.equal(r.merged, false);
  assert.match(r.error ?? '', /head changed/);
});
