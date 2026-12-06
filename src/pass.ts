import { mkdirSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { loadConfig, passSettings, readJson, settings, writeJsonAtomic } from './config.js';
import { withFileLock } from './file-lock.js';
import { appendJsonLine } from './jsonl-file.js';
import { maitreHome } from './paths.js';
import { message, shownText } from './pending.js';
import { ownsPr, readPr } from './pr-state.js';
import { ghRunner, limiter, type Gh } from './pr-watch.js';
import { readIndex } from './projects.js';
import { listRooms } from './rooms.js';
import { safeLine } from './text.js';
import { PR_URL, repoOf, runVerify, VerifyCancelled, type Issue, type VerdictValue, type VerifyResult } from './verify.js';

// --- The gate's interface (src/gate.ts). Declared here under the same names until the gate is merged in.
export interface GateCheck { name: string; status: string; conclusion: string | null }
export interface GateFacts {
  url: string; headSha: string; state: string; isDraft: boolean; mergeable: string;
  baseRef: string; projectBase: string;
  verdict?: { verdict: 'PASS' | 'ISSUES' | 'BLOCKED'; sha: string };
  requiredChecks: string[]; checks: GateCheck[];
  unresolvedThreads: number; files: string[]; holdPaths: string[];
  onHold: boolean; enabled: boolean; readErrors: string[];
}
export interface GateFailure { fact: string; reason: string; hard: boolean }
export interface GateResult { ok: boolean; failures: GateFailure[] }
export interface GateInput {
  url: string; repo: string; projectBase: string; holdPaths: string[];
  verdict?: { verdict: 'PASS' | 'ISSUES' | 'BLOCKED'; sha: string }; onHold: boolean; enabled: boolean;
}

export type JobState = 'queued' | 'verifying' | 'issues' | 'ready' | 'merged' | 'held' | 'closed';
const STATES: readonly string[] = ['queued', 'verifying', 'issues', 'ready', 'merged', 'held', 'closed'];
const ENDED: readonly JobState[] = ['merged', 'closed'];

export interface JobVerdict {
  sha: string;
  verdict: VerdictValue;
  at: number;
  evidenceDir: string;
  issues?: Issue[];
  reason?: string;
}

export interface Job {
  url: string;
  project: string;
  repo: string;
  number: number;
  room?: string;
  headSha: string;
  state: JobState;
  round: number;
  // Set by `maitre pass hold`; `held` is the state, which the pass also enters on its own.
  onHold: boolean;
  holdReason?: string;
  // `<sha> <reason>` of every bell rung for this job, so each rings once.
  bellRungFor?: string[];
  verdicts: JobVerdict[];
  updatedAt: number;
}

export interface PassDeps {
  gh?: Gh;
  verify?: (url: string, env: NodeJS.ProcessEnv, opts: { signal: AbortSignal }) => Promise<Pick<VerifyResult, 'verdict' | 'evidenceDir'>>;
  gate?: (input: GateInput, gh: Gh) => Promise<GateResult>;
  merge?: (url: string, sha: string, gh: Gh) => Promise<{ merged: boolean; error?: string }>;
  // Wakes the room if needed and delivers one line; undefined once delivered, else why not.
  tell?: (room: string, text: string, env: NodeJS.ProcessEnv) => Promise<string | undefined>;
  ring?: (message: string) => void;
  log?: (line: string) => void;
  now?: () => number;
}

export interface PassTicker {
  tick(env: NodeJS.ProcessEnv): Promise<void>;
  // Resolves once the verifiers that already ended are recorded as finished (for tests).
  settled(): Promise<void>;
  // Cancels the running verifiers and waits for them.
  stop(): Promise<void>;
}

const LOG_LINE_BYTES = 16 * 1024;
const LOG_ROTATE_BYTES = 1024 * 1024;
const TELL_MAX = 1500;
const RUNG_MAX = 50;

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const sha7 = (s: string) => s.slice(0, 7);

function passDir(env: NodeJS.ProcessEnv): string {
  return join(maitreHome(env), 'state', 'pass');
}

export function jobFile(project: string, number: number, env: NodeJS.ProcessEnv = process.env): string {
  return join(passDir(env), project, `${number}.json`);
}

export function passLog(env: NodeJS.ProcessEnv = process.env): string {
  return join(maitreHome(env), 'state', 'pass.log');
}

function parseJob(raw: unknown): Job | undefined {
  if (!isObject(raw)) return undefined;
  const { url, project, repo, number, headSha, state, round, onHold, verdicts, updatedAt } = raw;
  if (typeof url !== 'string' || typeof project !== 'string' || typeof repo !== 'string' || !Number.isInteger(number)) return undefined;
  if (typeof headSha !== 'string' || typeof state !== 'string' || !STATES.includes(state) || !Number.isInteger(round)) return undefined;
  if (typeof onHold !== 'boolean' || !Array.isArray(verdicts) || typeof updatedAt !== 'number') return undefined;
  return raw as unknown as Job;
}

export function readJob(project: string, number: number, env: NodeJS.ProcessEnv = process.env): Job | undefined {
  try {
    return parseJob(readJson(jobFile(project, number, env)));
  } catch {
    return undefined;
  }
}

export function listJobs(env: NodeJS.ProcessEnv = process.env): Job[] {
  const jobs: Job[] = [];
  let projects: string[];
  try {
    projects = readdirSync(passDir(env), { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name);
  } catch {
    return [];
  }
  for (const project of projects) {
    let names: string[];
    try {
      names = readdirSync(join(passDir(env), project));
    } catch {
      continue;
    }
    for (const name of names) {
      const m = /^(\d+)\.json$/.exec(name);
      const job = m === null ? undefined : readJob(project, Number(m[1]), env);
      if (job !== undefined && job.project === project && job.number === Number(m![1])) jobs.push(job);
    }
  }
  return jobs.sort((a, b) => a.updatedAt - b.updatedAt);
}

function logTransition(from: Job | undefined, to: Job, env: NodeJS.ProcessEnv): void {
  if (from?.state === to.state && from.headSha === to.headSha) return;
  try {
    appendJsonLine(
      passLog(env),
      {
        ts: to.updatedAt,
        url: to.url,
        project: to.project,
        number: to.number,
        ...(from !== undefined ? { from: from.state } : {}),
        to: to.state,
        sha: to.headSha,
        round: to.round,
        ...(to.state === 'held' && to.holdReason !== undefined ? { reason: to.holdReason } : {}),
      },
      { names: { line: 'pass.log', file: 'pass.log' }, writeLineBytes: LOG_LINE_BYTES, rotateBytes: LOG_ROTATE_BYTES },
    );
  } catch {
    // a full disk must not stop the pass
  }
}

export function writeJob(job: Job, env: NodeJS.ProcessEnv = process.env): void {
  writeJsonAtomic(jobFile(job.project, job.number, env), job);
}

// Read, changed and written under the record's lock; `fn` returns undefined to leave it as it is.
function patchJob(project: string, number: number, fn: (job: Job | undefined) => Job | undefined, env: NodeJS.ProcessEnv, now: number): Job | undefined {
  const file = jobFile(project, number, env);
  mkdirSync(join(passDir(env), project), { recursive: true, mode: 0o700 });
  return withFileLock(`${file}.lock`, () => {
    const before = readJob(project, number, env);
    const after = fn(before === undefined ? undefined : structuredClone(before));
    if (after === undefined) return undefined;
    after.updatedAt = now;
    writeJob(after, env);
    logTransition(before, after, env);
    return after;
  });
}

const normUrl = (url: string) => url.replace(/\/$/, '');

function findJob(url: string, env: NodeJS.ProcessEnv): Job {
  const want = normUrl(url);
  const job = listJobs(env).find((j) => normUrl(j.url) === want);
  if (job === undefined) throw new Error(`no pass job for ${url}`);
  return job;
}

const passAtHead = (j: Job): boolean => {
  const last = j.verdicts.at(-1);
  return last !== undefined && last.verdict === 'PASS' && last.sha === j.headSha;
};

export function holdJob(url: string, env: NodeJS.ProcessEnv = process.env): Job {
  const job = findJob(url, env);
  const after = patchJob(job.project, job.number, (j) => (j === undefined ? undefined : { ...j, onHold: true, ...(ENDED.includes(j.state) ? {} : { state: 'held', holdReason: 'held by hand' }) }), env, Date.now());
  return after ?? job;
}

// A released job goes back to the gate when its last verdict is a PASS at its head, else to the queue.
export function releaseJob(url: string, env: NodeJS.ProcessEnv = process.env): Job {
  const job = findJob(url, env);
  const after = patchJob(
    job.project,
    job.number,
    (j) => {
      if (j === undefined) return undefined;
      const next: Job = { ...j, onHold: false };
      if (j.state === 'held') {
        next.state = passAtHead(j) ? 'verifying' : 'queued';
        next.round = 0;
        delete next.holdReason;
      }
      return next;
    },
    env,
    Date.now(),
  );
  return after ?? job;
}

// One line per open job: project, number, state, round, short SHA and the hold reason.
export function formatStatus(jobs: Job[]): string[] {
  const open = jobs.filter((j) => !ENDED.includes(j.state)).sort((a, b) => a.project.localeCompare(b.project) || a.number - b.number);
  if (open.length === 0) return ['no open pass jobs'];
  return open.map((j) => [safeLine(j.project), `#${j.number}`, j.state, `round ${j.round}`, sha7(safeLine(j.headSha)), ...(j.state === 'held' && j.holdReason !== undefined ? [safeLine(j.holdReason)] : [])].join(' '));
}

function issuesLine(job: Job, v: JobVerdict, maxRounds: number): string {
  const issues = (v.issues ?? []).map((i) => `${safeLine(i.what)} (${safeLine(i.where)})`).join('; ');
  const head = `maître pass (ISSUES, round ${job.round} of ${maxRounds}): the verifier found issues in ${job.url} at ${sha7(v.sha)}: `;
  const tail = `. Evidence and repro steps: ${v.evidenceDir}. Fix them and push.`;
  return head + shownText(issues === '' ? 'see the evidence' : issues, Math.max(80, TELL_MAX - head.length - tail.length)) + tail;
}

const notWired = (): never => {
  throw new Error('gate not wired yet');
};

interface Live {
  sha: string;
  ac: AbortController;
  done: Promise<void>;
}

type Finished = { key: string; live: Live } & ({ result: Pick<VerifyResult, 'verdict' | 'evidenceDir'> } | { error: unknown });

export function passTicker(deps: PassDeps = {}): PassTicker {
  const verify = deps.verify ?? ((url, env, o) => runVerify(url, env, { signal: o.signal }));
  const gate = deps.gate ?? notWired;
  const merge = deps.merge ?? notWired;
  const ring = deps.ring ?? (() => {});
  const log = deps.log ?? ((l) => console.error(l));
  const tell = deps.tell ?? (async () => 'no way to tell a room was given');
  const clock = deps.now ?? Date.now;
  const runs = new Map<string, Live>();
  const finished: Finished[] = [];
  const said = new Set<string>();
  const once = (line: string) => {
    if (said.has(line)) return;
    said.add(line);
    log(line);
  };
  const keyOf = (j: Pick<Job, 'project' | 'number'>) => `${j.project}/${j.number}`;

  const cancel = (key: string) => {
    const live = runs.get(key);
    if (live === undefined) return;
    live.ac.abort();
    runs.delete(key);
  };

  const tick = async (env: NodeJS.ProcessEnv): Promise<void> => {
    const cfg = loadConfig(env);
    const enabled = new Map<string, ReturnType<typeof passSettings>['pass']>();
    for (const name of Object.keys(cfg.projects)) {
      const { pass, warnings } = passSettings(cfg, name);
      for (const w of warnings) once(`maitre: warning: ${w}`);
      if (pass.enabled) enabled.set(name, pass);
    }
    const settingsOf = (project: string) => enabled.get(project) ?? { ...passSettings(cfg, project).pass, enabled: false };
    if (enabled.size === 0 && finished.length === 0 && listJobs(env).every((j) => ENDED.includes(j.state))) return;

    const s = settings(env);
    const limit = limiter(4);
    const call = deps.gh ?? ghRunner(env);
    const gh: Gh = (args, cwd) => limit(() => call(args, cwd));
    const home = maitreHome(env);
    mkdirSync(home, { recursive: true, mode: 0o700 });
    const now = clock();
    const patch = (j: Pick<Job, 'project' | 'number'>, fn: (job: Job) => Job | undefined) =>
      patchJob(j.project, j.number, (x) => (x === undefined ? undefined : fn(x)), env, now);
    const ringFor = (job: Job, reason: string) => {
      const key = `${job.headSha} ${reason}`;
      if (job.bellRungFor?.includes(key)) return;
      patch(job, (j) => ({ ...j, bellRungFor: [...(j.bellRungFor ?? []), key].slice(-RUNG_MAX) }));
      try {
        ring(`pass: ${job.project} #${job.number}: ${shownText(reason, 200)}`);
      } catch {
        // best effort
      }
    };
    const hold = (job: Job, reason: string) => {
      const after = patch(job, (j) => ({ ...j, state: 'held', holdReason: reason }));
      if (after !== undefined) ringFor(after, reason);
    };
    const view = async (url: string): Promise<{ state: string; headRefOid: string }> => {
      const out = JSON.parse(await gh(['pr', 'view', url, '--json', 'state,headRefOid'], home)) as unknown;
      if (!isObject(out) || typeof out.state !== 'string' || typeof out.headRefOid !== 'string') throw new Error('gh pr view: unexpected output');
      return { state: out.state, headRefOid: out.headRefOid };
    };

    // 1. Verdicts that came in since the last tick.
    for (const f of finished.splice(0)) {
      if (f.live.ac.signal.aborted || runs.get(f.key) !== f.live) continue;
      runs.delete(f.key);
      const [project, n] = [f.key.slice(0, f.key.lastIndexOf('/')), Number(f.key.slice(f.key.lastIndexOf('/') + 1))];
      const job = readJob(project, n, env);
      if (job === undefined || job.state !== 'verifying' || job.headSha !== f.live.sha) continue;
      if ('error' in f) {
        if (f.error instanceof VerifyCancelled) continue;
        hold(job, `the verifier failed: ${message(f.error)}`);
        continue;
      }
      const v = f.result.verdict;
      if (v.verdict !== 'BLOCKED' && v.sha !== job.headSha) {
        patch(job, (j) => (j.state === 'verifying' ? { ...j, state: 'queued' } : undefined));
        continue;
      }
      const verdict: JobVerdict = {
        sha: job.headSha,
        verdict: v.verdict,
        at: now,
        evidenceDir: f.result.evidenceDir,
        ...(v.issues.length > 0 ? { issues: v.issues } : {}),
        ...(v.reason !== undefined ? { reason: v.reason } : {}),
      };
      const maxRounds = settingsOf(project).maxRounds;
      const after = patch(job, (j) => {
        if (j.state !== 'verifying' || j.headSha !== f.live.sha) return undefined;
        return { ...j, verdicts: [...j.verdicts, verdict], round: v.verdict === 'ISSUES' ? j.round + 1 : j.round };
      });
      if (after === undefined) continue;
      if (v.verdict === 'BLOCKED') hold(after, `BLOCKED: ${v.reason ?? 'the verifier could not tell'}`);
      else if (v.verdict === 'ISSUES') {
        if (after.round > maxRounds) hold(after, `ISSUES after ${maxRounds} rounds`);
        else if (after.room === undefined) hold(after, 'ISSUES, and no room to tell');
        else {
          let why: string | undefined;
          try {
            why = await tell(after.room, issuesLine(after, verdict, maxRounds), env);
          } catch (err) {
            why = message(err);
          }
          if (why === undefined) patch(after, (j) => (j.state === 'verifying' && j.headSha === after.headSha ? { ...j, state: 'issues' } : undefined));
          else hold(after, `ISSUES, and could not tell ${after.room}: ${why}`);
        }
      }
      // PASS: the job stays `verifying` with a PASS at its head, which sends it to the gate below.
    }

    // 2. Intake: the open PR of each room of an enabled project.
    if (enabled.size > 0) {
      for (const rec of listRooms(env)) {
        if (typeof rec.project !== 'string' || !enabled.has(rec.project) || rec.closedBy !== undefined || rec.kind !== 'code') continue;
        const pr = readPr(rec.room, env);
        if (pr === undefined || pr.state !== 'OPEN' || !PR_URL.test(pr.url) || typeof rec.branch !== 'string' || !ownsPr({ branch: rec.branch, createdAt: rec.createdAt }, pr)) continue;
        const repo = repoOf(pr.url);
        if (repo === undefined || readJob(rec.project, pr.number, env) !== undefined) continue;
        let head: { state: string; headRefOid: string };
        try {
          head = await view(pr.url);
        } catch (err) {
          once(`maitre: pass: could not read ${pr.url}: ${message(err)}`);
          continue;
        }
        if (head.state !== 'OPEN') continue;
        const project = rec.project;
        patchJob(project, pr.number, (j) => j ?? { url: pr.url, project, repo, number: pr.number, room: rec.room, headSha: head.headRefOid, state: 'queued', round: 0, onHold: false, verdicts: [], updatedAt: now }, env, now);
      }
    }

    // 3. Refresh every open job from GitHub.
    const open = listJobs(env).filter((j) => !ENDED.includes(j.state));
    await Promise.all(
      open.map(async (job) => {
        let head: { state: string; headRefOid: string };
        try {
          head = await view(job.url);
        } catch (err) {
          once(`maitre: pass: could not read ${job.url}: ${message(err)}`);
          return;
        }
        patch(job, (j) => {
          if (ENDED.includes(j.state)) return undefined;
          if (head.state === 'MERGED') return { ...j, state: 'merged' };
          if (head.state === 'CLOSED') return { ...j, state: 'closed' };
          if (head.headRefOid === j.headSha) return undefined;
          return { ...j, headSha: head.headRefOid, ...(j.onHold ? {} : { state: 'queued' as const }) };
        });
      }),
    );

    // A run whose job moved on (a new SHA, a hold, an end) is cancelled; a job left verifying with no run
    // (the lounge restarted) and no PASS at its head is queued again.
    for (const [key, live] of [...runs]) {
      const [project, n] = [key.slice(0, key.lastIndexOf('/')), Number(key.slice(key.lastIndexOf('/') + 1))];
      const j = readJob(project, n, env);
      if (j === undefined || j.state !== 'verifying' || j.headSha !== live.sha) cancel(key);
    }
    for (const job of listJobs(env)) {
      if (job.state === 'verifying' && !runs.has(keyOf(job)) && !passAtHead(job)) patch(job, (j) => (j.state === 'verifying' && !passAtHead(j) ? { ...j, state: 'queued' } : undefined));
    }

    // 4. The gate, for each job with a PASS at its head and no run.
    for (const job of listJobs(env)) {
      if (job.state !== 'verifying' || runs.has(keyOf(job)) || !passAtHead(job)) continue;
      const ps = settingsOf(job.project);
      const projectBase = readIndex(env).find((p) => p.name === job.project)?.base ?? '';
      let result: GateResult;
      try {
        result = await gate({ url: job.url, repo: job.repo, projectBase, holdPaths: ps.holdPaths, verdict: { verdict: 'PASS', sha: job.headSha }, onHold: job.onHold, enabled: ps.enabled }, gh);
      } catch (err) {
        once(`maitre: pass: gate: ${message(err)}`);
        continue;
      }
      const hard = result.failures.filter((x) => x.hard);
      if (!result.ok && hard.length === 0) continue;
      if (!result.ok) {
        hold(job, hard.map((x) => `${x.fact}: ${x.reason}`).join('; '));
        continue;
      }
      if (!ps.autoMerge) {
        const after = patch(job, (j) => (j.state === 'verifying' && j.headSha === job.headSha ? { ...j, state: 'ready' } : undefined));
        if (after !== undefined) ringFor(after, 'would merge');
        continue;
      }
      let merged: { merged: boolean; error?: string };
      try {
        merged = await merge(job.url, job.headSha, gh);
      } catch (err) {
        merged = { merged: false, error: message(err) };
      }
      if (merged.merged) patch(job, (j) => ({ ...j, state: 'merged' }));
      else hold(job, `the merge failed: ${merged.error ?? 'unknown error'}`);
    }

    // 5. Verifiers for queued jobs of enabled projects, oldest first, while a slot is free.
    for (const job of listJobs(env)) {
      if (runs.size >= s.verifiers) break;
      if (job.state !== 'queued' || !enabled.has(job.project) || runs.has(keyOf(job))) continue;
      const after = patch(job, (j) => (j.state === 'queued' && j.headSha === job.headSha ? { ...j, state: 'verifying' } : undefined));
      if (after === undefined) continue;
      const key = keyOf(after);
      const ac = new AbortController();
      const live: Live = { sha: after.headSha, ac, done: Promise.resolve() };
      live.done = verify(after.url, env, { signal: ac.signal }).then(
        (result) => void finished.push({ key, live, result }),
        (error: unknown) => void finished.push({ key, live, error }),
      );
      runs.set(key, live);
    }
  };

  return {
    tick,
    async settled() {
      await new Promise((r) => setImmediate(r));
    },
    async stop() {
      const live = [...runs.values()];
      for (const key of [...runs.keys()]) cancel(key);
      await Promise.all(live.map((l) => l.done));
    },
  };
}
