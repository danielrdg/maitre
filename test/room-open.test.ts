import { beforeEach, afterEach } from 'node:test';
import { testOn, mode } from './win32.js';
import assert from 'node:assert/strict';
import { writeExe } from './fake-exe.js';
import { execFileSync, spawnSync } from 'node:child_process';
import { appendFileSync, chmodSync, existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { delimiter, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { HookLine } from '../src/events.js';
import { HerdrError, shellQuote } from '../src/herdr.js';
import { roomDir } from '../src/paths.js';
import { readPr, writePr } from '../src/pr-state.js';
import { writeIndex, type Project } from '../src/projects.js';
import { closeRoom, closeWithMinutes, forTests } from '../src/janitor.js';
import { closingFile, releaseClosing, takeClosing } from '../src/closing.js';
import { herdrBackend } from '../src/backends/herdr.js';
import { BRIEF_HEADER, CannotType, CloseStopped, closeRoomTab, DeliveryBusy, DraftInBox, StaleDelivery, describeDelivery, holdsTyped, inputText, listRoomRows, markNotRunning, openRoom, promptMatches, roomLabel, deliverToRoom, unwrapPasted } from '../src/room-open.js';
import { modelFor } from '../src/router.js';
import { reduce, type RoomState } from '../src/room-state.js';
import { readRoom, tallyOf, writeRoom, type RoomRecord } from '../src/rooms.js';
import { basePath, herdrSandbox, type HerdrSandbox } from './herdr-sandbox.js';
import { procReader } from '../src/outside.js';
import { writeEntry } from './outside-fixtures.js';

const test = testOn(import.meta.url);

const sendToRoom = async (...args: Parameters<typeof deliverToRoom>) => (await deliverToRoom(...args)).result;

const ROOT = fileURLToPath(new URL('../../', import.meta.url));
const MAITRE = join(ROOT, 'bin', 'maitre');
// Harmless if a bug ever executed it; still every shell metacharacter that matters.
const HOSTILE = "it''s $(rm -rf ~/.maitre-test-canary) `id` && echo pwned > /dev/null; x='y'\nline2\n--model opus";
// Large on purpose: these tests expect the trust wait to end early, never at the timeout.
const FAST = { trustTimeoutMs: 120_000, pollMs: 10 };
const GIT_ENV = { GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' };

let sb: HerdrSandbox;

beforeEach(() => {
  sb = herdrSandbox();
  // A close by hand may ask `gh` about a PR and `claude` for the minutes: never the machine's own.
  for (const [name, script] of [['claude', 'fake-claude-router.mjs'], ['gh', 'fake-gh.mjs']]) {
    writeExe(join(sb.bin, name), `#!/bin/sh\nexec "${process.execPath}" "${join(ROOT, 'test', 'fixtures', script)}" "$@"\n`);
  }
  Object.assign(process.env, { FAKE_CLAUDE_EXIT: '1', FAKE_CLAUDE_LOG: join(sb.dir, 'claude.log'), FAKE_GH_LOG: join(sb.dir, 'gh.log') });
});

afterEach(() => sb.restore());

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8', env: { ...process.env, ...GIT_ENV }, stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

function project(): Project {
  const remote = join(sb.dir, 'remote.git');
  const clone = join(sb.dir, 'clone');
  git(sb.dir, 'init', '-q', '--bare', '-b', 'main', remote);
  git(sb.dir, 'clone', '-q', remote, clone);
  git(clone, 'commit', '-q', '--allow-empty', '-m', 'init');
  git(clone, 'push', '-q', 'origin', 'main');
  const p: Project = { name: 'proj', path: clone, base: 'main', branchPrefix: 'maitre/' };
  writeIndex([p]);
  return p;
}

function events(room: string): HookLine[] {
  const file = join(roomDir(room), 'events.jsonl');
  if (!existsSync(file)) return [];
  return readFileSync(file, 'utf8').split('\n').filter((l) => l !== '').map((l) => JSON.parse(l) as HookLine);
}

const herdrCalls = (a: string, b: string) => sb.calls().filter((c) => c[0] === a && c[1] === b);

function openScratch(name = 'x', brief = 'do it'): Promise<RoomRecord> {
  return openRoom({ name, model: 'sonnet', taskType: 'simple', brief }, process.env, FAST);
}

test('openRoom: a code room gets a worktree, a herdr tab running only quoted maître tokens, and a registry entry', async () => {
  const p = project();
  const rec = await openRoom({ name: 'NF Bug', project: 'proj', model: 'sonnet', taskType: 'change', brief: HOSTILE }, process.env, FAST);
  const dir = join(sb.home, 'worktrees', 'proj', 'nf-bug');
  assert.equal(rec.room, 'nf-bug');
  assert.equal(rec.kind, 'code');
  assert.equal(rec.project, 'proj');
  assert.equal(rec.dir, dir);
  assert.equal(rec.branch, 'maitre/nf-bug');
  assert.equal(rec.model, 'sonnet');
  assert.equal(rec.taskType, 'change');
  assert.deepEqual(rec.herdr, { session: 'maitre-test', workspaceId: 'w1', paneId: 'w1:p1' });
  assert.equal(rec.closedAt, undefined);
  assert.deepEqual(rec.warnings, []);
  assert.equal(rec.needsTrust, false);
  const { warnings: _w, needsTrust: _t, ...stored } = rec;
  assert.deepEqual(readRoom('nf-bug'), stored);
  assert.equal(git(dir, 'rev-parse', '--abbrev-ref', 'HEAD'), 'maitre/nf-bug');
  assert.equal(git(dir, 'rev-parse', 'HEAD'), git(p.path, 'rev-parse', 'origin/main'));

  assert.deepEqual(herdrCalls('workspace', 'create'), [
    ['workspace', 'create', '--cwd', dir, '--label', 'proj / nf-bug', '--env', 'MAITRE_ROOM=nf-bug', '--env', `MAITRE_HOME=${sb.home}`, '--env', 'MAITRE_HERDR_SESSION=maitre-test', '--no-focus'],
  ]);

  const briefPath = join(roomDir('nf-bug'), 'brief.md');
  assert.equal(readFileSync(briefPath, 'utf8'), `${BRIEF_HEADER}\n\n${HOSTILE}`);
  assert.equal(statSync(briefPath).mode & 0o777, mode(0o600));

  const run = herdrCalls('pane', 'run');
  assert.equal(run.length, 1);
  const cmd = run[0][3];
  assert.equal(run[0][2], 'w1:p1');
  assert.match(rec.run ?? '', /^[0-9a-f]{16}$/, 'the record names the run its tab runs');
  assert.equal(cmd, [MAITRE, 'room', 'run', 'nf-bug', '--run', rec.run!, '--brief-file', briefPath, '--', '--model', 'sonnet'].map(shellQuote).join(' '));
  assert.match(cmd, /^'[^'\n]*'( '[^'\n]*')*$/, 'every token is single-quoted, on one line');
  assert.ok(!cmd.includes('rm -rf'));
});

test('the pane command, run by a shell, hands claude the brief verbatim as its last argument', async () => {
  const canary = join(sb.dir, 'pwned');
  const brief = `${HOSTILE} $(touch ${canary}) \`touch ${canary}\`; touch ${canary}`;
  await openScratch('x', brief);
  const cmd = herdrCalls('pane', 'run')[0][3];
  const fake = join(sb.dir, 'fake-claude');
  mkdirSync(fake);
  writeExe(join(fake, 'claude'), `#!${process.execPath}\nrequire('fs').writeFileSync(process.env.FAKE_OUT, JSON.stringify(process.argv.slice(2)));\n`);
  const out = join(sb.dir, 'argv.json');
  execFileSync('/bin/sh', ['-c', cmd], {
    env: { PATH: [fake, ...basePath()].join(delimiter), MAITRE_HOME: sb.home, MAITRE_ROOM: 'x', FAKE_OUT: out, HOME: sb.dir },
    stdio: 'ignore',
  });
  const argv = JSON.parse(readFileSync(out, 'utf8')) as string[];
  assert.equal(argv.at(-1), `${BRIEF_HEADER}\n\n${brief}`);
  assert.deepEqual(argv.slice(-3, -1), ['--model', 'sonnet']);
  assert.equal(existsSync(canary), false);
});

test('openRoom: no project means a scratch room', async () => {
  const rec = await openScratch('Quick Q');
  assert.equal(rec.kind, 'scratch');
  assert.equal(rec.project, undefined);
  assert.equal(rec.branch, undefined);
  assert.equal(rec.dir, join(sb.home, 'scratch', 'quick-q'));
  assert.equal(roomLabel(rec), 'scratch / quick-q');
  assert.equal(herdrCalls('workspace', 'create')[0][5], 'scratch / quick-q');
});

test('openRoom answers the trust dialog of its own room', async () => {
  process.env.FAKE_HERDR_ON_RUN = 'trust';
  const rec = await openScratch();
  assert.deepEqual(herdrCalls('agent', 'send-keys'), [['agent', 'send-keys', 'w1:p1', 'down', 'enter']]);
  assert.ok(readRoom(rec.room));
  assert.deepEqual(events('x').map((l) => l.event), ['SessionStart']);
});

test('a worktree room\'s trust dialog is left to the user: no keys, registered, and the lounge rings until SessionStart', async () => {
  project();
  process.env.FAKE_HERDR_ON_RUN = 'trust';
  const rec = await openRoom({ name: 'x', project: 'proj', model: 'sonnet', taskType: 'change', brief: 'b' }, process.env, FAST);
  assert.equal(rec.needsTrust, true);
  assert.deepEqual(herdrCalls('agent', 'send-keys'), []);
  assert.ok(readRoom('x'));
  const got = events('x');
  assert.deepEqual(got.map((l) => [l.event, l.status, l.text, l.starting, l.trust, l.folder]), [['MaitreStatus', 'blocked', "Trust this folder? Answer in the lounge or in the room's tab", true, true, rec.dir]]);
  let st: RoomState | undefined;
  for (const l of got) st = reduce(st, l);
  assert.equal(st?.state, 'blocked');
  st = reduce(st, { v: 1, ts: Date.now(), room: 'x', session: 's1', event: 'SessionStart' });
  assert.equal(st.block, undefined, 'answering the dialog starts the session and clears the line');
});

test('a SessionStart that lands after the last trust poll leaves no starting note', async () => {
  project();
  process.env.FAKE_HERDR_ON_RUN = 'trust';
  const late = join(sb.dir, 'late.jsonl');
  writeFileSync(late, `${JSON.stringify({ v: 1, ts: Date.now(), room: 'x', session: 's1', event: 'SessionStart' })}\n`);
  mkdirSync(roomDir('x'), { recursive: true });
  // Moved into place by the poll's own `pane read`: after its SessionStart check, before the note.
  process.env.FAKE_HERDR_THEN_pane_read = JSON.stringify([late, join(roomDir('x'), 'events.jsonl')]);
  const rec = await openRoom({ name: 'x', project: 'proj', model: 'sonnet', taskType: 'change', brief: 'b' }, process.env, FAST);
  assert.equal(rec.needsTrust, false);
  assert.deepEqual(events('x').map((l) => l.event), ['SessionStart']);
});

test('reopening a code room whose worktree is still there warns about it', async () => {
  project();
  const first = await openRoom({ name: 'x', project: 'proj', model: 'sonnet', taskType: 'change', brief: 'b' }, process.env, FAST);
  assert.deepEqual(first.warnings, []);
  await closeRoom('x');
  const again = await openRoom({ name: 'x', project: 'proj', model: 'sonnet', taskType: 'change', brief: 'b' }, process.env, FAST);
  assert.deepEqual(again.warnings, ['reopened existing worktree on maitre/x']);
});

test('maitre room open of a worktree room prints the warning and the trust question in one line', () => {
  project();
  const first = cli(['room', 'open', 'x', '--project', 'proj', '--model', 'opus', '--task', 'build', '--brief', 'b']);
  assert.equal(first.status, 0, first.stderr);
  assert.equal(cli(['room', 'close', 'x']).status, 0);
  const r = spawnSync(process.execPath, [MAITRE, 'room', 'open', 'x', '--project', 'proj', '--model', 'opus', '--task', 'build', '--brief', 'b'], {
    env: { ...sb.env, FAKE_HERDR_ON_RUN: 'trust' },
    encoding: 'utf8',
  });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout, 'opened x in proj on opus — answer the folder-trust question in the lounge or its tab\n');
  assert.equal(r.stderr, 'maitre: warning: reopened existing worktree on maitre/x\n');
});

test("maitre room open records the effective table's model", () => {
  writeFileSync(join(sb.home, 'config.json'), '{"routing":{"models":{"change":"opus"}}}');
  const r = cli(['room', 'open', 'k', '--model', 'haiku', '--task', 'change', '--brief', 'b']);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(readRoom('k')?.tableModel, 'opus');
});

test("maitre room open records via hand, the table's model for a known type, null for any other", () => {
  const known = cli(['room', 'open', 'k', '--model', 'haiku', '--task', 'change', '--brief', 'b']);
  assert.equal(known.status, 0, known.stderr);
  const a = readRoom('k');
  assert.equal(a?.via, 'hand');
  assert.equal(a?.tableModel, modelFor('change'));
  assert.ok(!('typeGuessed' in a!));
  const other = cli(['room', 'open', 'o', '--model', 'haiku', '--task', 'refactor', '--brief', 'b']);
  assert.equal(other.status, 0, other.stderr);
  const b = readRoom('o');
  assert.equal(b?.via, 'hand');
  assert.equal(b?.tableModel, null);
  assert.ok(!('typeGuessed' in b!));
});

test('an unresolved trust dialog still registers the room and rings the lounge', async () => {
  process.env.FAKE_HERDR_ON_RUN = 'trust';
  process.env.FAKE_HERDR_TRUST_STICKY = '1';
  await openRoom({ name: 'x', model: 'sonnet', taskType: 'simple', brief: 'b' }, process.env, { trustTimeoutMs: 300, pollMs: 10 });
  assert.ok(readRoom('x'));
  const got = events('x');
  assert.equal(got.length, 1);
  assert.equal(got[0].event, 'MaitreStatus');
  assert.equal(got[0].status, 'blocked');
  assert.equal(got[0].text, 'Room is still starting — check its tab');
  assert.equal(got[0].starting, true);
});

test('idle never settles: a room whose SessionStart has not arrived by the deadline is still starting', async () => {
  process.env.FAKE_HERDR_SESSION_START = '0';
  await openRoom({ name: 'x', model: 'sonnet', taskType: 'simple', brief: 'b' }, process.env, { trustTimeoutMs: 300, pollMs: 10 });
  assert.ok(readRoom('x'));
  const got = events('x');
  assert.deepEqual(got.map((l) => [l.event, l.status, l.text, l.starting]), [['MaitreStatus', 'blocked', 'Room is still starting — check its tab', true]]);
});

test('a SessionStart from an earlier run of the same room does not settle the trust wait', async () => {
  process.env.FAKE_HERDR_SESSION_START = '0';
  const { appendRoomLine } = await import('../src/status.js');
  appendRoomLine('x', 'SessionStart', {});
  await openRoom({ name: 'x', model: 'sonnet', taskType: 'simple', brief: 'b' }, process.env, { trustTimeoutMs: 300, pollMs: 10 });
  assert.equal(events('x').at(-1)?.event, 'MaitreStatus');
});

test('openRoom settles on the room\'s own SessionStart, sending no keys', async () => {
  await openScratch();
  assert.deepEqual(herdrCalls('agent', 'send-keys'), []);
  assert.deepEqual(events('x').map((l) => l.event), ['SessionStart']);
});

test('no Claude in the tab by the deadline: openRoom fails clearly, closes the tab and registers nothing', async () => {
  process.env.FAKE_HERDR_ON_RUN = 'shell';
  await assert.rejects(
    openRoom({ name: 'x', model: 'sonnet', taskType: 'simple', brief: 'b' }, process.env, { trustTimeoutMs: 300, pollMs: 10 }),
    /room x did not start: no Claude appeared in its tab/,
  );
  assert.equal(readRoom('x'), undefined);
  assert.deepEqual(sb.state().workspaces, {});
});

test('opening a live room again is refused and creates nothing', async () => {
  await openScratch();
  await assert.rejects(openScratch(), /^Error: room x is already open$/);
  assert.equal(herdrCalls('workspace', 'create').length, 1);
  assert.equal(herdrCalls('pane', 'run').length, 1);
});

test('a room whose tab came back as a bare shell can be opened again, replacing that tab', async () => {
  await openScratch();
  // herdr restarted: the tab is restored as a bare shell under a new id.
  sb.setState({ next: 8, workspaces: { w7: { label: 'scratch / x' } }, panes: { 'w7:p1': { ws: 'w7', agent: 'shell' } } });
  const rec = await openScratch();
  assert.deepEqual(rec.herdr, { session: 'maitre-test', workspaceId: 'w8', paneId: 'w8:p1' });
  assert.deepEqual(Object.keys(sb.state().workspaces), ['w8']);
});

test('herdr failing after the worktree exists leaves no registry entry and closes the tab', async () => {
  project();
  process.env.FAKE_HERDR_FAIL_pane_run = 'boom';
  await assert.rejects(
    openRoom({ name: 'nf', project: 'proj', model: 'opus', taskType: 'build', brief: 'b' }, process.env, FAST),
    (e: unknown) => e instanceof HerdrError && e.code === 'boom',
  );
  assert.equal(readRoom('nf'), undefined);
  assert.deepEqual(herdrCalls('workspace', 'close'), [['workspace', 'close', 'w1']]);
  assert.deepEqual(sb.state().workspaces, {});
  assert.ok(existsSync(join(sb.home, 'worktrees', 'proj', 'nf')), 'the worktree is kept');
});

test('herdr failing to create the tab leaves no registry entry and closes nothing', async () => {
  process.env.FAKE_HERDR_FAIL_workspace_create = 'boom';
  await assert.rejects(openScratch(), /boom/);
  assert.equal(readRoom('x'), undefined);
  assert.deepEqual(herdrCalls('workspace', 'close'), []);
});

test('a tab create killed after herdr made the tab leaves no orphan: the bare tab with its label is closed, a live one never', async () => {
  await openScratch('live');
  const st = sb.state();
  st.workspaces.w9 = { label: 'scratch / x' };
  st.panes['w9:p1'] = { ws: 'w9', agent: 'idle' };
  // It shows up after the open looked for tabs an earlier open left (that look refuses a live one up front).
  const staged = join(sb.dir, 'staged-state.json');
  writeFileSync(staged, JSON.stringify(st));
  process.env.FAKE_HERDR_THEN_workspace_list = JSON.stringify([staged, sb.stateFile]);
  process.env.FAKE_HERDR_HANG_AFTER_workspace_create = '1';
  process.env.MAITRE_HERDR_TIMEOUT_MS = '5000';
  await assert.rejects(openScratch(), /herdr workspace create: timed out/);
  assert.equal(readRoom('x'), undefined);
  const labels = Object.entries(sb.state().workspaces).map(([id, w]) => `${id} ${w.label}`).sort();
  assert.deepEqual(labels, ['w1 scratch / live', 'w9 scratch / x'], 'the orphan is gone; a tab with a live agent under that label stays');
});

test('an unknown project or an unsafe model is refused before anything is created', async () => {
  project();
  await assert.rejects(openRoom({ name: 'x', project: 'nope', model: 'sonnet', taskType: 's', brief: 'b' }, process.env, FAST), /unknown project nope/);
  for (const model of ['sonnet\nrm -rf ~', "opus'", '', '-x']) {
    await assert.rejects(openRoom({ name: 'x', model, taskType: 's', brief: 'b' }, process.env, FAST), /invalid model/, JSON.stringify(model));
  }
  assert.deepEqual(sb.calls().filter((c) => c[0] !== 'status'), []);
  assert.equal(existsSync(join(sb.home, 'scratch')), false);
  assert.equal(readRoom('x'), undefined);
});

test('room send delivers without waiting and confirms by the room hook, even for long hostile text', async () => {
  await openScratch();
  const text = `${HOSTILE} "quoted" 🎉 ${'é\n'.repeat(400)}`;
  assert.equal(await sendToRoom('x', text, process.env, { confirmMs: 3000 }), 'delivered');
  assert.deepEqual(herdrCalls('agent', 'prompt'), [['agent', 'prompt', 'w1:p1', text]]);
  const prompt = events('x').find((l) => l.event === 'UserPromptSubmit')?.prompt ?? '';
  assert.ok(prompt.endsWith('…') && prompt.length < text.length, 'the hook truncated the stored prompt');
});

test('room send reports unconfirmed when the prompt never shows up, ignoring an older identical one', async () => {
  await openScratch();
  assert.equal(await sendToRoom('x', 'hello', process.env, { confirmMs: 3000 }), 'delivered');
  process.env.FAKE_HERDR_PROMPT_HOOK = '0';
  assert.equal(await sendToRoom('x', 'hello', process.env, { confirmMs: 300 }), 'unsent', 'not confirmed is never "all done"');
});

test('room send to a gone pane says the room is not running and marks it closed', async () => {
  await openScratch();
  sb.setState({ next: 2, workspaces: {}, panes: {} });
  await assert.rejects(sendToRoom('x', 'hi'), /^Error: room x is not running — wake it with: maitre room wake x$/);
  assert.equal(typeof readRoom('x')?.closedAt, 'number');
  assert.deepEqual(herdrCalls('agent', 'prompt'), []);
  // A record from before the wake stamp (its Claude died before the upgrade): not offered, but its session is known.
  const { resumable: _r, ...old } = readRoom('x')!;
  writeRoom(old);
  await assert.rejects(sendToRoom('x', 'hi'), /^Error: room x is not running — open it again with: maitre room open … \(or, if its Claude crashed, wake it with: maitre room wake x\)$/);
  writeFileSync(join(roomDir('x'), 'events.jsonl'), '');
  await assert.rejects(sendToRoom('x', 'hi'), /^Error: room x is not running — open it again with: maitre room open …$/, 'no session to resume');
});

test('room open refuses a parked room (a seat on its record): wake it, or close it first; nothing is touched', async () => {
  await openScratch();
  writePr('x', { url: 'https://github.com/o/r/pull/7', number: 7, state: 'OPEN', headRefName: 'maitre/x', seenAt: Date.now(), failing: [] });
  const parked = { ...readRoom('x')!, seat: { releasedAt: Date.now(), session: 's1' } };
  writeRoom(parked);
  sb.setState({ ...sb.state(), workspaces: {}, panes: {} });
  const before = herdrCalls('workspace', 'create').length;
  await assert.rejects(openScratch(), /^Error: room x is parked — wake it with: maitre room wake x \(or close it first with: maitre room close x\)$/);
  assert.equal(herdrCalls('workspace', 'create').length, before);
  assert.deepEqual(readRoom('x'), parked);
  assert.equal(readPr('x')?.number, 7);
  await closeRoom('x', process.env, { exitTimeoutMs: 200 });
  assert.equal(readRoom('x')!.closedBy, 'user');
  await openScratch();
  assert.equal(readRoom('x')!.seat, undefined, 'the close the message points at lets it open fresh');
});

test('room send to a restored bare shell, or to a pane id now in another tab, says not running', async () => {
  await openScratch();
  sb.setState({ next: 3, workspaces: { w1: { label: 'scratch / x' } }, panes: { 'w1:p1': { ws: 'w1', agent: 'shell' } } });
  await assert.rejects(sendToRoom('x', 'hi'), /room x is not running/);
  sb.setState({ next: 3, workspaces: { w2: { label: 'other / y' } }, panes: { 'w1:p1': { ws: 'w2', agent: 'idle' } } });
  await assert.rejects(sendToRoom('x', 'hi'), /room x is not running/);
  assert.deepEqual(herdrCalls('agent', 'prompt'), []);
});

test('room send to a blocked room says it is waiting on you', async () => {
  await openScratch();
  const s = sb.state();
  s.panes['w1:p1'].agent = 'blocked';
  sb.setState(s);
  await assert.rejects(sendToRoom('x', 'hi'), /^Error: room x is waiting on you — answer it in its tab$/);
  assert.deepEqual(herdrCalls('agent', 'prompt'), []);
});

test('room send refuses a message over the brief limit with one line, typing nothing', async () => {
  await openScratch();
  const text = 'é'.repeat(50_001);
  await assert.rejects(sendToRoom('x', text), /^Error: the message is too long \(at most 100000 bytes\)$/);
  assert.deepEqual(herdrCalls('agent', 'prompt'), []);
  await sendToRoom('x', 'a'.repeat(100_000));
  assert.equal(herdrCalls('agent', 'prompt').length, 1);
});

const enters = () => sb.calls().filter((c) => c[0] === 'agent' && c[1] === 'send-keys' && c.slice(3).join(' ') === 'enter');

test('a request left typed in the input box gets one more Enter, and is confirmed then', async () => {
  await openScratch();
  process.env.FAKE_HERDR_PROMPT_HOOK = 'typed';
  assert.deepEqual(await deliverToRoom('x', 'check the logout too', process.env, { confirmMs: 300 }), { result: 'delivered', busy: false });
  assert.equal(enters().length, 1);
});

test('a request still unsent after that Enter is reported typed, to be sent by hand', async () => {
  await openScratch();
  process.env.FAKE_HERDR_PROMPT_HOOK = 'typed-stuck';
  const r = await deliverToRoom('x', 'check the logout too', process.env, { confirmMs: 300 });
  assert.deepEqual(r, { result: 'unsent', busy: false });
  assert.equal(enters().length, 1, 'one Enter, not more');
  assert.equal(describeDelivery('x', r), "not confirmed: the request may be typed in x's input — check its tab and press Enter there");
});

test('a request that shows up in the input box only after the first look still gets its Enter, and is confirmed', async () => {
  await openScratch();
  process.env.FAKE_HERDR_PROMPT_HOOK = 'typed-late';
  // watchMs: the second look at the box is two more herdr calls away, however long they take.
  assert.deepEqual(await deliverToRoom('x', 'check the logout too', process.env, { confirmMs: 600, watchMs: 60_000 }), { result: 'delivered', busy: false });
  assert.equal(enters().length, 1);
});

test('a request wrapped over lines in the input box, as Claude Code shows a long one, is still maître\'s own text', async () => {
  await openScratch();
  process.env.FAKE_HERDR_PROMPT_HOOK = 'typed';
  process.env.FAKE_HERDR_TYPED_WRAP = '12';
  assert.deepEqual(await deliverToRoom('x', 'check the logout flow and the session cookie too', process.env, { confirmMs: 600 }), { result: 'delivered', busy: false });
  assert.equal(enters().length, 1);
});

test('a box that changes to other text before the Enter gets none', async () => {
  await openScratch();
  process.env.FAKE_HERDR_PROMPT_HOOK = 'typed-swap';
  assert.deepEqual(await deliverToRoom('x', 'check the logout too', process.env, { confirmMs: 600 }), { result: 'unsent', busy: false });
  assert.deepEqual(enters(), []);
});

test('a room whose Claude exits before the Enter gets none, and the delivery ends as needing you, not as an error', async () => {
  await openScratch();
  process.env.FAKE_HERDR_PROMPT_HOOK = 'typed-exit';
  assert.deepEqual(await deliverToRoom('x', 'check the logout too', process.env, { confirmMs: 600 }), { result: 'unsent', busy: false });
  assert.deepEqual(enters(), []);
});

test('never confirmed with an empty input box still needs you: the request may be typed later', async () => {
  await openScratch();
  process.env.FAKE_HERDR_PROMPT_HOOK = '0';
  assert.deepEqual(await deliverToRoom('x', 'check the logout too', process.env, { confirmMs: 300 }), { result: 'unsent', busy: false });
  assert.deepEqual(enters(), []);
});

test('maitre room send exits 3 when the request may sit typed and unsent', () => {
  return openScratch().then(() => {
    const r = cli(['room', 'send', 'x', 'check the logout too'], { FAKE_HERDR_PROMPT_HOOK: 'typed-stuck', MAITRE_SEND_CONFIRM_MS: '300' });
    assert.equal(r.status, 3, r.stderr);
    assert.equal(r.stdout, "not confirmed: the request may be typed in x's input — check its tab and press Enter there\n");
  });
});

test('an input box captured as herdr gives it (ANSI, wrapped, status lines below) holds maître\'s text', () => {
  const E = '\x1b';
  const rule = `${E}[2m${E}[38;5;244m${'─'.repeat(60)}${E}[0m\r`;
  const screen = [
    `${E}[1m● done 12:05${E}[0m\r`,
    rule,
    `${E}[0m❯\u00a0Follow-up for room wake4: repeat item 5 of the numbered list you gave in your first\r`,
    `  reply.\r`,
    `\r`,
    rule,
    `  ${E}[2m⏵⏵ auto mode on (shift+tab to cycle)${E}[0m\r`,
  ].join('\n');
  assert.equal(holdsTyped(screen, 'Follow-up for room wake4: repeat item 5 of the numbered list you gave in your first reply.'), true);
  assert.equal(holdsTyped(screen, 'Follow-up for room wake4: repeat item 4'), false);
});

test("text in the input box that maître did not type never gets an Enter: the request is reported unsent", async () => {
  await openScratch();
  // A draft before typing stops the delivery; this one shows up once the text was typed.
  const later = `${sb.stateFile}.draft`;
  const st = sb.state();
  st.panes['w1:p1']!.screen = `${'─'.repeat(40)}\n❯\u00a0my own draft\n${'─'.repeat(40)}\n`;
  writeFileSync(later, JSON.stringify(st));
  process.env.FAKE_HERDR_THEN_agent_prompt = JSON.stringify([later, sb.stateFile]);
  process.env.FAKE_HERDR_PROMPT_HOOK = '0';
  assert.deepEqual(await deliverToRoom('x', 'check the logout too', process.env, { confirmMs: 300 }), { result: 'unsent', busy: false });
  assert.match(sb.state().panes['w1:p1']!.screen ?? '', /my own draft/);
  assert.deepEqual(enters(), []);
});

test('a draft that shows up while the room is probed gets no Enter: the last read comes after the probe', async () => {
  await openScratch();
  process.env.FAKE_HERDR_PROMPT_HOOK = 'typed-draft';
  assert.deepEqual(await deliverToRoom('x', 'check the logout too', process.env, { confirmMs: 300 }), { result: 'unsent', busy: false });
  assert.match(sb.state().panes['w1:p1']!.screen ?? '', /my own draft/);
  assert.deepEqual(enters(), []);
});

test('a box whose room turns to a question before the Enter gets none', async () => {
  await openScratch();
  process.env.FAKE_HERDR_PROMPT_HOOK = 'typed-block';
  assert.deepEqual(await deliverToRoom('x', 'check the logout too', process.env, { confirmMs: 300 }), { result: 'unsent', busy: false });
  assert.deepEqual(enters(), []);
});

test('a hook line that lands late after maître\'s own Enter, the box emptied, still counts as delivered', async () => {
  await openScratch();
  process.env.FAKE_HERDR_PROMPT_HOOK = 'typed-slow';
  const text = 'check the logout too';
  const late = setInterval(() => {
    if (enters().length === 0) return;
    clearInterval(late);
    setTimeout(() => appendFileSync(join(roomDir('x'), 'events.jsonl'), JSON.stringify({ v: 1, ts: Date.now(), room: 'x', session: 's1', event: 'UserPromptSubmit', prompt: text }) + '\n'), 600);
  }, 20);
  try {
    assert.deepEqual(await deliverToRoom('x', text, process.env, { confirmMs: 300 }), { result: 'delivered', busy: false });
  } finally {
    clearInterval(late);
  }
});

test("a hook line slower than the late-hook grace's reach is caught by the confirm window after maître's Enter", async () => {
  await openScratch();
  // The box keeps the text, so there is no late-hook grace: only that window can see the line.
  process.env.FAKE_HERDR_PROMPT_HOOK = 'typed-stuck';
  const text = 'check the logout too';
  const late = setInterval(() => {
    if (enters().length === 0) return;
    clearInterval(late);
    setTimeout(() => appendFileSync(join(roomDir('x'), 'events.jsonl'), JSON.stringify({ v: 1, ts: Date.now(), room: 'x', session: 's1', event: 'UserPromptSubmit', prompt: text }) + '\n'), 2_000);
  }, 20);
  try {
    assert.deepEqual(await deliverToRoom('x', text, process.env, { confirmMs: 6_000, watchMs: 300 }), { result: 'delivered', busy: false });
  } finally {
    clearInterval(late);
  }
});

test('a hook line that never lands after maître\'s own Enter, the box emptied and the Claude at work, is taken as delivered', async () => {
  await openScratch();
  process.env.FAKE_HERDR_PROMPT_HOOK = 'typed-slow';
  process.env.FAKE_HERDR_AFTER_ENTER = 'working';
  assert.deepEqual(await deliverToRoom('x', 'check the logout too', process.env, { confirmMs: 300 }), { result: 'delivered', busy: false });
  assert.equal(enters().length, 1);
});

test('after maître\'s own Enter, Claude Code\'s "esc to interrupt" line right above an empty box is taken as delivered, whatever herdr says', async () => {
  await openScratch();
  const rule = '─'.repeat(40);
  process.env.FAKE_HERDR_PROMPT_HOOK = 'typed-slow';
  process.env.FAKE_HERDR_AFTER_ENTER_SCREEN = `> check the logout too\n\n✻ Thinking… (12s · esc to interrupt)\n\n${rule}\n❯\u00a0\n${rule}\n  ⏵⏵ auto mode on\n`;
  assert.deepEqual(await deliverToRoom('x', 'check the logout too', process.env, { confirmMs: 300 }), { result: 'delivered', busy: false });
  process.env.FAKE_HERDR_AFTER_ENTER_SCREEN = `an old reply that quotes (esc to interrupt)\n\n\n\n\n${rule}\n❯\u00a0\n${rule}\n`;
  assert.deepEqual(await deliverToRoom('x', 'check the logout too', process.env, { confirmMs: 300 }), { result: 'unsent', busy: false }, 'only the line right above the box counts');
});

test('after maître\'s own Enter, a box that still holds its text is never taken as delivered, even with Claude at work above it', async () => {
  await openScratch();
  const rule = '─'.repeat(40);
  process.env.FAKE_HERDR_PROMPT_HOOK = 'typed-stuck';
  process.env.FAKE_HERDR_AFTER_ENTER = 'working';
  process.env.FAKE_HERDR_AFTER_ENTER_SCREEN = `✻ Thinking… (esc to interrupt)\n\n${rule}\n❯\u00a0check the logout too\n${rule}\n`;
  assert.deepEqual(await deliverToRoom('x', 'check the logout too', process.env, { confirmMs: 300 }), { result: 'unsent', busy: false });
  assert.equal(enters().length, 1);
});

test('after maître\'s own Enter, an empty box on an idle Claude, or a pane that cannot be read, still needs you', async () => {
  await openScratch();
  process.env.FAKE_HERDR_PROMPT_HOOK = 'typed-slow';
  assert.deepEqual(await deliverToRoom('x', 'check the logout too', process.env, { confirmMs: 300 }), { result: 'unsent', busy: false }, 'idle');
  process.env.FAKE_HERDR_AFTER_ENTER = 'working';
  process.env.FAKE_HERDR_AFTER_ENTER_UNREADABLE = '1';
  assert.deepEqual(await deliverToRoom('x', 'check the logout too', process.env, { confirmMs: 300 }), { result: 'unsent', busy: false }, 'unreadable');
});

test('an empty box on a working Claude without maître\'s own Enter is not taken as delivered: it may be the user\'s prompt', async () => {
  await openScratch();
  process.env.FAKE_HERDR_PROMPT_HOOK = '0';
  const typed = setInterval(() => {
    if (herdrCalls('agent', 'prompt').length === 0) return;
    clearInterval(typed);
    const s = sb.state();
    s.panes['w1:p1'].agent = 'working';
    sb.setState(s);
  }, 20);
  try {
    assert.deepEqual(await deliverToRoom('x', 'check the logout too', process.env, { confirmMs: 300 }), { result: 'unsent', busy: false });
  } finally {
    clearInterval(typed);
  }
});

test('right after a wake, a room herdr calls working is watched like an idle one: text that shows up late in its box needs you', async () => {
  await openScratch();
  const s = sb.state();
  s.panes['w1:p1'].agent = 'working';
  sb.setState(s);
  process.env.FAKE_HERDR_PROMPT_HOOK = 'typed-late';
  assert.deepEqual(await deliverToRoom('x', 'later', process.env, { confirmMs: 300, woken: true }), { result: 'unsent', busy: true });
  assert.deepEqual(enters(), [], 'no Enter into a working room');
});

test('a close that takes the marker after the first check, before the typing, stops the delivery: nothing is typed', async () => {
  await openScratch();
  const held = takeClosing('x');
  assert.notEqual(held, 'busy');
  const aside = `${closingFile('x')}.aside`;
  renameSync(closingFile('x'), aside);
  process.env.FAKE_HERDR_THEN_agent_get = JSON.stringify([aside, closingFile('x')]);
  try {
    await assert.rejects(deliverToRoom('x', 'hello', process.env, { confirmMs: 300 }), /^Error: x is closing$/);
    assert.deepEqual(herdrCalls('agent', 'prompt'), []);
  } finally {
    if (held !== 'busy') releaseClosing('x', held.token);
  }
});

const DRAFT_SCREEN = `${'─'.repeat(40)}\n❯\u00a0my own draft\n${'─'.repeat(40)}\n`;

test('a draft in the input box, or a box that cannot be found, stops a delivery before anything is typed', async () => {
  await openScratch();
  for (const [screen, reason] of [[DRAFT_SCREEN, 'unsent text in its input'], ['$ \n', 'could not find its input line']] as const) {
    const st = sb.state();
    st.panes['w1:p1']!.screen = screen;
    sb.setState(st);
    let typed = false;
    await assert.rejects(deliverToRoom('x', 'hello', process.env, { confirmMs: 300, boxWaitMs: 300, typed: () => (typed = true) }), (err: unknown) => {
      assert.ok(err instanceof DraftInBox, String(err));
      assert.equal(err.reason, reason);
      return true;
    });
    assert.equal(typed, false);
    assert.deepEqual(herdrCalls('agent', 'prompt'), [], screen);
  }
});

test('a box not drawn yet (right after a wake) is read again until it shows, and the request is delivered', async () => {
  await openScratch();
  const st = sb.state();
  st.panes['w1:p1']!.screen = 'Resuming the session…\n';
  sb.setState(st);
  const later = `${sb.stateFile}.box`;
  const drawn = sb.state();
  delete drawn.panes['w1:p1']!.screen;
  writeFileSync(later, JSON.stringify(drawn));
  process.env.FAKE_HERDR_THEN_pane_read = JSON.stringify([later, sb.stateFile]);
  assert.deepEqual(await deliverToRoom('x', 'hello', process.env, { confirmMs: 300, woken: true }), { result: 'delivered', busy: false });
  assert.ok(sb.calls().filter((c) => c[0] === 'pane' && c[1] === 'read').length >= 2, 'read again');
  assert.deepEqual(herdrCalls('agent', 'prompt').map((c) => c[3]), ['hello']);
});

test('a real draft is refused at once, never waited on', async () => {
  await openScratch();
  const st = sb.state();
  st.panes['w1:p1']!.screen = DRAFT_SCREEN;
  sb.setState(st);
  const t0 = Date.now();
  await assert.rejects(deliverToRoom('x', 'hello', process.env, { confirmMs: 300, boxWaitMs: 5_000 }), DraftInBox);
  assert.ok(Date.now() - t0 < 2_000, `${Date.now() - t0} ms`);
  assert.equal(sb.calls().filter((c) => c[0] === 'pane' && c[1] === 'read').length, 1);
});

test('the draft check is the last look before typing: a draft that shows up after the probe still stops it', async () => {
  await openScratch();
  const later = `${sb.stateFile}.draft`;
  const st = sb.state();
  st.panes['w1:p1']!.screen = DRAFT_SCREEN;
  writeFileSync(later, JSON.stringify(st));
  process.env.FAKE_HERDR_THEN_agent_get = JSON.stringify([later, sb.stateFile]);
  await assert.rejects(deliverToRoom('x', 'hello', process.env, { confirmMs: 300 }), DraftInBox);
  assert.deepEqual(herdrCalls('agent', 'prompt'), []);
});

test("a caller's own last check (beforeTyping) that fails stops the delivery before typing", async () => {
  await openScratch();
  let typed = false;
  await assert.rejects(deliverToRoom('x', 'hello', process.env, { confirmMs: 300, beforeTyping: () => false, typed: () => (typed = true) }), StaleDelivery);
  assert.equal(typed, false);
  assert.deepEqual(herdrCalls('agent', 'prompt'), []);
  assert.deepEqual(await deliverToRoom('x', 'hello', process.env, { confirmMs: 300, beforeTyping: () => true }), { result: 'delivered', busy: false });
});

test('two deliveries to one room never interleave: the second waits for the first, or is refused as busy', async () => {
  await openScratch();
  process.env.FAKE_HERDR_PROMPT_HOOK = '0';
  let promptsWhenFirstEnded = -1;
  const first = deliverToRoom('x', 'first', process.env, { confirmMs: 600 }).then((r) => {
    promptsWhenFirstEnded = herdrCalls('agent', 'prompt').length;
    return r;
  });
  const second = deliverToRoom('x', 'second', process.env, { confirmMs: 300, lockWaitMs: 20_000 });
  const busy = deliverToRoom('x', 'third', process.env, { confirmMs: 300, lockWaitMs: 50 });
  await assert.rejects(busy, (err: unknown) => {
    assert.ok(err instanceof DeliveryBusy, String(err));
    assert.equal(err.message, 'x: another message to it is on its way; try again in a moment');
    return true;
  });
  assert.equal((await first).result, 'unsent');
  assert.equal(promptsWhenFirstEnded, 1, 'the second was not typed while the first was still being confirmed');
  assert.equal((await second).result, 'unsent');
  assert.deepEqual(herdrCalls('agent', 'prompt').map((c) => c[3]), ['first', 'second']);
});

test('room send to a room whose record is not an object says so, instead of a TypeError', async () => {
  mkdirSync(roomDir('x'), { recursive: true });
  writeFileSync(join(roomDir('x'), 'room.json'), 'null');
  await assert.rejects(deliverToRoom('x', 'hello', process.env, { confirmMs: 300 }), /^Error: room x: its record \(room\.json\) is not valid$/);
});

test('maitre room close stopped by a draft in the input box never says it is writing the minutes', async () => {
  await openScratch();
  const st = sb.state();
  st.panes['w1:p1']!.screen = `${'─'.repeat(40)}\n❯\u00a0my own draft\n${'─'.repeat(40)}\n`;
  sb.setState(st);
  const r = cli(['room', 'close', 'x']);
  assert.equal(r.status, 1);
  assert.equal(r.stdout, '');
  assert.match(r.stderr, /x was not closed: unsent text in its input/);
});

test("a busy room's request still sitting in its box is not taken for delivered: it needs you", async () => {
  await openScratch();
  const s = sb.state();
  s.panes['w1:p1'].agent = 'working';
  sb.setState(s);
  process.env.FAKE_HERDR_PROMPT_HOOK = 'typed-busy';
  const r = await deliverToRoom('x', 'later', process.env, { confirmMs: 300 });
  assert.deepEqual(r, { result: 'unsent', busy: true });
  assert.deepEqual(enters(), [], 'no Enter into a working room');
});

test("a busy room whose pane cannot be read after typing is not taken for queued: it needs you", async () => {
  await openScratch();
  const s = sb.state();
  s.panes['w1:p1'].agent = 'working';
  sb.setState(s);
  process.env.FAKE_HERDR_PROMPT_HOOK = '0';
  // The one read before typing works; every later one fails.
  process.env.FAKE_HERDR_FAIL_AFTER_pane_read = '1';
  assert.deepEqual(await deliverToRoom('x', 'later', process.env, { confirmMs: 300 }), { result: 'unsent', busy: true });
  assert.equal(herdrCalls('agent', 'prompt').length, 1);
  assert.deepEqual(enters(), []);
});

test('room send to a working room types it anyway; unconfirmed when the room has only queued it', async () => {
  await openScratch();
  const s = sb.state();
  s.panes['w1:p1'].agent = 'working';
  sb.setState(s);
  process.env.FAKE_HERDR_PROMPT_HOOK = '0';
  assert.equal(await sendToRoom('x', 'later', process.env, { confirmMs: 300 }), 'unconfirmed');
  assert.deepEqual(herdrCalls('agent', 'prompt'), [['agent', 'prompt', 'w1:p1', 'later']]);
});

test('room send confirms a multi-line message the room received as a paste', async () => {
  await openScratch();
  process.env.FAKE_HERDR_PASTE = '1';
  const text = 'first line of the follow-up\nsecond line\nthird line';
  assert.equal(await sendToRoom('x', text, process.env, { confirmMs: 2000 }), 'delivered');
});

test('promptMatches ignores Claude Code\'s pasted-content wrapper on the stored side', () => {
  const sent = 'Quick arithmetic for a scratch room, no project needed:\nline 1';
  assert.ok(promptMatches(`\n\n<pasted_content id="3999">\n${sent}\n</pasted_content id="3999">\n`, sent));
  assert.ok(promptMatches(`\n\n<pasted_content id="3999">\n${sent.slice(0, 50)}…`, sent));
  assert.ok(!promptMatches('\n\n<pasted_content id="3999">\nsomething else entirely, not the message\n</pasted_content id="3999">', sent));
  assert.equal(unwrapPasted('look:\n\n<pasted_content id="1">\nA\nB\n</pasted_content id="1">\n'), 'look:\n\nA\nB');
  assert.equal(unwrapPasted('  plain\n'), '  plain\n', 'text without a wrapper is untouched');
  const hex = `Reply with only the word ok. ${'Padding sentence, ignore it. '.repeat(40)}`;
  assert.ok(promptMatches(`\n\n<pasted_content id="67d3">\n${hex.slice(0, 250)}…`, hex), 'hex id, clipped by the hook');
  assert.ok(promptMatches(`\n\n<pasted_content id="67d3">\n${hex}\n</pasted_content id="67d3">\n`, hex), 'hex id, whole prompt');
  assert.equal(unwrapPasted('\n\n<pasted_content id="67d3">\nA\nB\n</pasted_content id="67d3">\n'), 'A\nB');
  for (const id of ['ABC1', 'a_b', 'x-y-9']) {
    assert.equal(unwrapPasted(`<pasted_content id="${id}">\nA\n</pasted_content id="${id}">`), 'A', id);
  }
  assert.equal(unwrapPasted('<other id="1">\nA'), '<other id="1">\nA', 'only the pasted_content wrapper is stripped');
});

test('a detected agent with status unknown is still running', async () => {
  await openScratch();
  const s = sb.state();
  s.panes['w1:p1'].agent = 'unknown';
  sb.setState(s);
  assert.deepEqual(await listRoomRows(), [{ room: 'x', model: 'sonnet', herdr: 'unknown', lounge: 'coffee' }]);
  assert.equal(readRoom('x')?.closedAt, undefined);
  await assert.rejects(openScratch(), /^Error: room x is already open$/);
  assert.deepEqual(Object.keys(sb.state().workspaces), ['w1']);
  assert.equal(await sendToRoom('x', 'hi', process.env, { confirmMs: 3000 }), 'delivered');
  assert.equal(readRoom('x')?.closedAt, undefined);
});

test('room send to an unknown room fails', async () => {
  await assert.rejects(sendToRoom('nope', 'hi'), /no room named nope/);
});

test('room list shows each room with its herdr status and lounge state; restored bare shells are not running', async () => {
  await openScratch('a');
  await openScratch('b');
  await sendToRoom('a', 'hello', process.env, { confirmMs: 3000 });
  const s = sb.state();
  delete s.workspaces.w2;
  delete s.panes['w2:p1'];
  s.workspaces.w9 = { label: 'scratch / b' };
  s.panes['w9:p1'] = { ws: 'w9', agent: 'shell' };
  sb.setState(s);
  const lounge = events('a').reduce<RoomState | undefined>((st, l) => reduce(st, l), undefined)!.state;
  const rows = await listRoomRows();
  assert.deepEqual(rows, [
    { room: 'a', model: 'sonnet', herdr: 'idle', lounge },
    { room: 'b', model: 'sonnet', herdr: 'not running', lounge: 'parked — wake: maitre room wake b' },
  ]);
  assert.equal(typeof readRoom('b')?.closedAt, 'number');
  assert.equal(readRoom('a')?.closedAt, undefined);
});

test('room close exits an idle room, closes its tab, keeps its directory and marks it closed', async () => {
  const rec = await openScratch();
  const closed = await closeRoom('x', process.env, { exitTimeoutMs: 2000 });
  assert.ok(!('dequeued' in closed));
  assert.deepEqual(herdrCalls('agent', 'prompt'), [['agent', 'prompt', 'w1:p1', '/exit']]);
  assert.deepEqual(herdrCalls('workspace', 'close'), [['workspace', 'close', 'w1']]);
  assert.deepEqual(sb.state().workspaces, {});
  assert.equal(typeof closed.closedAt, 'number');
  assert.equal(readRoom('x')?.closedAt, closed.closedAt);
  assert.ok(existsSync(rec.dir));
});

test('room close of a working room closes the tab without typing /exit', async () => {
  await openScratch();
  const s = sb.state();
  s.panes['w1:p1'].agent = 'working';
  sb.setState(s);
  await closeRoom('x', process.env, { exitTimeoutMs: 200 });
  assert.deepEqual(herdrCalls('agent', 'prompt'), []);
  assert.deepEqual(sb.state().workspaces, {});
});

test('room close closes a restored bare-shell tab and never touches a reused pane id in another tab', async () => {
  await openScratch();
  sb.setState({
    next: 9,
    workspaces: { w2: { label: 'other / y' }, w8: { label: 'scratch / x' } },
    panes: { 'w1:p1': { ws: 'w2', agent: 'idle' }, 'w8:p1': { ws: 'w8', agent: 'shell' } },
  });
  await closeRoom('x', process.env, { exitTimeoutMs: 200 });
  assert.deepEqual(herdrCalls('agent', 'prompt'), []);
  assert.deepEqual(herdrCalls('workspace', 'close'), [['workspace', 'close', 'w8']]);
  assert.deepEqual(Object.keys(sb.state().workspaces), ['w2']);
  assert.equal(typeof readRoom('x')?.closedAt, 'number');
});

function cli(args: string[], extra: NodeJS.ProcessEnv = {}): { status: number | null; stdout: string; stderr: string } {
  const r = spawnSync(process.execPath, [MAITRE, ...args], { env: { ...sb.env, ...extra }, encoding: 'utf8' });
  return { status: r.status, stdout: r.stdout, stderr: r.stderr };
}

test('maitre room open/list/send/close end to end with the fake herdr', () => {
  const open = cli(['room', 'open', 'Nf Bug', '--model', 'haiku', '--task', 'simple', '--brief', '-starts with a dash']);
  assert.equal(open.status, 0, open.stderr);
  assert.equal(open.stdout, 'opened nf-bug in scratch on haiku\n');
  assert.equal(readFileSync(join(roomDir('nf-bug'), 'brief.md'), 'utf8'), `${BRIEF_HEADER}\n\n-starts with a dash`);

  const list = cli(['room', 'list']);
  assert.equal(list.status, 0, list.stderr);
  assert.match(list.stdout, /^nf-bug {2}scratch {2}haiku {2}idle {2}coffee\n$/);

  const send = cli(['room', 'send', 'nf-bug', '--model is just text']);
  assert.equal(send.status, 0, send.stderr);
  assert.equal(send.stdout, 'sent to nf-bug\n');
  assert.equal(herdrCalls('agent', 'prompt').at(-1)?.[3], '--model is just text');

  const close = cli(['room', 'close', 'nf-bug']);
  assert.equal(close.status, 0, close.stderr);
  assert.match(close.stdout, /^writing the minutes…\nclosed nf-bug\nminutes: \S+-nf-bug\.md\n$/);

  const gone = cli(['room', 'send', 'nf-bug', 'hi']);
  assert.equal(gone.status, 1);
  assert.equal(gone.stderr, 'maitre: room nf-bug is not running — open it again with: maitre room open …\n');
});

test('maitre room open takes the brief from a file, and room send to a blocked room exits 1 with one line', () => {
  const file = join(sb.dir, 'req.md');
  writeFileSync(file, HOSTILE);
  const open = cli(['room', 'open', 'x', '--model', 'sonnet', '--task', 'change', '--brief-file', file]);
  assert.equal(open.status, 0, open.stderr);
  assert.equal(readFileSync(join(roomDir('x'), 'brief.md'), 'utf8'), `${BRIEF_HEADER}\n\n${HOSTILE}`);
  const s = sb.state();
  s.panes['w1:p1'].agent = 'blocked';
  sb.setState(s);
  const r = cli(['room', 'send', 'x', 'hi']);
  assert.equal(r.status, 1);
  assert.equal(r.stderr, 'maitre: room x is waiting on you — answer it in its tab\n');
});

test('maitre room send over a draft in the input box exits 1 with one line and types nothing', () => {
  const open = cli(['room', 'open', 'x', '--model', 'sonnet', '--task', 'change', '--brief', 'b']);
  assert.equal(open.status, 0, open.stderr);
  const s = sb.state();
  s.panes['w1:p1'].screen = DRAFT_SCREEN;
  sb.setState(s);
  const r = cli(['room', 'send', 'x', 'hi']);
  assert.equal(r.status, 1);
  assert.equal(r.stderr, 'maitre: x: a draft sits in its input box; send or clear it in its tab\n');
  assert.deepEqual(herdrCalls('agent', 'prompt').filter((c) => c[3] === 'hi'), []);
});

test('maitre room send to a busy room says it will see it during this turn', () => {
  const open = cli(['room', 'open', 'x', '--model', 'sonnet', '--task', 'change', '--brief', 'b']);
  assert.equal(open.status, 0, open.stderr);
  const s = sb.state();
  s.panes['w1:p1'].agent = 'working';
  sb.setState(s);
  const r = spawnSync(process.execPath, [MAITRE, 'room', 'send', 'x', 'later'], {
    env: { ...sb.env, FAKE_HERDR_PROMPT_HOOK: '0', MAITRE_SEND_CONFIRM_MS: '300' },
    encoding: 'utf8',
  });
  assert.equal(r.status, 4, r.stderr);
  assert.equal(r.stdout, "sent to x — it's busy and will see it during this turn\n");
});

test('maitre room list with no rooms says so', () => {
  const r = cli(['room', 'list']);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout, 'no rooms\n');
});

test('a hand-made registry entry without herdr ids is not running', async () => {
  mkdirSync(roomDir('old'), { recursive: true });
  writeRoom({ room: 'old', kind: 'scratch', dir: '/nowhere', model: 'haiku', taskType: 'simple', createdAt: 1 });
  appendFileSync(join(roomDir('old'), 'events.jsonl'), '');
  assert.deepEqual(await listRoomRows(), [{ room: 'old', model: 'haiku', herdr: 'not running', lounge: '-' }]);
  writeRoom({ room: 'old', kind: 'scratch', dir: '/nowhere', taskType: 'simple', createdAt: 1 } as unknown as RoomRecord);
  assert.deepEqual(await listRoomRows(), [{ room: 'old', model: '-', herdr: 'not running', lounge: '-' }]);
});

test('reopening a not-running room writes a fresh record without closedAt, closedBy or couch', async () => {
  await openScratch();
  writeRoom({ ...readRoom('x')!, closedAt: 1, closedBy: 'janitor', couch: { since: 2, reasons: ['idle'] } });
  sb.setState({ next: 2, workspaces: {}, panes: {} });
  await openScratch();
  const rec = readRoom('x')!;
  assert.equal(rec.closedAt, undefined);
  assert.equal(rec.closedBy, undefined);
  assert.equal(rec.couch, undefined);
  assert.ok(rec.herdr);
});

// Shaped like `herdr pane read --source visible --format ansi` of a real Claude Code room (scrubbed):
// grey rules, the input line between them.
const ESC = '\x1b';
const RULE = `${ESC}[0m${ESC}[38;2;136;136;136m${'─'.repeat(60)}${ESC}[0m\r`;
const HISTORY = `${ESC}[0m${ESC}[38;2;153;153;153m${ESC}[48;2;55;55;55m❯ ${ESC}[0m${ESC}[38;2;255;255;255m${ESC}[48;2;55;55;55mReply with ok.${ESC}[0m\r`;
const boxed = (...inner: string[]) => [HISTORY, '● ok', '✻ Baked for 2s', RULE, ...inner, RULE, '  ⏵⏵ auto mode on (shift+tab to cycle)', ''].join('\n');

test('inputText: an empty box, and the dim placeholder of a fresh room, are empty', () => {
  assert.equal(inputText(boxed('❯\u00a0\r')), '');
  assert.equal(inputText(boxed('❯')), '');
  assert.equal(inputText(boxed(`❯\u00a0${ESC}[0m${ESC}[2mTry "edit <filepath> to…"${ESC}[0m\r`)), '');
});

test('inputText: typed text is a draft, plain, coloured (truecolor holds a 2) or on several lines', () => {
  assert.equal(inputText(boxed('❯\u00a0draft text\r')), 'draft text');
  assert.equal(inputText(boxed(`❯\u00a0${ESC}[38;2;255;255;255m${ESC}[48;2;55;55;55mdraft${ESC}[0m`)), 'draft');
  assert.equal(inputText(boxed(`❯\u00a0${ESC}[38;5;2mdraft${ESC}[0m`)), 'draft');
  assert.equal(inputText(boxed('❯\u00a0first line', '  second line')), 'first line\n  second line');
  assert.equal(inputText(boxed('❯\u00a0', '  only the second line')), '\n  only the second line');
  assert.equal(inputText(boxed(`❯\u00a0${ESC}[2mdim ${ESC}[22mbold-off text`)), 'dim bold-off text');
});

test('inputText: spaces are text: a box holding only spaces is a draft, only the one separator after ❯ is not', () => {
  assert.equal(inputText(boxed('❯\u00a0   \r')), '   ');
  assert.equal(inputText(boxed('❯\u00a0 ')), ' ');
  assert.equal(inputText(boxed('❯ ')), '');
});

test('inputText: an idle box as Claude Code 2.1.337 draws it (❯, then one empty line) is empty', () => {
  // Read from a real idle room, between the rules: '❯\u00a0' and ''.
  assert.equal(inputText(boxed('❯\u00a0', '')), '');
  assert.equal(inputText(boxed('❯\u00a0', '', '')), '\n\n', 'two empty lines are typed newlines');
  assert.equal(inputText(boxed('❯\u00a0 ', '')), ' \n', 'a space and an empty line are a draft');
});

test('inputText: a box all dim is the placeholder or a grey suggestion, empty; any plain character, or a pasted or image chip, is a draft', () => {
  assert.equal(inputText(boxed(`❯\u00a0${ESC}[2mTry "fix the tests"${ESC}[0m`)), '');
  assert.equal(inputText(boxed(`❯\u00a0${ESC}[2mwhat's in hello.txt?${ESC}[0m`)), '');
  assert.equal(inputText(boxed(`❯\u00a0${ESC}[2mTry "fix the tests"${ESC}[0m`, `${ESC}[2mmore${ESC}[0m`)), '');
  assert.equal(inputText(boxed(`❯\u00a0${ESC}[2m[Pasted text #1 +3 lines]${ESC}[0m`)), '[Pasted text #1 +3 lines]');
  assert.equal(inputText(boxed(`❯\u00a0${ESC}[2m[Image #1]${ESC}[0m`)), '[Image #1]');
  assert.equal(inputText(boxed(`❯\u00a0${ESC}[2mlook at ${ESC}[0m`, `${ESC}[2m[Image #2]${ESC}[0m`)), 'look at \n[Image #2]');
  for (const chip of ['[Pasted image #1]', '[Pasted text]', '[Image]', '[Image: shot.png]', '[Some other chip]', '[]']) {
    assert.equal(inputText(boxed(`❯\u00a0${ESC}[2m${chip}${ESC}[0m`)), chip, chip);
  }
  assert.equal(inputText(boxed(`❯\u00a0${ESC}[2mTry "fix the tests"${ESC}[0m and more`)), 'Try "fix the tests" and more');
  assert.equal(inputText(boxed(`❯\u00a0what${ESC}[2m's in hello.txt?${ESC}[0m`)), "what's in hello.txt?", 'typed text with a dim tail');
  assert.equal(inputText(boxed(`❯\u00a0${ESC}[2mwhat's in${ESC}[0m `)), "what's in ", 'a plain space after the dim text');
});

test("inputText on Claude Code's real idle screens: the grey suggestion is empty, the same words typed are a draft", () => {
  const screen = (name: string) => readFileSync(join(ROOT, 'test', 'fixtures', 'prompts', `${name}.ansi`), 'utf8');
  assert.equal(inputText(screen('idle-suggestion')), '');
  assert.equal(inputText(screen('idle-placeholder')), '');
  assert.equal(inputText(screen('idle-typed')), "what's in hello.txt?");
});

test('inputText: only the bottom pair of rules is the box: a rule typed in a draft, or a box without ❯, never falls back', () => {
  for (const rule of ['  ────────────', '────────────']) {
    assert.notEqual(inputText(boxed('❯\u00a0', rule, '  real text')), '', 'a rule inside a draft');
  }
  assert.equal(inputText([RULE, '❯\u00a0', RULE, '! ls -la', RULE, ''].join('\n')), undefined, 'a bash-mode box below an empty ❯ line');
  assert.equal(inputText([RULE, '❯\u00a0', RULE, '# remember this', RULE, ''].join('\n')), undefined, 'a memory-mode box');
});

test('inputText: no input box on screen (a history line, a dialog, a shell) is undefined', () => {
  assert.equal(inputText(`${HISTORY}\n● ok\n`), undefined);
  assert.equal(inputText(' Is this a project you trust?\n ❯ 1. No, exit\n   2. Yes, I trust this folder\n'), undefined);
  assert.equal(inputText('$ \n'), undefined);
  assert.equal(inputText(`${RULE}\n  something else\n${RULE}\n`), undefined);
});

test('a room list racing a close by hand keeps closedBy: only closedAt is ever added, to the record on disk', async () => {
  const rec = await openRoom({ name: 'a', model: 'sonnet', taskType: 'change', brief: 'do it' }, process.env, FAST);
  sb.setState({ ...sb.state(), workspaces: {}, panes: {} });
  const file = join(roomDir('a'), 'room.json');
  const closed = join(sb.dir, 'closed-room.json');
  writeFileSync(closed, JSON.stringify({ ...rec, closedAt: 1, closedBy: 'user' }));
  // The close lands between the list reading the records and marking this one not running.
  process.env.FAKE_HERDR_THEN_workspace_list = JSON.stringify([closed, file]);
  await listRoomRows(process.env, { queue: false });
  assert.deepEqual([readRoom('a')!.closedBy, readRoom('a')!.closedAt], ['user', 1]);

  const reopened = { ...rec, createdAt: rec.createdAt + 1 };
  writeRoom(reopened);
  markNotRunning(rec);
  assert.deepEqual(readRoom('a'), reopened, 'a reopen in between is never overwritten');
  markNotRunning(reopened);
  assert.equal(typeof readRoom('a')!.closedAt, 'number');
});

test('room list shows a couch that holds with its reasons, a dead room\'s pending reasons, and closed rooms as closed', async () => {
  for (const name of ['a', 'b', 'c', 'd', 'e']) await openScratch(name);
  const now = Date.now() + 1000;
  const append = (room: string, line: Partial<HookLine>) =>
    appendFileSync(join(roomDir(room), 'events.jsonl'), JSON.stringify({ v: 1, room, session: 's1', ...line }) + '\n');
  writeRoom({ ...readRoom('a')!, couch: { since: now, reasons: ['uncommitted changes: f.txt', 'an open PR'] } });
  append('a', { ts: now + 5, event: 'Notification' });
  writeRoom({ ...readRoom('b')!, couch: { since: now, reasons: ['uncommitted changes'] } });
  append('b', { ts: now + 5, event: 'UserPromptSubmit', prompt: 'more' });
  append('b', { ts: now + 6, event: 'Stop' });
  writeRoom({ ...readRoom('c')!, couch: { since: now, reasons: ['left from when it ran'] }, pending: { since: now, reasons: ['2 commits not pushed'] } });
  writeRoom({ ...readRoom('d')!, closedAt: now, closedBy: 'user' });
  const s = sb.state();
  for (const room of ['c', 'd']) {
    const ws = readRoom(room)!.herdr!.workspaceId;
    delete s.workspaces[ws];
    delete s.panes[`${ws}:p1`];
  }
  sb.setState(s);
  assert.deepEqual(
    (await listRoomRows()).map((r) => [r.room, r.herdr, r.lounge]),
    [
      ['a', 'idle', 'couch: uncommitted changes: f.txt; an open PR'],
      ['b', 'idle', 'ready'],
      ['c', 'not running', 'parked, pending: 2 commits not pushed — wake: maitre room wake c'],
      ['d', 'not running', 'closed'],
      ['e', 'idle', 'coffee'],
    ],
  );
});

test('a fresh open of a room name drops the pr.json and pr-seek.json an earlier opening left; a failed open keeps them', async () => {
  project();
  const first = await openRoom({ name: 'a', project: 'proj', model: 'sonnet', taskType: 'change', brief: 'do it' }, process.env, FAST);
  writePr('a', { url: 'https://github.com/o/r/pull/7', number: 7, state: 'MERGED', headRefName: first.branch!, seenAt: Date.now(), failing: [] });
  writeFileSync(join(roomDir('a'), 'pr-seek.json'), JSON.stringify({ discoveredAt: Date.now() }));
  sb.setState({ ...sb.state(), workspaces: {}, panes: {} });

  process.env.FAKE_HERDR_ON_RUN = 'shell';
  await assert.rejects(openRoom({ name: 'a', project: 'proj', model: 'sonnet', taskType: 'change', brief: 'again' }, process.env, { trustTimeoutMs: 200, pollMs: 10 }), /did not start/);
  assert.equal(readPr('a')?.state, 'MERGED', 'a failed open changes nothing');
  assert.ok(existsSync(join(roomDir('a'), 'pr-seek.json')));

  delete process.env.FAKE_HERDR_ON_RUN;
  await openRoom({ name: 'a', project: 'proj', model: 'sonnet', taskType: 'change', brief: 'again' }, process.env, FAST);
  assert.equal(readPr('a'), undefined);
  assert.equal(existsSync(join(roomDir('a'), 'pr.json')), false);
  assert.equal(existsSync(join(roomDir('a'), 'pr-seek.json')), false);
});

test('room list shows a PR notice, filtered and clipped, until the room\'s next real prompt', async () => {
  for (const name of ['a', 'b']) await openScratch(name);
  for (const name of ['a', 'b']) writeRoom({ ...readRoom(name)!, branch: `maitre/${name}` });
  const since = Date.now() + 1000;
  const notice = (text: string) => ({ kind: 'review' as const, text, url: 'https://github.com/o/r/pull/7', since });
  const pr = (name: string, text: string) => writePr(name, { url: 'https://github.com/o/r/pull/7', number: 7, state: 'OPEN', headRefName: `maitre/${name}`, seenAt: since, failing: [], notice: notice(text) });
  pr('a', `New comment from \u202erev ${'x'.repeat(200)}`);
  pr('b', 'New review from rev');
  appendFileSync(join(roomDir('b'), 'events.jsonl'), JSON.stringify({ v: 1, room: 'b', session: 's1', ts: since + 5, event: 'UserPromptSubmit', prompt: 'look' }) + '\n');
  const rows = Object.fromEntries((await listRoomRows(process.env, { queue: false })).map((r) => [r.room, r.lounge]));
  assert.match(rows.a!, /^coffee; PR review: New comment from \?rev x+…$/);
  assert.ok(rows.a!.length < 140, rows.a);
  assert.equal(rows.b, 'work', 'read: a real prompt after it');
});

test('a reopen starts the tally at zero', async () => {
  const rec = await openScratch();
  writeRoom({ ...rec, closedAt: Date.now(), closedBy: 'user', tally: { parks: 3, wakes: 2, parkedMs: 5000, resumedGapMs: 6000 } } as RoomRecord);
  sb.setState({ ...sb.state(), workspaces: {}, panes: {} });
  await openScratch();
  assert.deepEqual(tallyOf(readRoom('x')!), { parks: 0, wakes: 0, parkedMs: 0, resumedGapMs: 0 });
});

test('the two PASTED patterns (room-open and the hook copy) stay identical', () => {
  const pattern = (file: string) => /const PASTED = (\/.*\/g);/.exec(readFileSync(fileURLToPath(new URL(file, import.meta.url)), 'utf8'))?.[1];
  const src = pattern('../../src/room-open.ts');
  assert.ok(src);
  assert.equal(pattern('../../hooks/requests.mjs'), src);
});

test('openRoom records origin correct when asked, and nothing otherwise', async () => {
  const marked = await openRoom({ name: 'c', model: 'sonnet', taskType: 'change', brief: 'b', origin: 'correct' }, process.env, FAST);
  assert.equal(marked.origin, 'correct');
  assert.equal(readRoom('c')?.origin, 'correct');
  await openScratch('plain');
  assert.ok(!('origin' in readRoom('plain')!));
});

test('openRoom refuses a room that is closing, before it touches herdr', async () => {
  mkdirSync(roomDir('x'), { recursive: true });
  const held = takeClosing('x');
  assert.notEqual(held, 'busy');
  try {
    await assert.rejects(openScratch(), /^Error: x is closing$/);
    assert.deepEqual(sb.calls(), []);
    assert.equal(readRoom('x'), undefined);
  } finally {
    if (held !== 'busy') releaseClosing('x', held.token);
  }
});

test('a janitor close aborts when the room is reopened while its minutes are written: the tab and the record stay', async () => {
  const rec = await openScratch();
  const reopened = { ...readRoom('x')!, createdAt: rec.createdAt + 1 };
  const minutes = join(sb.dir, 'minutes.md');
  await assert.rejects(
    closeWithMinutes(rec, 'janitor', process.env, {
      writeMinutes: async () => {
        writeFileSync(minutes, '# minutes\n');
        writeRoom(reopened);
        return minutes;
      },
    }),
    { name: 'RoomBecameActive' },
  );
  assert.deepEqual(herdrCalls('workspace', 'close'), []);
  assert.deepEqual(readRoom('x'), reopened);
  assert.equal(existsSync(minutes), false);
});

test('a close that dies after its tab closed leaves a pid-0 marker, and the next close finishes it with the same minutes', async () => {
  const rec = await openScratch();
  let first = '';
  await assert.rejects(
    forTests.closeWithMinutes(
      rec,
      'user',
      process.env,
      { exitTimeoutMs: 200, writeMinutes: async () => (writeFileSync((first = join(sb.dir, 'minutes.md')), '# minutes\n'), first) },
      { afterTabClosed: () => Promise.reject(new Error('died')) },
    ),
    /^Error: died$/,
  );
  assert.equal(JSON.parse(readFileSync(closingFile('x'), 'utf8')).pid, 0);
  const closed = await closeRoom('x');
  assert.ok(!('dequeued' in closed));
  assert.equal(closed.minutes, first);
  assert.equal(readRoom('x')!.closedBy, 'user');
  assert.equal(existsSync(closingFile('x')), false);
});

test('a brief with a NUL byte is refused before anything is created', async () => {
  await assert.rejects(openScratch('x', 'do\0it'), /the brief contains a NUL byte/);
  assert.deepEqual(sb.calls(), []);
  assert.equal(existsSync(join(sb.home, 'scratch')), false);
  assert.equal(readRoom('x'), undefined);
});

test("opening again a room whose tab still shows Claude's box (herdr lost it) is refused: tab kept, no new one", async () => {
  await openScratch();
  const st = sb.state();
  Object.assign(st.panes['w1:p1']!, { agent: 'shell', screen: `${'─'.repeat(40)}\n❯ \n${'─'.repeat(40)}\n` });
  sb.setState(st);
  const before = herdrCalls('workspace', 'create').length;
  await assert.rejects(openScratch(), /was not opened: its tab shows a Claude herdr does not detect/);
  assert.ok(sb.state().workspaces.w1);
  assert.equal(herdrCalls('workspace', 'create').length, before);
});

test('room list with no herdr server starts none and shows the rooms as not running', async () => {
  await openScratch();
  const before = sb.calls().length;
  process.env.FAKE_HERDR_FAIL_workspace_list = 'server_not_running';
  assert.deepEqual((await listRoomRows(process.env, { queue: false })).map((r) => [r.room, r.herdr]), [['x', 'not running']]);
  assert.deepEqual(sb.calls().slice(before), [['workspace', 'list']]);
  process.env.FAKE_HERDR_FAIL_workspace_list = 'boom';
  await assert.rejects(listRoomRows(), { code: 'boom' }, 'any other failure is not "no tabs"');
});

test("room close closes the record's own tab under another label: a bare shell in the room's directory only", async () => {
  for (const [name, agent, moved, left] of [
    ['bare', 'shell', false, []],
    ['live', 'idle', false, ['w1']],
    ['elsewhere', 'shell', true, ['w1']],
  ] as const) {
    sb.setState({ next: 1, workspaces: {}, panes: {} });
    await openScratch(name);
    const s = sb.state();
    s.workspaces.w1!.label = 'renamed';
    // The id handed to another tab after a restart: its directory is not the room's.
    if (moved) s.workspaces.w1!.cwd = sb.home;
    s.panes['w1:p1']!.agent = agent;
    sb.setState(s);
    // A listing stamps closedAt on a renamed room: the close must still find its tab.
    await listRoomRows();
    assert.equal(typeof readRoom(name)?.closedAt, 'number');
    await closeRoom(name, process.env, { exitTimeoutMs: 200 });
    assert.deepEqual(Object.keys(sb.state().workspaces), left, name);
  }
});

test('openRoom records the Claude session above it, never for the doorman, and nothing without one', { skip: process.platform !== 'linux' && 'reads the opener from /proc (src/outside.ts)' }, async () => {
  assert.equal((await openScratch('none')).openedBy, undefined);
  writeEntry(process.env.MAITRE_CLAUDE_SESSIONS_DIR!, { pid: process.pid, procStart: procReader().read(process.pid)!.start, sessionId: 'sess-opener', cwd: '/p' });
  await openScratch('mine');
  assert.deepEqual(readRoom('mine')!.openedBy, { session: 'sess-opener' });
  await openRoom({ name: 'queued', model: 'sonnet', taskType: 'simple', brief: 'x', fromQueue: 1 }, process.env, FAST);
  assert.equal(readRoom('queued')!.openedBy, undefined);
});

test('a backend that cannot type: CannotType before anything is read or typed', async () => {
  await openScratch();
  Object.assign(herdrBackend, { canType: false });
  const before = sb.calls().length;
  let typed = false;
  await assert.rejects(deliverToRoom('x', 'hello', process.env, { typed: () => (typed = true) }), (e: unknown) => e instanceof CannotType && e.message === 'x: needs you: type it in its window');
  assert.equal(typed, false);
  const after = sb.calls().slice(before);
  assert.deepEqual(after.filter((c) => c[1] === 'prompt' || c[1] === 'send-keys' || c[1] === 'send-text' || c[1] === 'read'), []);
});

test('a backend that cannot type: a close by hand says the box was not checked, types no /exit and closes as the user', async () => {
  await openScratch();
  const closes: unknown[] = [];
  const close = herdrBackend.close;
  Object.assign(herdrBackend, { canType: false, close: (id: string, o?: { byUser?: boolean }) => (closes.push(o), close(id)) });
  const said: string[] = [];
  const write = process.stderr.write;
  process.stderr.write = ((s: string) => (said.push(s), true)) as typeof process.stderr.write;
  try {
    await closeRoom('x');
  } finally {
    process.stderr.write = write;
  }
  assert.ok(said.includes('maitre: x: its input box could not be checked; closing it ends its Claude\n'), said.join(''));
  assert.deepEqual(herdrCalls('agent', 'prompt'), []);
  assert.deepEqual(herdrCalls('pane', 'read'), []);
  assert.deepEqual(closes, [{ byUser: true }]);
});

test('a backend that cannot type: a janitor close of a live room stops before the tab', async () => {
  await openScratch();
  Object.assign(herdrBackend, { canType: false });
  await assert.rejects(closeRoomTab(readRoom('x')!, process.env, { by: 'janitor' }), CloseStopped);
  assert.deepEqual(herdrCalls('agent', 'prompt'), []);
  assert.deepEqual(herdrCalls('workspace', 'close'), []);
});
