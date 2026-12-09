import { mkdirSync, readdirSync, statfsSync } from 'node:fs';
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
import { liveRun, PR_URL, repoOf, runDirOf, runVerify, VerifyCancelled, VerifyLive, type Issue, type VerdictValue, type VerifyResult } from './verify.js';

import { evaluateGate, mergePr, readGateFacts, type GateResult } from './gate.js';

export type { GateCheck, GateFacts, GateFailure, GateResult } from './gate.js';
export type GateInput = Parameters<typeof readGateFacts>[0];

export type JobState = 'queued' | 'verifying' | 'issues' | 'ready' | 'merging' | 'merged' | 'held' | 'closed';
const STATES: readonly string[] = ['queued', 'verifying', 'issues', 'ready', 'merging', 'merged', 'held', 'closed'];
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
  // From a room opened by `maitre correct`: on hold for good, never merged by the pass.
  origin?: 'correct';
  headSha: string;
  // The squash or merge commit GitHub reports once the PR is merged.
  mergeCommit?: string;
  state: JobState;
  round: number;
  // Set by `maitre pass hold`; `held` is the state, which the pass also enters on its own.
  onHold: boolean;
  holdReason?: string;
  // `<sha> <reason>` of every bell rung for this job, so each rings once.
  bellRungFor?: string[];
  verdicts: JobVerdict[];
  // In `issues`: when the room was told, and since when telling it has failed.
  toldAt?: number;
  tellSince?: number;
  // With a PASS at its head: since when the gate has waited on soft facts, and how many gate runs in a row threw.
  gateWaitSince?: number;
  // What it waited on at the last gate run.
  gateWaitFor?: string;
  // The head SHA whose room was asked to rebase on a conflict with the base.
  rebaseToldFor?: string;
  gateErrors?: number;
  updatedAt: number;
}

export interface PassDeps {
  gh?: Gh;
  verify?: (url: string, env: NodeJS.ProcessEnv, opts: { signal: AbortSignal }) => Promise<Pick<VerifyResult, 'verdict' | 'evidenceDir'>>;
  gate?: (input: GateInput, gh: Gh) => Promise<GateResult>;
  // Must merge only at `sha` (`gh pr merge --match-head-commit <sha>`), so a push since the gate makes it fail.
  merge?: (url: string, sha: string, gh: Gh, base: string) => Promise<{ merged: boolean; error?: string }>;
  // Wakes the room if needed and delivers one line; undefined once delivered, else why not and whether a
  // later try may work (a busy room, a draft in its input) or not (no way to wake it, it needs the person).
  tell?: (room: string, text: string, env: NodeJS.ProcessEnv) => Promise<{ why: string; transient: boolean } | undefined>;
  // Free space in GB on the filesystem of $MAITRE_HOME.
  freeGb?: (home: string) => number;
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
const GATE_ERRORS_MAX = 3;
// The day the pass began to adopt PRs on any branch: older ones left open are never adopted.
const LIST_SINCE = Date.parse('2026-12-09T00:00:00Z');
export const CORRECT_HOLD = "a correct PR is the owner's to merge";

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

const verifierPid = (j: Job, env: NodeJS.ProcessEnv) => liveRun(join(runDirOf(maitreHome(env), j.project, j.number, j.headSha), '.pid'));

export function holdJob(url: string, env: NodeJS.ProcessEnv = process.env): Job {
  const job = findJob(url, env);
  const after = patchJob(
    job.project,
    job.number,
    (j) => {
      if (j === undefined) return undefined;
      if (j.state === 'merging') throw new Error(`merge in flight for ${url}`);
      return { ...j, onHold: true, ...(ENDED.includes(j.state) ? {} : { state: 'held', holdReason: 'held by hand' }) };
    },
    env,
    Date.now(),
  );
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
      if (j.origin === 'correct') throw new Error(`${CORRECT_HOLD}: ${url}`);
      const next: Job = { ...j, onHold: false };
      if (j.state === 'held') {
        next.state = passAtHead(j) ? 'verifying' : 'queued';
        next.round = 0;
        delete next.holdReason;
      } else if (j.state === 'verifying' && !passAtHead(j) && verifierPid(j, env) === undefined) next.state = 'queued';
      return next;
    },
    env,
    Date.now(),
  );
  return after ?? job;
}

// `verifying` covers a running verifier and a PASS waiting at the gate: the record is checked against the
// processes, so a job nothing works on shows as such.
function verifyingDetail(j: Job, env: NodeJS.ProcessEnv, now: number): string {
  if (passAtHead(j)) {
    if (j.gateWaitSince === undefined) return 'PASS, at the gate';
    const waited = `PASS, at the gate for ${Math.round((now - j.gateWaitSince) / 60_000)} min`;
    return j.gateWaitFor === undefined ? waited : `${waited}: ${shownText(j.gateWaitFor, 200)}`;
  }
  const pid = verifierPid(j, env);
  return pid === undefined ? 'no verifier process: the lounge queues it again on its next tick' : `verifier running (pid ${pid})`;
}

// One line per open job: project, number, state, round, short SHA and why it is where it is.
export function formatStatus(jobs: Job[], env: NodeJS.ProcessEnv = process.env, now = Date.now()): string[] {
  const open = jobs.filter((j) => !ENDED.includes(j.state)).sort((a, b) => a.project.localeCompare(b.project) || a.number - b.number);
  if (open.length === 0) return ['no open pass jobs'];
  return open.map((j) => [safeLine(j.project), `#${j.number}`, j.state, `round ${j.round}`, sha7(safeLine(j.headSha)), ...(j.state === 'held' && j.holdReason !== undefined ? [safeLine(j.holdReason)] : []), ...(j.state === 'verifying' ? [verifyingDetail(j, env, now)] : [])].join(' '));
}

function issuesLine(job: Job, v: JobVerdict, maxRounds: number): string {
  const issues = (v.issues ?? []).map((i) => `${safeLine(i.what)} (${safeLine(i.where)})`).join('; ');
  const head = `maître pass (ISSUES, round ${job.round} of ${maxRounds}): the verifier found issues in ${job.url} at ${sha7(v.sha)}: `;
  const tail = `. Evidence and repro steps: ${v.evidenceDir}. Fix them and push.`;
  return head + shownText(issues === '' ? 'see the evidence' : issues, Math.max(80, TELL_MAX - head.length - tail.length)) + tail;
}

const realGate = async (input: GateInput, gh: Gh): Promise<GateResult> => evaluateGate(await readGateFacts(input, gh));

interface Live {
  sha: string;
  ac: AbortController;
  done: Promise<void>;
}

type Finished = { key: string; live: Live } & ({ result: Pick<VerifyResult, 'verdict' | 'evidenceDir'> } | { error: unknown });

export function passTicker(deps: PassDeps = {}): PassTicker {
  const verify = deps.verify ?? ((url, env, o) => runVerify(url, env, { signal: o.signal }));
  const gate = deps.gate ?? realGate;
  const merge = deps.merge ?? mergePr;
  const ring = deps.ring ?? (() => {});
  const log = deps.log ?? ((l) => console.error(l));
  const tell = deps.tell ?? (async () => ({ why: 'no way to tell a room was given', transient: false }));
  const freeGb = deps.freeGb ?? ((home: string) => {
    const st = statfsSync(home);
    return (st.bavail * st.bsize) / 1e9;
  });
  let diskRung = false;
  const merging = new Set<string>();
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
    // `reason` is what rings once per SHA; `shown` may carry details that change between ticks. Returns the line rung.
    const ringFor = (job: Job, reason: string, shown = reason): string | undefined => {
      const key = `${job.headSha} ${reason}`;
      if (job.bellRungFor?.includes(key)) return undefined;
      patch(job, (j) => ({ ...j, bellRungFor: [...(j.bellRungFor ?? []), key].slice(-RUNG_MAX) }));
      const line = `pass: ${job.project} #${job.number}: ${shownText(shown, 200)}`;
      try {
        ring(line);
      } catch {
        // best effort
      }
      return line;
    };
    const hold = (job: Job, reason: string) => {
      const after = patch(job, (j) => ({ ...j, state: 'held', holdReason: reason }));
      if (after !== undefined) ringFor(after, reason);
    };
    const view = async (url: string): Promise<{ state: string; headRefOid: string; mergeCommit?: string }> => {
      const out = JSON.parse(await gh(['pr', 'view', url, '--json', 'state,headRefOid,mergeCommit'], home)) as unknown;
      if (!isObject(out) || typeof out.state !== 'string' || typeof out.headRefOid !== 'string') throw new Error('gh pr view: unexpected output');
      const oid = isObject(out.mergeCommit) && typeof out.mergeCommit.oid === 'string' ? out.mergeCommit.oid : undefined;
      return { state: out.state, headRefOid: out.headRefOid, ...(oid !== undefined ? { mergeCommit: oid } : {}) };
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
        if (f.error instanceof VerifyLive) {
          once(`maitre: pass: ${message(f.error)}; ${job.url} waits for it`);
          patch(job, (j) => (j.state === 'verifying' && j.headSha === job.headSha ? { ...j, state: 'queued' } : undefined));
          continue;
        }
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
        else
          patch(after, (j) => {
            if (j.state !== 'verifying' || j.headSha !== after.headSha) return undefined;
            const next: Job = { ...j, state: 'issues', tellSince: now };
            delete next.toldAt;
            return next;
          });
      }
      // PASS: the job stays `verifying` with a PASS at its head, which sends it to the gate below.
    }

    // The rooms of jobs at `issues` not told yet: a refusal that may pass (a busy room) is tried again on the
    // next ticks, up to pass.tellMinutes; one that cannot (no way to wake it) holds at once.
    for (const job of listJobs(env)) {
      if (job.state !== 'issues' || job.toldAt !== undefined || job.room === undefined) continue;
      const last = job.verdicts.at(-1);
      if (last === undefined) continue;
      let failed: { why: string; transient: boolean } | undefined;
      try {
        failed = await tell(job.room, issuesLine(job, last, settingsOf(job.project).maxRounds), env);
      } catch (err) {
        failed = { why: message(err), transient: true };
      }
      if (failed === undefined) {
        patch(job, (j) => (j.state === 'issues' && j.headSha === job.headSha ? { ...j, toldAt: now } : undefined));
        continue;
      }
      if (!failed.transient || now - (job.tellSince ?? now) >= s.tellMs) hold(job, `ISSUES, and could not tell ${job.room}: ${failed.why}`);
      else once(`maitre: pass: could not tell ${job.room} yet: ${failed.why}`);
    }

    // 2. Intake: the open PR of each room of an enabled project, then the user's own open PRs on any branch.
    if (enabled.size > 0) {
      const rooms = listRooms(env).filter((r) => typeof r.project === 'string' && enabled.has(r.project) && r.closedBy === undefined && r.kind === 'code');
      const correctOf = (rec: (typeof rooms)[number] | undefined) => (rec?.origin === 'correct' ? { origin: 'correct' as const, onHold: true, holdReason: CORRECT_HOLD } : { onHold: false });
      for (const rec of rooms) {
        const pr = readPr(rec.room, env);
        if (pr === undefined || pr.state !== 'OPEN' || !PR_URL.test(pr.url) || typeof rec.branch !== 'string' || !ownsPr({ branch: rec.branch, createdAt: rec.createdAt }, pr)) continue;
        const repo = repoOf(pr.url);
        if (repo === undefined) continue;
        const known = readJob(rec.project!, pr.number, env);
        // A job adopted from the PR list before the room's pr.json was written: the room owns it now.
        if (known !== undefined) {
          if (known.room === undefined && !ENDED.includes(known.state)) patch(known, (j) => (j.room !== undefined ? undefined : { ...j, room: rec.room, ...(rec.origin === 'correct' ? correctOf(rec) : {}) }));
          continue;
        }
        let head: { state: string; headRefOid: string };
        try {
          head = await view(pr.url);
        } catch (err) {
          once(`maitre: pass: could not read ${pr.url}: ${message(err)}`);
          continue;
        }
        if (head.state !== 'OPEN') continue;
        const project = rec.project!;
        patchJob(project, pr.number, (j) => j ?? { url: pr.url, project, repo, number: pr.number, room: rec.room, headSha: head.headRefOid, state: 'queued', round: 0, ...correctOf(rec), verdicts: [], updatedAt: now }, env, now);
      }

      // Only PRs the gh user opened against the project's base since LIST_SINCE: the pass never merges
      // someone else's PR, nor one left open from before it adopted PRs on any branch.
      const index = readIndex(env);
      for (const project of enabled.keys()) {
        const p = index.find((x) => x.name === project);
        const repo = p?.remote === undefined ? undefined : repoOf(p.remote);
        if (p === undefined || repo === undefined) continue;
        let listed: unknown;
        try {
          listed = JSON.parse(await gh(['pr', 'list', '-R', repo, '--author', '@me', '--state', 'open', '--limit', '100', '--json', 'url,number,headRefName,headRefOid,baseRefName,createdAt'], home));
        } catch (err) {
          once(`maitre: pass: could not list the PRs of ${repo}: ${message(err)}`);
          continue;
        }
        for (const pr of Array.isArray(listed) ? listed : []) {
          if (!isObject(pr) || typeof pr.url !== 'string' || !PR_URL.test(pr.url) || repoOf(pr.url) !== repo || !Number.isInteger(pr.number)) continue;
          if (typeof pr.headRefOid !== 'string' || pr.baseRefName !== p.base || !(Date.parse(String(pr.createdAt)) >= LIST_SINCE)) continue;
          const number = pr.number as number;
          if (readJob(project, number, env) !== undefined) continue;
          // A room on that branch owns it, even before its pr.json is written; a correct room's PR stays held.
          const rec = rooms.find((r) => r.project === project && r.branch === pr.headRefName);
          const url = pr.url;
          const headSha = pr.headRefOid;
          patchJob(project, number, (j) => j ?? { url, project, repo, number, ...(rec !== undefined ? { room: rec.room } : {}), headSha, state: 'queued', round: 0, ...correctOf(rec), verdicts: [], updatedAt: now }, env, now);
        }
      }
    }

    // 3. Refresh every open job from GitHub.
    const open = listJobs(env).filter((j) => !ENDED.includes(j.state));
    await Promise.all(
      open.map(async (job) => {
        let head: { state: string; headRefOid: string; mergeCommit?: string };
        try {
          head = await view(job.url);
        } catch (err) {
          once(`maitre: pass: could not read ${job.url}: ${message(err)}`);
          return;
        }
        patch(job, (j) => {
          if (ENDED.includes(j.state)) return undefined;
          if (head.state === 'MERGED') return { ...j, state: 'merged', ...(head.mergeCommit !== undefined ? { mergeCommit: head.mergeCommit } : {}) };
          if (head.state === 'CLOSED') return { ...j, state: 'closed' };
          if (head.headRefOid === j.headSha) {
            // A merge that was in flight when the lounge stopped: the PR is still open, so back to the gate.
            return j.state === 'merging' && !merging.has(keyOf(j)) ? { ...j, state: 'verifying' } : undefined;
          }
          // A correct job is on hold for good, yet each push is verified again.
          const next: Job = { ...j, headSha: head.headRefOid, ...(j.onHold && j.origin !== 'correct' ? {} : { state: 'queued' as const }) };
          delete next.gateWaitSince;
          delete next.gateWaitFor;
          delete next.gateErrors;
          return next;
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
      if (job.origin === 'correct') {
        // Rung once per job, not once per SHA: the reason never changes.
        const rungBefore = job.bellRungFor?.some((k) => k.endsWith(` ${CORRECT_HOLD}`)) === true;
        if (rungBefore) patch(job, (j) => ({ ...j, state: 'held', holdReason: CORRECT_HOLD }));
        else hold(job, CORRECT_HOLD);
        continue;
      }
      const ps = settingsOf(job.project);
      const projectBase = readIndex(env).find((p) => p.name === job.project)?.base ?? '';
      if (projectBase === '') {
        hold(job, `project ${job.project} is not in the index; run maitre index`);
        continue;
      }
      let result: GateResult;
      try {
        result = await gate({ url: job.url, repo: job.repo, projectBase, holdPaths: ps.holdPaths, verdict: { verdict: 'PASS', sha: job.headSha }, onHold: job.onHold, enabled: ps.enabled }, gh);
      } catch (err) {
        const after = patch(job, (j) => (j.state === 'verifying' && j.headSha === job.headSha ? { ...j, gateErrors: (j.gateErrors ?? 0) + 1 } : undefined));
        if (after !== undefined && (after.gateErrors ?? 0) >= GATE_ERRORS_MAX) hold(after, `the gate failed ${GATE_ERRORS_MAX} times in a row: ${message(err)}`);
        else once(`maitre: pass: gate: ${message(err)}`);
        continue;
      }
      const hard = result.failures.filter((x) => x.hard);
      const conflict = result.failures.some((x) => x.fact === 'mergeable' && /CONFLICTING/.test(x.reason));
      if (conflict && hard.length === 0 && job.room !== undefined && job.rebaseToldFor !== job.headSha) {
        const text = `maître pass: ${job.url} conflicts with ${projectBase}. Rebase the branch on origin/${projectBase} (or merge it in), fix the conflicts, run the tests the change reaches, and push.`;
        let failed: { why: string; transient: boolean } | undefined;
        try {
          failed = await tell(job.room, text, env);
        } catch (err) {
          failed = { why: message(err), transient: true };
        }
        if (failed === undefined) patch(job, (j) => (j.headSha === job.headSha ? { ...j, rebaseToldFor: job.headSha } : undefined));
        else once(`maitre: pass: could not ask ${job.room} to rebase yet: ${failed.why}`);
      }
      if (!result.ok && hard.length === 0) {
        const after = patch(job, (j) => (j.state === 'verifying' && j.headSha === job.headSha ? { ...j, gateWaitSince: j.gateWaitSince ?? now, gateWaitFor: result.failures.map((x) => `${x.fact}: ${x.reason}`).join('; '), gateErrors: 0 } : undefined));
        if (after !== undefined && now - (after.gateWaitSince ?? now) >= s.gateWaitMs) {
          const waiting = `the gate is still waiting after ${Math.round(s.gateWaitMs / 60_000)} minutes`;
          const line = ringFor(after, waiting, `${waiting}: ${result.failures.map((x) => `${x.fact}: ${x.reason}`).join('; ')}`);
          if (line !== undefined) log(`maitre: ${line}`);
        }
        continue;
      }
      if (!result.ok) {
        hold(job, hard.map((x) => `${x.fact}: ${x.reason}`).join('; '));
        continue;
      }
      if (!ps.autoMerge) {
        const after = patch(job, (j) => (j.state === 'verifying' && j.headSha === job.headSha ? { ...j, state: 'ready' } : undefined));
        if (after !== undefined) ringFor(after, 'would merge');
        continue;
      }
      // The kill switch: the record and the config are read again from disk under the lock, so a hold or the
      // pass turned off while the gate ran stops the merge. `merging` makes a later hold refuse.
      const claimed = patchJob(
        job.project,
        job.number,
        (j) => {
          if (j === undefined || j.state !== 'verifying' || j.headSha !== job.headSha || !passAtHead(j) || j.onHold) return undefined;
          const now2 = passSettings(loadConfig(env), j.project).pass;
          const sameHolds = JSON.stringify(now2.holdPaths) === JSON.stringify(ps.holdPaths);
          return now2.enabled && now2.autoMerge && sameHolds ? { ...j, state: 'merging' } : undefined;
        },
        env,
        now,
      );
      if (claimed === undefined) continue;
      const key = keyOf(claimed);
      merging.add(key);
      let merged: { merged: boolean; error?: string };
      try {
        merged = await merge(claimed.url, claimed.headSha, gh, projectBase);
      } catch (err) {
        merged = { merged: false, error: message(err) };
      } finally {
        merging.delete(key);
      }
      let mergeCommit: string | undefined;
      if (merged.merged) mergeCommit = await view(claimed.url).then((v) => v.mergeCommit, () => undefined);
      const after = patch(claimed, (j) => {
        if (j.state !== 'merging' || j.headSha !== claimed.headSha) return undefined;
        return merged.merged ? { ...j, state: 'merged', ...(mergeCommit !== undefined ? { mergeCommit } : {}) } : { ...j, state: 'held', holdReason: `the merge failed: ${merged.error ?? 'unknown error'}` };
      });
      if (after?.state === 'held') ringFor(after, after.holdReason!);
      // A room hears of its merge from the PR watch; with no room, the bell is the only word of it.
      else if (after?.state === 'merged' && after.room === undefined) ringFor(after, 'merged');
    }

    // 5. Verifiers for queued jobs of enabled projects, oldest first, while a slot and the disk allow.
    const startable = listJobs(env).filter((j) => j.state === 'queued' && enabled.has(j.project) && !runs.has(keyOf(j)));
    if (startable.length > 0 && runs.size < s.verifiers) {
      let free = Infinity;
      try {
        free = freeGb(home);
      } catch (err) {
        once(`maitre: pass: could not read the free disk space: ${message(err)}`);
      }
      if (free < s.minFreeGb) {
        if (!diskRung) {
          diskRung = true;
          const line = `pass: not enough disk to verify (${free.toFixed(1)} GB free, ${s.minFreeGb} GB needed)`;
          log(`maitre: ${line}`);
          try {
            ring(line);
          } catch {
            // best effort
          }
        }
        startable.length = 0;
      } else diskRung = false;
    }
    for (const job of startable) {
      if (runs.size >= s.verifiers) break;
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
