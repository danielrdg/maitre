import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseArgs } from '../src/cli.js';
import { passSettings, loadConfig } from '../src/config.js';
import {
  CORRECT_HOLD,
  formatStatus,
  holdJob,
  jobFile,
  listJobs,
  passTicker,
  readJob,
  releaseJob,
  writeJob,
  type GateInput,
  type GateResult,
  type Job,
  type PassDeps,
} from '../src/pass.js';
import { writePr } from '../src/pr-state.js';
import type { Gh } from '../src/pr-watch.js';
import { writeIndex } from '../src/projects.js';
import { writeRoom } from '../src/rooms.js';
import { VerifyCancelled, VerifyLive, type Verdict, type VerdictValue } from '../src/verify.js';

const SHA1 = 'a'.repeat(40);
const SHA2 = 'b'.repeat(40);
const URL1 = 'https://github.com/acme/app/pull/7';
const URL2 = 'https://github.com/acme/app/pull/8';

interface Run {
  url: string;
  signal: AbortSignal;
  resolve: (v: VerdictValue, issues?: Verdict['issues']) => void;
  reject: (err: Error) => void;
}

function world(opts: { pass?: Record<string, unknown>; verifiers?: number; rooms?: { room: string; url: string; number: number; project?: string; origin?: 'correct' }[] } = {}) {
  const home = mkdtempSync(join(tmpdir(), 'maitre-passjobs-'));
  const env = { MAITRE_HOME: home };
  writeIndex([{ name: 'app', path: join(home, 'code', 'app'), remote: 'git@github.com:acme/app.git', base: 'main', branchPrefix: 'maitre/' }], env);
  writeFileSync(
    join(home, 'config.json'),
    JSON.stringify({ roots: [], projects: { app: { pass: { enabled: true, skill: 'S.md', ...opts.pass } }, other: {} }, pass: { verifiers: opts.verifiers ?? 1 } }),
  );
  for (const r of opts.rooms ?? [{ room: 'total-row', url: URL1, number: 7 }]) {
    writeRoom({ room: r.room, project: r.project ?? 'app', kind: 'code', dir: join(home, 'wt', r.room), branch: `maitre/${r.room}`, model: 'opus', taskType: 'build', createdAt: 1, ...(r.origin !== undefined ? { origin: r.origin } : {}) }, env);
    writePr(r.room, { url: r.url, number: r.number, state: 'OPEN', headRefName: `maitre/${r.room}`, seenAt: 2, failing: [] }, env);
  }
  const prs = new Map<string, { state: string; headRefOid: string; mergeCommit?: { oid: string } | null }>([
    [URL1, { state: 'OPEN', headRefOid: SHA1 }],
    [URL2, { state: 'OPEN', headRefOid: SHA1 }],
  ]);
  const ghCalls: string[][] = [];
  // What `gh pr list --author @me` returns for the project's repo.
  let listed: Record<string, unknown>[] = [];
  const gh: Gh = async (args) => {
    ghCalls.push(args);
    if (args[0] === 'pr' && args[1] === 'view') {
      const pr = prs.get(args[2]!);
      if (pr === undefined) throw new Error('no such PR');
      return JSON.stringify(pr);
    }
    if (args[0] === 'pr' && args[1] === 'list') return JSON.stringify(listed);
    throw new Error(`unexpected gh ${args.join(' ')}`);
  };
  const runs: Run[] = [];
  const told: { room: string; text: string }[] = [];
  const rung: string[] = [];
  const gateCalls: GateInput[] = [];
  const merges: [string, string][] = [];
  let gateResult: GateResult = { ok: true, failures: [] };
  let tellResult: { why: string; transient: boolean } | undefined;
  let gateHook: (() => void) | undefined;
  let clock = 1_000_000;
  let free = 100;
  let mergeResult: { merged: boolean; error?: string } = { merged: true };
  const deps: PassDeps = {
    gh,
    verify: (url, _env, o) =>
      new Promise((resolve, reject) => {
        const sha = prs.get(url)!.headRefOid;
        o.signal.addEventListener('abort', () => reject(new VerifyCancelled()));
        runs.push({
          url,
          signal: o.signal,
          resolve: (v, issues = []) =>
            resolve({ verdict: { verdict: v, sha, doneCheck: '', checks: [], evidence: [], issues, denials: [], ...(v === 'BLOCKED' ? { reason: 'could not launch' } : {}) }, evidenceDir: `/ev/${sha.slice(0, 7)}` }),
          reject,
        });
      }),
    gate: async (input) => {
      gateCalls.push(input);
      gateHook?.();
      return gateResult;
    },
    merge: async (url, sha) => {
      merges.push([url, sha]);
      return mergeResult;
    },
    tell: async (room, text) => {
      told.push({ room, text });
      return tellResult;
    },
    ring: (m) => rung.push(m),
    now: () => clock,
    freeGb: () => free,
    log: () => {},
  };
  return {
    home,
    env,
    prs,
    ghCalls,
    runs,
    told,
    rung,
    gateCalls,
    merges,
    deps,
    setGate: (r: GateResult) => (gateResult = r),
    setTell: (r: { why: string; transient: boolean } | undefined) => (tellResult = r),
    setGateHook: (f: () => void) => (gateHook = f),
    advance: (ms: number) => (clock += ms),
    setFree: (gb: number) => (free = gb),
    setMerge: (r: { merged: boolean; error?: string }) => (mergeResult = r),
    setListed: (l: Record<string, unknown>[]) => (listed = l),
    now: () => clock,
    job: (n = 7) => readJob('app', n, env)!,
    cleanup: () => rmSync(home, { recursive: true, force: true }),
  };
}

test('intake: a room of an enabled project with an open PR gets a queued job at the head SHA, then a verifier starts', async () => {
  const w = world();
  try {
    const t = passTicker(w.deps);
    await t.tick(w.env);
    const j = w.job();
    assert.equal(j.url, URL1);
    assert.equal(j.project, 'app');
    assert.equal(j.repo, 'acme/app');
    assert.equal(j.room, 'total-row');
    assert.equal(j.headSha, SHA1);
    assert.equal(j.state, 'verifying');
    assert.equal(j.round, 0);
    assert.equal(w.runs.length, 1);
    const log = readFileSync(join(w.home, 'state', 'pass.log'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    assert.deepEqual(log.map((l) => [l.from ?? null, l.to]), [[null, 'queued'], ['queued', 'verifying']]);
    await t.stop();
  } finally {
    w.cleanup();
  }
});

test('intake: a room of a project without the pass gets no job, and no enabled project makes no gh call', async () => {
  const w = world({ pass: { enabled: false }, rooms: [{ room: 'other-room', url: URL1, number: 7, project: 'other' }] });
  try {
    const t = passTicker(w.deps);
    await t.tick(w.env);
    assert.equal(listJobs(w.env).length, 0);
    assert.equal(w.ghCalls.length, 0);
  } finally {
    w.cleanup();
  }
});

const listedPr = (number: number, more: Record<string, unknown> = {}) => ({
  url: `https://github.com/acme/app/pull/${number}`,
  number,
  headRefName: `fix/thing-${number}`,
  headRefOid: SHA2,
  baseRefName: 'main',
  createdAt: '2026-12-09T15:54:17Z',
  ...more,
});

test('intake: the user\'s own open PR on a branch no room has is adopted with no room, and verified', async () => {
  const w = world({ rooms: [] });
  try {
    w.setListed([listedPr(8)]);
    w.prs.set('https://github.com/acme/app/pull/8', { state: 'OPEN', headRefOid: SHA2 });
    const t = passTicker(w.deps);
    await t.tick(w.env);
    const list = w.ghCalls.find((a) => a[1] === 'list')!;
    assert.deepEqual(list.slice(0, 7), ['pr', 'list', '-R', 'acme/app', '--author', '@me', '--state']);
    const j = w.job(8);
    assert.equal(j.room, undefined);
    assert.equal(j.headSha, SHA2);
    assert.equal(j.state, 'verifying');
    assert.equal(w.runs.length, 1);
    // ISSUES with no room to tell: held, and the bell is how the verdict reaches the owner.
    w.runs[0]!.resolve('ISSUES', [{ what: 'w', where: 'x', repro: 'y' }]);
    await t.settled();
    await t.tick(w.env);
    assert.equal(w.job(8).state, 'held');
    assert.equal(w.job(8).holdReason, 'ISSUES, and no room to tell');
    assert.equal(w.rung.length, 1);
    await t.stop();
  } finally {
    w.cleanup();
  }
});

test('a PR with no room merged by the pass rings, since no room hears of it', async () => {
  const w = world({ rooms: [], pass: { autoMerge: true } });
  try {
    w.setListed([listedPr(8)]);
    w.prs.set('https://github.com/acme/app/pull/8', { state: 'OPEN', headRefOid: SHA2 });
    const t = passTicker(w.deps);
    await t.tick(w.env);
    w.runs[0]!.resolve('PASS');
    await t.settled();
    await t.tick(w.env);
    assert.equal(w.job(8).state, 'merged');
    assert.deepEqual(w.rung, ['pass: app #8: merged']);
  } finally {
    w.cleanup();
  }
});

test('intake: a listed PR against another base, opened before 2026-12-09, or of another repo is not adopted', async () => {
  const w = world({ rooms: [] });
  try {
    w.setListed([listedPr(8, { baseRefName: 'production' }), listedPr(9, { createdAt: '2026-12-08T18:38:32Z' }), listedPr(10, { url: 'https://github.com/evil/app/pull/10' })]);
    const t = passTicker(w.deps);
    await t.tick(w.env);
    assert.equal(listJobs(w.env).length, 0);
  } finally {
    w.cleanup();
  }
});

test('intake: a listed PR on a correct room\'s branch belongs to that room and stays held, even before its pr.json', async () => {
  const w = world({ rooms: [] });
  try {
    writeRoom({ room: 'rule-room', project: 'app', kind: 'code', dir: join(w.home, 'wt', 'rule-room'), branch: 'maitre/rule-room', model: 'opus', taskType: 'build', createdAt: 1, origin: 'correct' }, w.env);
    w.setListed([listedPr(8, { headRefName: 'maitre/rule-room' })]);
    w.prs.set('https://github.com/acme/app/pull/8', { state: 'OPEN', headRefOid: SHA2 });
    const t = passTicker(w.deps);
    await t.tick(w.env);
    assert.equal(w.job(8).room, 'rule-room');
    assert.equal(w.job(8).origin, 'correct');
    assert.equal(w.job(8).onHold, true);
    await t.stop();
  } finally {
    w.cleanup();
  }
});

test('intake: a job adopted from the list goes to the room once the room\'s pr.json names it', async () => {
  const w = world({ rooms: [] });
  try {
    writeRoom({ room: 'pushed-elsewhere', project: 'app', kind: 'code', dir: join(w.home, 'wt', 'p'), branch: 'maitre/pushed-elsewhere', model: 'opus', taskType: 'build', createdAt: 1 }, w.env);
    w.setListed([listedPr(8)]);
    w.prs.set('https://github.com/acme/app/pull/8', { state: 'OPEN', headRefOid: SHA2 });
    const t = passTicker(w.deps);
    await t.tick(w.env);
    assert.equal(w.job(8).room, undefined);
    writePr('pushed-elsewhere', { url: 'https://github.com/acme/app/pull/8', number: 8, state: 'OPEN', headRefName: 'fix/thing-8', branch: 'maitre/pushed-elsewhere', seenAt: 2, failing: [] }, w.env);
    await t.tick(w.env);
    assert.equal(w.job(8).room, 'pushed-elsewhere');
    assert.equal(w.job(8).onHold, false);
    await t.stop();
  } finally {
    w.cleanup();
  }
});

test('slots: no more verifiers than pass.verifiers, oldest queued first', async () => {
  const w = world({ rooms: [{ room: 'one', url: URL1, number: 7 }, { room: 'two', url: URL2, number: 8 }] });
  try {
    const t = passTicker(w.deps);
    await t.tick(w.env);
    assert.equal(w.runs.length, 1);
    const first = w.runs[0]!.url;
    const other = first === URL1 ? 8 : 7;
    assert.equal(w.job(other).state, 'queued');
    w.runs[0]!.resolve('BLOCKED');
    await t.settled();
    await t.tick(w.env);
    assert.equal(w.runs.length, 2);
    assert.equal(w.runs[1]!.url, first === URL1 ? URL2 : URL1);
    await t.stop();
  } finally {
    w.cleanup();
  }
});

test('a new head SHA re-queues the job and cancels the running verifier; its late verdict is dropped', async () => {
  const w = world();
  try {
    const t = passTicker(w.deps);
    await t.tick(w.env);
    const run = w.runs[0]!;
    w.prs.set(URL1, { state: 'OPEN', headRefOid: SHA2 });
    await t.tick(w.env);
    assert.ok(run.signal.aborted);
    assert.equal(w.job().headSha, SHA2);
    assert.equal(w.runs.length, 2, 'a verifier for the new SHA starts in the freed slot');
    assert.equal(w.job().state, 'verifying');
    run.resolve('PASS');
    await t.settled();
    await t.tick(w.env);
    assert.equal(w.job().verdicts.length, 0);
    assert.equal(w.gateCalls.length, 0);
    await t.stop();
  } finally {
    w.cleanup();
  }
});

test('ISSUES: the room is told once with the issues and the evidence folder; past maxRounds the job is held and rings', async () => {
  const w = world({ pass: { maxRounds: 1 } });
  try {
    const t = passTicker(w.deps);
    await t.tick(w.env);
    w.runs[0]!.resolve('ISSUES', [{ what: 'no total\nrow', where: '/table', repro: 'open it' }]);
    await t.settled();
    await t.tick(w.env);
    let j = w.job();
    assert.equal(j.state, 'issues');
    assert.equal(j.round, 1);
    assert.equal(j.verdicts[0]!.verdict, 'ISSUES');
    assert.equal(w.told.length, 1);
    assert.equal(w.told[0]!.room, 'total-row');
    assert.ok(!w.told[0]!.text.includes('\n'), 'one line');
    assert.match(w.told[0]!.text, /no total\?row/);
    assert.match(w.told[0]!.text, /\/ev\/aaaaaaa/);
    await t.tick(w.env);
    assert.equal(w.runs.length, 1, 'waits for a new head SHA');
    w.prs.set(URL1, { state: 'OPEN', headRefOid: SHA2 });
    await t.tick(w.env);
    assert.equal(w.runs.length, 2);
    w.runs[1]!.resolve('ISSUES', [{ what: 'still', where: 'x', repro: 'y' }]);
    await t.settled();
    await t.tick(w.env);
    j = w.job();
    assert.equal(j.state, 'held');
    assert.equal(j.round, 2);
    assert.match(j.holdReason!, /rounds/);
    assert.equal(w.told.length, 1);
    assert.equal(w.rung.length, 1);
  } finally {
    w.cleanup();
  }
});

test('ISSUES for a room that cannot be told, or a job with no room, holds and rings', async () => {
  const w = world();
  try {
    w.setTell({ why: 'it is not running, and its record predates waking', transient: false });
    const t = passTicker(w.deps);
    await t.tick(w.env);
    w.runs[0]!.resolve('ISSUES', [{ what: 'w', where: 'x', repro: 'y' }]);
    await t.settled();
    await t.tick(w.env);
    assert.equal(w.job().state, 'held');
    assert.match(w.job().holdReason!, /could not tell/);
    assert.equal(w.rung.length, 1);
  } finally {
    w.cleanup();
  }
});

test('BLOCKED holds the job and rings; a verifier that throws does too', async () => {
  const w = world({ rooms: [{ room: 'one', url: URL1, number: 7 }, { room: 'two', url: URL2, number: 8 }], verifiers: 2 });
  try {
    const t = passTicker(w.deps);
    await t.tick(w.env);
    w.runs[0]!.resolve('BLOCKED');
    w.runs[1]!.reject(new Error('gh exploded'));
    await t.settled();
    await t.tick(w.env);
    const states = [w.job(7), w.job(8)].map((j) => [j.state, j.holdReason]);
    assert.ok(states.every(([s]) => s === 'held'));
    assert.ok(states.some(([, r]) => /BLOCKED: could not launch/.test(r!)));
    assert.ok(states.some(([, r]) => /gh exploded/.test(r!)));
    assert.equal(w.rung.length, 2);
  } finally {
    w.cleanup();
  }
});

test('PASS and a gate that holds, autoMerge off: ready, "would merge" rung once', async () => {
  const w = world();
  try {
    const t = passTicker(w.deps);
    await t.tick(w.env);
    w.runs[0]!.resolve('PASS');
    await t.settled();
    await t.tick(w.env);
    assert.equal(w.job().state, 'ready');
    assert.deepEqual(w.gateCalls[0], { url: URL1, repo: 'acme/app', projectBase: 'main', holdPaths: [], verdict: { verdict: 'PASS', sha: SHA1 }, onHold: false, enabled: true });
    assert.equal(w.merges.length, 0);
    await t.tick(w.env);
    assert.equal(w.rung.length, 1);
    assert.match(w.rung[0]!, /would merge/);
  } finally {
    w.cleanup();
  }
});

test('PASS and a gate that holds, autoMerge on: merged; a failed merge holds and rings', async () => {
  const w = world({ pass: { autoMerge: true }, rooms: [{ room: 'one', url: URL1, number: 7 }, { room: 'two', url: URL2, number: 8 }], verifiers: 2 });
  try {
    const t = passTicker(w.deps);
    await t.tick(w.env);
    w.runs[0]!.resolve('PASS');
    await t.settled();
    await t.tick(w.env);
    assert.equal(w.merges.length, 1);
    assert.deepEqual(w.merges[0], [w.runs[0]!.url, SHA1]);
    const n0 = w.runs[0]!.url === URL1 ? 7 : 8;
    assert.equal(w.job(n0).state, 'merged');
    w.setMerge({ merged: false, error: 'head moved' });
    w.runs[1]!.resolve('PASS');
    await t.settled();
    await t.tick(w.env);
    const n1 = n0 === 7 ? 8 : 7;
    assert.equal(w.job(n1).state, 'held');
    assert.match(w.job(n1).holdReason!, /head moved/);
    assert.equal(w.rung.length, 1);
  } finally {
    w.cleanup();
  }
});

test('a soft gate failure waits and re-reads next tick; a hard one holds with the reasons and rings once per SHA', async () => {
  const w = world();
  try {
    w.setGate({ ok: false, failures: [{ fact: 'checks', reason: 'ci still running', hard: false }] });
    const t = passTicker(w.deps);
    await t.tick(w.env);
    w.runs[0]!.resolve('PASS');
    await t.settled();
    await t.tick(w.env);
    assert.equal(w.job().state, 'verifying');
    assert.equal(w.rung.length, 0);
    w.setGate({ ok: false, failures: [{ fact: 'checks', reason: 'ci still running', hard: false }, { fact: 'paths', reason: 'touches .claude/x', hard: true }] });
    await t.tick(w.env);
    assert.equal(w.gateCalls.length, 2);
    assert.equal(w.job().state, 'held');
    assert.match(w.job().holdReason!, /touches \.claude\/x/);
    assert.equal(w.rung.length, 1);
    await t.tick(w.env);
    assert.equal(w.gateCalls.length, 2, 'a held job is not gated');
  } finally {
    w.cleanup();
  }
});

test('a PR that conflicts with the base asks its room to rebase, once per SHA; a busy room is asked again next tick', async () => {
  const w = world();
  try {
    w.setGate({ ok: false, failures: [{ fact: 'mergeable', reason: 'mergeable is CONFLICTING', hard: false }] });
    w.setTell({ why: 'busy', transient: true });
    const t = passTicker(w.deps);
    await t.tick(w.env);
    w.runs[0]!.resolve('PASS');
    await t.settled();
    await t.tick(w.env);
    assert.equal(w.told.length, 1);
    assert.match(w.told[0]!.text, /conflicts with main/);
    assert.match(w.told[0]!.text, /rebase/i);
    w.setTell(undefined);
    await t.tick(w.env);
    assert.equal(w.told.length, 2, 'refused once, asked again');
    await t.tick(w.env);
    assert.equal(w.told.length, 2, 'told once for this SHA');
    assert.equal(w.job().state, 'verifying');
    assert.equal(w.rung.length, 0);
    w.setGate({ ok: false, failures: [{ fact: 'mergeable', reason: 'mergeable is UNKNOWN', hard: false }] });
    await t.tick(w.env);
    assert.equal(w.told.length, 2, 'only a conflict asks for a rebase');
  } finally {
    w.cleanup();
  }
});

test('a gate that throws is logged once, and holds the job with a ring on the third throw in a row', async () => {
  const w = world();
  try {
    const lines: string[] = [];
    const t = passTicker({ ...w.deps, gate: async () => { throw new Error('gh exploded'); }, log: (l) => lines.push(l) });
    await t.tick(w.env);
    w.runs[0]!.resolve('PASS');
    await t.settled();
    await t.tick(w.env);
    await t.tick(w.env);
    assert.equal(w.job().state, 'verifying');
    assert.equal(lines.filter((l) => /gh exploded/.test(l)).length, 1);
    assert.equal(w.rung.length, 0);
    await t.tick(w.env);
    assert.equal(w.job().state, 'held');
    assert.match(w.job().holdReason ?? '', /3 times in a row: gh exploded/);
    assert.equal(w.rung.length, 1);
  } finally {
    w.cleanup();
  }
});

test('hold stops a running verifier and keeps the job held on a new SHA; release re-queues it', async () => {
  const w = world();
  try {
    const t = passTicker(w.deps);
    await t.tick(w.env);
    holdJob(URL1, w.env);
    assert.equal(w.job().state, 'held');
    assert.equal(w.job().onHold, true);
    await t.tick(w.env);
    assert.ok(w.runs[0]!.signal.aborted);
    w.prs.set(URL1, { state: 'OPEN', headRefOid: SHA2 });
    await t.tick(w.env);
    assert.equal(w.job().state, 'held');
    assert.equal(w.job().headSha, SHA2);
    releaseJob(URL1, w.env);
    assert.equal(w.job().state, 'queued');
    assert.equal(w.job().onHold, false);
    await t.tick(w.env);
    assert.equal(w.runs.length, 2);
    await t.stop();
  } finally {
    w.cleanup();
  }
});

test('release of a job held after a PASS at its head goes back to the gate, not to a new verifier', async () => {
  const w = world();
  try {
    w.setGate({ ok: false, failures: [{ fact: 'threads', reason: '1 unresolved thread', hard: true }] });
    const t = passTicker(w.deps);
    await t.tick(w.env);
    w.runs[0]!.resolve('PASS');
    await t.settled();
    await t.tick(w.env);
    assert.equal(w.job().state, 'held');
    w.setGate({ ok: true, failures: [] });
    releaseJob(URL1, w.env);
    await t.tick(w.env);
    assert.equal(w.runs.length, 1);
    assert.equal(w.job().state, 'ready');
  } finally {
    w.cleanup();
  }
});

test('hold and release refuse a PR with no job', () => {
  const w = world();
  try {
    assert.throws(() => holdJob(URL2, w.env), /no pass job/);
    assert.throws(() => releaseJob(URL2, w.env), /no pass job/);
  } finally {
    w.cleanup();
  }
});

test('a PR merged or closed by someone else ends its job and cancels its verifier', async () => {
  const w = world({ rooms: [{ room: 'one', url: URL1, number: 7 }, { room: 'two', url: URL2, number: 8 }], verifiers: 2 });
  try {
    const t = passTicker(w.deps);
    await t.tick(w.env);
    w.prs.set(URL1, { state: 'MERGED', headRefOid: SHA1 });
    w.prs.set(URL2, { state: 'CLOSED', headRefOid: SHA1 });
    await t.tick(w.env);
    assert.equal(w.job(7).state, 'merged');
    assert.equal(w.job(8).state, 'closed');
    assert.ok(w.runs.every((r) => r.signal.aborted));
    const views = () => w.ghCalls.filter((a) => a[1] === 'view').length;
    const calls = views();
    await t.tick(w.env);
    assert.equal(views(), calls, 'an ended job is not polled');
  } finally {
    w.cleanup();
  }
});

test('a job left verifying with no live run (the lounge restarted) is queued again', async () => {
  const w = world();
  try {
    const t1 = passTicker(w.deps);
    await t1.tick(w.env);
    const t2 = passTicker(w.deps);
    await t2.tick(w.env);
    assert.equal(w.runs.length, 2);
    assert.equal(w.job().state, 'verifying');
    await t1.stop();
    await t2.stop();
    assert.ok(w.runs.every((r) => r.signal.aborted), 'stop cancels the running verifiers');
  } finally {
    w.cleanup();
  }
});

test('an orphaned verifying job (no verifier process) is shown as such and release queues it with its round kept', () => {
  const w = world();
  try {
    const job: Job = { url: URL1, project: 'app', repo: 'acme/app', number: 7, headSha: SHA1, state: 'verifying', round: 1, onHold: false, verdicts: [], updatedAt: 1 };
    writeJob(job, w.env);
    assert.match(formatStatus([job], w.env)[0]!, /verifying round 1 aaaaaaa no verifier process/);
    const dir = join(w.home, 'state', 'pass', 'runs', 'app', `7-${SHA1.slice(0, 7)}`);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, '.pid'), JSON.stringify({ pid: process.pid }));
    assert.match(formatStatus([job], w.env)[0]!, new RegExp(`verifier running \\(pid ${process.pid}\\)$`));
    assert.equal(releaseJob(URL1, w.env).state, 'verifying', 'a live verifier is left alone');
    rmSync(dir, { recursive: true });
    const after = releaseJob(URL1, w.env);
    assert.equal(after.state, 'queued');
    assert.equal(after.round, 1);
  } finally {
    w.cleanup();
  }
});

test('the first tick of a fresh lounge queues an orphaned verifying job and keeps its round', async () => {
  const w = world();
  try {
    writeJob({ url: URL1, project: 'app', repo: 'acme/app', number: 7, room: 'total-row', headSha: SHA1, state: 'verifying', round: 1, onHold: false, verdicts: [], updatedAt: 1 }, w.env);
    const t = passTicker(w.deps);
    await t.tick(w.env);
    assert.equal(w.job().round, 1);
    const log = readFileSync(join(w.home, 'state', 'pass.log'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    assert.deepEqual(log.map((l) => [l.from, l.to]), [['verifying', 'queued'], ['queued', 'verifying']]);
    await t.stop();
  } finally {
    w.cleanup();
  }
});

test('pass status says a passed job waits at the gate, since when and on what', async () => {
  const w = world();
  try {
    w.setGate({ ok: false, failures: [{ fact: 'draft', reason: 'draft', hard: false }] });
    const t = passTicker(w.deps);
    await t.tick(w.env);
    w.runs[0]!.resolve('PASS');
    await t.settled();
    await t.tick(w.env);
    const j = w.job();
    assert.match(formatStatus([j], w.env, j.gateWaitSince! + 5 * 60_000)[0]!, /PASS, at the gate for 5 min: draft: draft$/);
  } finally {
    w.cleanup();
  }
});

test('job records: written atomically at state/pass/<project>/<n>.json; a malformed one is skipped', () => {
  const w = world();
  try {
    const job: Job = { url: URL1, project: 'app', repo: 'acme/app', number: 7, headSha: SHA1, state: 'queued', round: 0, onHold: false, verdicts: [], updatedAt: 1 };
    writeJob(job, w.env);
    assert.equal(jobFile('app', 7, w.env), join(w.home, 'state', 'pass', 'app', '7.json'));
    writeFileSync(join(w.home, 'state', 'pass', 'app', '8.json'), '{"url": 3}');
    assert.deepEqual(listJobs(w.env), [job]);
  } finally {
    w.cleanup();
  }
});

test('formatStatus: one safe line per open job', () => {
  const base: Job = { url: URL1, project: 'app', repo: 'acme/app', number: 7, headSha: SHA1, state: 'held', round: 1, onHold: false, holdReason: 'BLOCKED:\nbad', verdicts: [], updatedAt: 1 };
  assert.deepEqual(formatStatus([base, { ...base, number: 9, state: 'merged' }, { ...base, number: 8, state: 'queued', holdReason: undefined }]), [
    'app #7 held round 1 aaaaaaa BLOCKED:?bad',
    'app #8 queued round 1 aaaaaaa',
  ]);
  assert.deepEqual(formatStatus([]), ['no open pass jobs']);
});

test('parseArgs: pass status, hold and release; the verify usage still names pass verify', () => {
  assert.deepEqual(parseArgs(['pass', 'status']), { cmd: 'pass-status' });
  assert.deepEqual(parseArgs(['pass', 'hold', URL1]), { cmd: 'pass-hold', url: URL1 });
  assert.deepEqual(parseArgs(['pass', 'release', URL1]), { cmd: 'pass-release', url: URL1 });
  for (const argv of [['pass', 'status', 'x'], ['pass', 'hold'], ['pass', 'release', 'nope']]) {
    const r = parseArgs(argv);
    assert.equal(r.cmd, 'usage');
    if (r.cmd === 'usage') assert.match(r.error, /maitre pass verify <pr-url>/);
  }
});

test('passSettings: defaults, and a wrong value warns and falls back', () => {
  const cfg = { roots: [], projects: { a: { pass: { enabled: true, maxRounds: -1, holdPaths: ['deploy/**', 3] } }, b: { pass: 'x' } } } as unknown as Parameters<typeof passSettings>[0];
  const a = passSettings(cfg, 'a');
  assert.deepEqual(a.pass, { enabled: true, autoMerge: false, maxRounds: 2, holdPaths: [] });
  assert.equal(a.warnings.length, 2);
  assert.equal(passSettings(cfg, 'b').warnings.length, 1);
  assert.deepEqual(passSettings(loadConfig({ MAITRE_HOME: '/nonexistent' }), 'z').pass, { enabled: false, autoMerge: false, maxRounds: 2, holdPaths: [] });
});

test('autoMerge: a hold placed while the gate runs, or the pass turned off, means no merge', async () => {
  for (const flip of ['hold', 'disable'] as const) {
    const w = world({ pass: { autoMerge: true } });
    try {
      w.setGateHook(() => {
        if (flip === 'hold') holdJob(URL1, w.env);
        else writeFileSync(join(w.home, 'config.json'), JSON.stringify({ roots: [], projects: { app: { pass: { enabled: false, autoMerge: true } } } }));
      });
      const t = passTicker(w.deps);
      await t.tick(w.env);
      w.runs[0]!.resolve('PASS');
      await t.settled();
      await t.tick(w.env);
      assert.equal(w.merges.length, 0, flip);
      assert.notEqual(w.job().state, 'merged', flip);
    } finally {
      w.cleanup();
    }
  }
});

test('a merge in flight: hold refuses it, and a merging job left by a crash goes back to the gate or to merged', async () => {
  const w = world({ pass: { autoMerge: true } });
  try {
    let release!: () => void;
    const t = passTicker({
      ...w.deps,
      merge: async (url, sha) => {
        w.merges.push([url, sha]);
        assert.equal(w.job().state, 'merging');
        assert.throws(() => holdJob(URL1, w.env), /merge in flight/);
        await new Promise<void>((r) => (release = r));
        return { merged: true };
      },
    });
    await t.tick(w.env);
    w.runs[0]!.resolve('PASS');
    await t.settled();
    const ticking = t.tick(w.env);
    while (release === undefined) await new Promise((r) => setImmediate(r));
    release();
    await ticking;
    assert.equal(w.job().state, 'merged');
  } finally {
    w.cleanup();
  }
  const c = world({ pass: { autoMerge: true } });
  try {
    writeJob({ url: URL1, project: 'app', repo: 'acme/app', number: 7, room: 'total-row', headSha: SHA1, state: 'merging', round: 0, onHold: false, verdicts: [{ sha: SHA1, verdict: 'PASS', at: 1, evidenceDir: '/ev' }], updatedAt: 1 }, c.env);
    const t = passTicker({ ...c.deps, merge: async () => ({ merged: false, error: 'not now' }) });
    c.setGate({ ok: false, failures: [{ fact: 'checks', reason: 'pending', hard: false }] });
    await t.tick(c.env);
    assert.equal(c.job().state, 'verifying', 'an open PR goes back to the gate');
    assert.equal(c.gateCalls.length, 1);
    c.prs.set(URL1, { state: 'MERGED', headRefOid: SHA1 });
    writeJob({ ...c.job(), state: 'merging' }, c.env);
    await t.tick(c.env);
    assert.equal(c.job().state, 'merged');
  } finally {
    c.cleanup();
  }
});

test('a busy room is told again on later ticks; held only after pass.tellMinutes', async () => {
  const w = world();
  try {
    w.setTell({ why: 'another message to it is on its way', transient: true });
    const t = passTicker(w.deps);
    await t.tick(w.env);
    w.runs[0]!.resolve('ISSUES', [{ what: 'w', where: 'x', repro: 'y' }]);
    await t.settled();
    await t.tick(w.env);
    assert.equal(w.job().state, 'issues');
    assert.equal(w.job().toldAt, undefined);
    w.advance(10 * 60_000);
    await t.tick(w.env);
    assert.equal(w.told.length, 2);
    assert.equal(w.job().state, 'issues');
    assert.equal(w.runs.length, 1, 'no new verifier');
    w.setTell(undefined);
    await t.tick(w.env);
    assert.equal(w.told.length, 3);
    assert.ok(w.job().toldAt !== undefined);
    await t.tick(w.env);
    assert.equal(w.told.length, 3, 'told once');
    assert.equal(w.rung.length, 0);
  } finally {
    w.cleanup();
  }
  const h = world();
  try {
    h.setTell({ why: 'it is closing', transient: true });
    const t = passTicker(h.deps);
    await t.tick(h.env);
    h.runs[0]!.resolve('ISSUES', [{ what: 'w', where: 'x', repro: 'y' }]);
    await t.settled();
    await t.tick(h.env);
    h.advance(31 * 60_000);
    await t.tick(h.env);
    assert.equal(h.job().state, 'held');
    assert.match(h.job().holdReason!, /could not tell/);
    assert.equal(h.rung.length, 1);
  } finally {
    h.cleanup();
  }
});

test('a gate waiting on soft facts rings once after pass.gateWaitMinutes and keeps waiting; a wired gate that throws 3 times holds', async () => {
  const w = world();
  try {
    w.setGate({ ok: false, failures: [{ fact: 'checks', reason: 'ci running', hard: false }] });
    const lines: string[] = [];
    const t = passTicker({ ...w.deps, log: (l) => lines.push(l) });
    await t.tick(w.env);
    w.runs[0]!.resolve('PASS');
    await t.settled();
    await t.tick(w.env);
    w.advance(61 * 60_000);
    w.setGate({ ok: false, failures: [{ fact: 'checks', reason: 'no checks ran', hard: false }, { fact: 'threads', reason: '1 unresolved\nreview thread(s)', hard: false }] });
    await t.tick(w.env);
    // Other facts at the same SHA do not ring again.
    w.setGate({ ok: false, failures: [{ fact: 'draft', reason: 'draft', hard: false }] });
    await t.tick(w.env);
    assert.equal(w.job().state, 'verifying');
    assert.equal(w.rung.length, 1);
    assert.match(w.rung[0]!, /the gate is still waiting after 60 minutes: checks: no checks ran; threads: 1 unresolved\?review thread\(s\)$/);
    assert.deepEqual(lines.filter((l) => l.includes('still waiting')), [`maitre: ${w.rung[0]}`]);
  } finally {
    w.cleanup();
  }
  const e = world();
  try {
    const t = passTicker({ ...e.deps, gate: async () => { throw new Error('rules API down'); } });
    await t.tick(e.env);
    e.runs[0]!.resolve('PASS');
    await t.settled();
    await t.tick(e.env);
    await t.tick(e.env);
    assert.equal(e.job().state, 'verifying');
    await t.tick(e.env);
    assert.equal(e.job().state, 'held');
    assert.match(e.job().holdReason!, /rules API down/);
    assert.equal(e.rung.length, 1);
  } finally {
    e.cleanup();
  }
});

test('too little free disk leaves the job queued and rings once', async () => {
  const w = world();
  try {
    w.setFree(5);
    const t = passTicker(w.deps);
    await t.tick(w.env);
    await t.tick(w.env);
    assert.equal(w.job().state, 'queued');
    assert.equal(w.runs.length, 0);
    assert.equal(w.rung.length, 1);
    assert.match(w.rung[0]!, /not enough disk to verify/);
    w.setFree(50);
    await t.tick(w.env);
    assert.equal(w.runs.length, 1);
    await t.stop();
  } finally {
    w.cleanup();
  }
});

test('a project missing from the index is held at the gate, not left waiting', async () => {
  const w = world();
  try {
    const t = passTicker(w.deps);
    await t.tick(w.env);
    writeIndex([], w.env);
    w.runs[0]!.resolve('PASS');
    await t.settled();
    await t.tick(w.env);
    assert.equal(w.job().state, 'held');
    assert.match(w.job().holdReason ?? '', /not in the index/);
    assert.equal(w.gateCalls.length, 0);
  } finally {
    w.cleanup();
  }
});

test('a run live in another process sends the job back to the queue instead of holding it', async () => {
  const w = world();
  try {
    const t = passTicker(w.deps);
    await t.tick(w.env);
    w.runs[0]!.reject(new VerifyLive('a run is live for x at abc1234'));
    await t.settled();
    await t.tick(w.env);
    assert.notEqual(w.job().state, 'held');
    assert.equal(w.rung.length, 0);
    assert.equal(w.runs.length, 2, 'it is verified again on a later tick');
  } finally {
    w.cleanup();
  }
});

test('holdPaths changed while the gate runs stop the merge', async () => {
  const w = world({ pass: { autoMerge: true } });
  try {
    const t = passTicker(w.deps);
    await t.tick(w.env);
    w.setGateHook(() => {
      const cfg = JSON.parse(readFileSync(join(w.home, 'config.json'), 'utf8'));
      cfg.projects.app.pass.holdPaths = ['src/**'];
      writeFileSync(join(w.home, 'config.json'), JSON.stringify(cfg));
    });
    w.runs[0]!.resolve('PASS');
    await t.settled();
    await t.tick(w.env);
    assert.equal(w.merges.length, 0);
    assert.equal(w.job().state, 'verifying');
  } finally {
    w.cleanup();
  }
});

test('a correct room: its job is on hold from the intake, verified on every SHA, held at the gate with the owner reason, and release refuses it', async () => {
  const w = world({ rooms: [{ room: 'correct-x', url: URL1, number: 7, origin: 'correct' }] });
  try {
    assert.equal(CORRECT_HOLD, "a correct PR is the owner's to merge");
    const t = passTicker(w.deps);
    await t.tick(w.env);
    assert.equal(w.job().origin, 'correct');
    assert.equal(w.job().onHold, true);
    assert.equal(w.job().holdReason, CORRECT_HOLD);
    assert.equal(w.runs.length, 1, 'a correct PR is still verified');
    w.runs[0]!.resolve('ISSUES', [{ what: 'w', where: 'f.ts', repro: 'r' }]);
    await t.settled();
    await t.tick(w.env);
    assert.equal(w.job().state, 'issues');
    w.prs.set(URL1, { state: 'OPEN', headRefOid: SHA2 });
    await t.tick(w.env);
    assert.equal(w.job().headSha, SHA2);
    assert.equal(w.runs.length, 2, 'a push re-verifies a correct PR though it is on hold');
    w.runs[1]!.resolve('PASS');
    await t.settled();
    await t.tick(w.env);
    assert.equal(w.job().state, 'held');
    assert.equal(w.job().holdReason, CORRECT_HOLD);
    assert.equal(w.gateCalls.length, 0);
    assert.equal(w.merges.length, 0);
    assert.equal(w.rung.filter((m) => m.includes(CORRECT_HOLD)).length, 1);
    w.prs.set(URL1, { state: 'OPEN', headRefOid: 'c'.repeat(40) });
    await t.tick(w.env);
    w.runs[2]!.resolve('PASS');
    await t.settled();
    await t.tick(w.env);
    assert.equal(w.job().state, 'held');
    assert.equal(w.rung.filter((m) => m.includes(CORRECT_HOLD)).length, 1, 'the same reason rings once per job');
    assert.throws(() => releaseJob(URL1, w.env), /a correct PR is the owner's to merge/);
    holdJob(URL1, w.env);
    assert.throws(() => releaseJob(URL1, w.env), /owner's to merge/);
    assert.equal(w.job().onHold, true);
    await t.stop();
  } finally {
    w.cleanup();
  }
});

test('a merged job keeps the merge commit GitHub reports', async () => {
  const w = world();
  try {
    const t = passTicker(w.deps);
    await t.tick(w.env);
    w.prs.set(URL1, { state: 'MERGED', headRefOid: SHA1, mergeCommit: { oid: SHA2 } });
    await t.tick(w.env);
    assert.equal(w.job().state, 'merged');
    assert.equal(w.job().mergeCommit, SHA2);
    assert.deepEqual(w.ghCalls[0], ['pr', 'view', URL1, '--json', 'state,headRefOid,mergeCommit']);
  } finally {
    w.cleanup();
  }
});
