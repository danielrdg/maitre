import { message } from './pending.js';
import type { Gh } from './pr-watch.js';

export interface GateCheck { name: string; status: string; conclusion: string | null }
export interface GateFacts {
  url: string; headSha: string; state: string; isDraft: boolean; mergeable: string;
  baseRef: string; projectBase: string;
  verdict?: { verdict: 'PASS' | 'ISSUES' | 'BLOCKED'; sha: string };
  requiredChecks: string[]; checks: GateCheck[];
  unresolvedThreads: number; files: string[]; holdPaths: string[];
  onHold: boolean; enabled: boolean; readErrors: string[];
}
// hard: hold and ring; soft: wait and re-read.
export interface GateFailure { fact: string; reason: string; hard: boolean }
export interface GateResult { ok: boolean; failures: GateFailure[] }

// The verify skill lives in the worktree it judges, so a PR must not merge itself past a changed judge.
export const ALWAYS_HOLD: readonly string[] = ['.claude/**'];

const PASSING = ['SUCCESS', 'NEUTRAL', 'SKIPPED'];
const FAILED = ['FAILURE', 'ERROR', 'TIMED_OUT', 'CANCELLED', 'ACTION_REQUIRED', 'STARTUP_FAILURE'];
const VIEW_FIELDS = 'url,state,isDraft,mergeable,baseRefName,headRefOid,files,statusCheckRollup';
const PR_URL = /^https:\/\/github\.com\/([A-Za-z0-9._-]+)\/([A-Za-z0-9._-]+)\/pull\/(\d+)$/;
const THREADS_QUERY =
  'query($owner:String!,$name:String!,$number:Int!){repository(owner:$owner,name:$name){pullRequest(number:$number){reviewThreads(first:100){nodes{isResolved}}}}}';

// `*` matches within one path segment, `**` any number of whole segments; everything else is literal.
export function globMatch(glob: string, path: string): boolean {
  const g = glob.split('/');
  const p = path.split('/');
  const seg = (pat: string, s: string): boolean =>
    new RegExp(`^${pat.split('*').map((x) => x.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('[^/]*')}$`).test(s);
  const at = (i: number, j: number): boolean => {
    if (i === g.length) return j === p.length;
    if (g[i] === '**') {
      for (let k = j; k <= p.length; k++) if (at(i + 1, k)) return true;
      return false;
    }
    return j < p.length && seg(g[i], p[j]) && at(i + 1, j + 1);
  };
  return at(0, 0);
}

export function evaluateGate(f: GateFacts): GateResult {
  const failures: GateFailure[] = [];
  const fail = (fact: string, reason: string, hard = true): void => {
    failures.push({ fact, reason, hard });
  };
  for (const e of f.readErrors) fail('read', e);
  if (f.verdict === undefined) fail('verdict', 'no verdict');
  else if (f.verdict.verdict !== 'PASS') fail('verdict', `verdict is ${f.verdict.verdict}`);
  else if (f.verdict.sha !== f.headSha) fail('verdict', `PASS is for ${f.verdict.sha.slice(0, 7)}, head is ${f.headSha.slice(0, 7)}`);
  if (f.state !== 'OPEN') fail('state', `state is ${f.state}`);
  if (f.isDraft) fail('draft', 'draft');
  if (f.baseRef !== f.projectBase) fail('base', `base is ${f.baseRef}, not ${f.projectBase}`);
  if (f.mergeable === 'UNKNOWN') fail('mergeable', 'mergeable not computed yet', false);
  else if (f.mergeable !== 'MERGEABLE') fail('mergeable', `mergeable is ${f.mergeable}`);
  const failing = f.checks.filter((c) => c.conclusion !== null && FAILED.includes(c.conclusion)).map((c) => c.name);
  if (failing.length > 0) fail('checks', `failing: ${failing.join(', ')}`);
  else {
    const waiting = f.requiredChecks.filter((r) => !f.checks.some((c) => c.name === r && c.conclusion !== null && PASSING.includes(c.conclusion)));
    if (waiting.length > 0) fail('checks', `required not green yet: ${waiting.join(', ')}`, false);
  }
  if (f.unresolvedThreads !== 0) fail('threads', `${f.unresolvedThreads} unresolved review thread(s)`);
  const globs = [...ALWAYS_HOLD, ...f.holdPaths];
  const held = f.files.filter((file) => globs.some((g) => globMatch(g, file)));
  if (held.length > 0) fail('holdPaths', `touches held paths: ${held.join(', ')}`);
  if (f.onHold) fail('hold', 'on hold');
  if (!f.enabled) fail('enabled', 'pass is disabled');
  return { ok: failures.length === 0, failures };
}

function isObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function str(v: unknown): string {
  return typeof v === 'string' ? v : '';
}

function time(v: unknown): number | undefined {
  if (typeof v !== 'string') return undefined;
  const t = Date.parse(v);
  return Number.isFinite(t) ? t : undefined;
}

// A CheckRun (name, status, conclusion) or a StatusContext (context, state); on a re-run the newest entry wins.
function toChecks(rollup: unknown): GateCheck[] {
  const latest = new Map<string, { check: GateCheck; at?: number }>();
  for (const c of Array.isArray(rollup) ? rollup : []) {
    if (!isObject(c)) continue;
    let check: GateCheck;
    if (typeof c.name === 'string') check = { name: c.name, status: str(c.status), conclusion: typeof c.conclusion === 'string' && c.conclusion !== '' ? c.conclusion : null };
    else if (typeof c.context === 'string') {
      const s = str(c.state);
      const done = s === 'SUCCESS' || s === 'FAILURE' || s === 'ERROR';
      check = { name: c.context, status: done ? 'COMPLETED' : s, conclusion: done ? s : null };
    } else continue;
    const key = JSON.stringify([typeof c.name === 'string' ? 'run' : 'status', str(c.workflowName), check.name]);
    const at = time(c.completedAt) ?? time(c.startedAt);
    const seen = latest.get(key);
    if (seen === undefined || at === undefined || (seen.at !== undefined && at >= seen.at)) latest.set(key, { check, ...(at !== undefined ? { at } : {}) });
  }
  return [...latest.values()].map((v) => v.check);
}

function parse(out: string, what: string): unknown {
  try {
    return JSON.parse(out);
  } catch {
    throw new Error(`${what}: output is not JSON`);
  }
}

const notFound = (err: unknown): boolean => /HTTP 404|Not Found/i.test(message(err));

async function requiredChecks(repo: string, base: string, gh: Gh, cwd: string): Promise<string[]> {
  const rules = parse(await gh(['api', `repos/${repo}/rules/branches/${base}`], cwd), 'rules');
  if (!Array.isArray(rules)) throw new Error('rules: unexpected output');
  const names = new Set<string>();
  for (const r of rules) {
    if (!isObject(r) || r.type !== 'required_status_checks' || !isObject(r.parameters)) continue;
    const list = r.parameters.required_status_checks;
    for (const c of Array.isArray(list) ? list : []) if (isObject(c) && typeof c.context === 'string') names.add(c.context);
  }
  if (names.size > 0) return [...names];
  let out: string;
  try {
    out = await gh(['api', `repos/${repo}/branches/${base}/protection/required_status_checks`], cwd);
  } catch (err) {
    if (notFound(err)) return [];
    throw err;
  }
  const p = parse(out, 'protection');
  if (!isObject(p)) throw new Error('protection: unexpected output');
  for (const c of Array.isArray(p.contexts) ? p.contexts : []) if (typeof c === 'string') names.add(c);
  for (const c of Array.isArray(p.checks) ? p.checks : []) if (isObject(c) && typeof c.context === 'string') names.add(c.context);
  return [...names];
}

async function unresolvedThreads(url: string, gh: Gh, cwd: string): Promise<number> {
  const m = PR_URL.exec(url);
  if (m === null) throw new Error('threads: not a GitHub PR URL');
  const out = await gh(['api', 'graphql', '-f', `query=${THREADS_QUERY}`, '-F', `owner=${m[1]}`, '-F', `name=${m[2]}`, '-F', `number=${m[3]}`], cwd);
  const v = parse(out, 'threads');
  const nodes = isObject(v) && isObject(v.data) && isObject(v.data.repository) && isObject(v.data.repository.pullRequest) && isObject(v.data.repository.pullRequest.reviewThreads)
    ? v.data.repository.pullRequest.reviewThreads.nodes
    : undefined;
  if (!Array.isArray(nodes)) throw new Error('threads: unexpected output');
  return nodes.filter((n) => !isObject(n) || n.isResolved !== true).length;
}

export async function readGateFacts(
  input: {
    url: string; repo: string; projectBase: string; holdPaths: string[];
    verdict?: { verdict: 'PASS' | 'ISSUES' | 'BLOCKED'; sha: string }; onHold: boolean; enabled: boolean;
  },
  gh: Gh,
): Promise<GateFacts> {
  const cwd = process.cwd();
  const f: GateFacts = {
    url: input.url, headSha: '', state: '', isDraft: false, mergeable: '', baseRef: '', projectBase: input.projectBase,
    ...(input.verdict !== undefined ? { verdict: input.verdict } : {}),
    requiredChecks: [], checks: [], unresolvedThreads: 0, files: [], holdPaths: [...input.holdPaths],
    onHold: input.onHold, enabled: input.enabled, readErrors: [],
  };
  const [view, required, threads] = await Promise.allSettled([
    gh(['pr', 'view', input.url, '--json', VIEW_FIELDS], cwd).then((out) => parse(out, 'pr view')),
    requiredChecks(input.repo, input.projectBase, gh, cwd),
    unresolvedThreads(input.url, gh, cwd),
  ]);
  if (view.status === 'fulfilled' && isObject(view.value)) {
    const v = view.value;
    f.headSha = str(v.headRefOid);
    f.state = str(v.state);
    f.isDraft = v.isDraft === true;
    f.mergeable = str(v.mergeable);
    f.baseRef = str(v.baseRefName);
    f.files = (Array.isArray(v.files) ? v.files : []).filter(isObject).map((x) => str(x.path)).filter((p) => p !== '');
    f.checks = toChecks(v.statusCheckRollup);
  } else f.readErrors.push(`pr view: ${view.status === 'rejected' ? message(view.reason) : 'unexpected output'}`);
  if (required.status === 'fulfilled') f.requiredChecks = required.value;
  else f.readErrors.push(`required checks: ${message(required.reason)}`);
  // An unknown thread count must not read as zero: the read error already fails the gate.
  if (threads.status === 'fulfilled') f.unresolvedThreads = threads.value;
  else f.readErrors.push(`review threads: ${message(threads.reason)}`);
  return f;
}

export async function mergePr(url: string, sha: string, gh: Gh): Promise<{ merged: boolean; error?: string }> {
  try {
    await gh(['pr', 'merge', url, '--squash', '--match-head-commit', sha], process.cwd());
    return { merged: true };
  } catch (err) {
    return { merged: false, error: message(err) };
  }
}
