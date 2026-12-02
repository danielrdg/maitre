import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { gitEnv, placeFor, PLACE_TTL_MS } from '../src/session-place.js';
import { gitCommonDir } from '../src/worktree.js';

interface World {
  root: string;
  env: NodeJS.ProcessEnv;
}

function withWorld(fn: (w: World) => void | Promise<void>): () => Promise<void> {
  return async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'maitre-place-')));
    const env: NodeJS.ProcessEnv = { ...process.env, HOME: root, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: join(root, 'gitconfig') };
    try {
      await fn({ root, env });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  };
}

function git(w: World, cwd: string, ...args: string[]): void {
  execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', ...args], { cwd, env: w.env, stdio: 'ignore' });
}

function repo(w: World, name: string): string {
  const dir = join(w.root, name);
  mkdirSync(dir, { recursive: true });
  git(w, dir, 'init', '-q', '-b', 'trunk');
  git(w, dir, 'commit', '-q', '--allow-empty', '-m', 'init');
  return dir;
}

const project = (name: string, path: string) => ({ name, path });

test('placeFor: a linked worktree of a project belongs to it, with its branch', withWorld(async (w) => {
  const api = repo(w, 'api');
  repo(w, 'web');
  const linked = join(w.root, 'linked');
  git(w, api, 'worktree', 'add', '-q', '-b', 'side', linked);
  const projects = [project('web', join(w.root, 'web')), project('api', api)];
  assert.deepEqual(await placeFor(linked, [], projects, w.env), { project: 'api', branch: 'side' });
  assert.deepEqual(await placeFor(api, [], projects, w.env), { project: 'api', branch: 'trunk' });
}));

test('placeFor: a folder outside every project falls back to the first project among its add-dirs', withWorld(async (w) => {
  const api = repo(w, 'api');
  const web = repo(w, 'web');
  const plain = join(w.root, 'plain');
  const other = join(w.root, 'other');
  mkdirSync(join(web, 'sub'), { recursive: true });
  mkdirSync(plain);
  mkdirSync(other);
  const projects = [project('api', api), project('web', web)];
  assert.deepEqual(await placeFor(plain, [other, join(web, 'sub'), api], projects, w.env), { project: 'web' });
  assert.deepEqual(await placeFor(plain, [api, web], projects, w.env), { project: 'api' });
  assert.deepEqual(await placeFor(plain, [other], projects, w.env), {});
}));

test('placeFor: a repo that is no project gives {}; a project reached by a symlink still matches by real path', withWorld(async (w) => {
  const api = repo(w, 'api');
  const stranger = repo(w, 'stranger');
  assert.deepEqual(await placeFor(stranger, [], [project('api', api)], w.env), {});
  const sym = join(w.root, 'sym');
  symlinkSync(api, sym);
  assert.deepEqual(await placeFor(api, [], [project('api', sym)], w.env), { project: 'api', branch: 'trunk' });
}));

test('placeFor: no git, a deleted folder, or no match gives {}', withWorld(async (w) => {
  const api = repo(w, 'api');
  const plain = join(w.root, 'plain');
  mkdirSync(plain);
  const projects = [project('api', api)];
  assert.deepEqual(await placeFor(plain, [], projects, w.env), {});
  assert.deepEqual(await placeFor(join(w.root, 'deleted'), [], projects, w.env), {});
  assert.deepEqual(await placeFor(api, [], [], w.env), {});
}));

test('placeFor: a detached HEAD belongs to its project, with no branch', withWorld(async (w) => {
  const api = repo(w, 'api');
  git(w, api, 'checkout', '-q', '--detach');
  assert.deepEqual(await placeFor(api, [], [project('api', api)], w.env), { project: 'api' });
}));

test('placeFor: a git that never answers gives {} within 2 s', withWorld(async (w) => {
  const bin = join(w.root, 'bin');
  mkdirSync(bin);
  const pidFile = join(w.root, 'fake-git.pid');
  writeFileSync(join(bin, 'git'), `#!/bin/sh\necho $$ >> '${pidFile}'\nexec sleep 30\n`);
  chmodSync(join(bin, 'git'), 0o755);
  const dir = join(w.root, 'dir');
  mkdirSync(dir);
  const env = { ...w.env, PATH: `${bin}${delimiter}${w.env.PATH ?? ''}` };
  try {
    const t0 = Date.now();
    assert.deepEqual(await placeFor(dir, [], [project('api', dir)], env), {});
    assert.ok(Date.now() - t0 < 3_000, `took ${Date.now() - t0} ms`);
  } finally {
    let pids: string[] = [];
    try {
      pids = readFileSync(pidFile, 'utf8').split('\n').filter(Boolean);
    } catch {
      // The fake never ran: nothing to kill.
    }
    for (const pid of pids) {
      try {
        process.kill(Number(pid), 'SIGKILL');
      } catch {
        // Already gone: the timeout killed it.
      }
    }
  }
}));

test('placeFor reads the branch only when a project matched', withWorld(async (w) => {
  const api = repo(w, 'api');
  const stranger = repo(w, 'stranger');
  const real = execFileSync('which', ['git'], { encoding: 'utf8', env: w.env }).trim();
  const bin = join(w.root, 'bin');
  mkdirSync(bin);
  const log = join(w.root, 'git.log');
  writeFileSync(join(bin, 'git'), `#!/bin/sh\necho "$PWD $1" >> '${log}'\nexec '${real}' "$@"\n`);
  chmodSync(join(bin, 'git'), 0o755);
  const env = { ...w.env, PATH: `${bin}${delimiter}${w.env.PATH ?? ''}` };
  const calls = () => {
    try {
      return readFileSync(log, 'utf8').split('\n').filter(Boolean);
    } catch {
      return [];
    }
  };
  assert.deepEqual(await placeFor(stranger, [], [project('api', api)], env), {});
  assert.deepEqual(calls(), [`${stranger} rev-parse`]);
  assert.deepEqual(await placeFor(api, [], [project('api', api)], env), { project: 'api', branch: 'trunk' });
  assert.deepEqual(calls().slice(1), [`${api} rev-parse`, `${api} symbolic-ref`]);
  assert.deepEqual(await placeFor(api, [], [project('api', api)], env), { project: 'api', branch: 'trunk' });
  assert.equal(calls().length, 3, 'the answer is cached, the branch with it');
}));

test("gitEnv keeps the test's git isolation and adds maître's tool settings (M3)", withWorld((w) => {
  const out = gitEnv(w.env);
  assert.equal(out.GIT_CONFIG_NOSYSTEM, '1');
  assert.equal(out.GIT_CONFIG_GLOBAL, join(w.root, 'gitconfig'));
  assert.equal(out.HOME, w.root);
  assert.equal(out.GIT_OPTIONAL_LOCKS, '0');
  assert.equal(out.GIT_TERMINAL_PROMPT, '0');
}));

test('placeFor caches by cwd for 60 s', withWorld(async (w) => {
  const api = repo(w, 'api');
  const projects = [project('api', api)];
  let now = 1_000_000;
  assert.deepEqual(await placeFor(api, [], projects, w.env, () => now), { project: 'api', branch: 'trunk' });
  git(w, api, 'checkout', '-q', '-b', 'later');
  now += PLACE_TTL_MS - 1;
  assert.deepEqual(await placeFor(api, [], projects, w.env, () => now), { project: 'api', branch: 'trunk' }, 'within the TTL: the cached answer');
  now += 1;
  assert.deepEqual(await placeFor(api, [], projects, w.env, () => now), { project: 'api', branch: 'later' }, 'past the TTL: read again');
}));

test('gitCommonDir resolves a plain repo and a linked worktree to the main repo\'s .git', withWorld(async (w) => {
  const main = repo(w, 'repo');
  const linked = join(w.root, 'linked');
  git(w, main, 'worktree', 'add', '-q', '-b', 'side', linked);
  const want = realpathSync(join(main, '.git'));
  assert.equal(await gitCommonDir(main, w.env, 2_000), want);
  assert.equal(await gitCommonDir(linked, w.env, 2_000), want);
  assert.equal(await gitCommonDir(join(main, '.git'), w.env, 2_000), want, 'a relative answer is resolved against the folder');
  const plain = join(w.root, 'plain');
  mkdirSync(plain);
  assert.equal(await gitCommonDir(plain, w.env, 2_000), undefined);
  assert.equal(await gitCommonDir(join(w.root, 'deleted'), w.env, 2_000), undefined);
}));
