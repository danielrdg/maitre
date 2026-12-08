import { beforeEach, afterEach } from 'node:test';
import { testOn } from './win32.js';
import assert from 'node:assert/strict';
import { writeExe } from './fake-exe.js';
import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  RoomBlockedError,
  agentInfo,
  closeWorkspace,
  createWorkspace,
  HerdrError,
  ensureServer,
  focusPaneTab,
  focusWorkspace,
  herdrSession,
  listWorkspaces,
  paneEnter,
  paneProcess,
  prompt,
  readPane,
  runInPane,
  sendKeys,
  sendText,
  shellQuote,
} from '../src/herdr.js';

const test = testOn(import.meta.url);

const FAKE = fileURLToPath(new URL('../../test/fixtures/fake-herdr.mjs', import.meta.url));
const SAVED = { ...process.env };
let dir: string;
let log: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'maitre-herdr-'));
  const bin = join(dir, 'bin');
  execFileSync('mkdir', [bin]);
  writeExe(join(bin, 'herdr'), `#!/bin/sh\nexec "${process.execPath}" "${FAKE}" "$@"\n`);
  log = join(dir, 'argv.log');
  process.env.PATH = `${bin}${delimiter}${SAVED.PATH}`;
  process.env.FAKE_HERDR_LOG = log;
  process.env.MAITRE_HOME = join(dir, 'home');
  delete process.env.MAITRE_HERDR_SESSION;
});

afterEach(() => {
  for (const k of Object.keys(process.env)) if (!(k in SAVED)) delete process.env[k];
  Object.assign(process.env, SAVED);
  rmSync(dir, { recursive: true, force: true });
});

function calls(): string[][] {
  if (!existsSync(log)) return [];
  return readFileSync(log, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
}

test('herdrSession defaults to maitre and honors MAITRE_HERDR_SESSION', () => {
  assert.equal(herdrSession({}), 'maitre');
  assert.equal(herdrSession({ MAITRE_HERDR_SESSION: 'other' }), 'other');
});

test('createWorkspace sends cwd, label, env pairs and --no-focus; ids come from the JSON', async () => {
  const r = await createWorkspace({ cwd: '/work/x', label: 'room-x', env: { MAITRE_ROOM: 'x', A: 'b c' } });
  assert.deepEqual(r, { workspaceId: 'w1', paneId: 'w1:p1' });
  assert.deepEqual(calls(), [
    ['--session', 'maitre', 'workspace', 'create', '--cwd', '/work/x', '--label', 'room-x', '--env', 'MAITRE_ROOM=x', '--env', 'A=b c', '--no-focus'],
  ]);
});

test('the session comes from MAITRE_HERDR_SESSION', async () => {
  process.env.MAITRE_HERDR_SESSION = 'alt';
  await closeWorkspace('w1');
  assert.deepEqual(calls(), [['--session', 'alt', 'workspace', 'close', 'w1']]);
});

test('runInPane, readPane, sendKeys, listWorkspaces use the expected argv', async () => {
  await runInPane('w1:p1', "claude --x 'y'");
  assert.equal(await readPane('w1:p1', 30), '$ echo hi\nhi\n$\n');
  await readPane('w1:p1');
  await sendKeys('w1:p1', 'down', 'enter');
  assert.deepEqual(await listWorkspaces(), [{ id: 'w1', label: 'probe' }]);
  assert.deepEqual(calls(), [
    ['--session', 'maitre', 'pane', 'run', 'w1:p1', "claude --x 'y'"],
    ['--session', 'maitre', 'pane', 'read', 'w1:p1', '--source', 'visible', '--lines', '30'],
    ['--session', 'maitre', 'pane', 'read', 'w1:p1', '--source', 'visible'],
    ['--session', 'maitre', 'agent', 'send-keys', 'w1:p1', 'down', 'enter'],
    ['--session', 'maitre', 'workspace', 'list'],
  ]);
});

test('sendText types the text as one argv item after the pane, and refuses control characters and newlines', async () => {
  const text = "it's $(id) `x` -- --model next";
  await sendText('w1:p1', text);
  assert.deepEqual(calls(), [['--session', 'maitre', 'pane', 'send-text', 'w1:p1', text]]);
  for (const bad of ['a\nb', 'a\rb', 'a\x1b[2Jb', 'a\tb', 'a\x7fb', 'a\x9bb', 'a\u2028b', 'a\u2029b', 'a\u202eb', 'a\u200bb']) await assert.rejects(sendText('w1:p1', bad), /control or invisible characters/);
  assert.equal(calls().length, 1);
});

test('prompt with wait:true reports idle; --timeout is passed through', async () => {
  assert.equal(await prompt('w1:p1', 'hello', { wait: true, timeoutMs: 90000 }), 'idle');
  assert.deepEqual(calls(), [['--session', 'maitre', 'agent', 'prompt', 'w1:p1', 'hello', '--wait', '--timeout', '90000']]);
});

test('prompt reports blocked when the wait settles blocked', async () => {
  process.env.FAKE_HERDR_REPLY_agent_prompt = JSON.stringify({ id: 'x', result: { type: 'agent_prompted', agent: { agent_status: 'blocked' } } });
  assert.equal(await prompt('w1:p1', 'go', { wait: true }), 'blocked');
});

test('prompt does not wait unless asked: no --wait, returns sent', async () => {
  assert.equal(await prompt('w1:p1', 'go'), 'sent');
  assert.deepEqual(calls(), [['--session', 'maitre', 'agent', 'prompt', 'w1:p1', 'go']]);
});

test('prompt keeps dash-leading text positional, before the options', async () => {
  assert.equal(await prompt('w1:p1', '-x --wait', { wait: true, timeoutMs: 5 }), 'idle');
  assert.deepEqual(calls(), [['--session', 'maitre', 'agent', 'prompt', 'w1:p1', '-x --wait', '--wait', '--timeout', '5']]);
});

test('prompt rejects a non-JSON success (e.g. help output) instead of reporting sent', async () => {
  process.env.FAKE_HERDR_REPLY_agent_prompt = 'usage: herdr agent prompt';
  await assert.rejects(prompt('w1:p1', '-h', { wait: false }), /unexpected response/);
});

test('prompt maps the agent_blocked error to RoomBlockedError', async () => {
  process.env.FAKE_HERDR_REPLY_agent_prompt = JSON.stringify({ error: { code: 'agent_blocked', message: 'blocked' } });
  process.env.FAKE_HERDR_EXIT_agent_prompt = '1';
  await assert.rejects(prompt('w1:p1', 'go'), RoomBlockedError);
});

test('agentInfo returns status and agent name', async () => {
  assert.deepEqual(await agentInfo('w1:p1'), { status: 'idle', agent: 'claude' });
  assert.equal((await agentInfo('w1:p1')).status, 'idle');
  assert.deepEqual(calls()[0], ['--session', 'maitre', 'agent', 'get', 'w1:p1']);
});

test('a bare shell pane (agent_not_found, pane exists) is unknown without an agent', async () => {
  process.env.FAKE_HERDR_REPLY_agent_get = JSON.stringify({ error: { code: 'agent_not_found', message: 'nf' } });
  process.env.FAKE_HERDR_EXIT_agent_get = '1';
  assert.deepEqual(await agentInfo('w1:p1'), { status: 'unknown' });
  assert.deepEqual(calls(), [
    ['--session', 'maitre', 'agent', 'get', 'w1:p1'],
    ['--session', 'maitre', 'pane', 'get', 'w1:p1'],
  ]);
  assert.equal((await agentInfo('w1:p1')).status, 'unknown');
});

test('the done agent state is idle, both from agent get and from a prompt wait', async () => {
  process.env.FAKE_HERDR_AGENT_STATUS = 'done';
  assert.deepEqual(await agentInfo('w1:p1'), { status: 'idle', agent: 'claude' });
  assert.equal(await prompt('w1:p1', 'go', { wait: true }), 'idle');
});

test('a reply without what the call needs is bad_response', async () => {
  const bad = { code: 'bad_response' };
  process.env.FAKE_HERDR_REPLY_workspace_create = JSON.stringify({ id: 'x', result: { type: 'workspace_created' } });
  await assert.rejects(createWorkspace({ cwd: '/work/x', label: 'x', env: {} }), bad);
  process.env.FAKE_HERDR_REPLY_pane_process_info = JSON.stringify({ id: 'x', result: { process_info: {} } });
  await assert.rejects(paneProcess('w1:p1', process.env), bad);
  process.env.FAKE_HERDR_AGENT_STATUS = 'unknown';
  await assert.rejects(prompt('w1:p1', 'go', { wait: true }), bad);
});

test('agentInfo says gone when herdr reports the pane missing', async () => {
  process.env.FAKE_HERDR_REPLY_agent_get = JSON.stringify({ error: { code: 'agent_not_found', message: 'nf' } });
  process.env.FAKE_HERDR_EXIT_agent_get = '1';
  process.env.FAKE_HERDR_REPLY_pane_get = JSON.stringify({ error: { code: 'pane_not_found', message: 'nf' } });
  process.env.FAKE_HERDR_EXIT_pane_get = '1';
  assert.equal((await agentInfo('w9:p9')).status, 'gone');
});

test('error JSON on stderr, where herdr 0.8.2 prints it, keeps its code', async () => {
  process.env.FAKE_HERDR_REPLY_agent_prompt = JSON.stringify({ error: { code: 'agent_blocked', message: 'blocked' } });
  process.env.FAKE_HERDR_EXIT_agent_prompt = '1';
  await assert.rejects(prompt('w1:p1', 'go'), RoomBlockedError);
  process.env.FAKE_HERDR_REPLY_agent_get = JSON.stringify({ error: { code: 'agent_not_found', message: 'nf' } });
  process.env.FAKE_HERDR_EXIT_agent_get = '1';
  assert.deepEqual(await agentInfo('w1:p1'), { status: 'unknown' });
  process.env.FAKE_HERDR_REPLY_pane_get = JSON.stringify({ error: { code: 'pane_not_found', message: 'nf' } });
  process.env.FAKE_HERDR_EXIT_pane_get = '1';
  assert.equal((await agentInfo('w9:p9')).status, 'gone');
  process.env.FAKE_HERDR_REPLY_workspace_close = JSON.stringify({ error: { code: 'workspace_not_found', message: 'nf' } });
  process.env.FAKE_HERDR_EXIT_workspace_close = '1';
  await assert.rejects(closeWorkspace('w9'), (e: { code?: string }) => e.code === 'workspace_not_found');
});

test('ensureServer does nothing when the server is running', async () => {
  await ensureServer();
  assert.deepEqual(calls(), [['--session', 'maitre', 'status', 'server', '--json']]);
});

test('ensureServer starts the server without session markers, keeping auth and the desktop env, and polls until running', async () => {
  process.env.FAKE_HERDR_SERVER_DOWN = '1';
  const env = {
    ...process.env,
    CLAUDECODE: '1',
    CLAUDE_CODE_SESSION_ID: 's',
    CLAUDE_CODE_CHILD_SESSION: '1',
    ANTHROPIC_API_KEY: 'k',
    ANTHROPIC_BASE_URL: 'https://gateway.example',
    CLAUDE_CONFIG_DIR: '/cfg',
    CLAUDE_CODE_USE_BEDROCK: '1',
    SSH_AUTH_SOCK: '/run/ssh',
    DISPLAY: ':0',
    DBUS_SESSION_BUS_ADDRESS: 'unix:path=/run/bus',
  };
  await ensureServer({ ...env, HOME: dir });
  assert.equal(readFileSync(`${log}.servercwd`, 'utf8'), realpathSync(dir), 'the server runs in the home directory');
  assert.equal(readFileSync(join(dir, 'home', 'herdr-server.log'), 'utf8'), 'fake-herdr server\n');
  const argvs = calls().map((c) => c.join(' '));
  assert.equal(argvs[0], '--session maitre status server --json');
  assert.ok(argvs.includes('--session maitre server'));
  assert.equal(argvs.at(-1), '--session maitre status server --json');
  const seen = JSON.parse(readFileSync(`${log}.serverenv`, 'utf8'));
  assert.equal(seen.CLAUDECODE, undefined);
  const kept = ['CLAUDE_CODE_USE_BEDROCK', 'CLAUDE_CODE_USE_VERTEX', 'CLAUDE_CODE_OAUTH_TOKEN', 'CLAUDE_CODE_SKIP_BEDROCK_AUTH', 'CLAUDE_CODE_SKIP_VERTEX_AUTH'];
  for (const k of Object.keys(seen)) if (k.startsWith('CLAUDE_CODE_')) assert.ok(kept.includes(k), k);
  assert.equal(seen.ANTHROPIC_API_KEY, 'k');
  assert.equal(seen.ANTHROPIC_BASE_URL, 'https://gateway.example');
  assert.equal(seen.CLAUDE_CONFIG_DIR, '/cfg');
  assert.equal(seen.CLAUDE_CODE_USE_BEDROCK, '1');
  assert.equal(seen.SSH_AUTH_SOCK, '/run/ssh');
  assert.equal(seen.DISPLAY, ':0');
  assert.equal(seen.DBUS_SESSION_BUS_ADDRESS, 'unix:path=/run/bus');
});

test('ensureServer gives up with server_timeout when the server never becomes ready', async (t) => {
  process.env.FAKE_HERDR_REPLY_status_server = JSON.stringify({ status: 'stopped', running: false });
  // Each look at the clock is 4 s later, so the 10 s deadline passes after two polls.
  let now = 0;
  t.mock.method(Date, 'now', () => (now += 4_000));
  await assert.rejects(ensureServer(), { code: 'server_timeout', message: 'herdr server did not start within 10s' });
  const argvs = calls().map((c) => c.join(' '));
  assert.equal(argvs.filter((a) => a === '--session maitre status server --json').length, 3);
  assert.ok(argvs.includes('--session maitre server'));
});

test('a herdr call that cannot start names the subcommand only, never its arguments', async () => {
  // Past Linux's 128 KiB per argument and macOS's 1 MiB for all of them.
  const secret = `SECRET-${'x'.repeat(2_000_000)}`;
  await assert.rejects(prompt('w1:p1', secret, { wait: false }), (e: unknown) => {
    const err = e as { code?: string; message: string };
    assert.equal(err.code, 'exec_failed');
    assert.equal(err.message, `herdr agent prompt: ${process.platform === 'win32' ? 'ENAMETOOLONG' : 'E2BIG'}`);
    return true;
  });
});

test("shellQuote round-trips through sh -c 'printf %s ' + q", () => {
  for (const s of ["it's $(x)", '', 'a b `c` "d" \\ \n e', "''"]) {
    const out = execFileSync('sh', ['-c', `printf %s ${shellQuote(s)}`], { encoding: 'utf8' });
    assert.equal(out, s);
  }
});

test('a herdr call that never answers is killed after the timeout and fails with a clear error', async () => {
  process.env.FAKE_HERDR_HANG_workspace_list = '1';
  process.env.MAITRE_HERDR_TIMEOUT_MS = '300';
  const t0 = Date.now();
  await assert.rejects(listWorkspaces(), { code: 'exec_failed', message: 'herdr workspace list: timed out after 0.3 s' });
  assert.ok(Date.now() - t0 < 5_000);
});

test('focusPaneTab passes the given session, not MAITRE_HERDR_SESSION', async () => {
  process.env.MAITRE_HERDR_SESSION = 'sandbox';
  await focusPaneTab('w1:p1', 'other');
  assert.deepEqual(calls(), [
    ['--session', 'other', 'pane', 'get', 'w1:p1'],
    ['--session', 'other', 'tab', 'focus', 'w1:t1'],
  ]);
  assert.equal(process.env.MAITRE_HERDR_SESSION, 'sandbox', 'the process env is not changed');
});

test('focusPaneTab hands herdr no inherited HERDR_* variable, and keeps the rest', async () => {
  const seen = join(dir, 'env.out');
  const bin = join(dir, 'bin', 'herdr');
  writeExe(bin, `#!/bin/sh\nenv > "${seen}"\necho '{"result":{"pane":{"tab_id":"w1:t1"}}}'\n`);
  process.env.HERDR_SOCKET_PATH = '/elsewhere/herdr.sock';
  process.env.HERDR_PANE_ID = 'w9:p9';
  process.env.HERDR_ENV = '1';
  await focusPaneTab('w1:p1', 'other');
  const env = readFileSync(seen, 'utf8');
  assert.ok(!/^HERDR_/m.test(env), env);
  assert.match(env, /^MAITRE_HERDR_SESSION=other$/m);
  assert.match(env, /^PATH=/m);
});

test('a herdr call hands herdr the cleaned injected env, not the process env', async () => {
  const seen = join(dir, 'env.out');
  const bin = join(dir, 'bin', 'herdr');
  writeExe(bin, `#!/bin/sh\nenv > "${seen}"\necho "$@" >> "${log}.args"\necho '{"result":{"workspaces":[]}}'\n`);
  const env = { PATH: process.env.PATH, MAITRE_HERDR_SESSION: 'injected', CLAUDECODE: '1', CLAUDE_CODE_SESSION_ID: 's', CLAUDE_EFFORT: 'high', CLAUDE_CONFIG_DIR: '/cfg' };
  for (const call of [() => listWorkspaces(env), () => focusWorkspace('w1', env)]) {
    await call();
    assert.deepEqual(readFileSync(seen, 'utf8').match(/^CLAUDE\w*/gm), ['CLAUDE_CONFIG_DIR']);
    assert.match(readFileSync(seen, 'utf8'), /^MAITRE_HERDR_SESSION=injected$/m);
  }
  assert.equal(readFileSync(`${log}.args`, 'utf8'), '--session injected workspace list\n--session injected workspace focus w1\n');
});

test('focusPaneTab: a missing pane keeps herdr’s code, a reply without a tab is bad_response, and an id that looks like an option never reaches herdr', async () => {
  process.env.FAKE_HERDR_REPLY_pane_get = JSON.stringify({ error: { code: 'pane_not_found', message: 'nf' } });
  process.env.FAKE_HERDR_EXIT_pane_get = '1';
  await assert.rejects(focusPaneTab('w9:p9', 'other'), (e: unknown) => e instanceof HerdrError && e.code === 'pane_not_found');
  assert.equal(calls().length, 1, 'tab focus is not tried');
  process.env.FAKE_HERDR_REPLY_pane_get = JSON.stringify({ id: 'x', result: { type: 'pane_info', pane: { pane_id: 'w1:p1' } } });
  delete process.env.FAKE_HERDR_EXIT_pane_get;
  await assert.rejects(focusPaneTab('w1:p1', 'other'), (e: unknown) => e instanceof HerdrError && e.code === 'bad_response');
  const n = calls().length;
  for (const bad of ['-x', '', 'a b', 'w1:p1;x']) await assert.rejects(focusPaneTab(bad, 'other'), (e: unknown) => e instanceof HerdrError && e.code === 'bad_target');
  await assert.rejects(focusPaneTab('w1:p1', '-x'), (e: unknown) => e instanceof HerdrError && e.code === 'bad_target');
  assert.equal(calls().length, n);
});

test('a call that exits 0 with something that is not JSON is bad_response, never an empty answer', async () => {
  for (const out of ['usage: herdr workspace list', '']) {
    process.env.FAKE_HERDR_REPLY_workspace_list = out;
    await assert.rejects(listWorkspaces(), { code: 'bad_response', message: 'herdr workspace list returned an unexpected response (not JSON)' });
  }
});

test('the calls herdr 0.8.2 answers with nothing still succeed', async () => {
  process.env.FAKE_HERDR_REPLY_agent_send_keys = '';
  process.env.FAKE_HERDR_REPLY_pane_send_text = '';
  process.env.FAKE_HERDR_REPLY_pane_send_keys = '';
  await runInPane('w1:p1', 'true');
  await sendKeys('w1:p1', 'enter');
  await sendText('w1:p1', 'x');
  await paneEnter('w1:p1', process.env);
  assert.equal(calls().length, 4);
});
