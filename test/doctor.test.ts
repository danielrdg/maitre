import { CHILD_ENV } from './as-linux.js';
import { testOn } from './win32.js';
import assert from 'node:assert/strict';
import { writeExe } from './fake-exe.js';
import { spawn, spawnSync, type SpawnSyncReturns } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { HELP, parseArgs } from '../src/cli.js';
import { runChecks, systemDoctorProbes, type DoctorProbes } from '../src/doctor.js';
import { liveLounge } from '../src/lounge-file.js';
import { fakeBin, type FakeBin } from './fake-bin.js';

const test = testOn(import.meta.url);

const MAITRE = fileURLToPath(new URL('../../bin/maitre', import.meta.url));

const healthy: DoctorProbes = {
  nodeVersion: '20.19.2',
  which: (name) => `/usr/bin/${name}`,
  herdrVersion: () => 'herdr 0.8.2',
  localBinOnPath: () => true,
  serviceInstalled: () => true,
  serviceActive: () => true,
  projectCount: () => 3,
  pluginInstalled: () => true,
  loungePort: async () => 8737,
};

test('doctor: a healthy machine has one passing line per check and no fix', async () => {
  const checks = await runChecks(healthy);
  assert.deepEqual(
    checks.map((c) => [c.ok, c.text]),
    [
      [true, 'node 20.19.2'],
      [true, 'herdr 0.8.2'],
      [true, 'claude found'],
      [true, 'gh found'],
      [true, 'git found'],
      [true, '~/.local/bin on PATH'],
      [true, 'lounge service active'],
      [true, 'project index: 3 project(s)'],
      [true, 'Claude Code plugin installed'],
      [true, 'lounge answering on port 8737'],
    ],
  );
  assert.ok(checks.every((c) => c.fix === undefined));
});

test('doctor: every failing check says how to fix it', async () => {
  const checks = await runChecks({
    nodeVersion: '18.20.0',
    which: () => undefined,
    herdrVersion: () => undefined,
    localBinOnPath: () => false,
    serviceInstalled: () => false,
    serviceActive: () => false,
    projectCount: () => 0,
    pluginInstalled: () => false,
    loungePort: async () => undefined,
  });
  assert.equal(checks.length, 10);
  for (const c of checks) {
    assert.equal(c.ok, false, c.text);
    assert.ok(c.fix, c.text);
    assert.ok(!`${c.text}${c.fix}`.includes('\n'), c.text);
  }
  assert.match(checks[7].fix!, /maitre index --root <dir>/);
});

test('doctor: a herdr that gives no version, a stopped service and an unreadable index fail', async () => {
  const checks = await runChecks({
    ...healthy,
    herdrVersion: () => undefined,
    serviceActive: () => false,
    projectCount: () => {
      throw new Error('bad JSON');
    },
  });
  assert.deepEqual(
    checks.filter((c) => !c.ok).map((c) => c.text),
    ['herdr --version failed', 'lounge service not active', 'project index unreadable: bad JSON'],
  );
  assert.equal(checks[6].fix, 'systemctl --user enable --now maitre');
});

test('doctor: the service check and its fix follow the platform', async () => {
  const service = async (platform: NodeJS.Platform, over: Partial<DoctorProbes>) => (await runChecks({ ...healthy, platform, ...over }))[6];
  assert.match((await service('darwin', { serviceActive: () => false })).fix!, /^launchctl bootstrap gui\//);
  assert.equal((await service('darwin', { serviceInstalled: () => false })).fix, 'run ./setup in the maître folder');
  assert.deepEqual(await service('win32', { serviceActive: () => false }), { ok: true, text: 'lounge service starts at sign-in' });
  assert.equal((await service('win32', { serviceInstalled: () => false })).fix, 'run setup.cmd in the maître folder');
});

test('doctor: on darwin the service is the LaunchAgent, running as launchctl print says', () => {
  const home = mkdtempSync(join(tmpdir(), 'maitre-doctor-mac-'));
  try {
    const bin = join(home, 'bin');
    mkdirSync(bin);
    const env = { HOME: home, PATH: bin };
    const launchctl = (state: string) => writeExe(join(bin, 'launchctl'), `#!/bin/sh\n[ "$1" = print ] && printf 'x = {\\n\\tstate = ${state}\\n}\\n'\n`);
    const probes = systemDoctorProbes(env, 'darwin');
    assert.equal(probes.serviceInstalled(), false);
    mkdirSync(join(home, 'Library', 'LaunchAgents'), { recursive: true });
    writeFileSync(join(home, 'Library', 'LaunchAgents', 'io.github.danielrdg.maitre.plist'), '');
    assert.equal(probes.serviceInstalled(), true);
    launchctl('running');
    assert.equal(probes.serviceActive(), true);
    launchctl('waiting');
    assert.equal(probes.serviceActive(), false);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('parseArgs parses doctor, which takes no arguments; HELP lists it', () => {
  assert.deepEqual(parseArgs(['doctor']), { cmd: 'doctor' });
  assert.deepEqual(parseArgs(['doctor', '--fix']), { cmd: 'usage', error: 'usage: maitre doctor' });
  assert.match(HELP, /^ {2}maitre doctor$/m);
  assert.match(HELP, /^ {2}doctor {8}\S/m);
});

test('HELP starts with a short "Start here" group and puts the rest under "More"', () => {
  const [start, more] = HELP.split('\nMore:\n');
  const lines = start.split('\n').filter((l) => l !== '');
  assert.equal(lines[1], 'Start here:');
  assert.deepEqual(
    lines.slice(2).map((l) => l.trim().split(/ {2,}/)[0]),
    ['maitre', './setup', 'maitre lounge --demo', 'maitre doctor', 'maitre history import'],
  );
  assert.match(more, /^Usage:$/m);
  assert.match(more, /^ {2}maitre pass status$/m);
});

const STUBS = ['systemctl', 'gsettings', 'gnome-extensions', 'notify-send', 'xdg-open', 'herdr', 'tmux', 'claude', 'gh'];

// A newcomer's machine: its own HOME, XDG dirs and MAITRE_HOME, recording stubs first on PATH.
function newcomer(): { dir: string; fake: FakeBin; env: NodeJS.ProcessEnv; run: (...argv: string[]) => SpawnSyncReturns<string> } {
  const dir = mkdtempSync(join(tmpdir(), 'maitre-doctor-'));
  const fake = fakeBin();
  for (const name of STUBS) fake.add(name, { exit: 1 });
  const home = join(dir, 'user');
  mkdirSync(home);
  const env: NodeJS.ProcessEnv = {
    ...CHILD_ENV,
    HOME: home,
    MAITRE_HOME: join(dir, 'maitre'),
    XDG_CONFIG_HOME: join(home, '.config'),
    XDG_DATA_HOME: join(home, '.local', 'share'),
    XDG_STATE_HOME: join(home, '.local', 'state'),
    XDG_RUNTIME_DIR: join(dir, 'run'),
    CLAUDE_CONFIG_DIR: join(home, '.claude'),
    PATH: `${fake.bin}${delimiter}${process.env.PATH ?? ''}`,
  };
  const run = (...argv: string[]) => spawnSync(process.execPath, [MAITRE, ...argv], { env, encoding: 'utf8', timeout: 30_000 });
  return { dir, fake, env, run };
}

const cleanup = (n: { dir: string; fake: FakeBin }): void => {
  n.fake.cleanup();
  rmSync(n.dir, { recursive: true, force: true });
};

test('first run: projects says how to index, an unknown command is one line', () => {
  const n = newcomer();
  try {
    const projects = n.run('projects');
    assert.equal(projects.status, 0, projects.stderr);
    assert.equal(projects.stdout, 'No projects are indexed; run: maitre index --root <dir>\n');
    const bogus = n.run('bogus');
    assert.equal(bogus.status, 2);
    assert.equal(bogus.stdout, '');
    assert.equal(bogus.stderr, 'maitre: unknown command: bogus; run maitre --help\n');
  } finally {
    cleanup(n);
  }
});

test('first run: doctor exits 1 with a fix per failure, and only reads', () => {
  const n = newcomer();
  try {
    const r = n.run('doctor');
    assert.equal(r.status, 1, r.stderr);
    const lines = r.stdout.trimEnd().split('\n');
    assert.equal(lines.length, 10, r.stdout);
    for (const l of lines) assert.match(l, /^(ok {4}|FAIL {2})/);
    for (const l of lines.filter((l) => l.startsWith('FAIL'))) assert.match(l, /; fix: \S/);
    assert.match(r.stdout, /^FAIL {2}herdr --version failed/m);
    assert.deepEqual(n.fake.calls('herdr'), [['--version']]);
    assert.deepEqual(n.fake.calls('claude'), [['plugin', 'list']]);
    // No unit file: systemd is not even asked.
    for (const name of STUBS.filter((s) => s !== 'herdr' && s !== 'claude')) assert.deepEqual(n.fake.calls(name), [], name);
    assert.equal(existsSync(n.env.MAITRE_HOME!), false);
    assert.equal(existsSync(n.env.XDG_CONFIG_HOME!), false);
  } finally {
    cleanup(n);
  }
});

test('doctor on a set up machine with a running lounge: all ok, exit 0', async () => {
  const n = newcomer();
  let lounge: ReturnType<typeof spawn> | undefined;
  try {
    n.fake.add('herdr', { stdout: 'herdr 0.8.2\n', exit: 0 });
    n.fake.add('claude', { stdout: 'maitre@maitre\n', exit: 0 });
    n.fake.add('systemctl', { stdout: 'active\n', exit: 0 });
    n.env.PATH = `${join(n.env.HOME!, '.local', 'bin')}${delimiter}${n.env.PATH}`;
    const unit = join(n.env.XDG_CONFIG_HOME!, 'systemd', 'user');
    mkdirSync(unit, { recursive: true });
    writeFileSync(join(unit, 'maitre.service'), '');
    mkdirSync(join(n.env.MAITRE_HOME!, 'state'), { recursive: true });
    writeFileSync(join(n.env.MAITRE_HOME!, 'state', 'projects.json'), JSON.stringify([{ name: 'a', path: '/a', base: 'main', branchPrefix: 'maitre/' }]));
    lounge = spawn(process.execPath, [MAITRE, 'serve', '--port', '0'], { env: n.env, stdio: 'ignore' });
    for (let i = 0; i < 200 && (await liveLounge(n.env)) === undefined; i++) await new Promise((r) => setTimeout(r, 50));
    const r = n.run('doctor');
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.match(r.stdout, /^ok {4}herdr 0\.8\.2$/m);
    assert.match(r.stdout, /^ok {4}project index: 1 project\(s\)$/m);
    assert.match(r.stdout, /^ok {4}lounge answering on port \d+$/m);
    assert.ok(n.fake.calls('systemctl').some((a) => a.join(' ') === '--user is-active maitre'));
  } finally {
    lounge?.kill('SIGKILL');
    cleanup(n);
  }
});
