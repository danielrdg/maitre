// Opt-in: drives a real throwaway `claude` (haiku) through the plugin hook, /api/hook, the lounge, the answer route and
// back into the session. It spends real model calls and uses the real HOME (the login), so it never runs in CI:
//   npm run build && MAITRE_E2E_CLAUDE=1 node --test dist/test/session-e2e.test.js
// Claude Code's own files under ~/.claude (a transcript folder named after the temp path, caches, the folder-trust entry
// in ~/.claude.json) are left where they are.
import { after, before, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { type ChildProcess, spawn, spawnSync } from 'node:child_process';
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { connect } from 'node:net';
import { delimiter, dirname, isAbsolute, join } from 'node:path';
import { homedir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { cleanEnv } from '../src/env.js';
import type { HookLine } from '../src/events.js';
import { LiveRooms, liveRoutes } from '../src/live-api.js';
import { claimLounge, loungeFile, loungeToken, readLoungeInfo } from '../src/lounge-file.js';
import { startLoungeServer, type LoungeServer } from '../src/lounge-server.js';
import { defaultScanDeps, procReader, scanOutside, type ScanDeps } from '../src/outside.js';
import type { RoomState } from '../src/room-state.js';
import { runtimeContent, runtimeFile } from '../src/runtime-pointer.js';
import { sessionEventsFile } from '../src/session-files.js';
import { interactive, sessionRoutes } from '../src/session-routes.js';
import { DecisionBoard } from '../src/session-decisions.js';
import { LiveSessions } from '../src/sessions.js';
import { onlyPids } from './outside-fixtures.js';

const ROOT = fileURLToPath(new URL('../../', import.meta.url));
const PLUGIN = join(ROOT, 'plugin');

function onPath(name: string): string | undefined {
  for (const dir of (process.env.PATH ?? '').split(delimiter)) {
    if (dir === '') continue;
    const p = join(dir, name);
    try {
      if (statSync(p).isFile()) return p;
    } catch {
      // not in this directory
    }
  }
  return undefined;
}

const CLAUDE = onPath('claude');
const TMUX = onPath('tmux');
const skip = process.env.MAITRE_E2E_CLAUDE === '1' && CLAUDE !== undefined ? false : 'needs MAITRE_E2E_CLAUDE=1 and `claude` on PATH (real model calls, real login)';

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
const note = (msg: string): void => console.log(`[e2e] ${msg}`);

async function until<T>(what: string, ms: number, probe: () => T | undefined | false, dump: () => string = () => ''): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const v = probe();
    if (v !== undefined && v !== false) return v;
    if (Date.now() > end) throw new Error(`timed out after ${ms} ms waiting for ${what}\n${dump()}`);
    await sleep(100);
  }
}

function linkOf(path: string | undefined): string | undefined {
  if (path === undefined) return undefined;
  try {
    return readlinkSync(path);
  } catch {
    return undefined;
  }
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

// SIGTERM by pid, SIGKILL 5 s later if it is still there.
async function stopPid(pid: number | undefined): Promise<void> {
  // Never 0 or 1: kill(0) is the runner's own process group.
  if (pid === undefined || !Number.isSafeInteger(pid) || pid <= 1 || !alive(pid)) return;
  try {
    process.kill(pid, 'SIGTERM');
  } catch {
    return;
  }
  const end = Date.now() + 5_000;
  while (alive(pid) && Date.now() < end) await sleep(100);
  if (alive(pid)) {
    try {
      process.kill(pid, 'SIGKILL');
    } catch {
      // gone in between
    }
  }
}

const tail = (s: string, n: number): string => (s.length > n ? s.slice(-n) : s);

interface Rig {
  root: string;
  maitreHome: string;
  xdg: string;
  work: string;
  env: NodeJS.ProcessEnv;
  server: LoungeServer;
  token: string;
  sessions: LiveSessions;
  hits: string[];
  allowed: Set<number>;
  scanDeps: ScanDeps;
}

let rig: Rig;
let scanTimer: NodeJS.Timeout | undefined;
let linkBefore: string | undefined;
let loungeStampBefore: number | undefined;
const realLounge = join(homedir(), '.maitre', 'lounge.json');
const realLoungeStamp = (): number | undefined => {
  try {
    return statSync(realLounge).mtimeMs;
  } catch {
    return undefined;
  }
};

// Not /tmp: the folder-trust entry this run leaves points here, and another user could recreate a /tmp path.
function privateBase(): string {
  const run = process.env.XDG_RUNTIME_DIR;
  if (run !== undefined && isAbsolute(run) && existsSync(run)) return run;
  const base = join(homedir(), '.cache', 'maitre-e2e');
  mkdirSync(base, { recursive: true, mode: 0o700 });
  chmodSync(base, 0o700);
  return base;
}

async function startRig(): Promise<Rig> {
  const root = mkdtempSync(join(privateBase(), 'mt-'));
  let server: LoungeServer | undefined;
  const maitreHome = join(root, 'h');
  const xdg = join(root, 'x');
  const work = join(root, 'w');
  try {
    for (const d of [maitreHome, xdg, work]) mkdirSync(d);
    const env: NodeJS.ProcessEnv = { HOME: root, MAITRE_HOME: maitreHome, XDG_CONFIG_HOME: xdg, CLAUDE_CONFIG_DIR: join(root, 'c') };

    mkdirSync(dirname(runtimeFile(env)), { recursive: true });
    writeFileSync(runtimeFile(env), runtimeContent(process.execPath, maitreHome), { mode: 0o600 });

    const allowed = new Set<number>();
    const scanDeps: ScanDeps = {
      ...defaultScanDeps({ HOME: process.env.HOME, CLAUDE_CONFIG_DIR: process.env.CLAUDE_CONFIG_DIR }),
      proc: onlyPids(procReader(), allowed),
      onlyFiles: (name) => [...allowed].some((pid) => name === `${pid}.json`),
      // The test never reads a transcript.
      readTranscript: () => [],
    };
    const rooms = new LiveRooms(env, { warn: () => {} });
    const board = new DecisionBoard();
    const sessions = new LiveSessions(env, {
      place: async () => ({}),
      lastReply: () => undefined,
      isRoomSession: (s) => rooms.knowsSession(s),
      interactive: (s) => interactive(s, scanDeps),
      openPrompt: (s, p) => board.isOpen(s, p),
      promptGone: (s, p) => board.close(s, p),
      sessionGone: (s) => board.closeSession(s),
    });
    board.onDelivered((s, p, d) => sessions.answered(s, p, d.behavior === 'deny'));
    rooms.attach(sessions);
    const hook = sessionRoutes({ sessions, env, scan: scanDeps, board });
    const live = liveRoutes(rooms);
    const index = join(root, 'www');
    mkdirSync(index);
    writeFileSync(join(index, 'index.html'), '<!doctype html><title>x</title>');
    const hits: string[] = [];
    // The hook reads the token from lounge.json, so the server must hold that one.
    const token = loungeToken(env);
    server = await startLoungeServer({
      root: index,
      port: 0,
      token,
      routes: (req, res, url, auth) => {
        if (url.pathname === '/api/hook') hits.push(`${req.method} ${url.pathname}`);
        return hook(req, res, url, auth) || live(req, res, url, auth);
      },
    });
    claimLounge(server.port, env);
    // The pointer and lounge.json must be the temp ones, never the owner's.
    assert.ok(loungeFile(env).startsWith(`${root}/`), 'lounge.json is under the temp MAITRE_HOME');
    assert.equal(readLoungeInfo(env)?.port, server.port);
    assert.ok(runtimeFile(env).startsWith(`${root}/`), 'runtime.json is under the temp XDG_CONFIG_HOME');

    scanTimer = setInterval(() => {
      try {
        sessions.scanned(scanOutside(env, scanDeps));
      } catch {
        // the next tick tries again
      }
    }, 1_000);
    return { root, maitreHome, xdg, work, env, server, token, sessions, hits, allowed, scanDeps };
  } catch (err) {
    clearInterval(scanTimer);
    await server?.close();
    rmSync(root, { recursive: true, force: true });
    throw err;
  }
}

// The env of every claude this file starts: the real HOME (the login) and nothing of maître's or of the session this
// runs in.
function childEnv(extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  const env = cleanEnv(process.env);
  for (const k of Object.keys(env)) {
    if (k.startsWith('MAITRE_') || k.startsWith('HERDR_') || k === 'TMUX' || k === 'TMUX_PANE' || k === 'NODE_TEST_CONTEXT') delete env[k];
  }
  return { ...env, XDG_CONFIG_HOME: rig.xdg, DISABLE_AUTOUPDATER: '1', ...extra };
}

// A copy of the plugin whose run.sh first appends "<event> entrypoint=<value>" to `log`; hooks.json hands run.sh the event name.
function loggingPlugin(name: string, log: string): string {
  const dest = join(rig.root, name);
  cpSync(PLUGIN, dest, { recursive: true });
  const hooksFile = join(dest, 'hooks', 'hooks.json');
  const hooks = JSON.parse(readFileSync(hooksFile, 'utf8')) as { hooks: Record<string, { hooks: { command: string }[] }[]> };
  for (const [event, groups] of Object.entries(hooks.hooks)) for (const g of groups) for (const h of g.hooks) h.command = `${h.command} ${event}`;
  writeFileSync(hooksFile, JSON.stringify(hooks, null, 2));
  const run = join(dest, 'hooks', 'run.sh');
  const src = readFileSync(run, 'utf8');
  assert.ok(src.includes('\nset -u\n'), 'run.sh still has its `set -u` line');
  writeFileSync(run, src.replace('\nset -u\n', `\nset -u\nprintf '%s entrypoint=%s\\n' "\${1-}" "\${CLAUDE_CODE_ENTRYPOINT-<unset>}" >> '${log}'\n`));
  return dest;
}

const entrypointsIn = (log: string, event: string): string[] => {
  try {
    return readFileSync(log, 'utf8')
      .split('\n')
      .filter((l) => l.startsWith(`${event} entrypoint=`))
      .map((l) => l.slice(`${event} entrypoint=`.length));
  } catch {
    return [];
  }
};

class Stream {
  readonly child: ChildProcess;
  readonly out: Record<string, unknown>[] = [];
  private err = '';
  private buf = '';
  readonly exited: Promise<void>;

  constructor(plugin: string) {
    this.child = spawn(
      CLAUDE!,
      [
        '--input-format', 'stream-json',
        '--output-format', 'stream-json',
        '--verbose',
        '--permission-prompt-tool', 'stdio',
        '--permission-mode', 'default',
        '--setting-sources', 'project,local',
        '--plugin-dir', plugin,
        '--model', 'haiku',
      ],
      { cwd: rig.work, env: childEnv({ CLAUDE_CODE_ENTRYPOINT: 'claude-desktop' }), stdio: ['pipe', 'pipe', 'pipe'] },
    );
    if (this.child.pid !== undefined) rig.allowed.add(this.child.pid);
    this.child.on('error', (e) => (this.err += `spawn error: ${e.message}\n`));
    this.child.stdout!.setEncoding('utf8');
    this.child.stdout!.on('data', (c: string) => {
      this.buf += c;
      let i: number;
      while ((i = this.buf.indexOf('\n')) >= 0) {
        const line = this.buf.slice(0, i);
        this.buf = this.buf.slice(i + 1);
        try {
          this.out.push(JSON.parse(line) as Record<string, unknown>);
        } catch {
          this.err += `stdout: ${line}\n`;
        }
      }
    });
    this.child.stderr!.setEncoding('utf8');
    this.child.stderr!.on('data', (c: string) => (this.err += c));
    this.child.stdin!.on('error', () => {});
    this.exited = new Promise((r) => this.child.once('exit', () => r()));
    this.write({ type: 'control_request', request_id: 'init-1', request: { subtype: 'initialize' } });
  }

  write(obj: unknown): void {
    this.child.stdin!.write(`${JSON.stringify(obj)}\n`);
  }

  user(text: string): void {
    this.write({ type: 'user', message: { role: 'user', content: text } });
  }

  dump(): string {
    const hooks = this.out.filter((m) => typeof m.hook_event === 'string').map((m) => `${String(m.hook_event)}:${String(m.subtype)}${m.outcome === undefined ? '' : `:${String(m.outcome)}`}${m.exit_code === undefined ? '' : `:exit${String(m.exit_code)}`}`);
    const kinds = this.out.map((m) => `${String(m.type)}/${String(m.subtype ?? (m.request as { subtype?: unknown } | undefined)?.subtype ?? '')}`);
    const lounge = rig.sessions.states().map((s) => `${s.room} ${s.state} block=${s.block === undefined ? 'none' : `${s.block.kind}:${s.block.tool}:${s.block.promptId === undefined ? 'no-prompt' : 'prompt'}`}`);
    const written = [...new Set(this.out.map((m) => m.session_id).filter((v): v is string => typeof v === 'string'))].map((id) => `${id}: ${eventsOf(id).map((l) => l.event).join(',')}`);
    return [
      `hook messages: ${hooks.join(' ')}`,
      `message kinds: ${kinds.join(' ')}`,
      `lounge views: ${lounge.join(' | ') || 'none'}; /api/hook posts: ${rig.hits.length}`,
      `lounge events: ${written.join(' | ') || 'none'}`,
      `claude stderr tail:\n${tail(this.err, 1500)}`,
    ].join('\n');
  }

  async stop(): Promise<void> {
    try {
      this.child.stdin!.end();
    } catch {
      // already closed
    }
    await stopPid(this.child.pid);
  }
}

async function call(path: string, body: unknown): Promise<{ status: number; json: Record<string, unknown> }> {
  const res = await fetch(`http://127.0.0.1:${rig.server.port}${path}`, {
    method: 'POST',
    headers: { 'x-maitre-token': rig.token, 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  return { status: res.status, json: (await res.json()) as Record<string, unknown> };
}

const eventsOf = (session: string): HookLine[] => {
  try {
    return readFileSync(sessionEventsFile(session, rig.env), 'utf8')
      .split('\n')
      .filter((l) => l !== '')
      .map((l) => JSON.parse(l) as HookLine);
  } catch {
    return [];
  }
};

const waitingFor = (): RoomState | undefined => rig.sessions.states().find((s) => s.block?.kind === 'permission' && s.block.promptId !== undefined);

describe('maître with a real throwaway claude', { skip }, () => {
  before(async () => {
    linkBefore = linkOf(CLAUDE);
    loungeStampBefore = realLoungeStamp();
    rig = await startRig();
  });

  after(async () => {
    clearInterval(scanTimer);
    await rig?.server.close();
    if (rig !== undefined) rmSync(rig.root, { recursive: true, force: true });
    assert.equal(linkOf(CLAUDE), linkBefore, 'the claude on PATH was repointed');
    assert.equal(realLoungeStamp(), loungeStampBefore, "the owner's lounge.json was touched");
  });

  describe('a stream-json session', () => {
    let stream: Stream;
    let session = '';
    let first = 0;

    before(() => {
      stream = new Stream(PLUGIN);
    });
    after(async () => {
      await stream?.stop();
    });

    test('allow from the lounge runs the tool', { timeout: 240_000 }, async () => {
      stream.user('Use the Bash tool to run: touch e2e-ok.txt. Then reply DONE.');
      const seen = await until('a permission block with a prompt id', 90_000, waitingFor, () => stream.dump());
      session = seen.room.slice(1);
      const block = rig.sessions.block(session)!;
      const prompt = block.promptId!;
      assert.equal(block.tool, 'Bash');
      assert.ok(block.toolUseId, 'the block carries the PreToolUse tool_use_id');
      note(`permission block: tool=${block.tool} toolUseId=${block.toolUseId}`);
      // Approved only when it is exactly the command asked for: the model wrote it, not the test.
      assert.equal(block.command, 'touch e2e-ok.txt', `the command to approve: ${block.input}`);

      const reply = await call(`/api/sessions/${session}/answer`, { prompt, choice: 'yes-once' });
      note(`answer reply: ${JSON.stringify(reply)}`);
      assert.equal(reply.json.kind, 'ok');

      await until('e2e-ok.txt', 60_000, () => existsSync(join(rig.work, 'e2e-ok.txt')), () => stream.dump());
      await until('a PostToolUse with the block tool_use_id', 30_000, () => eventsOf(session).some((l) => l.event === 'PostToolUse' && l.tool_use_id === block.toolUseId));
      assert.equal(eventsOf(session)[0]?.entrypoint, 'claude-desktop');
      first = eventsOf(session).length;
    });

    test('deny with a reason keeps the tool from running', { timeout: 330_000 }, async () => {
      await until('the first turn to end', 60_000, () => eventsOf(session).some((l) => l.event === 'Stop'), () => stream.dump());
      const from = eventsOf(session).length;
      const prev = rig.sessions.block(session)?.promptId;
      stream.user('Use the Bash tool to run: touch e2e-no.txt. Then reply DONE.');
      const seen = await until('a new permission block with a prompt id', 90_000, () => {
        const s = waitingFor();
        return s !== undefined && s.block!.promptId !== prev ? s : undefined;
      }, () => stream.dump());
      assert.equal(seen.block!.tool, 'Bash');
      assert.match(`${seen.block!.input ?? ''} ${seen.block!.detail}`, /e2e-no\.txt/);
      const prompt = seen.block!.promptId!;

      const reply = await call(`/api/sessions/${session}/answer`, { prompt, choice: 'no', message: 'not in this test' });
      note(`deny reply: ${JSON.stringify(reply)}`);
      assert.equal(reply.json.kind, 'ok');

      const over = (l: HookLine): boolean => l.event === 'PostToolUseFailure' || l.event === 'PermissionDenied' || l.event === 'Stop';
      await until('PostToolUseFailure, PermissionDenied or Stop', 60_000, () => eventsOf(session).slice(from).some(over), () => stream.dump());
      await sleep(20_000);
      assert.equal(existsSync(join(rig.work, 'e2e-no.txt')), false);
      await until('the turn to end', 60_000, () => eventsOf(session).slice(from).some((l) => l.event === 'Stop'), () => stream.dump());
      first = eventsOf(session).length;
    });

    test('a follow-up through the messaging socket reaches the session', { timeout: 330_000 }, async () => {
      await until('the registry to show the session idle', 60_000, () => rig.sessions.facts(session)?.status === 'idle', () => stream.dump());
      const facts = rig.sessions.facts(session)!;
      note(`registry: host=${facts.host} entrypoint=${facts.entrypoint} status=${facts.status} socket=${facts.messagingSocket === undefined ? 'none' : 'yes'}`);

      const reply = await call(`/api/sessions/${session}/message`, { text: 'Reply with the single word PLUM.' });
      note(`message reply: ${JSON.stringify(reply)}`);
      assert.equal(reply.json.kind, 'ok');
      await until('a Stop whose last_message has PLUM', 60_000, () => eventsOf(session).slice(first).some((l) => l.event === 'Stop' && l.last_message?.includes('PLUM') === true), () => stream.dump());

      await until('the registry to show the session idle again', 60_000, () => rig.sessions.facts(session)?.status === 'idle');
      const socket = rig.sessions.facts(session)!.messagingSocket;
      assert.ok(socket, 'the registry names a messaging socket');
      const mark = eventsOf(session).length;
      const bytes = await new Promise<string>((resolve, reject) => {
        const got: Buffer[] = [];
        const sock = connect(socket);
        const done = (): void => {
          sock.destroy();
          resolve(Buffer.concat(got).toString('utf8'));
        };
        sock.on('data', (c) => got.push(c));
        sock.once('error', reject);
        sock.once('connect', () => {
          sock.write(`${JSON.stringify({ type: 'user', message: { role: 'user', content: 'Reply with the single word PLUM.' } })}\n`);
          setTimeout(done, 1_000);
        });
      });
      note(`socket reply bytes within 1 s: ${bytes === '' ? '(none)' : JSON.stringify(bytes)}`);
      const ran = await until('the direct line to start a turn', 60_000, () => eventsOf(session).slice(mark).some((l) => l.event === 'Stop'), () => stream.dump()).then(() => true, () => false);
      note(`the direct line started a turn: ${ran}; events after it: ${eventsOf(session).slice(mark).map((l) => l.event).join(',') || '(none)'}; registry status: ${rig.sessions.facts(session)?.status}`);
    });
  });

  test('claude -p never reaches the lounge', { timeout: 180_000 }, async () => {
    const log = join(rig.root, 'p.log');
    const plugin = loggingPlugin('plog-p', log);
    assert.equal(childEnv().CLAUDE_CODE_ENTRYPOINT, undefined);
    await sleep(1_000);
    const posts = rig.hits.length;
    const run = spawn(CLAUDE!, ['-p', 'Reply OK', '--plugin-dir', plugin, '--model', 'haiku', '--setting-sources', 'project,local'], { cwd: rig.work, env: childEnv(), stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    run.stdout.on('data', (c: Buffer) => (out += c));
    run.stderr.on('data', (c: Buffer) => (out += c));
    run.on('error', (e) => (out += `spawn error: ${e.message}\n`));
    let code: number | null | 'timeout';
    let timer: NodeJS.Timeout | undefined;
    try {
      code = await Promise.race([
        new Promise<number | null>((r) => run.once('exit', (c) => r(c))),
        new Promise<'timeout'>((r) => (timer = setTimeout(() => r('timeout'), 150_000))),
      ]);
    } finally {
      clearTimeout(timer);
      await stopPid(run.pid);
    }
    await sleep(1_000);
    const seen = entrypointsIn(log, 'SessionStart');
    note(`claude -p: exit=${code} SessionStart entrypoints=${JSON.stringify(seen)} hook posts=${rig.hits.length - posts}`);
    assert.equal(code, 0, `claude -p failed: ${tail(out, 500)}`);
    assert.equal(seen.length, 1, 'the wrapper saw one SessionStart');
    assert.ok(!['cli', 'claude-desktop'].includes(seen[0]!), `claude -p reports entrypoint ${seen[0]}, which the wrapper lets through`);
    assert.equal(rig.hits.length - posts, 0);
  });

  test('a terminal claude exports CLAUDE_CODE_ENTRYPOINT=cli to its hooks', { timeout: 240_000, skip: TMUX === undefined ? 'tmux is not installed' : false }, async () => {
    const log = join(rig.root, 't.log');
    const plugin = loggingPlugin('plog-t', log);
    const dir = join(rig.root, 'tm');
    mkdirSync(dir);
    const sock = join(dir, 't');
    const env = childEnv();
    assert.equal(env.CLAUDE_CODE_ENTRYPOINT, undefined);
    const tmux = (...args: string[]) => spawnSync(TMUX!, ['-S', sock, ...args], { env, encoding: 'utf8', timeout: 10_000 });
    const screen = (): string => tmux('capture-pane', '-p', '-t', 'e2e').stdout ?? '';
    let pane: number | undefined;
    let lastKey = 0;
    try {
      const made = tmux('new-session', '-d', '-s', 'e2e', '-x', '120', '-y', '40', '-c', rig.work, '-e', `XDG_CONFIG_HOME=${rig.xdg}`, '-e', 'DISABLE_AUTOUPDATER=1', '--', CLAUDE!, '--plugin-dir', plugin, '--model', 'haiku', '--setting-sources', 'project,local');
      assert.equal(made.status, 0, `tmux new-session: ${made.stderr}`);
      const panes = tmux('list-panes', '-t', 'e2e', '-F', '#{pane_pid}');
      if (panes.status === 0 && /^\d+$/.test(panes.stdout.trim())) pane = Number(panes.stdout.trim());
      let answered = false;
      let pressed = 0;
      await until('the SessionStart hook to run', 120_000, () => {
        // The dialog opens on "No, exit": Enter is sent only with the cursor on "Yes", never blind.
        const text = screen();
        if (pressed < 4 && Date.now() - lastKey > 1_500 && /trust this folder/i.test(text)) {
          if (/❯\s*Yes/.test(text)) {
            tmux('send-keys', '-t', 'e2e', 'Enter');
            answered = true;
          } else if (/❯\s*No/.test(text)) tmux('send-keys', '-t', 'e2e', 'Down');
          else return undefined;
          pressed++;
          lastKey = Date.now();
        }
        return entrypointsIn(log, 'SessionStart').length > 0 ? true : undefined;
      }, () => `screen:\n${screen()}`);
      const seen = entrypointsIn(log, 'SessionStart');
      note(`terminal claude: SessionStart entrypoints=${JSON.stringify(seen)} trust dialog answered=${answered}`);
      assert.equal(seen[0], 'cli');
      tmux('send-keys', '-t', 'e2e', '-l', '/exit');
      tmux('send-keys', '-t', 'e2e', 'Enter');
      await until('claude to exit', 30_000, () => tmux('has-session', '-t', 'e2e').status !== 0, () => `screen:\n${screen()}`);
    } finally {
      tmux('kill-server');
      await stopPid(pane);
    }
  });
});
