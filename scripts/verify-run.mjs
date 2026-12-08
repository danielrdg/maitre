// Runs maitre for a verifier on a throwaway home inside a run folder, and stops what it started.
// Node built-ins only, so `cleanup` works even when the install or the build failed.
//
//   node scripts/verify-run.mjs doctor  <run>
//   node scripts/verify-run.mjs cli     <run> [--name <n>] -- <maitre args>
//   node scripts/verify-run.mjs lounge  <run> [--live]
//   node scripts/verify-run.mjs cleanup <run>
//
// Every process started here carries MAITRE_VERIFY_RUN=<run>; cleanup stops each live process
// with that exact value (TERM, then KILL), so nothing outside the run is touched.
import { spawn, spawnSync } from 'node:child_process';
import { chmodSync, closeSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as sleep } from 'node:timers/promises';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const MAITRE = join(ROOT, 'bin', 'maitre');
const MARK = 'MAITRE_VERIFY_RUN';
const USAGE = 'usage: node scripts/verify-run.mjs doctor|cli|lounge|cleanup <run folder> [...]';
// Tools that reach the owner's sessions, windows or GitHub: each is a stub that fails, first on PATH.
const STUBS = ['herdr', 'tmux', 'gh', 'claude', 'systemctl', 'notify-send', 'xdg-open', 'gnome-extensions', 'gsettings'];

function fail(msg, code = 2) {
  console.error(`verify-run: ${msg}`);
  process.exit(code);
}

const inside = (parent, child) => {
  const r = relative(parent, child);
  return r === '' || (!r.startsWith('..') && !isAbsolute(r));
};

function runFolder(arg) {
  if (arg === undefined) fail(USAGE);
  if (!isAbsolute(arg)) fail(`the run folder must be an absolute path: ${arg}`);
  const run = resolve(arg);
  // Inside a pass run, MAITRE_HOME is already the run's own home; the owner's is then the default one.
  const set = process.env.MAITRE_HOME ? resolve(process.env.MAITRE_HOME) : undefined;
  const realHome = set !== undefined && set !== join(run, 'home') ? set : join(process.env.HOME || homedir(), '.maitre');
  if (inside(run, realHome)) fail(`${run} holds the real maitre home (${realHome}); use a folder of its own`);
  return run;
}

// The environment of everything started for the run: its own maitre home, user home and config dirs.
function runEnv(run) {
  const user = join(run, 'user');
  const fakebin = join(run, 'fakebin');
  const env = { ...process.env };
  for (const k of Object.keys(env)) if (k === 'TMUX' || k === 'TMUX_PANE' || k.startsWith('HERDR_') || k === 'MAITRE_ROOM' || k === 'MAITRE_RECEPTION') delete env[k];
  return {
    ...env,
    MAITRE_HOME: join(run, 'home'),
    HOME: user,
    XDG_CONFIG_HOME: join(user, '.config'),
    XDG_DATA_HOME: join(user, '.local', 'share'),
    XDG_STATE_HOME: join(user, '.local', 'state'),
    CLAUDE_CONFIG_DIR: join(user, '.claude'),
    PATH: `${fakebin}${delimiter}${env.PATH ?? ''}`,
    [MARK]: run,
  };
}

function prepare(run) {
  for (const d of ['home', 'user', 'fakebin']) mkdirSync(join(run, d), { recursive: true });
  for (const name of STUBS) {
    const p = join(run, 'fakebin', name);
    // A stub the verifier replaced with its own fake stays as it is.
    if (existsSync(p)) continue;
    writeFileSync(p, `#!/bin/sh\necho "verify-run: ${name} is stubbed in this run; put a fake at $0 to change that" >&2\nexit 1\n`);
    chmodSync(p, 0o755);
  }
}

function doctor(run) {
  prepare(run);
  const env = runEnv(run);
  const found = (cmd) => spawnSync('sh', ['-c', `command -v ${cmd}`], { encoding: 'utf8' }).stdout.trim();
  const chrome = process.env.CHROME_PATH || ['google-chrome', 'google-chrome-stable', 'chromium', 'chromium-browser'].map(found).find((p) => p !== '') || '';
  const x264 = spawnSync('ffmpeg', ['-hide_banner', '-encoders'], { encoding: 'utf8' });
  const lines = [
    `node ${process.version}`,
    `run folder ${run}`,
    `MAITRE_HOME ${env.MAITRE_HOME}`,
    `dist ${existsSync(join(ROOT, 'dist', 'src', 'cli.js')) ? 'built' : 'MISSING (run: npm ci && npm run build)'}`,
    `puppeteer-core ${existsSync(join(ROOT, 'node_modules', 'puppeteer-core')) ? 'installed' : 'MISSING (run: npm ci)'}`,
    `chrome ${chrome || 'MISSING (set CHROME_PATH)'}`,
    `ffmpeg ${x264.status === 0 ? (/libx264/.test(x264.stdout) ? 'with libx264' : 'WITHOUT libx264') : 'MISSING'}`,
    `stubs ${STUBS.join(' ')}`,
  ];
  console.log(lines.join('\n'));
  return lines.some((l) => /MISSING|WITHOUT/.test(l)) ? 1 : 0;
}

function cli(run, args) {
  let name = 'out';
  if (args[0] === '--name') {
    name = args[1] ?? fail(USAGE);
    args = args.slice(2);
  }
  if (args[0] !== '--') fail('usage: node scripts/verify-run.mjs cli <run> [--name <n>] -- <maitre args>');
  args = args.slice(1);
  if (!/^[\w.-]+$/.test(name)) fail(`bad --name: ${name}`);
  prepare(run);
  const env = runEnv(run);
  const r = spawnSync(process.execPath, [MAITRE, ...args], { cwd: run, env, encoding: 'utf8', timeout: 5 * 60 * 1000 });
  const shown = `$ maitre ${args.join(' ')}\n# MAITRE_HOME=${env.MAITRE_HOME}\n--- stdout\n${r.stdout ?? ''}--- stderr\n${r.stderr ?? ''}exit: ${r.status ?? r.signal}\n`;
  writeFileSync(join(run, `cli-${name}.txt`), shown);
  process.stdout.write(shown);
  return r.status ?? 1;
}

async function lounge(run, args) {
  const live = args.includes('--live');
  prepare(run);
  const log = join(run, 'lounge.log');
  // Append mode: the log is rewritten below without the key, and the lounge's later lines still land at its end.
  writeFileSync(log, '');
  const fd = openSync(log, 'a');
  const child = spawn(process.execPath, [MAITRE, 'lounge', ...(live ? [] : ['--demo']), '--no-open', '--port', '0', '--lang', 'en'], {
    cwd: run,
    env: runEnv(run),
    detached: true,
    stdio: ['ignore', fd, fd],
  });
  closeSync(fd);
  child.unref();
  writeFileSync(join(run, 'lounge.pid'), `${child.pid}\n`);
  for (let i = 0; i < 150; i++) {
    const text = readFileSync(log, 'utf8');
    const m = /maitre lounge: (http\S+)/.exec(text);
    if (m) {
      writeFileSync(log, text.replace(/([?&]key=)[^&\s]+/g, '$1…'));
      writeFileSync(join(run, 'lounge.url'), `${m[1]}\n`);
      console.log(m[1]);
      return 0;
    }
    if (child.exitCode !== null) break;
    await sleep(100);
  }
  fail(`the lounge did not start; see ${log}`, 1);
}

// This process and every ancestor: the verifier runs cleanup through a shell, and it carries the marker too.
function ancestors() {
  const seen = new Set();
  let pid = process.pid;
  while (pid > 1 && !seen.has(pid)) {
    seen.add(pid);
    try {
      pid = Number(/^\d+ \(.*\) \S+ (\d+)/s.exec(readFileSync(`/proc/${pid}/stat`, 'latin1'))?.[1] ?? 0);
    } catch {
      break;
    }
  }
  return seen;
}

function marked(run) {
  const needle = `${MARK}=${run}`;
  const skip = ancestors();
  const out = [];
  for (const d of readdirSync('/proc')) {
    if (!/^\d+$/.test(d) || skip.has(Number(d))) continue;
    try {
      if (readFileSync(`/proc/${d}/environ`, 'latin1').split('\0').includes(needle)) out.push(Number(d));
    } catch {
      // gone, or not ours to read
    }
  }
  return out;
}

// A zombie has exited; it only waits for its parent to read its status.
const alive = (pid) => {
  try {
    return !/^\d+ \(.*\) Z/.test(readFileSync(`/proc/${pid}/stat`, 'latin1'));
  } catch {
    return false;
  }
};

async function cleanup(run) {
  const pids = marked(run);
  if (pids.length === 0) {
    console.log('verify-run: nothing to stop');
    return 0;
  }
  for (const p of pids) try { process.kill(p, 'SIGTERM'); } catch {}
  for (let i = 0; i < 50 && pids.some(alive); i++) await sleep(100);
  for (const p of pids.filter(alive)) try { process.kill(p, 'SIGKILL'); } catch {}
  await sleep(100);
  const left = pids.filter(alive);
  console.log(`verify-run: stopped ${pids.filter((p) => !left.includes(p)).join(' ')}`);
  if (left.length > 0) fail(`still running: ${left.join(' ')}`, 1);
  return 0;
}

const [cmd, arg, ...rest] = process.argv.slice(2);
const cmds = { doctor: () => doctor(runFolder(arg)), cli: () => cli(runFolder(arg), rest), lounge: () => lounge(runFolder(arg), rest), cleanup: () => cleanup(runFolder(arg)) };
if (!(cmd in cmds)) fail(USAGE);
process.exitCode = await cmds[cmd]();
