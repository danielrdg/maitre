import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mode } from './win32.js';
import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { excludedFolders, loadConfig, saveConfig, settings } from '../src/config.js';
import { readIndex, scanProjects, writeIndex } from '../src/projects.js';

const MAITRE = fileURLToPath(new URL('../../bin/maitre', import.meta.url));

function git(cwd: string, ...args: string[]): void {
  execFileSync('git', args, { cwd, stdio: 'ignore' });
}

function initRepo(path: string): void {
  mkdirSync(path, { recursive: true });
  git(path, 'init', '-q', '-b', 'main');
  git(path, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '--allow-empty', '-m', 'init');
}

function withTmp(fn: (dir: string) => void): void {
  const dir = mkdtempSync(join(tmpdir(), 'maitre-proj-'));
  try {
    fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const emptyCfg = { roots: [], projects: {} };

test('scanProjects lists repos, skipping worktrees and node_modules', () => {
  withTmp((dir) => {
    const root = join(dir, 'root');
    initRepo(join(root, 'alpha'));
    initRepo(join(root, 'group', 'beta'));
    git(join(root, 'alpha'), 'worktree', 'add', '-q', join(root, 'alpha-wt'), '-b', 'wt');
    mkdirSync(join(root, 'node_modules', 'x', '.git'), { recursive: true });
    const found = scanProjects([root], emptyCfg);
    assert.deepEqual(found.map((p) => p.name).sort(), ['alpha', 'beta']);
    const alpha = found.find((p) => p.name === 'alpha')!;
    assert.equal(alpha.path, join(root, 'alpha'));
    assert.equal(alpha.base, 'main');
    assert.equal(alpha.branchPrefix, 'maitre/');
  });
});

test('scanProjects leaves excluded folders out, keeping the names of the clones that stay', () => {
  withTmp((dir) => {
    initRepo(join(dir, 'work', 'app'));
    initRepo(join(dir, 'old', 'app'));
    initRepo(join(dir, 'old-too', 'other'));
    const names = (exclude: string[]) => scanProjects([dir], { ...emptyCfg, exclude }, { HOME: dir }).map((p) => p.name).sort();
    assert.deepEqual(names([]), ['old-app', 'other', 'work-app']);
    // A parent folder covers what is under it, but not a sibling that only shares its prefix.
    assert.deepEqual(names(['~/old/']), ['other', 'work-app']);
    assert.deepEqual(names([join(dir, 'old', 'app')]), ['other', 'work-app']);
    assert.deepEqual(names([dir]), []);
  });
});

test('excludedFolders warns about and ignores what is not an absolute or ~/ path; a save keeps it as written', () => {
  withTmp((dir) => {
    const env = { MAITRE_HOME: dir, HOME: dir };
    const exclude = ['~/a', 'rel', 7, '', join(dir, 'b')];
    writeFileSync(join(dir, 'config.json'), JSON.stringify({ exclude }));
    const cfg = loadConfig(env);
    const r = excludedFolders(cfg, env);
    assert.deepEqual(r.folders, [join(dir, 'a'), join(dir, 'b')]);
    assert.equal(r.warnings.length, 3);
    saveConfig(cfg, env);
    assert.deepEqual(loadConfig(env).exclude, exclude);
    assert.match(excludedFolders({ ...emptyCfg, exclude: 'x' as unknown as string[] }, env).warnings[0]!, /must be a list/);
  });
});

test('scanProjects takes base from origin/HEAD, and config override wins', () => {
  withTmp((dir) => {
    const bare = join(dir, 'remote.git');
    mkdirSync(bare);
    git(bare, 'init', '-q', '--bare', '-b', 'dev');
    const seed = join(dir, 'seed');
    initRepo(seed);
    git(seed, 'branch', '-m', 'dev');
    git(seed, 'push', '-q', bare, 'dev');
    const root = join(dir, 'root');
    mkdirSync(root);
    git(root, 'clone', '-q', bare, 'app');
    const [p] = scanProjects([root], emptyCfg);
    assert.equal(p.base, 'dev');
    assert.equal(p.remote, bare);
    const [o] = scanProjects([root], { roots: [], projects: { app: { base: 'release', branchPrefix: 'x/' } } });
    assert.equal(o.base, 'release');
    assert.equal(o.branchPrefix, 'x/');
  });
});

test('scanProjects dedupes name collisions as <parent>-<name>', () => {
  withTmp((dir) => {
    const root = join(dir, 'root');
    initRepo(join(root, 'a', 'api'));
    initRepo(join(root, 'b', 'api'));
    const names = scanProjects([root], emptyCfg).map((p) => p.name).sort();
    assert.deepEqual(names, ['a-api', 'b-api']);
  });
});

test('scanProjects never gives two projects the same name', () => {
  withTmp((dir) => {
    const root = join(dir, 'root');
    initRepo(join(root, 'x', 'api'));
    initRepo(join(root, 'y', 'api'));
    initRepo(join(root, 'x-api'));
    const other = join(dir, 'other');
    initRepo(join(other, 'x', 'api'));
    const names = scanProjects([root, other], emptyCfg).map((p) => p.name);
    assert.equal(new Set(names).size, names.length, names.join(' '));
    assert.deepEqual([...names].sort(), ['x-api', 'x-api-2', 'x-api-3', 'y-api']);
  });
});

test('scanProjects skips a folder whose .git file cannot be read and indexes the rest', (t) => {
  if (process.getuid?.() === 0) return t.skip('root reads any file');
  withTmp((dir) => {
    const root = join(dir, 'root');
    initRepo(join(root, 'alpha'));
    const broken = join(root, 'broken');
    mkdirSync(broken);
    writeFileSync(join(broken, '.git'), 'gitdir: /x/.git/worktrees/broken\n');
    chmodSync(join(broken, '.git'), 0o000);
    try {
      assert.deepEqual(scanProjects([root], emptyCfg).map((p) => p.name), ['alpha']);
    } finally {
      chmodSync(join(broken, '.git'), 0o600);
    }
  });
});

test('config and index round-trip with 0600 files', () => {
  withTmp((dir) => {
    const env = { MAITRE_HOME: join(dir, 'home') };
    assert.deepEqual(loadConfig(env), { roots: [], projects: {} });
    saveConfig({ roots: ['/x'], projects: { a: { base: 'dev' } } }, env);
    assert.deepEqual(loadConfig(env), { roots: ['/x'], projects: { a: { base: 'dev' } } });
    assert.equal(statSync(join(dir, 'home', 'config.json')).mode & 0o777, mode(0o600));
    assert.deepEqual(readIndex(env), []);
    const projects = [{ name: 'a', path: '/x/a', base: 'main', branchPrefix: 'maitre/' }];
    writeIndex(projects, env);
    assert.deepEqual(readIndex(env), projects);
    assert.equal(statSync(join(dir, 'home', 'state', 'projects.json')).mode & 0o777, mode(0o600));
  });
});

function maitre(home: string, ...args: string[]) {
  return spawnSync(process.execPath, [MAITRE, ...args], { encoding: 'utf8', env: { ...process.env, MAITRE_HOME: home } });
}

test('maitre index without roots hints at --root', () => {
  withTmp((dir) => {
    const r = maitre(join(dir, 'home'), 'index');
    assert.equal(r.status, 1);
    assert.match(r.stderr, /add a root: maitre index --root <dir>/);
  });
});

test('maitre index --root persists the root and maitre projects prints the index', () => {
  withTmp((dir) => {
    const home = join(dir, 'home');
    const root = join(dir, 'root');
    initRepo(join(root, 'alpha'));
    const r = maitre(home, 'index', '--root', root);
    assert.equal(r.status, 0, r.stderr);
    assert.deepEqual(loadConfig({ MAITRE_HOME: home }).roots, [root]);
    const again = maitre(home, 'index');
    assert.equal(again.status, 0, again.stderr);
    const list = maitre(home, 'projects');
    assert.equal(list.status, 0);
    assert.equal(list.stdout.trim(), `alpha  main  ${join(root, 'alpha')}`);
  });
});

test('maitre index --root refuses a root that does not exist, saving nothing', () => {
  withTmp((dir) => {
    const home = join(dir, 'home');
    const missing = join(dir, 'nope');
    const r = maitre(home, 'index', '--root', missing);
    assert.equal(r.status, 1);
    assert.equal(r.stderr, `maitre: root not found: ${missing}\n`);
    assert.deepEqual(loadConfig({ MAITRE_HOME: home }).roots, []);
    assert.equal(existsSync(join(home, 'state', 'projects.json')), false);
  });
});

test('config keeps a lang through a load and save, an unknown one too', () => {
  withTmp((dir) => {
    const env = { MAITRE_HOME: join(dir, 'home') };
    saveConfig({ roots: ['/x'], projects: {}, lang: 'pt-BR' }, env);
    const cfg = loadConfig(env);
    assert.equal(cfg.lang, 'pt-BR');
    saveConfig({ ...cfg, roots: ['/x', '/y'] }, env);
    assert.equal(loadConfig(env).lang, 'pt-BR');
    writeFileSync(join(dir, 'home', 'config.json'), JSON.stringify({ roots: [], projects: {}, lang: 'fr' }));
    assert.deepEqual(loadConfig(env), { roots: [], projects: {}, lang: 'fr' });
  });
});

test('config carries unknown top-level keys through a load and save', () => {
  withTmp((dir) => {
    const env = { MAITRE_HOME: join(dir, 'home') };
    const written = { roots: ['/x'], projects: {}, routing: { learn: true, models: { change: 'opus' } }, future: [1, 2] };
    mkdirSync(env.MAITRE_HOME, { recursive: true });
    writeFileSync(join(env.MAITRE_HOME, 'config.json'), JSON.stringify(written));
    saveConfig({ ...loadConfig(env), roots: ['/x', '/y'] }, env);
    const raw = JSON.parse(readFileSync(join(env.MAITRE_HOME, 'config.json'), 'utf8'));
    assert.deepEqual(raw.routing, written.routing);
    assert.deepEqual(raw.future, written.future);
    assert.deepEqual(raw.roots, ['/x', '/y']);
  });
});

test('a "__proto__" key in config.json survives a save and pollutes nothing', () => {
  withTmp((dir) => {
    const env = { MAITRE_HOME: join(dir, 'home') };
    mkdirSync(env.MAITRE_HOME, { recursive: true });
    writeFileSync(join(env.MAITRE_HOME, 'config.json'), '{"roots":[],"projects":{},"__proto__":{"polluted":true}}');
    saveConfig({ ...loadConfig(env) }, env);
    const raw = readFileSync(join(env.MAITRE_HOME, 'config.json'), 'utf8');
    assert.equal(Object.hasOwn(JSON.parse(raw), '__proto__'), true);
    assert.equal(({} as any).polluted, undefined);
    assert.equal(Object.getPrototypeOf(loadConfig(env)), Object.prototype);
  });
});

test('maitre index --root keeps an unknown top-level key', () => {
  withTmp((dir) => {
    const home = join(dir, 'home');
    const root = join(dir, 'root');
    initRepo(join(root, 'alpha'));
    mkdirSync(home, { recursive: true });
    writeFileSync(join(home, 'config.json'), JSON.stringify({ roots: [], projects: {}, routing: { learn: false } }));
    const r = maitre(home, 'index', '--root', root);
    assert.equal(r.status, 0, r.stderr);
    assert.deepEqual(JSON.parse(readFileSync(join(home, 'config.json'), 'utf8')).routing, { learn: false });
  });
});

function withConfig(raw: unknown, fn: (env: { MAITRE_HOME: string }) => void): void {
  withTmp((dir) => {
    const env = { MAITRE_HOME: join(dir, 'home') };
    mkdirSync(env.MAITRE_HOME, { recursive: true });
    if (raw !== undefined) writeFileSync(join(env.MAITRE_HOME, 'config.json'), JSON.stringify(raw));
    fn(env);
  });
}

test('settings: defaults with no config', () => {
  withConfig(undefined, (env) => {
    assert.deepEqual(settings(env), {
      capacity: 6,
      idleMs: 4 * 3_600_000,
      intervalMs: 5 * 60_000,
      vault: join(env.MAITRE_HOME, 'memory'),
      releaseMs: 30 * 60_000,
      seatMinFreeGb: undefined,
      seatMaxPressure: 20,
      autoWake: false,
      danceMs: 3 * 60_000,
      pollMs: 2 * 60_000,
      verifiers: 1,
      tellMs: 30 * 60_000,
      gateWaitMs: 60 * 60_000,
      minFreeGb: 15,
      warnings: [],
    });
  });
});

test('settings: valid values are used', () => {
  withConfig({ roots: [], projects: {}, capacity: 2, janitor: { idleHours: 0.5, intervalMinutes: 1 }, vault: '/srv/vault' }, (env) => {
    assert.deepEqual(settings(env), {
      capacity: 2,
      idleMs: 1_800_000,
      intervalMs: 60_000,
      vault: '/srv/vault',
      releaseMs: 30 * 60_000,
      seatMinFreeGb: undefined,
      seatMaxPressure: 20,
      autoWake: false,
      danceMs: 3 * 60_000,
      pollMs: 2 * 60_000,
      verifiers: 1,
      tellMs: 30 * 60_000,
      gateWaitMs: 60 * 60_000,
      minFreeGb: 15,
      warnings: [],
    });
  });
});

test('settings: pass.verifiers is used', () => {
  withConfig({ roots: [], projects: {}, pass: { verifiers: 3 } }, (env) => assert.equal(settings(env).verifiers, 3));
  withConfig({ roots: [], projects: {}, pass: { tellMinutes: 5, gateWaitMinutes: 10, minFreeGb: 0 } }, (env) => {
    const s = settings(env);
    assert.deepEqual([s.tellMs, s.gateWaitMs, s.minFreeGb], [300_000, 600_000, 0]);
  });
});

test('settings: seat and PR values are used', () => {
  const raw = { roots: [], projects: {}, seat: { releaseMinutes: 10 }, pr: { autoWake: true, danceMinutes: 0.5, pollMinutes: 1 } };
  withConfig(raw, (env) => {
    const s = settings(env);
    assert.deepEqual([s.releaseMs, s.autoWake, s.danceMs, s.pollMs, s.warnings], [600_000, true, 30_000, 60_000, []]);
  });
});

test('settings: each invalid value falls back to its default with one warning', () => {
  const bad: [string, unknown][] = [
    ['capacity', 0],
    ['capacity', 2.5],
    ['capacity', '3'],
    ['janitor.idleHours', 0],
    ['janitor.idleHours', -1],
    ['janitor.idleHours', '4'],
    ['janitor.intervalMinutes', 0],
    ['janitor.intervalMinutes', null],
    ['vault', 'relative/dir'],
    ['vault', 7],
    ['seat.releaseMinutes', 0],
    ['seat.releaseMinutes', '30'],
    ['pr.autoWake', 'yes'],
    ['pr.autoWake', 1],
    ['pr.danceMinutes', -3],
    ['pr.pollMinutes', 0],
    ['pr.pollMinutes', null],
    ['pass.verifiers', 0],
    ['pass.verifiers', 1.5],
    ['pass.tellMinutes', 0],
    ['pass.gateWaitMinutes', 'x'],
    ['pass.minFreeGb', -1],
  ];
  for (const [key, value] of bad) {
    const raw: Record<string, unknown> = { roots: [], projects: {} };
    const [section, field] = key.split('.');
    if (field !== undefined) raw[section!] = { [field]: value };
    else raw[key] = value;
    withConfig(raw, (env) => {
      const s = settings(env);
      assert.equal(s.warnings.length, 1, `${key}=${JSON.stringify(value)}`);
      assert.match(s.warnings[0]!, new RegExp(key.replace('.', '\\.')));
      assert.deepEqual({ ...s, warnings: [] }, { ...settings({ MAITRE_HOME: env.MAITRE_HOME + '-none' }), warnings: [], vault: join(env.MAITRE_HOME!, 'memory') });
    });
  }
  for (const section of ['janitor', 'seat', 'pr', 'pass']) {
    for (const value of ['x', 5, [], null]) {
      withConfig({ roots: [], projects: {}, [section]: value }, (env) =>
        assert.deepEqual(settings(env).warnings, [`config: ${section} must be an object; using the defaults`], `${section}=${JSON.stringify(value)}`),
      );
    }
  }
});

test('config keeps capacity, janitor, vault and lang through a load and save', () => {
  withTmp((dir) => {
    const env = { MAITRE_HOME: join(dir, 'home') };
    const cfg = { roots: ['/x'], projects: {}, lang: 'pt-BR' as const, capacity: 3, janitor: { idleHours: 2, intervalMinutes: 10 }, vault: '/v', seat: { releaseMinutes: 15 }, pr: { autoWake: true, danceMinutes: 1, pollMinutes: 5 }, pass: { verifiers: 2 } };
    saveConfig(cfg, env);
    assert.deepEqual(loadConfig(env), cfg);
    saveConfig({ ...loadConfig(env), roots: ['/y'] }, env);
    assert.deepEqual(loadConfig(env), { ...cfg, roots: ['/y'] });
  });
});
