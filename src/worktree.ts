import { execFile, execFileSync } from 'node:child_process';
import { existsSync, lstatSync, mkdirSync, readdirSync, realpathSync } from 'node:fs';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { maitreHome, roomSlug } from './paths.js';
import type { Project } from './projects.js';

const FETCH_TIMEOUT_MS = 25_000;

function git(cwd: string, args: string[], opts: { env?: NodeJS.ProcessEnv; timeout?: number } = {}): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], ...opts }).trim();
}

function gitOk(cwd: string, args: string[]): boolean {
  try {
    git(cwd, args);
    return true;
  } catch {
    return false;
  }
}

const resolveCommonDir = (cwd: string, out: string): string => realpathSync(isAbsolute(out) ? out : resolve(cwd, out));

function commonDir(cwd: string): string | undefined {
  try {
    return resolveCommonDir(cwd, git(cwd, ['rev-parse', '--git-common-dir']));
  } catch {
    return undefined;
  }
}

// The async twin of commonDir for callers that must not block (the lounge's scan): undefined on any error or timeout.
export function gitCommonDir(cwd: string, env: NodeJS.ProcessEnv, ms: number): Promise<string | undefined> {
  return new Promise((done) => {
    execFile('git', ['rev-parse', '--git-common-dir'], { cwd, env, timeout: ms, killSignal: 'SIGKILL', encoding: 'utf8' }, (err, stdout) => {
      if (err !== null) return done(undefined);
      try {
        done(resolveCommonDir(cwd, stdout.trim()));
      } catch {
        done(undefined);
      }
    });
  });
}

function isWorktreeOnBranch(project: Project, dir: string, branch: string): boolean {
  const mine = commonDir(project.path);
  if (mine === undefined || commonDir(dir) !== mine) return false;
  try {
    return git(dir, ['symbolic-ref', '--short', 'HEAD']) === branch;
  } catch {
    return false;
  }
}

const isEmptyDir = (path: string): boolean => lstatSync(path).isDirectory() && readdirSync(path).length === 0;

// A worktree git still lists, for this folder or branch, whose folder lost its checkout (deleted by hand).
function staleRegistration(project: Project, dir: string, branch: string): string | undefined {
  for (const block of git(project.path, ['worktree', 'list', '--porcelain']).split('\n\n')) {
    const lines = block.split('\n');
    const path = lines[0]!.slice('worktree '.length);
    if ((path === dir || lines.includes(`branch refs/heads/${branch}`)) && !existsSync(join(path, '.git'))) return path;
  }
  return undefined;
}

export function createWorktree(
  project: Project,
  room: string,
  env: NodeJS.ProcessEnv = process.env,
): { dir: string; branch: string; warnings: string[] } {
  const slug = roomSlug(room);
  const dir = join(maitreHome(env), 'worktrees', project.name, slug);
  const branch = `${project.branchPrefix}${slug}`;

  if (existsSync(dir)) {
    if (isWorktreeOnBranch(project, dir, branch)) return { dir, branch, warnings: [`reopened existing worktree on ${branch}`] };
    if (!isEmptyDir(dir)) throw new Error(`worktree path in use: ${dir}`);
  }
  const stale = staleRegistration(project, dir, branch);
  if (stale !== undefined) {
    throw new Error(`git still registers a worktree at ${stale}, but its folder is gone: run \`git worktree prune\` in ${project.path}, then try again`);
  }

  const warnings: string[] = [];
  try {
    const fetchEnv: NodeJS.ProcessEnv = { ...process.env, GIT_TERMINAL_PROMPT: '0' };
    if (!fetchEnv.GIT_SSH_COMMAND) fetchEnv.GIT_SSH_COMMAND = 'ssh -o BatchMode=yes';
    git(project.path, ['fetch', 'origin', project.base], { env: fetchEnv, timeout: FETCH_TIMEOUT_MS });
  } catch (err) {
    warnings.push(`fetch origin ${project.base} failed, using local origin/${project.base}: ${(err as Error).message.split('\n')[0]}`);
  }

  const branchExists = gitOk(project.path, ['rev-parse', '--verify', '--quiet', `refs/heads/${branch}`]);
  if (!branchExists && !gitOk(project.path, ['rev-parse', '--verify', '--quiet', `refs/remotes/origin/${project.base}`])) {
    throw new Error(`origin/${project.base} not found in ${project.path}`);
  }

  mkdirSync(dirname(dir), { recursive: true, mode: 0o700 });
  const args = branchExists
    ? ['worktree', 'add', dir, branch]
    : ['worktree', 'add', '--no-track', dir, '-b', branch, `origin/${project.base}`];
  try {
    git(project.path, args);
  } catch (err) {
    if (!branchExists && gitOk(project.path, ['rev-parse', '--verify', '--quiet', `refs/heads/${branch}`])) {
      gitOk(project.path, ['branch', '-D', branch]);
    }
    throw err;
  }
  if (branchExists) warnings.push(`reopened existing branch ${branch}`);
  return { dir, branch, warnings };
}

export function createScratch(room: string, env: NodeJS.ProcessEnv = process.env): string {
  const dir = join(maitreHome(env), 'scratch', roomSlug(room));
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  return dir;
}
