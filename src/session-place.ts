import { execFile } from 'node:child_process';
import { realpathSync } from 'node:fs';
import { join, resolve, sep } from 'node:path';
import { toolEnv } from './pending.js';
import type { Project } from './projects.js';
import { gitCommonDir } from './worktree.js';

export interface Place {
  project?: string;
  branch?: string;
}

export const GIT_MS = 2_000;
export const PLACE_TTL_MS = 60_000;
const PLACE_CACHE = 256;

export const gitEnv = (env: NodeJS.ProcessEnv): NodeJS.ProcessEnv => toolEnv(env);

interface GitFacts {
  common?: string;
  branch?: string;
  branchRead: boolean;
}

// What git said about a folder, remembered: a folder whose git hangs would otherwise cost GIT_MS on every scan.
const facts = new Map<string, { at: number; facts: GitFacts }>();

const real = (p: string): string => {
  try {
    return realpathSync(p);
  } catch {
    return resolve(p);
  }
};

function branchOf(cwd: string, env: NodeJS.ProcessEnv): Promise<string | undefined> {
  return new Promise((done) => {
    execFile('git', ['symbolic-ref', '--quiet', '--short', 'HEAD'], { cwd, env, timeout: GIT_MS, killSignal: 'SIGKILL', encoding: 'utf8' }, (err, stdout) => {
      done(err === null ? stdout.trim() || undefined : undefined);
    });
  });
}

async function commonFacts(cwd: string, env: NodeJS.ProcessEnv, now: number): Promise<GitFacts> {
  const hit = facts.get(cwd);
  if (hit !== undefined && now - hit.at < PLACE_TTL_MS) return hit.facts;
  const common = await gitCommonDir(cwd, gitEnv(env), GIT_MS);
  const out: GitFacts = { ...(common !== undefined ? { common } : {}), branchRead: false };
  if (facts.size >= PLACE_CACHE) facts.delete(facts.keys().next().value!);
  facts.set(cwd, { at: now, facts: out });
  return out;
}

const underOrSame = (path: string, root: string): boolean => path === root || path.startsWith(root.endsWith(sep) ? root : root + sep);

// Which project a session belongs to: its folder's repository, else the first of its --add-dir folders inside a project.
// {} when git does not answer in time or nothing matches: the caller then uses scratch.
export async function placeFor(
  cwd: string,
  addDirs: string[],
  projects: Pick<Project, 'name' | 'path'>[],
  env: NodeJS.ProcessEnv,
  now: () => number = Date.now,
): Promise<Place> {
  const gitDirs = new Map(projects.map((p) => [join(real(p.path), '.git'), p.name]));
  const f = await commonFacts(cwd, env, now());
  const owner = f.common === undefined ? undefined : gitDirs.get(f.common);
  if (owner !== undefined) {
    if (!f.branchRead) {
      f.branch = await branchOf(cwd, gitEnv(env));
      f.branchRead = true;
    }
    return { project: owner, ...(f.branch !== undefined ? { branch: f.branch } : {}) };
  }
  for (const dir of addDirs) {
    const at = real(dir);
    const p = projects.find((q) => underOrSame(at, real(q.path)));
    if (p !== undefined) return { project: p.name };
  }
  return {};
}
