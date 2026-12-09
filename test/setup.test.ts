import { CHILD_ENV, REAL_PLATFORM } from './as-linux.js';
import { after } from 'node:test';
import { testOn } from './win32.js';
import assert from 'node:assert/strict';
import { writeExe } from './fake-exe.js';
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { KEYBINDING_PATH, MARKER, parseSetupArgs, parseStrings, planSetup, type Probe } from '../src/setup.js';
import { runtimeContent } from '../src/runtime-pointer.js';
import { fakeBin } from './fake-bin.js';
import { assistant, at, user, writeTranscript } from './transcript-fixtures.js';

const test = testOn(import.meta.url);

const REPO = fileURLToPath(new URL('../..', import.meta.url)).replace(/\/$/, '');
const MAITRE = join(REPO, 'bin', 'maitre');
const FAKE_GSETTINGS = join(REPO, 'test', 'fixtures', 'fake-gsettings.mjs');
const FAKE_SYSTEMCTL = join(REPO, 'test', 'fixtures', 'fake-systemctl.mjs');
const FAKE_BIN = join(REPO, 'test', 'fixtures', 'fake-bin.mjs');
const MK = 'org.gnome.settings-daemon.plugins.media-keys';
const OURS = `${MK}.custom-keybinding:${KEYBINDING_PATH}`;
const TRAY = 'org.gnome.shell.keybindings';

const MISSING = 'Node.js or the maître folder is missing; run ./setup again from the maître folder';
const wrapperOf = (home: string) =>
  [
    '#!/bin/sh',
    MARKER,
    ...(home ? [`[ -n "\${MAITRE_HOME:-}" ] || MAITRE_HOME='${home}'; export MAITRE_HOME`] : []),
    `if [ ! -x '${process.execPath}' ] || [ ! -f '${MAITRE}' ]; then`,
    `  echo 'maitre: ${MISSING}' >&2`,
    `  [ "$1" = serve ] || notify-send 'maître' '${MISSING}' 2>/dev/null`,
    '  exit 1',
    'fi',
    `exec '${process.execPath}' '${MAITRE}' "$@"`,
    '',
  ].join('\n');

const cleanups: (() => void)[] = [];
after(() => {
  for (const c of cleanups) c();
});

type Db = Record<string, Record<string, string>>;

interface Box {
  root: string;
  home: string;
  mh: string;
  config: string;
  data: string;
  code: string;
  fakes: string;
  db: string;
  env: NodeJS.ProcessEnv;
  run(...args: string[]): { status: number | null; out: string };
  readDb(): Db;
  logs: string;
  claudeConfig: string;
  calls(name: 'gsettings' | 'systemctl' | 'claude'): string[][];
}

const SEED: Db = {
  [TRAY]: { 'toggle-message-tray': "['<Super>v', '<Super>m']", 'toggle-overview': "['<Super>s']" },
  [MK]: { 'custom-keybindings': '@as []', home: "['<Super>e']" },
  'org.gnome.desktop.wm.keybindings': { minimize: "['<Super>h']" },
};

// Only the fakes are on PATH: the real gsettings, systemctl and claude talk to the session's dconf and user manager,
// which no temp HOME isolates.
function sandbox(opts: { db?: Db; xdg?: boolean; claude?: boolean; herdr?: boolean; git?: boolean } = {}): Box {
  const root = mkdtempSync(join(tmpdir(), 'maitre-setup-'));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  const home = join(root, 'home');
  const mh = join(home, '.maitre');
  const config = opts.xdg === false ? join(home, '.config') : join(root, 'xdg-config');
  const data = opts.xdg === false ? join(home, '.local', 'share') : join(root, 'xdg-data');
  const code = join(root, 'code');
  const fakes = join(root, 'fakes');
  const logs = join(root, 'logs');
  const db = join(root, 'dconf.json');
  for (const d of [home, join(code, 'alpha', '.git'), fakes, logs]) mkdirSync(d, { recursive: true });
  writeFileSync(db, JSON.stringify(opts.db ?? SEED, null, 2) + '\n');
  const fake = (name: string, script: string, args: string[]) => {
    writeExe(join(fakes, name), `#!/bin/sh\nexec '${process.execPath}' '${script}' ${args.map((a) => `'${a}'`).join(' ')} "$@"\n`);
  };
  fake('gsettings', FAKE_GSETTINGS, [db, join(logs, 'gsettings.log')]);
  fake('systemctl', FAKE_SYSTEMCTL, [join(logs, 'systemctl.log')]);
  for (const name of ['claude', 'herdr', 'git'] as const) if (opts[name] !== false) fake(name, FAKE_BIN, [logs, name]);
  const claudeConfig = join(root, 'claude-config');
  const env: NodeJS.ProcessEnv = { ...CHILD_ENV, HOME: home, MAITRE_HOME: mh, PATH: fakes, XDG_CURRENT_DESKTOP: 'ubuntu:GNOME', LANG: 'C.UTF-8', CLAUDE_CONFIG_DIR: claudeConfig, DISABLE_AUTOUPDATER: '1' };
  if (opts.xdg !== false) {
    env.XDG_CONFIG_HOME = config;
    env.XDG_DATA_HOME = data;
  }
  const calls = (name: string): string[][] => {
    const log = join(logs, `${name}.log`);
    return existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l) as string[]) : [];
  };
  return {
    root,
    home,
    mh,
    config,
    data,
    code,
    fakes,
    db,
    env,
    logs,
    claudeConfig,
    run: (...args) => {
      const r = spawnSync(process.execPath, [MAITRE, 'setup', ...args], { env, encoding: 'utf8', input: '' });
      return { status: r.status, out: r.stdout + r.stderr };
    },
    readDb: () => JSON.parse(readFileSync(db, 'utf8')) as Db,
    calls,
  };
}

const paths = (b: Box) => ({
  wrapper: join(b.mh, 'bin', 'maitre'),
  local: join(b.home, '.local', 'bin', 'maitre'),
  unit: join(b.config, 'systemd', 'user', 'maitre.service'),
  desktop: join(b.data, 'applications', 'maitre.desktop'),
  icon192: join(b.data, 'icons', 'hicolor', '192x192', 'apps', 'maitre.png'),
  icon512: join(b.data, 'icons', 'hicolor', '512x512', 'apps', 'maitre.png'),
});

function snapshot(dir: string, out: Record<string, string> = {}): Record<string, string> {
  if (!existsSync(dir)) return out;
  for (const name of readdirSync(dir).sort()) {
    const p = join(dir, name);
    const st = statSync(p);
    if (st.isDirectory()) {
      out[p] = `dir ${(st.mode & 0o777).toString(8)}`;
      snapshot(p, out);
    } else {
      out[p] = `${(st.mode & 0o777).toString(8)} ${readFileSync(p).toString('base64')}`;
    }
  }
  return out;
}

const state = (b: Box) => ({ ...snapshot(b.home), ...snapshot(b.config), ...snapshot(b.data), db: readFileSync(b.db, 'utf8') });
const mode = (p: string) => statSync(p).mode & 0o777;
const read = (p: string) => readFileSync(p, 'utf8');

const pluginOf = (argv: string[]) => (parseSetupArgs(argv) as { plugin?: string }).plugin;

test('parseSetupArgs reads every flag and rejects bad input', () => {
  assert.deepEqual(parseSetupArgs([]), { shortcut: '<Super>m', noShortcut: false, noService: false, yes: false, dryRun: false, uninstall: false, plugin: 'ask' });
  assert.equal(pluginOf(['--plugin']), 'yes');
  assert.equal(pluginOf(['--no-plugin']), 'no');
  assert.equal(pluginOf(['--no-plugin', '--plugin']), 'yes');
  assert.deepEqual(parseSetupArgs(['--roots', '/a, /b ,', '--shortcut', '<Super><Alt>k', '--no-service', '--yes', '--dry-run']), {
    roots: ['/a', '/b'],
    shortcut: '<Super><Alt>k',
    noShortcut: false,
    noService: true,
    yes: true,
    dryRun: true,
    uninstall: false,
    plugin: 'ask',
  });
  assert.equal(parseSetupArgs(['--uninstall', '--no-shortcut']).hasOwnProperty('error'), false);
  for (const bad of [['--roots'], ['--roots', ''], ['--shortcut'], ['--shortcut', 'Super+M'], ['--shortcut', "<Super>m' ; x"], ['--bogus'], ['extra']]) {
    assert.ok('error' in parseSetupArgs(bad), bad.join(' '));
  }
});

test('parseStrings reads the GVariant text gsettings prints', () => {
  assert.deepEqual(parseStrings('@as []'), []);
  assert.deepEqual(parseStrings('[]'), []);
  assert.deepEqual(parseStrings("['<Super>v', '<Super>m']"), ['<Super>v', '<Super>m']);
  assert.deepEqual(parseStrings(`['a\\\\b', "it's"]`), ['a\\b', "it's"]);
  assert.deepEqual(parseStrings("'maître'"), ['maître']);
  assert.equal(parseStrings('uint32 0'), undefined);
  assert.equal(parseStrings("['a'"), undefined);
});

test('fresh install writes every file with the marker, the unit runs an absolute node with the setup-time PATH', () => {
  const b = sandbox();
  const p = paths(b);
  const r = b.run('--yes', '--roots', b.code);
  assert.equal(r.status, 0, r.out);
  assert.match(r.out, /indexed 1 project/);
  assert.deepEqual(JSON.parse(read(join(b.mh, 'config.json'))).roots, [b.code]);

  const wrapper = wrapperOf(b.mh);
  assert.equal(read(p.wrapper), wrapper);
  assert.equal(mode(p.wrapper), 0o755);
  assert.equal(read(p.local), wrapper);
  assert.equal(mode(p.local), 0o755);
  assert.match(r.out, /\.local\/bin is not on your PATH/);
  const version = spawnSync(p.wrapper, ['--version'], { env: b.env, encoding: 'utf8' });
  assert.equal(version.status, 0, version.stderr);

  const unit = read(p.unit);
  assert.equal(mode(p.unit), 0o644);
  for (const line of [
    MARKER,
    `ExecStart=${p.wrapper} serve`,
    'Restart=on-failure',
    'RestartSec=2',
    'KillMode=process',
    'OOMPolicy=continue',
    `Environment=PATH=${b.fakes}`,
    `Environment=MAITRE_HOME=${b.mh}`,
    'After=graphical-session.target',
    'WantedBy=graphical-session.target',
  ]) {
    assert.ok(unit.split('\n').includes(line), `unit lacks ${line}:\n${unit}`);
  }
  assert.ok(unit.indexOf('After=graphical-session.target') < unit.indexOf('[Service]'), unit);
  assert.ok(!unit.includes('default.target'), unit);
  assert.deepEqual(b.calls('systemctl'), [
    ['--user', 'daemon-reload'],
    ['--user', 'reenable', 'maitre'],
    ['--user', 'start', 'maitre'],
  ]);

  const desktop = read(p.desktop);
  assert.equal(mode(p.desktop), 0o644);
  for (const line of [MARKER, 'Name=maître', `Exec=${p.wrapper} open`, 'Icon=maitre', 'StartupWMClass=maitre', 'Actions=terminal;', '[Desktop Action terminal]', `Exec=x-terminal-emulator -e ${p.wrapper}`]) {
    assert.ok(desktop.split('\n').includes(line), `desktop lacks ${line}:\n${desktop}`);
  }
  assert.deepEqual(readFileSync(p.icon192), readFileSync(join(REPO, 'docs', 'assets', 'icon-192.png')));
  assert.deepEqual(readFileSync(p.icon512), readFileSync(join(REPO, 'docs', 'assets', 'icon-512.png')));
  assert.equal(mode(p.icon192), 0o644);

  const db = b.readDb();
  assert.equal(db[MK]['custom-keybindings'], `['${KEYBINDING_PATH}']`);
  assert.deepEqual(db[OURS], { name: "'maître'", command: `'${p.wrapper} prompt'`, binding: "'<Super>m'" });
  assert.equal(db[TRAY]['toggle-message-tray'], "['<Super>v']");
  assert.equal(db[TRAY]['toggle-overview'], "['<Super>s']");
  assert.match(r.out, /toggle-message-tray/);
  assert.ok(b.calls('gsettings').length > 0);
});

test('the wrapper says to re-run setup when Node or the clone is gone, and stays quiet on the desktop for the service', () => {
  const b = sandbox();
  assert.equal(b.run('--yes', '--roots', b.code, '--no-service', '--no-shortcut').status, 0);
  const fb = fakeBin();
  cleanups.push(fb.cleanup);
  fb.add('notify-send');
  const text = read(paths(b).wrapper);
  const broken = (name: string, from: string, to: string) => {
    const path = join(b.root, name);
    writeFileSync(path, text.replaceAll(from, to), { mode: 0o755 });
    return path;
  };
  const noNode = broken('no-node', process.execPath, join(b.root, 'gone', 'node'));
  const noClone = broken('no-clone', MAITRE, join(b.root, 'gone', 'bin', 'maitre'));
  const env = { ...b.env, PATH: fb.bin };

  const a = spawnSync(noNode, ['prompt'], { env, encoding: 'utf8' });
  assert.equal(a.status, 1);
  assert.equal(a.stderr, `maitre: ${MISSING}\n`);
  assert.deepEqual(fb.calls('notify-send'), [['maître', MISSING]]);

  const s = spawnSync(noClone, ['serve'], { env, encoding: 'utf8' });
  assert.equal(s.status, 1);
  assert.equal(s.stderr, `maitre: ${MISSING}\n`);
  assert.equal(fb.calls('notify-send').length, 1);

  const quiet = spawnSync(noClone, ['open'], { env: { ...b.env, PATH: join(b.root, 'empty') }, encoding: 'utf8' });
  assert.equal(quiet.status, 1);
  assert.equal(quiet.stderr, `maitre: ${MISSING}\n`);
});

test('running setup twice changes nothing more, and install → install → uninstall restores the message tray', () => {
  const b = sandbox();
  assert.equal(b.run('--yes', '--roots', b.code).status, 0);
  const first = state(b);
  const r = b.run('--yes', '--roots', b.code);
  assert.equal(r.status, 0, r.out);
  assert.deepEqual(state(b), first);
  assert.deepEqual(b.calls('systemctl'), [
    ['--user', 'daemon-reload'],
    ['--user', 'reenable', 'maitre'],
    ['--user', 'start', 'maitre'],
    ['--user', 'daemon-reload'],
    ['--user', 'reenable', 'maitre'],
    ['--user', 'start', 'maitre'],
    ['--user', 'try-restart', 'maitre'],
  ]);
  const dry = b.run('--yes', '--roots', b.code, '--dry-run');
  assert.ok(dry.out.split('\n').includes('run systemctl --user try-restart maitre'), dry.out);
  assert.equal(b.readDb()[MK]['custom-keybindings'], `['${KEYBINDING_PATH}']`);
  const u = b.run('--uninstall');
  assert.equal(u.status, 0, u.out);
  assert.equal(b.readDb()[TRAY]['toggle-message-tray'], "['<Super>v', '<Super>m']");
});

test('a foreign ~/.local/bin/maitre is left alone; the unit, the app and the shortcut use maître\'s own wrapper', () => {
  const b = sandbox();
  const p = paths(b);
  mkdirSync(dirname(p.local), { recursive: true });
  writeFileSync(p.local, '#!/bin/sh\necho mine\n', { mode: 0o700 });
  const r = b.run('--yes', '--roots', b.code);
  assert.equal(r.status, 0, r.out);
  assert.equal(read(p.local), '#!/bin/sh\necho mine\n');
  assert.equal(mode(p.local), 0o700);
  assert.match(r.out, new RegExp(`left ${p.local.replace(/[.]/g, '\\.')}`));
  assert.ok(read(p.unit).includes(`ExecStart=${p.wrapper} serve`));
  assert.ok(read(p.desktop).includes(`Exec=${p.wrapper} open`));
  assert.equal(b.readDb()[OURS].command, `'${p.wrapper} prompt'`);

  const u = b.run('--uninstall');
  assert.equal(u.status, 0, u.out);
  assert.equal(read(p.local), '#!/bin/sh\necho mine\n');
});

test('another custom keybinding on <Super>m skips the shortcut and changes no setting', () => {
  const other = '/org/gnome/settings-daemon/plugins/media-keys/custom-keybindings/custom0/';
  const db: Db = {
    ...SEED,
    [MK]: { 'custom-keybindings': `['${other}']` },
    [`${MK}.custom-keybinding:${other}`]: { name: "'Music'", command: "'player'", binding: "'<Super>M'" },
  };
  const b = sandbox({ db });
  const r = b.run('--yes', '--roots', b.code);
  assert.equal(r.status, 0, r.out);
  assert.match(r.out, /skipping the shortcut: <Super>m is held by the custom shortcut "Music"/);
  assert.deepEqual(b.readDb(), db);
  assert.ok(b.calls('gsettings').every((c) => c[0] !== 'set' && c[0] !== 'reset'));
});

test('another GNOME binding on the chosen accelerator skips the shortcut', () => {
  const b = sandbox();
  const r = b.run('--yes', '--roots', b.code, '--shortcut', '<Super>h');
  assert.equal(r.status, 0, r.out);
  assert.match(r.out, /<Super>h is held by org\.gnome\.desktop\.wm\.keybindings minimize/);
  assert.deepEqual(b.readDb(), SEED);
});

test('--dry-run prints one line per action and leaves every temp dir byte-identical', () => {
  const b = sandbox({ xdg: false });
  const before = state(b);
  const r = b.run('--yes', '--roots', b.code, '--dry-run');
  assert.equal(r.status, 0, r.out);
  assert.deepEqual(state(b), before);
  assert.deepEqual(b.calls('systemctl'), []);
  assert.ok(b.calls('gsettings').every((c) => c[0] === 'get' || c[0] === 'list-recursively'));
  const p = paths(b);
  for (const line of [
    `run ${process.execPath} ${MAITRE} index --root ${b.code}`,
    `write ${p.wrapper} (0755)`,
    `write ${p.local} (0755)`,
    `write ${join(b.home, '.config', 'systemd', 'user', 'maitre.service')} (0644)`,
    'run systemctl --user daemon-reload',
    'run systemctl --user reenable maitre',
    'run systemctl --user start maitre',
    `copy ${join(REPO, 'docs', 'assets', 'icon-192.png')} -> ${p.icon192}`,
    `write ${p.desktop} (0644)`,
    `gset ${MK} custom-keybindings ['${KEYBINDING_PATH}']`,
    `gset ${TRAY} toggle-message-tray ['<Super>v']`,
  ]) {
    assert.ok(r.out.split('\n').includes(line), `missing "${line}" in:\n${r.out}`);
  }
});

test('uninstall removes every maître file, the unit and the keybinding, and keeps config.json', () => {
  const b = sandbox();
  const p = paths(b);
  assert.equal(b.run('--yes', '--roots', b.code).status, 0);
  const config = read(join(b.mh, 'config.json'));
  const r = b.run('--uninstall');
  assert.equal(r.status, 0, r.out);
  for (const f of Object.values(p)) assert.equal(existsSync(f), false, f);
  assert.equal(existsSync(join(b.mh, 'installed.json')), false);
  assert.equal(read(join(b.mh, 'config.json')), config);
  assert.ok(existsSync(join(b.mh, 'state', 'projects.json')));
  assert.match(r.out, /kept .*\.maitre/);
  assert.deepEqual(b.calls('systemctl').slice(3), [
    ['--user', 'disable', '--now', 'maitre'],
    ['--user', 'daemon-reload'],
  ]);
  assert.deepEqual(b.readDb(), SEED);
});

test('uninstall leaves the message tray alone when the user gave <Super>m back to it', () => {
  const b = sandbox();
  assert.equal(b.run('--yes', '--roots', b.code).status, 0);
  const db = b.readDb();
  assert.equal(db[TRAY]['toggle-message-tray'], "['<Super>v']");
  db[TRAY]['toggle-message-tray'] = "['<Super>m']";
  writeFileSync(b.db, JSON.stringify(db));
  const r = b.run('--uninstall');
  assert.equal(r.status, 0, r.out);
  assert.equal(b.readDb()[TRAY]['toggle-message-tray'], "['<Super>m']");
});

test('uninstall keeps a file that lost the marker after setup', () => {
  const b = sandbox();
  const p = paths(b);
  assert.equal(b.run('--yes', '--roots', b.code).status, 0);
  writeFileSync(p.desktop, '[Desktop Entry]\nName=mine\n');
  const r = b.run('--uninstall');
  assert.equal(r.status, 0, r.out);
  assert.equal(read(p.desktop), '[Desktop Entry]\nName=mine\n');
  assert.equal(existsSync(p.unit), false);
});

test('a foreign unit is never overwritten and the service is not touched', () => {
  const b = sandbox();
  const p = paths(b);
  mkdirSync(dirname(p.unit), { recursive: true });
  writeFileSync(p.unit, '[Service]\nExecStart=/bin/true\n');
  const r = b.run('--yes', '--roots', b.code);
  assert.equal(r.status, 0, r.out);
  assert.equal(read(p.unit), '[Service]\nExecStart=/bin/true\n');
  assert.deepEqual(b.calls('systemctl'), []);
  assert.match(r.out, /left .*maitre\.service/);
});

test('a foreign file at maître\'s own wrapper stops setup before anything is written', () => {
  const b = sandbox();
  const p = paths(b);
  mkdirSync(dirname(p.wrapper), { recursive: true });
  writeFileSync(p.wrapper, '#!/bin/sh\n');
  const before = state(b);
  const r = b.run('--yes', '--roots', b.code);
  assert.equal(r.status, 1, r.out);
  assert.deepEqual(state(b), before);
});

test('planSetup outside GNOME prints the command to bind by hand and plans no setting', () => {
  const probe: Probe = { read: () => undefined, sha256: () => 'x', which: (n) => `/fake/${n}`, gsettings: () => undefined, claudePlugins: () => undefined };
  const env = { HOME: '/h', MAITRE_HOME: '/h/.maitre', PATH: '/h/.local/bin:/usr/bin', XDG_CURRENT_DESKTOP: 'KDE' };
  const actions = planSetup({ ...(parseSetupArgs(['--yes']) as Exclude<ReturnType<typeof parseSetupArgs>, { error: string }>), roots: ['/code'] }, env, probe);
  assert.equal(actions.filter((a) => a.kind === 'gset').length, 0);
  assert.ok(actions.some((a) => a.kind === 'note' && a.text.includes('/h/.maitre/bin/maitre prompt')));
  assert.ok(!actions.some((a) => a.kind === 'note' && a.text.includes('not on your PATH')));
});

test('a message tray without <Super>m is never touched, by setup or by uninstall', () => {
  const db: Db = { ...SEED, [TRAY]: { 'toggle-message-tray': "['<Super>v']" } };
  const b = sandbox({ db });
  assert.equal(b.run('--yes', '--roots', b.code).status, 0);
  assert.equal(b.readDb()[OURS].binding, "'<Super>m'");
  assert.ok(!b.calls('gsettings').some((c) => c[0] === 'set' && c[1] === TRAY));
  const manifest = JSON.parse(read(join(b.mh, 'installed.json'))) as { settings: { schema: string }[] };
  assert.ok(!manifest.settings.some((s) => s.schema === TRAY));
  assert.equal(b.run('--uninstall').status, 0);
  assert.deepEqual(b.readDb(), db);
});

test('planSetup quotes paths with blanks and leaves MAITRE_HOME out of the unit when it is not set', () => {
  const probe: Probe = {
    read: () => undefined,
    sha256: () => 'x',
    which: (n) => `/fake/${n}`,
    gsettings: (args) => (args[0] === 'get' ? '@as []' : undefined),
    claudePlugins: () => undefined,
  };
  const env = { HOME: '/home/a b', PATH: '/usr/bin', XDG_CURRENT_DESKTOP: 'GNOME' };
  const opts = parseSetupArgs(['--yes']) as Exclude<ReturnType<typeof parseSetupArgs>, { error: string }>;
  const actions = planSetup(opts, env, probe);
  const content = (suffix: string) => {
    const a = actions.find((x) => x.kind === 'write' && x.path.endsWith(suffix));
    assert.ok(a !== undefined && a.kind === 'write', suffix);
    return a.content.split('\n');
  };
  const wrapper = '/home/a b/.maitre/bin/maitre';
  assert.ok(content('maitre.service').includes(`ExecStart="${wrapper}" serve`));
  assert.ok(!content('maitre.service').some((l) => l.includes('MAITRE_HOME')));
  assert.ok(content('maitre.desktop').includes(`Exec="${wrapper}" open`));
  assert.ok(content('maitre.desktop').includes(`Exec=x-terminal-emulator -e "${wrapper}"`));
  assert.equal(content('.maitre/bin/maitre').join('\n'), wrapperOf(''));
  assert.ok(!content('.maitre/bin/maitre').some((l) => l.includes('MAITRE_HOME')));
  assert.ok(!actions.some((a) => a.kind === 'run' && a.argv.includes('try-restart')));
  const command = actions.find((a) => a.kind === 'gset' && a.key === 'command');
  assert.ok(command?.kind === 'gset');
  assert.equal(command.value, `'\\'${wrapper}\\' prompt'`);
});

const manifestOf = (b: Box) => JSON.parse(read(join(b.mh, 'installed.json'))) as { files: unknown[]; settings: { schema: string; key: string; previous?: string }[] };

test('uninstall without gsettings keeps the settings it could not undo, and a later uninstall finishes', () => {
  const b = sandbox();
  const p = paths(b);
  assert.equal(b.run('--yes', '--roots', b.code).status, 0);
  const installed = b.readDb();
  renameSync(join(b.fakes, 'gsettings'), join(b.root, 'gsettings.off'));
  const r = b.run('--uninstall');
  assert.equal(r.status, 0, r.out);
  for (const f of Object.values(p)) assert.equal(existsSync(f), false, f);
  assert.deepEqual(b.readDb(), installed);
  assert.match(r.out, /kept .*installed\.json: could not undo the maître shortcut \(gsettings not found\); toggle-message-tray/);
  const left = manifestOf(b);
  assert.deepEqual(left.files, []);
  assert.equal(left.settings.find((s) => s.key === 'toggle-message-tray')?.previous, "['<Super>v', '<Super>m']");
  assert.ok(left.settings.some((s) => s.key === 'custom-keybindings'));

  renameSync(join(b.root, 'gsettings.off'), join(b.fakes, 'gsettings'));
  const again = b.run('--uninstall');
  assert.equal(again.status, 0, again.out);
  assert.deepEqual(b.readDb(), SEED);
  assert.equal(existsSync(join(b.mh, 'installed.json')), false);
});

test('an unreadable message tray is kept in installed.json, not taken as already restored', () => {
  const b = sandbox();
  assert.equal(b.run('--yes', '--roots', b.code).status, 0);
  const db = b.readDb();
  delete db[TRAY]['toggle-message-tray'];
  writeFileSync(b.db, JSON.stringify(db));
  const r = b.run('--uninstall');
  assert.equal(r.status, 0, r.out);
  assert.doesNotMatch(r.out, /already back/);
  assert.match(r.out, /could not undo toggle-message-tray \(cannot read it/);
  assert.equal(b.readDb()[MK]['custom-keybindings'], '@as []');
  assert.equal(b.readDb()[OURS], undefined);
  assert.deepEqual(manifestOf(b).settings, [{ schema: TRAY, key: 'toggle-message-tray', previous: "['<Super>v', '<Super>m']" }]);

  const fixed = b.readDb();
  fixed[TRAY]['toggle-message-tray'] = "['<Super>v']";
  writeFileSync(b.db, JSON.stringify(fixed));
  const again = b.run('--uninstall');
  assert.equal(again.status, 0, again.out);
  assert.equal(b.readDb()[TRAY]['toggle-message-tray'], "['<Super>v', '<Super>m']");
  assert.equal(existsSync(join(b.mh, 'installed.json')), false);
});

test('a re-run with another shortcut gives <Super>m back to the message tray', () => {
  const b = sandbox();
  assert.equal(b.run('--yes', '--roots', b.code).status, 0);
  const r = b.run('--yes', '--roots', b.code, '--shortcut', '<Super><Alt>k');
  assert.equal(r.status, 0, r.out);
  assert.equal(b.readDb()[OURS].binding, "'<Super><Alt>k'");
  assert.equal(b.readDb()[TRAY]['toggle-message-tray'], "['<Super>v', '<Super>m']");
  assert.ok(!manifestOf(b).settings.some((s) => s.schema === TRAY));

  // The entry is gone, so uninstall does not undo what the user changes from here on.
  const db = b.readDb();
  db[TRAY]['toggle-message-tray'] = "['<Super>v']";
  writeFileSync(b.db, JSON.stringify(db));
  assert.equal(b.run('--uninstall').status, 0);
  assert.equal(b.readDb()[TRAY]['toggle-message-tray'], "['<Super>v']");
});

test('a re-run with another shortcut keeps the tray entry while the tray cannot be read', () => {
  const b = sandbox();
  assert.equal(b.run('--yes', '--roots', b.code).status, 0);
  const db = b.readDb();
  delete db[TRAY]['toggle-message-tray'];
  writeFileSync(b.db, JSON.stringify(db));
  const r = b.run('--yes', '--roots', b.code, '--shortcut', '<Super><Alt>k');
  assert.equal(r.status, 0, r.out);
  assert.match(r.out, /cannot read toggle-message-tray/);
  assert.ok(manifestOf(b).settings.some((s) => s.schema === TRAY));
});

test('a re-run whose new shortcut is taken leaves <Super>m with maître', () => {
  const b = sandbox();
  assert.equal(b.run('--yes', '--roots', b.code).status, 0);
  const r = b.run('--yes', '--roots', b.code, '--shortcut', '<Super>h');
  assert.equal(r.status, 0, r.out);
  assert.equal(b.readDb()[OURS].binding, "'<Super>m'");
  assert.equal(b.readDb()[TRAY]['toggle-message-tray'], "['<Super>v']");
});

const pointerOf = (b: Box) => join(b.config, 'maitre', 'runtime.json');
const claudeStdout = (b: Box, text: string) => writeFileSync(join(b.logs, 'claude.stdout'), text);
const PLUGIN_LIST = 'Installed plugins:\n\n  ❯ maitre@maitre\n    Version: 0.1.0\n';
const sha = (s: string) => createHash('sha256').update(s).digest('hex');
// `plugin list` is how setup looks; what it then runs is what the tests below compare.
const acted = (b: Box) => b.calls('claude').filter((c) => c[1] !== 'list');
const MARKETPLACE_ADD = ['plugin', 'marketplace', 'add', 'danielrdg/maitre'];
const INSTALL = ['plugin', 'install', 'maitre@maitre', '--scope', 'user'];
const LATER = 'install it later with: claude plugin marketplace add danielrdg/maitre && claude plugin install maitre@maitre --scope user';

test('setup writes the runtime pointer with its hash in installed.json', () => {
  const b = sandbox();
  const r = b.run('--yes', '--roots', b.code);
  assert.equal(r.status, 0, r.out);
  const content = runtimeContent(process.execPath, b.mh);
  assert.equal(read(pointerOf(b)), content);
  assert.equal(mode(pointerOf(b)), 0o600);
  assert.deepEqual(manifestOf(b).files.find((f) => (f as { path: string }).path === pointerOf(b)), { path: pointerOf(b), sha256: sha(content) });
});

test('a second setup rewrites its own pointer; one changed by hand is left with a note', () => {
  const b = sandbox();
  assert.equal(b.run('--yes', '--roots', b.code).status, 0);
  const content = read(pointerOf(b));
  chmodSync(pointerOf(b), 0o644);
  const again = b.run('--yes', '--roots', b.code);
  assert.equal(again.status, 0, again.out);
  assert.equal(mode(pointerOf(b)), 0o600);
  assert.equal(read(pointerOf(b)), content);

  const mine = '{"v":1,"node":"/mine/node","maitreHome":"/mine"}\n';
  writeFileSync(pointerOf(b), mine);
  const third = b.run('--yes', '--roots', b.code);
  assert.equal(third.status, 0, third.out);
  assert.equal(read(pointerOf(b)), mine);
  assert.match(third.out, new RegExp(`left ${pointerOf(b).replace(/[.]/g, '\\.')}: it was not written by maitre setup`));
});

test('a pointer setup wrote for another home is refreshed by its manifest hash, with no left note', () => {
  const b = sandbox();
  assert.equal(b.run('--yes', '--roots', b.code).status, 0);
  const moved = join(b.home, '.maitre-moved');
  renameSync(b.mh, moved);
  b.env.MAITRE_HOME = moved;
  const r = b.run('--yes', '--roots', b.code);
  assert.equal(r.status, 0, r.out);
  assert.doesNotMatch(r.out, /left .*runtime\.json/);
  assert.equal(read(pointerOf(b)), runtimeContent(process.execPath, moved));
  assert.equal(mode(pointerOf(b)), 0o600);
});

test('a pointer that setup never wrote is left alone, and an identical one is taken as its own', () => {
  const foreign = sandbox();
  mkdirSync(dirname(pointerOf(foreign)), { recursive: true });
  writeFileSync(pointerOf(foreign), '{"v":1,"node":"/mine/node","maitreHome":"/mine"}\n', { mode: 0o600 });
  const r = foreign.run('--yes', '--roots', foreign.code);
  assert.equal(r.status, 0, r.out);
  assert.equal(read(pointerOf(foreign)), '{"v":1,"node":"/mine/node","maitreHome":"/mine"}\n');
  assert.match(r.out, /left .*runtime\.json: it was not written by maitre setup/);

  const same = sandbox();
  mkdirSync(dirname(pointerOf(same)), { recursive: true });
  writeFileSync(pointerOf(same), runtimeContent(process.execPath, same.mh), { mode: 0o644 });
  assert.equal(same.run('--yes', '--roots', same.code).status, 0);
  assert.equal(mode(pointerOf(same)), 0o600);
  assert.ok(manifestOf(same).files.some((f) => (f as { path: string }).path === pointerOf(same)));
});

test("a group-writable pointer of setup's own is rewritten at 0600; a foreign one is left", () => {
  const b = sandbox();
  mkdirSync(dirname(pointerOf(b)), { recursive: true });
  writeFileSync(pointerOf(b), runtimeContent(process.execPath, b.mh));
  chmodSync(pointerOf(b), 0o664);
  const r = b.run('--yes', '--no-plugin', '--roots', b.code);
  assert.equal(r.status, 0, r.out);
  assert.equal(mode(pointerOf(b)), 0o600, 'rewritten private');
  assert.doesNotMatch(r.out, /left .*runtime\.json/);
  const foreign = sandbox();
  mkdirSync(dirname(pointerOf(foreign)), { recursive: true });
  writeFileSync(pointerOf(foreign), '{"v":1,"node":"/x/node","maitreHome":"/x"}\n');
  chmodSync(pointerOf(foreign), 0o664);
  const f = foreign.run('--yes', '--no-plugin', '--roots', foreign.code);
  assert.equal(mode(pointerOf(foreign)), 0o664, 'untouched');
  assert.match(f.out, /left .*runtime\.json: another user owns it or may write it/);
});

test("a pointer another user owns is left with a note (the probe's owner)", () => {
  const probe: Probe = {
    read: () => undefined,
    sha256: () => undefined,
    which: (n) => `/fake/${n}`,
    gsettings: () => undefined,
    claudePlugins: () => undefined,
    stat: (path) => (path.endsWith('runtime.json') ? { uid: (process.getuid?.() ?? 0) + 1, mode: 0o100600 } : undefined),
  };
  const env = { HOME: '/h', MAITRE_HOME: '/h/.maitre', PATH: '/usr/bin', XDG_CURRENT_DESKTOP: 'KDE' };
  const opts = { ...(parseSetupArgs(['--yes']) as Exclude<ReturnType<typeof parseSetupArgs>, { error: string }>), plugin: 'no' as const };
  const actions = planSetup(opts, env, probe);
  assert.ok(!actions.some((a) => a.kind === 'write' && a.path.endsWith('runtime.json')));
  assert.ok(actions.some((a) => a.kind === 'note' && /runtime\.json: another user owns it or may write it/.test(a.text)));
});

test('a MAITRE_HOME the pointer cannot hold skips the pointer with a note, and the rest of setup goes on', () => {
  const probe: Probe = { read: () => undefined, sha256: () => undefined, which: (n) => `/fake/${n}`, gsettings: () => undefined, claudePlugins: () => undefined };
  for (const mh of ['/h/odd"home', '/h/odd\\home']) {
    const env = { HOME: '/h', MAITRE_HOME: mh, PATH: '/usr/bin', XDG_CURRENT_DESKTOP: 'KDE' };
    for (const plugin of ['no', 'yes'] as const) {
      const opts = { ...(parseSetupArgs(['--yes']) as Exclude<ReturnType<typeof parseSetupArgs>, { error: string }>), plugin };
      const actions = planSetup(opts, env, probe);
      assert.ok(actions.some((a) => a.kind === 'write' && a.path === join(mh, 'bin', 'maitre')), 'the wrapper is still written');
      assert.ok(!actions.some((a) => a.kind === 'write' && a.path.endsWith('runtime.json')), 'no pointer');
      assert.ok(actions.some((a) => a.kind === 'note' && /^left .*runtime\.json: .*cannot hold/.test(a.text)), JSON.stringify(actions.filter((a) => a.kind === 'note')));
      assert.equal(actions.some((a) => a.kind === 'run' && a.argv[0] === 'claude'), plugin === 'yes', plugin);
    }
  }
});

test('--uninstall removes an unchanged pointer, keeps a changed one, and never runs claude plugin uninstall', () => {
  const unchanged = sandbox();
  assert.equal(unchanged.run('--yes', '--roots', unchanged.code).status, 0);
  claudeStdout(unchanged, PLUGIN_LIST);
  const r = unchanged.run('--uninstall');
  assert.equal(r.status, 0, r.out);
  assert.equal(existsSync(pointerOf(unchanged)), false);
  assert.ok(r.out.split('\n').includes("kept maître's Claude Code plugin; remove it with: claude plugin uninstall maitre@maitre"), r.out);
  assert.ok(unchanged.calls('claude').every((c) => c[1] === 'list'), JSON.stringify(unchanged.calls('claude')));

  const changed = sandbox();
  assert.equal(changed.run('--yes', '--roots', changed.code).status, 0);
  writeFileSync(pointerOf(changed), '{"v":1}\n');
  const k = changed.run('--uninstall');
  assert.equal(k.status, 0, k.out);
  assert.equal(read(pointerOf(changed)), '{"v":1}\n');
  assert.match(k.out, /left .*runtime\.json: it changed since setup/);
  assert.doesNotMatch(k.out, /claude plugin uninstall/);
});

test('--uninstall --no-plugin runs no claude command, even with the plugin listed', () => {
  const b = sandbox();
  assert.equal(b.run('--yes', '--roots', b.code, '--no-plugin').status, 0);
  claudeStdout(b, PLUGIN_LIST);
  const r = b.run('--uninstall', '--no-plugin');
  assert.equal(r.status, 0, r.out);
  assert.deepEqual(b.calls('claude'), []);
  assert.doesNotMatch(r.out, /claude plugin uninstall/);
});

test('--uninstall says nothing about the plugin when claude does not list it or is not installed', () => {
  const none = sandbox();
  assert.equal(none.run('--yes', '--roots', none.code).status, 0);
  assert.doesNotMatch(none.run('--uninstall').out, /Claude Code plugin|claude plugin/);
  const noClaude = sandbox({ claude: false });
  assert.equal(noClaude.run('--yes', '--roots', noClaude.code).status, 0);
  assert.doesNotMatch(noClaude.run('--uninstall').out, /claude plugin uninstall/);
});

test('--plugin runs marketplace add, then install at user scope', () => {
  const b = sandbox();
  const r = b.run('--yes', '--plugin', '--roots', b.code);
  assert.equal(r.status, 0, r.out);
  assert.deepEqual(acted(b), [MARKETPLACE_ADD, INSTALL]);
  assert.ok(r.out.split('\n').includes('run claude plugin marketplace add danielrdg/maitre'), r.out);
});

test('--yes alone never installs the plugin', () => {
  const b = sandbox();
  const r = b.run('--yes', '--roots', b.code);
  assert.equal(r.status, 0, r.out);
  assert.deepEqual(acted(b), []);
  assert.match(r.out, /maitre setup --plugin/);
});

test('without a terminal the plugin question is not asked and nothing is installed', () => {
  const b = sandbox();
  const r = b.run('--roots', b.code);
  assert.equal(r.status, 0, r.out);
  assert.deepEqual(acted(b), []);
  assert.doesNotMatch(r.out, /maître plugin/);
});

test('--no-plugin never asks and never installs', () => {
  const b = sandbox();
  const r = b.run('--no-plugin', '--roots', b.code);
  assert.equal(r.status, 0, r.out);
  assert.deepEqual(b.calls('claude'), []);
  assert.doesNotMatch(r.out, /Claude Code plugin|claude plugin/);
});

test('--no-plugin runs no claude command at all, even with the plugin listed', () => {
  const b = sandbox();
  claudeStdout(b, PLUGIN_LIST);
  const r = b.run('--yes', '--no-plugin', '--roots', b.code);
  assert.equal(r.status, 0, r.out);
  assert.deepEqual(b.calls('claude'), []);
});

test('the plugin list is read once per setup', () => {
  const b = sandbox();
  claudeStdout(b, PLUGIN_LIST);
  assert.equal(b.run('--yes', '--roots', b.code).status, 0);
  assert.deepEqual(b.calls('claude').filter((c) => c[1] === 'list').length, 1);
});

test('an installed plugin is updated on every setup', () => {
  for (const flags of [[], ['--plugin']]) {
    const b = sandbox();
    claudeStdout(b, PLUGIN_LIST);
    const r = b.run('--yes', '--roots', b.code, ...flags);
    assert.equal(r.status, 0, r.out);
    assert.deepEqual(acted(b), [['plugin', 'update', 'maitre@maitre']], flags.join(' '));
  }
});

test('a plugin of a similar name is not the installed one', () => {
  const b = sandbox();
  claudeStdout(b, '  maitre@maitre-extras\n  other-maitre@maitre\n');
  assert.equal(b.run('--yes', '--plugin', '--roots', b.code).status, 0);
  assert.deepEqual(acted(b), [MARKETPLACE_ADD, INSTALL]);
});

test('no claude on PATH: a note with the two commands, setup still succeeds', () => {
  const b = sandbox({ claude: false });
  const r = b.run('--yes', '--plugin', '--roots', b.code);
  assert.equal(r.status, 0, r.out);
  assert.match(r.out, /claude was not found/);
  assert.ok(r.out.includes('claude plugin marketplace add danielrdg/maitre'), r.out);
  assert.ok(r.out.includes('claude plugin install maitre@maitre --scope user'), r.out);
  assert.ok(existsSync(pointerOf(b)));
  assert.equal(b.calls('claude').length, 0);
  const none = b.run('--yes', '--no-plugin', '--roots', b.code);
  // --no-plugin says nothing about the plugin; the missing tool itself is still warned about.
  assert.doesNotMatch(none.out, /claude plugin/);
});

test('a failing plugin command does not fail setup', () => {
  const b = sandbox();
  writeFileSync(join(b.logs, 'claude.exit'), '1');
  const r = b.run('--yes', '--plugin', '--roots', b.code);
  assert.equal(r.status, 0, r.out);
  assert.ok(r.out.includes(`maitre: claude plugin marketplace add danielrdg/maitre failed; ${LATER}`), r.out);
  assert.ok(r.out.includes(`maitre: claude plugin install maitre@maitre --scope user failed; ${LATER}`), r.out);
  assert.match(r.out, /maitre: set up/);
  assert.ok(existsSync(pointerOf(b)));
  assert.ok(existsSync(paths(b).desktop));
});

test('a failing update does not fail setup either', () => {
  const b = sandbox();
  writeExe(join(b.fakes, 'claude'), `#!/bin/sh\n[ "$2" = update ] && exit 1\nprintf '%s' '${PLUGIN_LIST}'\n`);
  const r = b.run('--yes', '--roots', b.code);
  assert.equal(r.status, 0, r.out);
  assert.match(r.out, /maitre: claude plugin update maitre@maitre failed; update it later with: claude plugin update maitre@maitre/);
});

test('--dry-run lists the plugin commands and writes nothing', () => {
  const b = sandbox();
  const before = state(b);
  const r = b.run('--yes', '--plugin', '--roots', b.code, '--dry-run');
  assert.equal(r.status, 0, r.out);
  assert.deepEqual(state(b), before);
  assert.deepEqual(acted(b), []);
  const lines = r.out.split('\n');
  assert.ok(lines.includes(`write ${pointerOf(b)} (0600)`), r.out);
  assert.ok(lines.includes('run claude plugin marketplace add danielrdg/maitre'), r.out);
  assert.ok(lines.includes('run claude plugin install maitre@maitre --scope user'), r.out);
  assert.equal(existsSync(b.claudeConfig), false);
});

test('nothing under ~/.claude or ~/.claude.json is written', () => {
  const b = sandbox({ xdg: false });
  const before = snapshot(b.home);
  const r = b.run('--yes', '--plugin', '--roots', b.code);
  assert.equal(r.status, 0, r.out);
  const after = snapshot(b.home);
  const changed = Object.keys(after).filter((k) => before[k] !== after[k]).map((k) => k.slice(b.home.length + 1));
  assert.ok(changed.includes(join('.config', 'maitre', 'runtime.json')), changed.join('\n'));
  for (const c of changed) {
    assert.ok(/^(\.maitre|\.config|\.local)(\/|$)/.test(c), `unexpected write: ${c}`);
    assert.ok(!/(^|\/)\.claude/.test(c), c);
  }
  assert.equal(existsSync(join(b.home, '.claude')), false);
  assert.equal(existsSync(join(b.home, '.claude.json')), false);
  assert.equal(existsSync(b.claudeConfig), false);
  assert.equal(mode(join(b.home, '.config', 'maitre', 'runtime.json')), 0o600);
});

function planFor(answer: boolean | undefined, plugin: 'ask' | 'yes' | 'no', claudePlugins: string | undefined = undefined, claude = true) {
  const probe: Probe = {
    read: () => undefined,
    sha256: () => undefined,
    which: (n) => (n === 'claude' && !claude ? undefined : `/fake/${n}`),
    gsettings: () => undefined,
    claudePlugins: () => claudePlugins,
  };
  const env = { HOME: '/h', MAITRE_HOME: '/h/.maitre', PATH: '/usr/bin', XDG_CURRENT_DESKTOP: 'KDE' };
  const opts = { ...(parseSetupArgs(['--yes']) as Exclude<ReturnType<typeof parseSetupArgs>, { error: string }>), roots: ['/code'], plugin };
  return planSetup(opts, env, probe, answer);
}

test('planSetup installs the plugin on --plugin or a yes to the question, and on nothing else', () => {
  const installs = (a: ReturnType<typeof planFor>) => a.filter((x) => x.kind === 'run' && x.argv[0] === 'claude');
  const yes = installs(planFor(true, 'ask'));
  assert.deepEqual(yes.map((a) => a.kind === 'run' && a.argv), [['claude', ...MARKETPLACE_ADD], ['claude', ...INSTALL]]);
  for (const a of yes) assert.equal(a.kind === 'run' && a.optional, LATER);
  assert.equal(installs(planFor(undefined, 'yes')).length, 2);
  assert.equal(installs(planFor(true, 'yes')).length, 2);
  assert.equal(installs(planFor(false, 'ask')).length, 0);
  assert.equal(installs(planFor(undefined, 'ask')).length, 0);
  assert.equal(installs(planFor(true, 'no')).length, 0);
  assert.equal(installs(planFor(true, 'ask', PLUGIN_LIST)).length, 1);
  assert.equal(installs(planFor(undefined, 'no', PLUGIN_LIST)).length, 0);
  const update = installs(planFor(undefined, 'ask', PLUGIN_LIST));
  assert.deepEqual(update.map((a) => a.kind === 'run' && a.argv), [['claude', 'plugin', 'update', 'maitre@maitre']]);
  assert.equal(installs(planFor(true, 'yes', undefined, false)).length, 0);
});

// util-linux's script(1) gives these tests a terminal; macOS's takes other flags and refuses a piped stdin.
const SCRIPT = REAL_PLATFORM === 'linux' ? ['/usr/bin/script', '/bin/script'].find((f) => existsSync(f)) : undefined;
const NO_TERMINAL = SCRIPT === undefined && 'util-linux script(1) is not installed';

test('the plugin question is asked on a terminal, in two lines, and only a yes installs', { skip: NO_TERMINAL }, () => {
  const asked = (reply: string, ...flags: string[]) => {
    const b = sandbox();
    mkdirSync(b.mh, { recursive: true });
    writeFileSync(join(b.mh, 'config.json'), JSON.stringify({ rooms: { backend: 'herdr' } }));
    const command = [process.execPath, MAITRE, 'setup', '--roots', b.code, '--no-service', '--no-shortcut', ...flags].map((a) => `'${a}'`).join(' ');
    const r = spawnSync(SCRIPT!, ['-qec', command, '/dev/null'], { env: b.env, encoding: 'utf8', input: reply });
    return { b, out: r.stdout.replace(/\r/g, '') };
  };
  const q = 'With the maître plugin, every new session shows in the lounge and can be answered there.\nWithout it, the lounge only lists the live ones, read-only. Install it? [y/N] ';
  const yes = asked('y\n');
  assert.ok(yes.out.includes(q), yes.out);
  assert.deepEqual(acted(yes.b), [MARKETPLACE_ADD, INSTALL], yes.out);
  const no = asked('\n');
  assert.ok(no.out.includes(q), no.out);
  assert.deepEqual(acted(no.b), [], no.out);
  const dry = asked('y\n', '--dry-run');
  assert.ok(!dry.out.includes('Install it?'), dry.out);
  assert.deepEqual(acted(dry.b), [], dry.out);
  assert.ok(dry.out.includes('write '), dry.out);
});

test('setup refuses to run inside a verifier run (MAITRE_VERIFY_RUN set), except with --dry-run', () => {
  const tmp = mkdtempSync(join(tmpdir(), 'maitre-setup-vr-'));
  try {
    const env = { PATH: join(tmp, 'no-bin'), HOME: tmp, MAITRE_HOME: join(tmp, 'm'), XDG_CONFIG_HOME: join(tmp, 'c'), XDG_DATA_HOME: join(tmp, 'd'), MAITRE_VERIFY_RUN: tmp };
    const r = spawnSync(process.execPath, [MAITRE, 'setup', '--yes', '--no-service', '--no-shortcut', '--no-plugin'], { env, encoding: 'utf8', input: '' });
    assert.equal(r.status, 1);
    assert.match(r.stderr, /verifier run/);
    assert.equal(existsSync(join(tmp, 'm')), false, 'nothing installed');
    const dry = spawnSync(process.execPath, [MAITRE, 'setup', '--yes', '--no-service', '--no-shortcut', '--no-plugin', '--dry-run'], { env, encoding: 'utf8', input: '' });
    assert.doesNotMatch(dry.stderr, /verifier run/);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('a configured root that is gone is skipped with a warning; one given with --roots still stops setup', () => {
  const b = sandbox();
  const gone = join(b.root, 'gone');
  mkdirSync(b.mh, { recursive: true });
  writeFileSync(join(b.mh, 'config.json'), JSON.stringify({ roots: [b.code, gone] }));
  const r = b.run('--yes');
  assert.equal(r.status, 0, r.out);
  assert.ok(r.out.includes(`maitre: skipping a configured root that does not exist: ${gone}`), r.out);
  assert.match(r.out, /indexed 1 project/);
  assert.deepEqual(JSON.parse(read(join(b.mh, 'config.json'))).roots, [b.code, gone]);
  const typed = b.run('--yes', '--roots', gone);
  assert.equal(typed.status, 1, typed.out);
  assert.match(typed.out, /root not found/);
});

test("the wrapper keeps a MAITRE_HOME with } or ' as its fallback, and the caller's own wins", () => {
  const probe: Probe = { read: () => undefined, sha256: () => undefined, which: (n) => `/fake/${n}`, gsettings: () => undefined, claudePlugins: () => undefined };
  const opts = parseSetupArgs(['--yes', '--no-plugin']) as Exclude<ReturnType<typeof parseSetupArgs>, { error: string }>;
  for (const mh of ['/h/a}b', "/h/it's", '/h/$x `y` "z"']) {
    const actions = planSetup(opts, { HOME: '/h', MAITRE_HOME: mh, PATH: '/usr/bin' }, probe);
    const wrapper = actions.find((a) => a.kind === 'write' && a.path === join(mh, 'bin', 'maitre'));
    assert.ok(wrapper?.kind === 'write');
    const script = wrapper.content.replace(/^exec .*$/m, () => `printf %s "$MAITRE_HOME"`);
    for (const shell of ['/bin/sh', '/bin/bash']) {
      const value = (env: NodeJS.ProcessEnv) => spawnSync(shell, ['-c', script], { env, encoding: 'utf8' });
      const fallback = value({});
      assert.equal(fallback.stdout, mh, `${shell}: ${fallback.stderr}`);
      assert.equal(value({ MAITRE_HOME: '' }).stdout, mh);
      assert.equal(value({ MAITRE_HOME: '/other' }).stdout, '/other');
    }
  }
});

test('uninstall stops the service even when the config dir differs from the one at install', () => {
  const b = sandbox();
  const p = paths(b);
  assert.equal(b.run('--yes', '--roots', b.code).status, 0);
  b.env.XDG_CONFIG_HOME = join(b.root, 'other-config');
  const r = b.run('--uninstall');
  assert.equal(r.status, 0, r.out);
  assert.deepEqual(b.calls('systemctl').slice(3), [
    ['--user', 'disable', '--now', 'maitre'],
    ['--user', 'daemon-reload'],
  ]);
  assert.equal(existsSync(p.unit), false);
});

test('uninstall puts <Super>m back into the tray list the user has now', () => {
  const b = sandbox();
  assert.equal(b.run('--yes', '--roots', b.code).status, 0);
  const db = b.readDb();
  db[TRAY]['toggle-message-tray'] = "['<Super>x']";
  writeFileSync(b.db, JSON.stringify(db));
  const r = b.run('--uninstall');
  assert.equal(r.status, 0, r.out);
  assert.equal(b.readDb()[TRAY]['toggle-message-tray'], "['<Super>x', '<Super>m']");
});

test('./setup finds its folder when CDPATH is exported', () => {
  const root = mkdtempSync(join(tmpdir(), 'maitre-setup-sh-'));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  const repo = join(root, 'repo');
  for (const d of ['node_modules', 'src', 'bin', join('dist', 'src')]) mkdirSync(join(repo, d), { recursive: true });
  writeFileSync(join(repo, 'dist', 'src', 'cli.js'), '');
  writeFileSync(join(repo, 'bin', 'maitre'), 'console.log(process.argv.slice(2).join(" "))\n');
  copyFileSync(join(REPO, 'setup'), join(repo, 'setup'));
  const env = { CDPATH: root, PATH: `${dirname(process.execPath)}:/usr/bin:/bin` };
  const r = spawnSync('/bin/sh', ['repo/setup', '--dry-run'], { cwd: root, env, encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout, 'setup --dry-run\n');
});

test("a symlink at ~/.local/bin/maitre to maître's wrapper is kept, before and after the wrapper exists", () => {
  const b = sandbox();
  const p = paths(b);
  mkdirSync(dirname(p.local), { recursive: true });
  symlinkSync(p.wrapper, p.local);
  for (let run = 0; run < 2; run++) {
    const r = b.run('--yes', '--roots', b.code);
    assert.equal(r.status, 0, r.out);
    assert.ok(lstatSync(p.local).isSymbolicLink(), r.out);
    assert.equal(readlinkSync(p.local), p.wrapper);
  }
});

test('uninstall removes the directories left empty, and keeps one that holds something else', () => {
  const b = sandbox();
  const p = paths(b);
  assert.equal(b.run('--yes', '--roots', b.code).status, 0);
  const other = join(dirname(p.icon512), 'other.png');
  writeFileSync(other, 'x');
  const r = b.run('--uninstall');
  assert.equal(r.status, 0, r.out);
  assert.equal(existsSync(dirname(dirname(p.icon192))), false);
  assert.equal(existsSync(dirname(p.wrapper)), false);
  assert.ok(existsSync(other));
  assert.ok(existsSync(b.mh));
});

const NEEDED = [/herdr was not found on PATH; install it from https:\/\/herdr\.dev \(maître is tested with 0\.8\.2\)/, /claude was not found on PATH; install it with: curl -fsSL https:\/\/claude\.ai\/install\.sh \| bash/, /git was not found on PATH; install it with your package manager/];

test('setup stops with an install line for each missing tool, before writing anything', () => {
  const b = sandbox({ herdr: false, claude: false, git: false });
  const before = state(b);
  const r = b.run('--roots', b.code);
  assert.equal(r.status, 1, r.out);
  for (const line of NEEDED) assert.match(r.out, line);
  assert.deepEqual(state(b), before);
  assert.deepEqual(b.calls('systemctl'), []);

  const one = sandbox({ herdr: false }).run('--no-plugin');
  assert.equal(one.status, 1, one.out);
  assert.match(one.out, NEEDED[0]);
  // The sandbox runs as Linux, except on Windows, where tmux is not offered.
  if (REAL_PLATFORM !== 'win32') {
    assert.match(one.out, /tmux was not found on PATH/);
    assert.match(one.out, /no terminal was found \(x-terminal-emulator, gnome-terminal\)/);
  }
  assert.doesNotMatch(one.out, /(claude|git) was not found/);
});

test('with a missing tool, --yes and --dry-run warn and go on', () => {
  for (const flag of ['--yes', '--dry-run']) {
    const b = sandbox({ herdr: false, claude: false, git: false });
    const r = b.run(flag, '--roots', b.code);
    assert.equal(r.status, 0, r.out);
    for (const line of NEEDED) assert.match(r.out, line);
  }
});

test('a rooms value in config.json that is not an object is replaced, not spread into the saved one', { skip: process.platform === 'win32' && 'Linux setup' }, () => {
  const b = sandbox();
  mkdirSync(b.mh, { recursive: true });
  writeFileSync(join(b.mh, 'config.json'), JSON.stringify({ rooms: 'tmux' }));
  const r = b.run('--yes', '--roots', b.code, '--no-service', '--no-shortcut', '--no-plugin');
  assert.equal(r.status, 0, r.out);
  assert.deepEqual(JSON.parse(read(join(b.mh, 'config.json'))).rooms, { backend: 'herdr' });
});

test('without herdr, setup completes with tmux and saves it beside the indexed roots', { skip: process.platform === 'win32' && 'tmux does not run on Windows' }, () => {
  const b = sandbox({ herdr: false });
  writeExe(join(b.fakes, 'tmux'), '#!/bin/sh\n');
  const dry = b.run('--yes', '--dry-run', '--roots', b.code);
  assert.match(dry.out, /set rooms\.backend to "tmux"/);
  assert.ok(!existsSync(join(b.mh, 'config.json')), dry.out);
  const r = b.run('--yes', '--roots', b.code);
  assert.equal(r.status, 0, r.out);
  assert.match(r.out, /room backends this machine can run:\n {2}tmux \(default\)\n/);
  const saved = JSON.parse(read(join(b.mh, 'config.json')));
  assert.deepEqual([saved.rooms, saved.roots], [{ backend: 'tmux' }, [b.code]]);
});

test('maitre without herdr prints the install line, not ENOENT', () => {
  const b = sandbox({ herdr: false });
  // Unconfigured, a machine without herdr starts in another backend.
  mkdirSync(b.mh, { recursive: true });
  writeFileSync(join(b.mh, 'config.json'), JSON.stringify({ rooms: { backend: 'herdr' } }));
  const r = spawnSync(process.execPath, [MAITRE], { env: b.env, encoding: 'utf8', input: '' });
  assert.equal(r.status, 1, r.stdout + r.stderr);
  assert.match(r.stderr, NEEDED[0]);
  assert.doesNotMatch(r.stderr, /ENOENT/);
});

test('the default roots are the common dev folders that exist, shown with their project count before writing', () => {
  const b = sandbox();
  const code = join(b.home, 'code');
  const dev = join(b.home, 'dev');
  mkdirSync(join(code, 'one', '.git'), { recursive: true });
  mkdirSync(join(dev, 'two', '.git'), { recursive: true });
  mkdirSync(join(b.home, 'elsewhere', 'three', '.git'), { recursive: true });
  const dry = b.run('--yes', '--dry-run');
  assert.ok(dry.out.includes(`maitre: would index 2 project(s) under ${code}, ${dev}\n`), dry.out);
  const r = b.run('--yes');
  assert.equal(r.status, 0, r.out);
  const shown = r.out.indexOf(`maitre: would index 2 project(s) under ${code}, ${dev}\n`);
  assert.ok(shown >= 0 && shown < r.out.indexOf('run '), r.out);
  assert.deepEqual(JSON.parse(read(join(b.mh, 'config.json'))).roots, [code, dev]);
});

test('with no dev folder nothing is indexed (never the clone\'s parent), and setup says how to add one', () => {
  const b = sandbox();
  const r = b.run('--yes');
  assert.equal(r.status, 0, r.out);
  assert.match(r.out, /no repo folder to index; add one with: maitre index --root <dir>/);
  assert.deepEqual(JSON.parse(read(join(b.mh, 'config.json'))), { roots: [], projects: {}, rooms: { backend: 'herdr' } });
  assert.ok(!r.out.includes(`--root ${dirname(REPO)}`), r.out);
});

test('setup ends with a Next: block: the PATH line only when needed, then maitre', () => {
  const off = sandbox();
  const r = off.run('--yes', '--roots', off.code);
  assert.ok(r.out.endsWith('maitre: set up\n\nNext:\n  export PATH="$HOME/.local/bin:$PATH"  # add it to your shell profile too\n  maitre\n'), r.out);

  const on = sandbox();
  on.env.PATH = `${on.fakes}:${join(on.home, '.local', 'bin')}`;
  const o = on.run('--yes', '--roots', on.code);
  assert.ok(o.out.endsWith('maitre: set up\n\nNext:\n  maitre\n'), o.out);

  // Someone else's maitre sits at ~/.local/bin: the next step is maître's own wrapper.
  const foreign = sandbox();
  mkdirSync(dirname(paths(foreign).local), { recursive: true });
  writeFileSync(paths(foreign).local, '#!/bin/sh\n');
  const f = foreign.run('--yes', '--roots', foreign.code);
  assert.ok(f.out.endsWith(`maitre: set up\n\nNext:\n  ${paths(foreign).wrapper}\n`), f.out);
});

const DAY = 24 * 60 * 60 * 1000;
const PLUGIN_ASK = /With the maître plugin/;
const ROOTS_ASK = /Where do your repos live\?.*: /;
const BACKEND_ASK = /Open rooms with herdr\?.*\[y\/N\] /;
const PTY = { skip: existsSync('/usr/bin/script') ? false : 'needs util-linux script for a terminal' };

// Two sessions in ~/work/shop (from a subfolder and from a worktree) and one in ~/work/blog, plus ones that must not count.
function withSessions(b: Box): string {
  const work = join(b.home, 'work');
  for (const d of [join(work, 'shop', '.git'), join(work, 'shop', 'web'), join(work, 'blog', '.git'), join(b.root, 'tmp')]) mkdirSync(d, { recursive: true });
  const worktree = join(work, 'shop', '.claude', 'worktrees', 'fix');
  mkdirSync(worktree, { recursive: true });
  writeFileSync(join(worktree, '.git'), `gitdir: ${join(work, 'shop', '.git', 'worktrees', 'fix')}\n`);
  // The sandbox is under /tmp, where a session counts as throwaway, and so would these without a TMPDIR of their own.
  b.env.TMPDIR = join(b.root, 'tmp');
  for (const name of ['gnome-extensions', 'notify-send', 'xdg-open', 'tmux']) {
    writeExe(join(b.fakes, name), `#!/bin/sh\nexec '${process.execPath}' '${FAKE_BIN}' '${b.logs}' '${name}' "$@"\n`);
  }
  writeFileSync(join(b.logs, 'claude.stdout'), JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: JSON.stringify({ taskType: 'change' }) }));
  const when = Date.now() - 2 * DAY;
  const session = (id: string, cwd: string, entrypoint = 'cli', ms = when) =>
    writeTranscript(join(b.claudeConfig, 'projects'), '-invented', id, [{ type: 'attachment', entrypoint, cwd, ...at(ms) }, user(`an invented request ${id}`, { ...at(ms), uuid: `u-${id}` }), assistant('claude-sonnet-4-5', at(ms))], ms);
  session('one', join(work, 'shop', 'web'));
  session('two', worktree);
  session('three', join(work, 'blog'));
  session('headless', join(work, 'blog'), 'sdk-cli');
  session('old', join(work, 'blog'), 'cli', Date.now() - 100 * DAY);
  return work;
}

// Setup on a terminal: each answer is typed once its question shows, as a person would.
function onTerminal(b: Box, args: string[], answers: [RegExp, string][]): Promise<{ status: number | null; out: string }> {
  const command = [process.execPath, MAITRE, 'setup', ...args].map((a) => `'${a}'`).join(' ');
  const child = spawn('/usr/bin/script', ['-qefc', command, '/dev/null'], { env: { ...b.env, SHELL: '/bin/sh' } });
  let out = '';
  let seen = 0;
  const left = [...answers];
  child.stdout.on('data', (d: Buffer) => {
    out += d.toString('utf8');
    const next = left[0];
    const m = next === undefined ? null : next[0].exec(out.slice(seen));
    if (next !== undefined && m !== null) {
      seen += m.index + m[0].length;
      left.shift();
      child.stdin.write(`${next[1]}\r`);
    }
  });
  const timer = setTimeout(() => child.kill('SIGKILL'), 60_000);
  return new Promise((done) =>
    child.on('close', (status) => {
      clearTimeout(timer);
      done({ status, out: out.replace(/\r/g, '') });
    }),
  );
}

const historyOf = (b: Box) => join(b.mh, 'state', 'history.jsonl');
const classified = (b: Box) => b.calls('claude').filter((a) => a.includes('--no-session-persistence'));

test('on a terminal, setup counts past sessions, suggests their folder, and imports them on a yes', { ...PTY, skip: NO_TERMINAL }, async () => {
  const b = sandbox();
  const work = withSessions(b);
  const r = await onTerminal(b, [], [[ROOTS_ASK, ''], [BACKEND_ASK, ''], [/Install it\? \[y\/N\] /, ''], [/Import them\? \[y\/N\] /, 'y']]);
  assert.equal(r.status, 0, r.out);
  assert.match(r.out, /found 3 Claude Code sessions from the last 90 days, in 2 projects/);
  assert.ok(r.out.includes(`[${work}]`), r.out);
  assert.match(r.out, /would index 2 project\(s\)/);
  assert.match(r.out, /You ran 3 Claude Code sessions in the last 90 days\. With the maître plugin, every new session shows in the lounge and can be answered there\.\nWithout it, the lounge only lists the live ones, read-only\. Install it\? \[y\/N\] /);
  assert.match(r.out, /3 sessions to classify \(one Haiku call each\)/);
  assert.ok(r.out.indexOf('3 sessions to classify') < r.out.indexOf('Import them?'), r.out);
  assert.equal(classified(b).length, 3);
  const projects = read(historyOf(b)).trim().split('\n').map((l) => (JSON.parse(l) as { project: string }).project).sort();
  assert.deepEqual(projects, ['blog', 'shop', 'shop']);
  assert.deepEqual(acted(b).filter((a) => a[0] === 'plugin'), []);
});

test('declining the import classifies and writes nothing', { ...PTY, skip: NO_TERMINAL }, async () => {
  const b = sandbox();
  withSessions(b);
  const r = await onTerminal(b, ['--no-plugin'], [[ROOTS_ASK, ''], [BACKEND_ASK, ''], [/Import them\? \[y\/N\] /, '']]);
  assert.equal(r.status, 0, r.out);
  assert.match(r.out, /Import them\?/);
  assert.match(r.out, /maitre history import/);
  assert.match(r.out, /maitre: set up/);
  assert.equal(classified(b).length, 0);
  assert.equal(existsSync(historyOf(b)), false);
});

test('an import that fails leaves setup done', { ...PTY, skip: NO_TERMINAL }, async () => {
  const b = sandbox();
  withSessions(b);
  mkdirSync(join(b.mh, 'state'), { recursive: true });
  writeFileSync(join(b.mh, 'state', 'history.salt'), 'not a salt');
  const r = await onTerminal(b, ['--no-plugin'], [[ROOTS_ASK, ''], [BACKEND_ASK, '']]);
  assert.equal(r.status, 0, r.out);
  assert.match(r.out, /history not imported: history\.salt/);
  assert.match(r.out, /maitre: set up/);
});

test('--yes, --dry-run and no terminal say nothing about past sessions', { ...PTY, skip: NO_TERMINAL }, async () => {
  const said = /Claude Code sessions? from the last|You ran|to classify|Import them/;
  for (const run of [
    (b: Box) => onTerminal(b, ['--yes'], []),
    (b: Box) => onTerminal(b, ['--dry-run'], [[ROOTS_ASK, '']]),
    async (b: Box) => b.run(),
  ]) {
    const b = sandbox();
    const work = withSessions(b);
    const r = await run(b);
    assert.equal(r.status, 0, r.out);
    assert.doesNotMatch(r.out, said);
    assert.ok(!r.out.includes(work), r.out);
    assert.equal(classified(b).length, 0);
  }
});

test('on a terminal with no past sessions, setup offers no import and counts nothing', { ...PTY, skip: NO_TERMINAL }, async () => {
  const b = sandbox();
  const r = await onTerminal(b, [], [[ROOTS_ASK, ''], [BACKEND_ASK, ''], [/Install it\? \[y\/N\] /, '']]);
  assert.equal(r.status, 0, r.out);
  assert.doesNotMatch(r.out, /from the last 90 days|You ran|to classify|Import them/);
  assert.ok(r.out.includes('With the maître plugin, every new session shows in the lounge and can be answered there.\nWithout it, the lounge only lists the live ones, read-only. Install it? [y/N] '), r.out);
});

test('the roots typed at the prompt are saved in config.json; Enter saves the default ones', { ...PTY, skip: NO_TERMINAL }, async () => {
  const saved = async (answer: (typed: string[]) => string) => {
    const b = sandbox();
    const typed = [join(b.root, 'one'), join(b.root, 'two')];
    const dflt = join(b.home, 'code');
    for (const dir of [dflt, ...typed]) mkdirSync(dir, { recursive: true });
    const r = await onTerminal(b, ['--no-service', '--no-shortcut', '--no-plugin'], [[ROOTS_ASK, answer(typed)], [BACKEND_ASK, '']]);
    assert.equal(r.status, 0, r.out);
    return { roots: (JSON.parse(read(join(b.mh, 'config.json'))) as { roots: string[] }).roots, typed, dflt };
  };
  const answered = await saved((typed) => typed.join(', '));
  assert.deepEqual(answered.roots, answered.typed);
  const empty = await saved(() => '');
  assert.deepEqual(empty.roots, [empty.dflt]);
});

test('on a terminal, the backend is saved on a yes and not otherwise', { ...PTY, skip: NO_TERMINAL }, async () => {
  for (const reply of ['y', '']) {
    const b = sandbox();
    const r = await onTerminal(b, ['--roots', b.code, '--no-service', '--no-shortcut', '--no-plugin'], [[BACKEND_ASK, reply]]);
    assert.equal(r.status, 0, r.out);
    const saved = JSON.parse(read(join(b.mh, 'config.json'))) as { rooms?: unknown };
    assert.deepEqual(saved.rooms, reply === 'y' ? { backend: 'herdr' } : undefined, r.out);
  }
});
