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
  // The checks at the tip of the base branch: a PR verified on its own can still merge into a red base.
  baseChecks: GateCheck[];
}
// hard: hold and ring; soft: wait and re-read.
export interface GateFailure { fact: string; reason: string; hard: boolean }
export interface GateResult { ok: boolean; failures: GateFailure[] }

// What Claude Code loads from a checkout (settings, skills, memory files, project MCP servers): the verifier
// runs in the worktree it judges, so a PR must not merge itself past a changed judge.
// The list is the files Claude Code loads from a checkout (see docs/design.md §6.13).
export const ALWAYS_HOLD: readonly string[] = ['**/.claude/**', '**/CLAUDE.md', '**/CLAUDE.local.md', '**/AGENTS.md', '.mcp.json'];

const PASSING = ['SUCCESS', 'NEUTRAL', 'SKIPPED'];
const VIEW_FIELDS = 'url,state,isDraft,mergeable,baseRefName,headRefOid,changedFiles,statusCheckRollup';
const PR_URL = /^https:\/\/github\.com\/([A-Za-z0-9._-]+)\/([A-Za-z0-9._-]+)\/pull\/(\d+)$/;
const THREADS_QUERY =
  'query($owner:String!,$name:String!,$number:Int!){repository(owner:$owner,name:$name){pullRequest(number:$number){reviewThreads(first:100){pageInfo{hasNextPage} nodes{isResolved}}}}}';

// A configured glob may start with `/` (the repository root) or end with `/` (that folder and everything in it).
function normalizeGlob(glob: string): string {
  const g = glob.replace(/^\/+/, '');
  return g.endsWith('/') ? `${g}**` : g;
}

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

const passing = (c: GateCheck): boolean => c.status === 'COMPLETED' && c.conclusion !== null && PASSING.includes(c.conclusion);

// Hard only for what a new SHA or the owner must clear; everything else may clear on its own, so it waits.
export function evaluateGate(f: GateFacts): GateResult {
  const failures: GateFailure[] = [];
  const fail = (fact: string, reason: string, hard: boolean): void => {
    failures.push({ fact, reason, hard });
  };
  for (const e of f.readErrors) fail('read', e, false);
  // Without the PR view every other fact would be judged from empty fields.
  if (f.readErrors.some((e) => e.startsWith('pr view:'))) return { ok: false, failures };
  if (f.verdict === undefined) fail('verdict', 'no verdict', true);
  else if (f.verdict.verdict !== 'PASS') fail('verdict', `verdict is ${f.verdict.verdict}`, true);
  else if (f.verdict.sha !== f.headSha) fail('verdict', `PASS is for ${f.verdict.sha.slice(0, 7)}, head is ${f.headSha.slice(0, 7)}`, true);
  if (f.state !== 'OPEN') fail('state', `state is ${f.state}`, true);
  if (f.isDraft) fail('draft', 'draft', false);
  if (f.baseRef !== f.projectBase) fail('base', `base is ${f.baseRef}, not ${f.projectBase}`, false);
  if (f.mergeable !== 'MERGEABLE') fail('mergeable', `mergeable is ${f.mergeable}`, false);
  const notPassing = f.checks.filter((c) => !passing(c)).map((c) => `${c.name} (${c.conclusion ?? c.status})`);
  const missing = f.requiredChecks.filter((r) => !f.checks.some((c) => c.name === r));
  if (notPassing.length > 0) fail('checks', `not passing: ${notPassing.join(', ')}`, false);
  if (missing.length > 0) fail('checks', `required missing: ${missing.join(', ')}`, false);
  if (f.checks.length === 0 && f.requiredChecks.length === 0) fail('checks', 'no checks ran', false);
  const redBase = f.baseChecks.filter((c) => !passing(c)).map((c) => `${c.name} (${c.conclusion ?? c.status})`);
  if (redBase.length > 0) fail('baseChecks', `${f.projectBase} is not green: ${redBase.join(', ')}`, false);
  if (f.unresolvedThreads !== 0) fail('threads', `${f.unresolvedThreads} unresolved review thread(s)`, false);
  const globs = [...ALWAYS_HOLD, ...f.holdPaths.map(normalizeGlob)];
  const held = f.files.filter((file) => globs.some((g) => globMatch(g, file)));
  if (held.length > 0) fail('holdPaths', `touches held paths: ${held.join(', ')}`, true);
  if (f.onHold) fail('hold', 'on hold', true);
  if (!f.enabled) fail('enabled', 'pass is disabled', true);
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
    const at = str(c.workflowName) !== '' ? time(c.completedAt) ?? time(c.startedAt) : undefined;
    const seen = latest.get(key);
    // Newest wins only when both runs are dated and named by workflow; otherwise the non-passing one stays.
    const replace = seen === undefined || (seen.at !== undefined && at !== undefined ? at >= seen.at : passing(seen.check) && !passing(check));
    if (replace) latest.set(key, { check, ...(at !== undefined ? { at } : {}) });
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
  const page = (v as { data: { repository: { pullRequest: { reviewThreads: { pageInfo?: unknown } } } } }).data.repository.pullRequest.reviewThreads.pageInfo;
  if (!isObject(page) || page.hasNextPage !== false) throw new Error('threads: more than one page of review threads');
  return nodes.filter((n) => !isObject(n) || n.isResolved !== true).length;
}

async function changedFiles(url: string, repo: string, gh: Gh, cwd: string): Promise<{ paths: string[]; count: number }> {
  const m = PR_URL.exec(url);
  if (m === null) throw new Error('files: not a GitHub PR URL');
  const pages = parse(await gh(['api', '--paginate', '--slurp', `repos/${repo}/pulls/${m[3]}/files?per_page=100`], cwd), 'files');
  if (!Array.isArray(pages) || !pages.every(Array.isArray)) throw new Error('files: unexpected output');
  const entries = (pages as unknown[][]).flat();
  const paths: string[] = [];
  for (const e of entries) {
    if (!isObject(e) || typeof e.filename !== 'string') throw new Error('files: unexpected entry');
    paths.push(e.filename);
    if (typeof e.previous_filename === 'string' && e.previous_filename !== '') paths.push(e.previous_filename);
  }
  return { paths, count: entries.length };
}

// The latest run of each check at the tip of the base branch (GitHub's default filter is the latest per name).
async function baseChecks(repo: string, base: string, gh: Gh, cwd: string): Promise<GateCheck[]> {
  const pages = parse(await gh(['api', '--paginate', '--slurp', `repos/${repo}/commits/${base}/check-runs?per_page=100`], cwd), 'base checks');
  if (!Array.isArray(pages) || !pages.every((p) => isObject(p) && Array.isArray(p.check_runs))) throw new Error('base checks: unexpected output');
  return (pages as { check_runs: unknown[] }[]).flatMap((p) => p.check_runs).map((r) => {
    if (!isObject(r) || typeof r.name !== 'string') throw new Error('base checks: unexpected entry');
    return { name: r.name, status: str(r.status).toUpperCase(), conclusion: typeof r.conclusion === 'string' ? r.conclusion.toUpperCase() : null };
  });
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
    onHold: input.onHold, enabled: input.enabled, readErrors: [], baseChecks: [],
  };
  const [view, files, required, threads, base] = await Promise.allSettled([
    gh(['pr', 'view', input.url, '--json', VIEW_FIELDS], cwd).then((out) => parse(out, 'pr view')),
    changedFiles(input.url, input.repo, gh, cwd),
    requiredChecks(input.repo, input.projectBase, gh, cwd),
    unresolvedThreads(input.url, gh, cwd),
    baseChecks(input.repo, input.projectBase, gh, cwd),
  ]);
  if (view.status === 'fulfilled' && isObject(view.value)) {
    const v = view.value;
    f.headSha = str(v.headRefOid);
    f.state = str(v.state);
    f.isDraft = v.isDraft === true;
    f.mergeable = str(v.mergeable);
    f.baseRef = str(v.baseRefName);
    if (f.baseRef === '') f.readErrors.push('pr view: no baseRefName in the answer');
    f.checks = toChecks(v.statusCheckRollup);
    if (files.status === 'fulfilled' && files.value.count !== v.changedFiles)
      f.readErrors.push(`files: read ${files.value.count}, the PR has ${String(v.changedFiles)}`);
  } else f.readErrors.push(`pr view: ${view.status === 'rejected' ? message(view.reason) : 'unexpected output'}`);
  if (files.status === 'fulfilled') f.files = files.value.paths;
  else f.readErrors.push(`files: ${message(files.reason)}`);
  if (required.status === 'fulfilled') f.requiredChecks = required.value;
  else f.readErrors.push(`required checks: ${message(required.reason)}`);
  // An unknown thread count must not read as zero: the read error already fails the gate.
  if (threads.status === 'fulfilled') f.unresolvedThreads = threads.value;
  else f.readErrors.push(`review threads: ${message(threads.reason)}`);
  if (base.status === 'fulfilled') f.baseChecks = base.value;
  else f.readErrors.push(`base checks: ${message(base.reason)}`);
  return f;
}

// The repository's merge buttons, narrowed by every pull_request rule on the base (a rule without the list allows all).
const MERGE_METHODS = [['squash', 'allow_squash_merge'], ['merge', 'allow_merge_commit'], ['rebase', 'allow_rebase_merge']] as const;

async function mergeMethod(repo: string, base: string, gh: Gh, cwd: string): Promise<string | undefined> {
  const [settings, rules] = await Promise.all([
    gh(['api', `repos/${repo}`], cwd).then((out) => parse(out, 'repo')),
    gh(['api', `repos/${repo}/rules/branches/${base}`], cwd).then((out) => parse(out, 'rules')),
  ]);
  if (!isObject(settings) || !MERGE_METHODS.every(([, k]) => typeof settings[k] === 'boolean')) throw new Error('repo: no merge settings in the answer');
  if (!Array.isArray(rules)) throw new Error('rules: unexpected output');
  const ruled = rules.flatMap((r) => (isObject(r) && r.type === 'pull_request' && isObject(r.parameters) && Array.isArray(r.parameters.allowed_merge_methods) ? [r.parameters.allowed_merge_methods] : []));
  return MERGE_METHODS.find(([m, k]) => settings[k] === true && ruled.every((list) => list.includes(m)))?.[0];
}

export async function mergePr(url: string, sha: string, gh: Gh, base: string): Promise<{ merged: boolean; error?: string }> {
  try {
    const m = PR_URL.exec(url);
    if (m === null) throw new Error('not a GitHub PR URL');
    const method = await mergeMethod(`${m[1]}/${m[2]}`, base, gh, process.cwd());
    if (method === undefined) return { merged: false, error: `no merge method is allowed on ${base}: the repository settings and the base rules have none in common` };
    await gh(['pr', 'merge', url, `--${method}`, '--match-head-commit', sha], process.cwd());
    return { merged: true };
  } catch (err) {
    return { merged: false, error: message(err) };
  }
}
