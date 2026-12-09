import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { appendFileSync, existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { herdrBackend } from '../src/backends/herdr.js';
import { takeClosing, releaseClosing } from '../src/closing.js';
import type { HookLine } from '../src/events.js';
import { answerBlock, type AnswerFns } from '../src/lounge-reception.js';
import { roomDir } from '../src/paths.js';
import { writeIndex, type Project } from '../src/projects.js';
import { openRoom } from '../src/room-open.js';
import { reduce, shownBlock, type RoomState } from '../src/room-state.js';
import { appendRoomLine } from '../src/status.js';
import { answerTrust, TRUST_MOVED, TRUST_NO_MATCH, TRUST_SENT_ONCE } from '../src/trust-answer.js';
import { herdrSandbox, type HerdrSandbox } from './herdr-sandbox.js';

const DIR = fileURLToPath(new URL('../../test/fixtures/prompts/', import.meta.url));
const fixture = (name: string): string => readFileSync(`${DIR}${name}.ansi`, 'utf8');
const FAST = { trustTimeoutMs: 120_000, pollMs: 10 };
const QUICK = { confirmMs: 1_500, pollMs: 20 };
const PANE = 'w1:p1';
const GIT_ENV = { GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' };

let sb: HerdrSandbox;
beforeEach(() => {
  sb = herdrSandbox();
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

function events(): HookLine[] {
  const file = join(roomDir('x'), 'events.jsonl');
  return existsSync(file) ? readFileSync(file, 'utf8').split('\n').filter((l) => l !== '').map((l) => JSON.parse(l) as HookLine) : [];
}

function state(): RoomState | undefined {
  let s: RoomState | undefined;
  for (const l of events()) s = reduce(s, l);
  return s;
}

function setPane(patch: Record<string, unknown>): void {
  const s = sb.state();
  Object.assign(s.panes[PANE]!, patch);
  sb.setState(s);
}

const keys = () => sb.calls().filter((c) => c[0] === 'agent' && c[1] === 'send-keys').map((c) => c.slice(3).join(' '));
const answered = () => events().filter((l) => l.event === 'MaitreAnswered');

// A worktree room left waiting on Claude Code's folder-trust dialog, as openRoom leaves it.
async function waiting(): Promise<number> {
  project();
  process.env.FAKE_HERDR_ON_RUN = 'trust';
  const rec = await openRoom({ name: 'x', project: 'proj', model: 'sonnet', taskType: 'change', brief: 'b' }, process.env, FAST);
  assert.equal(rec.needsTrust, true);
  const since = state()?.block?.since;
  assert.equal(typeof since, 'number');
  return since!;
}

test('a worktree room waiting on the trust dialog gets no key from maître on its own', async () => {
  await waiting();
  assert.deepEqual(keys(), []);
});

test("maître's trust note says it is the trust dialog, and for which folder", async () => {
  await waiting();
  const b = state()?.block;
  assert.equal(b?.trust, true);
  assert.equal(b?.folder, join(sb.home, 'worktrees', 'proj', 'x'));
  assert.equal(shownBlock(b!).trust, true);
});

test('"Trust this folder" sends down, enter once the dialog is matched on screen, and the session starts', async () => {
  const since = await waiting();
  const r = await answerTrust('x', 'yes', since, process.env, QUICK);
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.deepEqual(keys(), ['down enter']);
  assert.deepEqual(answered().map((l) => [l.kind, l.choice, l.declared_since]), [['trust', 'yes', since]]);
  assert.equal(state()?.block, undefined, 'its SessionStart clears the note');
});

test('"No" presses enter on "No, exit", and says Claude exits', async () => {
  const since = await waiting();
  const r = await answerTrust('x', 'no', since, process.env, QUICK);
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.deepEqual(keys(), ['enter']);
  assert.match(r.ok ? r.lines[0]! : '', /exit/);
});

test('the real dialog, drawn without digits, is matched too', async () => {
  const since = await waiting();
  setPane({ trust: false, screen: fixture('folder-trust'), react: { 'down enter': { agent: 'idle', screen: fixture('idle-placeholder'), hook: { hook_event_name: 'SessionStart', session_id: 's1' } } } });
  const r = await answerTrust('x', 'yes', since, process.env, QUICK);
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.deepEqual(keys(), ['down enter']);
});

test('a click once the dialog is no longer on screen sends nothing: the room moved on', async () => {
  const since = await waiting();
  setPane({ trust: false, agent: 'idle', screen: fixture('idle-placeholder') });
  assert.deepEqual(await answerTrust('x', 'yes', since, process.env, QUICK), { ok: false, reason: TRUST_MOVED, moved: true });
  setPane({ agent: 'blocked', screen: fixture('bash-short') });
  assert.deepEqual(await answerTrust('x', 'no', since, process.env, QUICK), { ok: false, reason: TRUST_MOVED, moved: true });
  assert.deepEqual(keys(), []);
  assert.deepEqual(answered(), []);
});

test('the dialog rows on screen with a prompt box up are never answered', async () => {
  const since = await waiting();
  setPane({ trust: false, screen: `${fixture('folder-trust').split('\n').slice(0, 20).join('\n')}\n${fixture('bash-short')}` });
  assert.deepEqual(await answerTrust('x', 'yes', since, process.env, QUICK), { ok: false, reason: TRUST_NO_MATCH });
  assert.deepEqual(keys(), []);
});

test('a shell prompt drawn with ❯ above the dialog does not count as a second cursor', async () => {
  const since = await waiting();
  const screen = fixture('folder-trust').replace(/^[^\n]*claude[^\n]*/, '❯ maitre room run x -- --model sonnet');
  assert.match(screen, /^❯ maitre/);
  setPane({ trust: false, screen, react: { 'down enter': { agent: 'idle', screen: fixture('idle-placeholder'), hook: { hook_event_name: 'SessionStart', session_id: 's1' } } } });
  const r = await answerTrust('x', 'yes', since, process.env, QUICK);
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.deepEqual(keys(), ['down enter']);
});

test('a cursor moved off "No, exit" is refused: only the keys proven from the default are sent', async () => {
  const since = await waiting();
  setPane({ trust: false, screen: fixture('folder-trust').replace('❯ No, exit', '  No, exit').replace('  Yes, I trust this folder', '❯ Yes, I trust this folder') });
  const r = await answerTrust('x', 'yes', since, process.env, QUICK);
  assert.equal(r.ok, false);
  assert.equal(r.ok ? undefined : r.moved, undefined);
  assert.deepEqual(keys(), []);
});

test('herdr leaving blocked between the first look and the key sends nothing', async () => {
  const since = await waiting();
  // The second agent look (the one right before the key) finds no agent.
  setPane({ looks: 0, missAt: [2] });
  assert.deepEqual(await answerTrust('x', 'yes', since, process.env, QUICK), { ok: false, reason: TRUST_MOVED, moved: true });
  assert.deepEqual(keys(), []);
});

test('another note, a closing room, or a room not running is refused with nothing sent', async () => {
  const since = await waiting();
  assert.deepEqual(await answerTrust('x', 'yes', since + 1, process.env, QUICK), { ok: false, reason: TRUST_MOVED, moved: true });
  const held = takeClosing('x');
  assert.notEqual(held, 'busy');
  try {
    assert.equal((await answerTrust('x', 'yes', since, process.env, QUICK)).ok, false);
  } finally {
    if (held !== 'busy') releaseClosing('x', held.token);
  }
  assert.equal((await answerTrust('nope', 'yes', since, process.env, QUICK)).ok, false);
  assert.deepEqual(keys(), []);
});

test('a key that changes nothing on screen is reported as maybe not delivered, and never sent again from the lounge', async () => {
  const since = await waiting();
  process.env.FAKE_HERDR_TRUST_STICKY = '1';
  const r = await answerTrust('x', 'yes', since, process.env, QUICK);
  assert.equal(r.ok, false);
  assert.deepEqual(keys(), ['down enter']);
  assert.deepEqual(answered(), []);
  // The dialog is still drawn, but keys may have gone out: a second click sends nothing.
  assert.deepEqual(await answerTrust('x', 'yes', since, process.env, QUICK), { ok: false, reason: `x: ${TRUST_SENT_ONCE}` });
  assert.deepEqual(keys(), ['down enter']);
});

// --- the answer route

const spyFns = () => {
  const calls: unknown[][] = [];
  const fns: AnswerFns = {
    answer: async () => assert.fail('no hook answer'),
    deliver: async () => assert.fail('no delivery'),
    trust: async (room, choice, since) => {
      calls.push([room, choice, since]);
      return { ok: true, lines: [`${room}: trusted its folder`] };
    },
  };
  return { fns, calls };
};

test('the answer route takes a trust answer only for the trust note it names', async () => {
  const since = await waiting();
  const { fns, calls } = spyFns();
  assert.deepEqual(await answerBlock('x', { blockSince: since, trust: 'yes' }, process.env, fns), { ok: true, lines: ['x: trusted its folder'] });
  assert.deepEqual(calls, [['x', 'yes', since]]);
  assert.equal(((await answerBlock('x', { blockSince: since + 1, trust: 'yes' }, process.env, fns)) as { status: number }).status, 409);
  assert.equal(((await answerBlock('x', { blockSince: since, trust: 'maybe' }, process.env, fns)) as { status: number }).status, 400);
  // The note's buttons send no choice: a choice or text on it is still maître's own note.
  assert.equal(((await answerBlock('x', { blockSince: since, choice: 'Yes' }, process.env, fns)) as { status: number }).status, 409);
  assert.equal(calls.length, 1);
});

test('a moved-on trust answer is a 409 with the moved-on line', async () => {
  const since = await waiting();
  const fns: AnswerFns = {
    answer: async () => assert.fail('no hook answer'),
    deliver: async () => assert.fail('no delivery'),
    trust: async () => ({ ok: false, reason: TRUST_MOVED, moved: true }),
  };
  assert.deepEqual(await answerBlock('x', { blockSince: since, trust: 'no' }, process.env, fns), { status: 409, error: 'the room moved on; look again' });
});

test('a plain starting note (not the trust dialog) takes no trust answer', async () => {
  await waiting();
  appendRoomLine('x', 'MaitreStatus', { status: 'blocked', text: 'Room is still starting — check its tab', options: [], starting: true }, process.env);
  const { fns, calls } = spyFns();
  const out = (await answerBlock('x', { blockSince: state()!.block!.since, trust: 'yes' }, process.env, fns)) as { status: number };
  assert.equal(out.status, 409);
  assert.equal(calls.length, 0);
});

test('a trust answer on a hook block is refused', async () => {
  const { fns, calls } = spyFns();
  await waiting();
  const input = { command: 'ls' };
  const line = (event: string, extra: Partial<HookLine> = {}) => JSON.stringify({ v: 1, ts: Date.now(), room: 'x', session: 's1', event, ...extra }) + '\n';
  appendFileSync(join(roomDir('x'), 'events.jsonl'), line('SessionStart') + line('PreToolUse', { tool: 'Bash', tool_use_id: 'toolu_1', input }) + line('PermissionRequest', { tool: 'Bash', input }));
  assert.equal(state()?.block?.toolUseId, 'toolu_1');
  assert.deepEqual(await answerBlock('x', { toolUseId: 'toolu_1', trust: 'yes' }, process.env, fns), { status: 409, error: 'the room moved on; look again' });
  assert.equal(calls.length, 0);
});

test('canRead off: the trust dialog is not answered from here', async () => {
  const since = await waiting();
  Object.assign(herdrBackend, { canRead: false, canType: false });
  assert.deepEqual(await answerTrust('x', 'yes', since, process.env, QUICK), { ok: false, reason: 'x: answer it in its window' });
  assert.deepEqual(keys(), []);
});
