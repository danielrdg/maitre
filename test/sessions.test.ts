import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { HookLine } from '../src/events.js';
import type { OutsideSession } from '../src/outside.js';
import type { RoomState } from '../src/room-state.js';
import { PLACE_TTL_MS, type Place } from '../src/session-place.js';
import { assistant, user, writeTranscript } from './transcript-fixtures.js';
import { LiveSessions, ENDED_GRACE_MS, MAX_SESSIONS, MISSES_TO_LEAVE, NO_REGISTRY_MS, NO_TRANSCRIPT_MS, SHOW_GRACE_MS, sessionKey, type SessionsDeps } from '../src/sessions.js';

const ENV = { HOME: '/h/u', MAITRE_HOME: '/h/u/.maitre', XDG_CONFIG_HOME: '/h/u/.config', CLAUDE_CONFIG_DIR: '/h/u/.claude' };
const flush = () => new Promise<void>((r) => setImmediate(r));

interface Rig {
  store: LiveSessions;
  emitted: RoomState[];
  promptGone: [string, string][];
  sessionGone: string[];
  places: string[];
  clock: { t: number };
  line(session: string, event: string, extra?: Partial<HookLine>): HookLine;
  feed(session: string, event: string, extra?: Partial<HookLine>): void;
}

function rig(deps: SessionsDeps = {}): Rig {
  const clock = { t: 1_000_000 };
  const promptGone: [string, string][] = [];
  const sessionGone: string[] = [];
  const places: string[] = [];
  const store = new LiveSessions(ENV, {
    now: () => clock.t,
    place: async (cwd): Promise<Place> => {
      places.push(cwd);
      return cwd.startsWith('/w/api') ? { project: 'api' } : {};
    },
    interactive: () => true,
    promptGone: (s, p) => promptGone.push([s, p]),
    sessionGone: (s) => sessionGone.push(s),
    ...deps,
  });
  const emitted: RoomState[] = [];
  store.on((s) => emitted.push(s));
  const line = (session: string, event: string, extra: Partial<HookLine> = {}): HookLine => {
    clock.t += 10;
    return { v: 1, ts: clock.t, room: sessionKey(session), session, event, entrypoint: 'cli', cwd: '/w/api', ...extra };
  };
  return { store, emitted, promptGone, sessionGone, places, clock, line, feed: (s, e, x) => store.apply(line(s, e, x)) };
}

const fact = (session: string, extra: Partial<OutsideSession> = {}): OutsideSession => ({
  session,
  pid: 101,
  procStart: '100',
  host: 'herdr',
  entrypoint: 'cli',
  cwd: '/w/api',
  addDirs: [],
  status: 'busy',
  env: {},
  pids: 1,
  ...extra,
});

const scan = (sessions: OutsideSession[], unreadable: number[] = []) => ({ sessions, unreadable });
const exits = (r: Rig) => r.emitted.filter((s) => s.state === 'exit');
const ask = (r: Rig, session: string, extra: Partial<HookLine> = {}) =>
  r.feed(session, 'PermissionRequest', { tool: 'Bash', input: { command: 'ls' }, prompt_id: 'p1', ...extra });

test('one figure per session id: two sessions in one folder are two keys', async () => {
  const r = rig();
  r.feed('s-b', 'SessionStart');
  r.feed('s-a', 'SessionStart');
  r.feed('s-a', 'PreToolUse', { tool: 'Bash', tool_use_id: 't1', input: { command: 'ls' } });
  await flush();
  assert.deepEqual(r.store.states().map((s) => s.room), ['@s-a', '@s-b']);
  assert.deepEqual(r.store.states().map((s) => s.project), ['api', 'api']);
  assert.deepEqual(r.store.states().map((s) => s.session), ['s-a', 's-b']);
  assert.equal(r.store.view('s-a')?.state, 'work');
  assert.equal(r.store.view('s-b')?.state, 'coffee');
});

test('subagents attach to their own session only', () => {
  const r = rig();
  r.feed('s-a', 'SessionStart');
  r.feed('s-b', 'SessionStart');
  r.feed('s-a', 'SubagentStart', { agent_id: 'a1', agent_type: 'Explore' });
  r.feed('s-b', 'SubagentStart', { agent_id: 'a2', agent_type: 'Plan' });
  assert.deepEqual(r.store.view('s-a')?.subagents.map((s) => s.id), ['a1']);
  r.feed('s-b', 'PermissionRequest', { tool: 'Bash', input: { command: 'ls' }, agent_id: 'a2' });
  assert.equal(r.store.view('s-b')?.state, 'blocked');
  assert.equal(r.store.block('s-b')?.agentId, 'a2');
  assert.notEqual(r.store.view('s-a')?.state, 'blocked');
  assert.equal(r.store.view('s-a')?.block, undefined);
});

test("a room's session is dropped", () => {
  const r = rig({ isRoomSession: (s) => s === 'room-own' });
  r.feed('room-own', 'SessionStart');
  r.feed('room-own', 'PreToolUse', { tool: 'Bash', tool_use_id: 't1', input: { command: 'ls' } });
  assert.equal(r.store.view('room-own'), undefined);
  assert.equal(r.store.live('room-own'), false);
  assert.deepEqual(r.emitted, []);
  r.store.scanned(scan([fact('room-own')]));
  assert.equal(r.store.view('room-own'), undefined, 'the registry does not bring it back');
});

test('an unknown entrypoint is dropped', () => {
  const r = rig();
  r.feed('s-a', 'SessionStart', { entrypoint: 'sdk-cli' });
  r.feed('s-b', 'SessionStart', { entrypoint: undefined });
  r.feed('s-c', 'SessionStart', { entrypoint: 'claude-desktop' });
  assert.equal(r.store.view('s-a'), undefined);
  assert.equal(r.store.view('s-b'), undefined);
  assert.equal(r.store.view('s-c')?.outside?.host, 'desktop');
  assert.deepEqual(r.store.states().map((s) => s.session), ['s-c']);
});

test('a line that is not a session hook line is dropped', () => {
  const r = rig();
  r.feed('s-a', 'MaitreStatus', { status: 'blocked', text: 'x' });
  r.feed('../x', 'SessionStart');
  r.feed('', 'SessionStart');
  assert.deepEqual(r.store.states(), []);
  assert.equal(r.store.live('../x'), false);
});

test('a folder with no project waits in the lobby, then lands on scratch', async () => {
  let release: (p: Place) => void = () => {};
  const r = rig({ place: () => new Promise<Place>((res) => (release = res)) });
  r.feed('s-a', 'SessionStart', { cwd: '/elsewhere/x' });
  assert.equal(r.store.view('s-a')?.kind, undefined);
  const before = r.emitted.length;
  release({});
  await flush();
  assert.equal(r.store.view('s-a')?.kind, 'scratch');
  assert.equal(r.emitted.length, before + 1, 'the place emits again');
  assert.equal(r.emitted.at(-1)?.kind, 'scratch');
});

test('a placed folder is a code room with its project and branch; place runs once per cwd', async () => {
  const calls: string[] = [];
  const r = rig({ place: async (cwd) => (calls.push(cwd), { project: 'api', branch: 'main' }) });
  r.feed('s-a', 'SessionStart');
  r.feed('s-a', 'Stop');
  r.store.scanned(scan([fact('s-a')]));
  await flush();
  assert.deepEqual(calls, ['/w/api']);
  const v = r.store.view('s-a')!;
  assert.equal(v.kind, 'code');
  assert.equal(v.project, 'api');
  assert.equal(v.branch, 'main');
  r.feed('s-a', 'UserPromptSubmit', { cwd: '/w/api2' });
  r.store.scanned(scan([fact('s-a', { cwd: '/w/api2' })]));
  await flush();
  assert.deepEqual(calls, ['/w/api', '/w/api2']);
});

test('a place that rejects lands on scratch, and a session that left is not placed again', async () => {
  const r = rig({ place: async () => { throw new Error('git'); } });
  r.feed('s-a', 'SessionStart');
  await flush();
  assert.equal(r.store.view('s-a')?.kind, 'scratch');
  let release: (p: Place) => void = () => {};
  const late = rig({ place: () => new Promise<Place>((res) => (release = res)) });
  late.feed('s-z', 'SessionStart');
  late.feed('s-z', 'SessionEnd');
  const n = late.emitted.length;
  release({ project: 'api' });
  await flush();
  assert.equal(late.emitted.length, n);
});

test('one missed scan keeps a session; two in a row make it leave', () => {
  const r = rig();
  r.feed('s-a', 'SessionStart');
  r.feed('s-a', 'UserPromptSubmit');
  r.store.scanned(scan([fact('s-a')]));
  r.store.scanned(scan([]));
  assert.ok(r.store.view('s-a'));
  assert.equal(exits(r).length, 0);
  r.store.scanned(scan([fact('s-a')]));
  r.store.scanned(scan([]));
  assert.ok(r.store.view('s-a'), 'a sighting resets the count');
  assert.equal(MISSES_TO_LEAVE, 2);
  r.store.scanned(scan([]));
  assert.equal(r.store.view('s-a'), undefined);
  assert.equal(r.store.live('s-a'), false);
  assert.equal(exits(r).length, 1);
  assert.equal(exits(r)[0]!.session, 's-a');
  assert.deepEqual(r.sessionGone, ['s-a']);
  r.store.scanned(scan([]));
  assert.equal(exits(r).length, 1, 'once');
  assert.deepEqual(r.sessionGone, ['s-a']);
});

test('a leaving session closes its open prompt first, then sessionGone, then exit', () => {
  const order: string[] = [];
  const r = rig({ openPrompt: () => true, promptGone: (s, p) => order.push(`prompt ${s} ${p}`), sessionGone: (s) => order.push(`gone ${s}`) });
  r.store.on((s) => s.state === 'exit' && order.push('exit'));
  r.feed('s-a', 'SessionStart');
  ask(r, 's-a');
  r.store.scanned(scan([fact('s-a', { status: 'waiting', waitingFor: 'permission prompt' })]));
  r.store.scanned(scan([]));
  r.store.scanned(scan([]));
  assert.deepEqual(order, ['prompt s-a p1', 'gone s-a', 'exit']);
  assert.equal(r.emitted.at(-1)?.block, undefined, 'the exit view holds no prompt');
});

test('an unreadable registry file is not a miss', () => {
  const r = rig();
  r.feed('s-a', 'SessionStart');
  r.store.scanned(scan([fact('s-a', { pid: 101 })]));
  for (let i = 0; i < 3; i++) r.store.scanned(scan([], [101]));
  assert.ok(r.store.view('s-a'), 'unknown: kept');
  r.store.scanned(scan([], []));
  assert.ok(r.store.view('s-a'), 'one miss');
  r.store.scanned(scan([], []));
  assert.equal(r.store.view('s-a'), undefined);
  assert.equal(exits(r).length, 1);
});

test('an unreadable scan neither grows nor resets the count', () => {
  const r = rig();
  r.store.scanned(scan([fact('s-a', { pid: 101 })]));
  r.store.scanned(scan([], []));
  r.store.scanned(scan([], [101]));
  assert.ok(r.store.view('s-a'), 'the miss before it still counts as one');
  r.store.scanned(scan([], []));
  assert.equal(r.store.view('s-a'), undefined);
});

test('a plugin session shows once the registry lists it, or after 5 s', () => {
  const r = rig({ interactive: () => false });
  r.feed('s-a', 'SessionStart');
  assert.equal(r.store.view('s-a'), undefined);
  assert.deepEqual(r.store.states(), []);
  assert.deepEqual(r.emitted, []);
  assert.equal(r.store.live('s-a'), true, 'folded, though hidden');
  r.store.scanned(scan([fact('s-a')]));
  assert.equal(r.store.view('s-a')?.session, 's-a');
  assert.equal(r.emitted.length, 1);

  r.feed('s-b', 'SessionStart');
  assert.equal(r.store.view('s-b'), undefined);
  r.clock.t += SHOW_GRACE_MS - 20;
  r.feed('s-a', 'Stop');
  assert.equal(r.store.view('s-b'), undefined, 'not yet');
  r.clock.t += 20;
  r.store.scanned(scan([fact('s-a')]));
  assert.equal(r.store.view('s-b')?.session, 's-b', 'the next scan shows it');

  r.feed('s-c', 'SessionStart');
  r.clock.t += SHOW_GRACE_MS;
  r.feed('s-a', 'Stop');
  assert.equal(r.store.view('s-c')?.session, 's-c', 'the next apply shows it');
});

test('a plugin session shows at once when interactive() says so at its first line', () => {
  const asked: string[] = [];
  const r = rig({ interactive: (s) => (asked.push(s), s === 's-a') });
  r.feed('s-a', 'SessionStart');
  r.feed('s-b', 'SessionStart');
  r.feed('s-b', 'Stop');
  assert.ok(r.store.view('s-a'));
  assert.equal(r.store.view('s-b'), undefined);
  assert.deepEqual(asked, ['s-a', 's-b'], 'asked once per session, at its first line');
});

test('a session that ends while hidden emits nothing', () => {
  const r = rig({ interactive: () => false });
  r.feed('s-a', 'SessionStart');
  r.feed('s-a', 'SessionEnd');
  assert.deepEqual(r.emitted, []);
  assert.equal(r.store.live('s-a'), false);
  const q = rig({ interactive: () => false });
  q.feed('s-a', 'SessionStart');
  q.clock.t += NO_REGISTRY_MS;
  q.store.scanned(scan([]));
  assert.deepEqual(q.emitted, []);
  assert.equal(q.store.live('s-a'), false);
});

test("a session without plugin lines shows the registry's coarse state", () => {
  const r = rig({ lastReply: (s) => (s === 's-a' ? 'x'.repeat(600) : undefined) });
  r.store.scanned(scan([fact('s-a', { status: 'waiting', waitingFor: 'permission prompt', name: 'Fix the bug', model: 'claude-opus-5-5' })]));
  const v = r.store.view('s-a')!;
  assert.equal(v.room, '@s-a');
  assert.equal(v.state, 'blocked');
  assert.deepEqual(v.block, { kind: 'permission', tool: '', detail: '' });
  assert.equal(v.outside?.plugin, false);
  assert.equal(v.task, 'Fix the bug');
  assert.equal(v.model, 'opus');
  assert.equal(v.reply?.length, 500);
  assert.deepEqual(v.subagents, []);
  const states = (status: OutsideSession['status'], waitingFor?: string): string | undefined => {
    r.store.scanned(scan([fact('s-a', { status, ...(waitingFor !== undefined ? { waitingFor } : {}) })]));
    return r.store.view('s-a')?.state;
  };
  assert.equal(states('busy'), 'work');
  assert.equal(states('shell'), 'work');
  assert.equal(states('unknown'), 'work');
  assert.equal(states('idle'), 'ready');
  assert.equal(states('waiting', 'input needed'), 'blocked');
  assert.equal(r.store.view('s-a')?.block?.kind, 'question');
  assert.equal(r.store.block('s-a'), undefined, 'no reducer block, so no promptId');
  assert.equal(r.store.view('s-b'), undefined);
});

test('the coarse state keeps its since until the status moves', () => {
  const r = rig();
  r.store.scanned(scan([fact('s-a', { status: 'busy', since: 500 })]));
  assert.equal(r.store.view('s-a')?.since, 500);
  r.clock.t += 5_000;
  r.store.scanned(scan([fact('s-a', { status: 'busy', since: 500 })]));
  assert.equal(r.store.view('s-a')?.since, 500);
  assert.equal(r.emitted.length, 1, 'nothing changed, nothing sent');
  r.store.scanned(scan([fact('s-a', { status: 'idle', since: 9_000 })]));
  assert.equal(r.store.view('s-a')?.since, 9_000);
  assert.equal(r.emitted.length, 2);
});

test('SessionEnd makes it leave at once, a vanished registry entry after two scans', () => {
  const r = rig();
  r.feed('s-a', 'SessionStart');
  r.feed('s-a', 'UserPromptSubmit');
  r.store.scanned(scan([fact('s-a')]));
  r.feed('s-a', 'SessionEnd');
  assert.equal(r.store.view('s-a'), undefined);
  assert.equal(exits(r).length, 1);
  assert.equal(exits(r)[0]!.state, 'exit');
  assert.deepEqual(r.sessionGone, ['s-a']);
  r.store.scanned(scan([]));
  r.store.scanned(scan([]));
  r.store.scanned(scan([]));
  assert.equal(exits(r).length, 1, 'exit is emitted once');
  assert.deepEqual(r.sessionGone, ['s-a'], 'sessionGone is called once');
});

test('a late line after SessionEnd does not bring the figure back; a SessionStart does', () => {
  const r = rig();
  r.feed('s-a', 'SessionStart');
  r.feed('s-a', 'SessionEnd');
  r.feed('s-a', 'PostToolUse', { tool: 'Bash', tool_use_id: 't1' });
  r.feed('s-a', 'Stop');
  assert.equal(r.store.view('s-a'), undefined);
  r.store.scanned(scan([fact('s-a')]));
  assert.equal(r.store.view('s-a'), undefined, 'the registry still listing a dying process is not a session');
  r.feed('s-a', 'SessionStart');
  assert.equal(r.store.view('s-a')?.state, 'coffee');
});

test('the same process listed after its SessionEnd stays ended, however long; a new process is a resume', () => {
  const r = rig();
  r.feed('s-a', 'SessionStart');
  r.store.scanned(scan([fact('s-a', { pid: 101, procStart: '100' })]));
  r.feed('s-a', 'SessionEnd');
  assert.equal(r.store.view('s-a'), undefined);
  const sent = r.emitted.length;
  r.store.scanned(scan([fact('s-a', { pid: 101, procStart: '100' })]));
  r.clock.t += ENDED_GRACE_MS * 10;
  r.store.scanned(scan([fact('s-a', { pid: 101, procStart: '100' })]));
  assert.equal(r.store.view('s-a'), undefined, 'a process slow to exit, or a /clear that left the old id listed, is not a second figure');
  assert.equal(r.emitted.length, sent, 'nothing shown again, no flapping');
  r.store.scanned(scan([fact('s-a', { pid: 202, procStart: '100' })]));
  assert.equal(r.store.view('s-a')?.session, 's-a', 'another pid is a resume whose SessionStart was lost');
  r.feed('s-a', 'PreToolUse', { tool: 'Bash', tool_use_id: 't1', input: { command: 'ls' } });
  assert.equal(r.store.view('s-a')?.state, 'work');
});

test('the same pid with another start time is a resume too', () => {
  const r = rig();
  r.store.scanned(scan([fact('s-a', { pid: 101, procStart: '100' })]));
  r.feed('s-a', 'SessionEnd');
  r.store.scanned(scan([fact('s-a', { pid: 101, procStart: '999' })]));
  assert.ok(r.store.view('s-a'));
});

test('a session that ended with no registry facts is a resume once the grace has passed', () => {
  const r = rig();
  r.feed('s-a', 'SessionStart');
  r.feed('s-a', 'SessionEnd');
  r.clock.t += ENDED_GRACE_MS - 1;
  r.store.scanned(scan([fact('s-a')]));
  assert.equal(r.store.view('s-a'), undefined, 'a dying process still in the registry');
  r.clock.t += 1;
  r.store.scanned(scan([fact('s-a')]));
  assert.equal(r.store.view('s-a')?.session, 's-a');
});

test('a session the registry never listed leaves after 30 quiet minutes, blocked or not', () => {
  const order: string[] = [];
  const r = rig({ promptGone: (s, p) => order.push(`prompt ${s} ${p}`), sessionGone: (s) => order.push(`gone ${s}`) });
  r.store.on((s) => s.state === 'exit' && order.push(`exit ${s.session}`));
  r.feed('s-a', 'SessionStart');
  const t0 = r.clock.t;
  r.feed('s-b', 'SessionStart');
  ask(r, 's-b');
  r.clock.t = t0 + NO_REGISTRY_MS - 11;
  r.feed('s-c', 'SessionStart');
  r.clock.t = t0 + NO_REGISTRY_MS - 1;
  r.store.scanned(scan([]));
  assert.ok(r.store.view('s-a'), '29 min 59 s: stays');
  assert.equal(r.store.view('s-b')?.state, 'blocked');
  assert.deepEqual(order, []);
  r.clock.t = t0 + NO_REGISTRY_MS;
  r.store.scanned(scan([]));
  assert.equal(r.store.view('s-a'), undefined, '30 min: leaves');
  assert.equal(r.store.view('s-b')?.state, 'blocked', 'its last line is newer than a: 30 min have not passed since it');
  r.clock.t = t0 + NO_REGISTRY_MS + 1_000;
  r.store.scanned(scan([]));
  assert.equal(r.store.view('s-b'), undefined, 'blocked, but nobody can answer it: leaves');
  assert.ok(r.store.view('s-c'), 'a line since keeps it');
  r.store.scanned(scan([]));
  assert.equal(exits(r).filter((s) => s.session === 's-b').length, 1);
  assert.deepEqual((order as string[]).filter((o) => o.includes('s-b')), ['prompt s-b p1', 'gone s-b', 'exit s-b'], 'each once, in that order');
});

test('replayed sessions that died go after 30 minutes, blocked or not; the show grace does not hold them back', () => {
  const r = rig({ interactive: () => false });
  const old = r.clock.t - NO_REGISTRY_MS - 60_000;
  r.store.apply({ v: 1, ts: old, room: '@s-a', session: 's-a', event: 'SessionStart', entrypoint: 'cli', cwd: '/w/api' }, { replay: true });
  r.store.apply({ v: 1, ts: old + 1, room: '@s-a', session: 's-a', event: 'PermissionRequest', entrypoint: 'cli', cwd: '/w/api', tool: 'Bash', input: { command: 'ls' }, prompt_id: 'p1' }, { replay: true });
  assert.equal(r.store.view('s-a')?.state, 'blocked', 'old lines pass the show grace at once');
  r.store.scanned(scan([]));
  assert.equal(r.store.view('s-a'), undefined);
  assert.equal(exits(r).length, 1);
  assert.deepEqual(r.sessionGone, ['s-a']);
});

test('a live line is hidden until the grace, a replayed old one is not', () => {
  const r = rig({ interactive: () => false });
  r.feed('s-live', 'SessionStart');
  r.store.apply({ v: 1, ts: r.clock.t - SHOW_GRACE_MS, room: '@s-old', session: 's-old', event: 'SessionStart', entrypoint: 'cli', cwd: '/w/api' }, { replay: true });
  assert.equal(r.store.view('s-live'), undefined);
  assert.ok(r.store.view('s-old'));
});

test('a blocked session the registry lists stays, however long it waits', () => {
  const r = rig();
  r.feed('s-a', 'SessionStart');
  ask(r, 's-a');
  for (let i = 0; i < 5; i++) {
    r.clock.t += NO_REGISTRY_MS;
    r.store.scanned(scan([fact('s-a', { status: 'waiting', waitingFor: 'permission prompt' })]));
  }
  assert.equal(r.store.view('s-a')?.state, 'blocked');
  assert.equal(exits(r).length, 0);
});

test('an unblocked, never-listed session leaves too', () => {
  const r = rig();
  r.feed('s-b', 'SessionStart');
  ask(r, 's-b');
  r.feed('s-b', 'PostToolUse', { tool: 'Bash', tool_use_id: 'nope' });
  r.clock.t += NO_REGISTRY_MS;
  r.store.scanned(scan([]));
  assert.equal(r.store.view('s-b'), undefined);
});

test('registry going idle from waiting gives ready, busy gives work', () => {
  const r = rig();
  r.feed('s-a', 'SessionStart');
  r.feed('s-b', 'SessionStart');
  ask(r, 's-a');
  ask(r, 's-b');
  r.store.scanned(scan([fact('s-a', { status: 'waiting' }), fact('s-b', { status: 'waiting', pid: 102 })]));
  r.store.scanned(scan([fact('s-a', { status: 'idle' }), fact('s-b', { status: 'busy', pid: 102 })]));
  assert.equal(r.store.view('s-a')?.state, 'ready');
  assert.equal(r.store.view('s-b')?.state, 'work');
});

test('a session with no transcript is looked up at most once per NO_TRANSCRIPT_MS', () => {
  let lookups = 0;
  const r = rig({ lastReply: () => (lookups++, undefined) });
  r.store.scanned(scan([fact('s-a')]));
  r.store.view('s-a');
  r.store.states();
  r.store.scanned(scan([fact('s-a', { status: 'idle' })]));
  assert.equal(lookups, 1);
  r.clock.t += NO_TRANSCRIPT_MS;
  r.store.view('s-a');
  assert.equal(lookups, 2);
  r.store.view('s-a');
  assert.equal(lookups, 2);
});

test('a reply found is not cached away: it is read at every view', () => {
  let lookups = 0;
  const r = rig({ lastReply: () => (lookups++, 'hello') });
  r.store.scanned(scan([fact('s-a')]));
  r.store.view('s-a');
  r.store.view('s-a');
  assert.ok(lookups >= 3);
});

test('a quiet session the registry once listed is not subject to the 30 minutes', () => {
  const r = rig();
  r.feed('s-a', 'SessionStart');
  r.store.scanned(scan([fact('s-a')]));
  r.clock.t += 2 * NO_REGISTRY_MS;
  r.store.scanned(scan([fact('s-a')]));
  assert.ok(r.store.view('s-a'));
});

test('registry leaving waiting closes the card', () => {
  const open = new Set<string>(['s-a/p1']);
  const r = rig({ openPrompt: (s, p) => open.has(`${s}/${p}`) });
  r.feed('s-a', 'SessionStart');
  ask(r, 's-a');
  assert.equal(r.store.view('s-a')?.block?.promptId, 'p1');
  r.store.scanned(scan([fact('s-a', { status: 'busy' })]));
  assert.equal(r.store.view('s-a')?.state, 'blocked', 'busy before it ever said waiting: the registry lags, the card stays');
  assert.deepEqual(r.promptGone, []);
  r.store.scanned(scan([fact('s-a', { status: 'waiting', waitingFor: 'permission prompt' })]));
  assert.equal(r.store.view('s-a')?.state, 'blocked');
  r.store.scanned(scan([fact('s-a', { status: 'busy' })]));
  assert.deepEqual(r.promptGone, [['s-a', 'p1']]);
  assert.equal(r.store.view('s-a')?.state, 'work');
  assert.equal(r.store.view('s-a')?.block, undefined);
  assert.equal(r.store.block('s-a'), undefined);
  r.store.scanned(scan([fact('s-a', { status: 'busy' })]));
  assert.equal(r.promptGone.length, 1, 'once');
});

test('a new prompt in the same session needs its own waiting before the registry can close it', () => {
  const r = rig();
  r.feed('s-a', 'SessionStart');
  ask(r, 's-a', { prompt_id: 'p1' });
  r.store.scanned(scan([fact('s-a', { status: 'waiting' })]));
  ask(r, 's-a', { prompt_id: 'p2' });
  assert.deepEqual(r.promptGone, [['s-a', 'p1']], 'the older prompt is gone when a newer one replaces it');
  r.store.scanned(scan([fact('s-a', { status: 'busy' })]));
  assert.equal(r.store.view('s-a')?.state, 'blocked', 'p2 has not been seen waiting');
});

test('promptGone is called when the block leaves by the session own lines', () => {
  const r = rig({ openPrompt: () => true });
  r.feed('s-a', 'SessionStart');
  r.feed('s-a', 'PreToolUse', { tool: 'Bash', tool_use_id: 't1', input: { command: 'ls' } });
  r.feed('s-a', 'PermissionRequest', { tool: 'Bash', input: { command: 'ls' }, prompt_id: 'p1' });
  r.feed('s-a', 'PostToolUse', { tool: 'Bash', tool_use_id: 't1', input: { command: 'ls' } });
  assert.deepEqual(r.promptGone, [['s-a', 'p1']]);
  r.feed('s-a', 'Stop');
  assert.equal(r.promptGone.length, 1);
});

test('promptId is shown only while openPrompt says so', () => {
  let open = true;
  const r = rig({ openPrompt: (s, p) => open && s === 's-a' && p === 'p1' });
  r.feed('s-a', 'SessionStart');
  ask(r, 's-a');
  assert.equal(r.store.view('s-a')?.block?.promptId, 'p1');
  assert.equal(r.store.block('s-a')?.promptId, 'p1');
  open = false;
  r.feed('s-a', 'Notification', { message: 'x' });
  assert.equal(r.store.view('s-a')?.block?.promptId, undefined);
  assert.equal('promptId' in r.store.view('s-a')!.block!, false);
  assert.equal(r.store.block('s-a')?.promptId, 'p1', 'the raw block keeps it');
  assert.equal(r.store.view('s-a')?.state, 'blocked');
});

test('a replayed PermissionRequest is read-only', () => {
  const r = rig();
  r.store.apply(r.line('s-a', 'SessionStart'), { replay: true });
  r.store.apply(r.line('s-a', 'PermissionRequest', { tool: 'Bash', input: { command: 'ls' }, prompt_id: 'p1' }), { replay: true });
  assert.equal(r.store.view('s-a')?.state, 'blocked');
  assert.equal(r.store.view('s-a')?.block?.promptId, undefined);
});

test('answered drops the block of that prompt only', () => {
  const r = rig({ openPrompt: () => true });
  r.feed('s-a', 'SessionStart');
  ask(r, 's-a');
  r.store.answered('s-a', 'other', true);
  assert.equal(r.store.view('s-a')?.state, 'blocked');
  r.store.answered('s-a', 'p1', true);
  assert.equal(r.store.view('s-a')?.state, 'ready');
  assert.equal(r.store.view('s-a')?.block, undefined);
  ask(r, 's-a', { prompt_id: 'p2' });
  r.store.answered('s-a', 'p2', false);
  assert.equal(r.store.view('s-a')?.state, 'work');
  r.store.answered('nobody', 'p2', false);
});

test('outdated marks the view', () => {
  const r = rig();
  r.feed('s-a', 'SessionStart');
  assert.equal(r.store.view('s-a')?.outside?.outdated, undefined);
  r.store.outdated('s-a');
  assert.equal(r.store.view('s-a')?.outside?.outdated, true);
  assert.equal(r.emitted.at(-1)?.outside?.outdated, true);
  r.store.outdated('nobody');
});

test('labels and folders are shown text', () => {
  const r = rig();
  r.store.scanned(scan([fact('s-a', { name: '\u202e' + 'x'.repeat(59), cwd: '/h/u/code/\u202eapi' })]));
  const o = r.store.view('s-a')!.outside!;
  assert.equal(o.label.length, 40);
  assert.equal(o.label.startsWith('?x'), true);
  assert.equal(o.label.endsWith('…'), true);
  assert.equal(o.folder, '~/code/?api');
  r.store.scanned(scan([fact('s-b', { cwd: '/h/u' }), fact('s-c', { cwd: '/h/user/x' }), fact('s-d', { cwd: '/' })]));
  assert.equal(r.store.view('s-b')?.outside?.folder, '~');
  assert.equal(r.store.view('s-c')?.outside?.folder, '/h/user/x', 'a sibling of the home is not under it');
  assert.equal(r.store.view('s-b')?.outside?.label, 'u', 'the folder name when there is no title');
  assert.equal(r.store.view('s-d')?.outside?.label, 's-d', 'the id when there is neither');
  const long = rig();
  long.store.scanned(scan([fact('s-e', { cwd: '/h/u/' + 'd'.repeat(200) })]));
  assert.equal(long.store.view('s-e')?.outside?.folder.length, 80);
  const text = rig();
  text.store.scanned(scan([fact('s-f', { name: 'A\nB\u202e' })]));
  assert.equal(text.store.view('s-f')?.task, 'A?B?');
});

test("an empty task is filled with the registry's name, for plugin sessions too", () => {
  const r = rig();
  r.feed('s-a', 'SessionStart');
  assert.equal(r.store.view('s-a')?.task, '');
  r.store.scanned(scan([fact('s-a', { name: 'Fix the bug' })]));
  assert.equal(r.store.view('s-a')?.task, 'Fix the bug');
  r.feed('s-a', 'UserPromptSubmit', { prompt: 'a real prompt' });
  assert.equal(r.store.view('s-a')?.task, 'a real prompt', 'a task the reducer has stays');
});

test('outside: a registry name marks the label as a title, and the start time is carried', () => {
  const r = rig();
  r.store.scanned(scan([fact('s-a', { name: 'Fix the bug', startedAt: 7 }), fact('s-b')]));
  assert.deepEqual([r.store.view('s-a')?.outside?.titled, r.store.view('s-a')?.outside?.startedAt], [true, 7]);
  assert.equal('titled' in r.store.view('s-b')!.outside!, false);
  assert.equal('startedAt' in r.store.view('s-b')!.outside!, false);
});

test('outside: host, actions and the plugin flag', () => {
  const r = rig({ actions: (f) => (f.host === 'herdr' ? { open: 'herdr', message: true } : {}) });
  r.feed('s-a', 'SessionStart', { permission_mode: 'bypassPermissions' });
  r.feed('s-b', 'SessionStart', { entrypoint: 'claude-desktop' });
  r.feed('s-c', 'SessionStart', { permission_mode: 'default' });
  r.store.scanned(scan([fact('s-a'), fact('s-d', { host: 'desktop', entrypoint: 'claude-desktop' })]));
  assert.deepEqual(r.store.view('s-a')?.outside, { host: 'herdr', plugin: true, label: 'api', folder: '/w/api', open: 'herdr', message: true });
  assert.deepEqual(r.store.view('s-b')?.outside, { host: 'desktop', plugin: true, label: 'api', folder: '/w/api' });
  assert.deepEqual(r.store.view('s-c')?.outside, { host: 'unknown', plugin: true, label: 'api', folder: '/w/api' });
  assert.deepEqual(r.store.view('s-d')?.outside, { host: 'desktop', plugin: false, label: 'api', folder: '/w/api' });
});

test('on() reports every changed view, nothing when nothing changed, and its unsubscribe stops it', () => {
  const r = rig();
  const seen: string[] = [];
  const off = r.store.on((s) => seen.push(`${s.session}:${s.state}`));
  r.feed('s-a', 'SessionStart');
  r.feed('s-a', 'UserPromptSubmit');
  r.store.scanned(scan([fact('s-a', { since: 1 })]));
  const n = seen.length;
  r.store.scanned(scan([fact('s-a', { since: 1 })]));
  assert.equal(seen.length, n, 'a scan that changes nothing sends nothing');
  off();
  r.feed('s-a', 'Stop');
  assert.deepEqual(seen.slice(0, 2), ['s-a:coffee', 's-a:work']);
  assert.equal(seen.length, n);
});

test('a listener that throws does not stop the store or the others', () => {
  const r = rig();
  r.store.on(() => {
    throw new Error('boom');
  });
  const seen: string[] = [];
  r.store.on((s) => seen.push(s.state));
  const err = console.error;
  console.error = () => {};
  try {
    r.feed('s-a', 'SessionStart');
  } finally {
    console.error = err;
  }
  assert.deepEqual(seen, ['coffee']);
});

test('more than MAX_SESSIONS: newer sessions are ignored', () => {
  const r = rig();
  const err = console.error;
  const said: string[] = [];
  console.error = (m: unknown) => said.push(String(m));
  try {
    for (let i = 0; i < MAX_SESSIONS + 5; i++) r.feed(`s-${i}`, 'SessionStart');
    r.store.scanned(scan([fact('late')]));
  } finally {
    console.error = err;
  }
  assert.equal(r.store.states().length, MAX_SESSIONS);
  assert.equal(r.store.view(`s-${MAX_SESSIONS}`), undefined);
  assert.equal(r.store.view('late'), undefined);
  assert.equal(r.store.view('s-0')?.session, 's-0', 'the older ones stay');
  assert.ok(said.length <= 1, 'warned once at most');
});

test('a registry-only session that gets plugin lines becomes a plugin session', () => {
  const r = rig();
  r.store.scanned(scan([fact('s-a', { status: 'idle' })]));
  assert.equal(r.store.view('s-a')?.outside?.plugin, false);
  r.feed('s-a', 'UserPromptSubmit');
  assert.equal(r.store.view('s-a')?.outside?.plugin, true);
  assert.equal(r.store.view('s-a')?.state, 'work');
  assert.equal(r.store.facts('s-a')?.pid, 101);
  assert.equal(r.store.facts('nobody'), undefined);
});

test("the default lastReply is the transcript's last assistant turn, read again when the file changes", () => {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'maitre-sess-')));
  try {
    const env = { HOME: home, MAITRE_HOME: join(home, '.maitre'), XDG_CONFIG_HOME: join(home, '.config'), CLAUDE_CONFIG_DIR: join(home, '.claude') };
    const projects = join(env.CLAUDE_CONFIG_DIR, 'projects');
    const say = (text: string) => ({ ...(assistant('claude-opus-5-5') as object), message: { role: 'assistant', content: [{ type: 'text', text }] } });
    let t = 1_000;
    const store = new LiveSessions(env, { now: () => t, place: async () => ({}) });
    store.scanned(scan([fact('s-a')]));
    assert.equal(store.view('s-a')?.reply, undefined, 'no transcript, no reply');
    writeTranscript(projects, 'p', 's-a', [user('hi'), say('first answer'), user('more'), say('second\nanswer'), user('and')]);
    t += NO_TRANSCRIPT_MS;
    store.scanned(scan([fact('s-a')]));
    assert.equal(store.view('s-a')?.reply, 'second\nanswer');
    writeTranscript(projects, 'p', 's-a', [user('hi'), say('first answer'), user('more'), say('second\nanswer'), user('and'), say('third answer')]);
    store.scanned(scan([fact('s-a')]));
    assert.equal(store.view('s-a')?.reply, 'third answer');
    assert.equal(store.view('s-a')?.state, 'work');
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('takes mirrors every drop apply makes, with no side effect, and apply says whether it took the line', () => {
  const room = new Set<string>(['room-own']);
  const r = rig({ isRoomSession: (s) => room.has(s) });
  const ok = r.line('s1', 'SessionStart');
  assert.equal(r.store.takes(ok), true);
  assert.equal(r.store.live('s1'), false, 'asking opens nothing');
  assert.equal(r.store.apply(ok), true);
  assert.equal(r.store.live('s1'), true);

  for (const bad of [r.line('s2', 'SessionStart', { entrypoint: 'sdk-cli' }), r.line('s2', 'SessionStart', { entrypoint: undefined }), r.line('s2', 'MaitreNote'), r.line('a/b', 'Stop'), r.line('room-own', 'Stop')]) {
    assert.equal(r.store.takes(bad), false, `${bad.session} ${bad.event} ${bad.entrypoint}`);
    assert.equal(r.store.apply(bad), false);
  }
  assert.equal(r.store.live('s2'), false);

  r.feed('s1', 'SessionEnd');
  assert.equal(r.store.live('s1'), false);
  assert.equal(r.store.takes(r.line('s1', 'PermissionRequest')), false, 'an ended session takes no more lines');
  assert.equal(r.store.apply(r.line('s1', 'PermissionRequest')), false);
  assert.equal(r.store.takes(r.line('s1', 'SessionStart')), true, 'only a SessionStart brings it back');

  for (let i = 0; i < MAX_SESSIONS; i++) r.feed(`fill-${i}`, 'SessionStart');
  assert.equal(r.store.takes(r.line('s3', 'SessionStart')), false, 'over the cap');
  assert.equal(r.store.apply(r.line('s3', 'SessionStart')), false);
  assert.equal(r.store.takes(r.line('fill-0', 'Stop')), true, 'a session already held is always taken');
});

test("a session prompt's card shows every key of its input, and the facts the answer rules read", () => {
  const r = rig({ openPrompt: () => true });
  ask(r, 's-a', { input: { command: 'ls', description: 'List', dangerouslyDisableSandbox: true } });
  const bash = r.store.view('s-a')!.block!;
  assert.equal(bash.input, 'command:\n│ ls\n\ndescription:\n│ List\n\ndangerouslyDisableSandbox:\n│ true');
  assert.equal(bash.sandboxOff, true);
  assert.equal(bash.command, undefined, 'a key that changes what runs: no plain command');
  ask(r, 's-b', { tool: 'Edit', input: { file_path: '/w/a.ts', old_string: 'a', new_string: 'b' } });
  const edit = r.store.view('s-b')!.block!;
  assert.ok(edit.input!.startsWith('file_path:\n│ /w/a.ts\n\nold_string:'), edit.input);
  ask(r, 's-c', { input: { command: 'npm test', description: 'Run', timeout: 5 } });
  const plain = r.store.view('s-c')!.block!;
  assert.equal(plain.command, 'npm test');
  assert.equal(plain.sandboxOff, undefined);
  assert.ok(plain.input!.includes('timeout:\n│ 5'), plain.input);
  ask(r, 's-d', { input: { command: 'ls' } });
  assert.equal(r.store.view('s-d')!.block!.input, 'ls', 'a command alone stays bare');
});

test('a replayed prompt the registry says is over closes at the next scan, and an idle session is ready', () => {
  const r = rig();
  r.store.apply(r.line('s-a', 'PreToolUse', { tool: 'Bash', tool_use_id: 't1', input: { command: 'ls' } }), { replay: true });
  r.store.apply(r.line('s-a', 'PermissionRequest', { tool: 'Bash', input: { command: 'ls' }, prompt_id: 'p1' }), { replay: true });
  assert.equal(r.store.view('s-a')?.state, 'blocked');
  r.store.scanned(scan([fact('s-a', { status: 'idle' })]));
  assert.equal(r.store.block('s-a'), undefined, 'idle in the registry: the replayed prompt is gone');
  assert.equal(r.store.view('s-a')?.state, 'ready');
  r.store.scanned(scan([fact('s-a', { status: 'idle' })]));
  assert.equal(r.store.view('s-a')?.state, 'ready');
});

test('a replayed tool call the registry says is idle shows ready, not at work forever', () => {
  const r = rig();
  r.store.apply(r.line('s-a', 'PreToolUse', { tool: 'Bash', tool_use_id: 't1', input: { command: 'ls' } }), { replay: true });
  assert.equal(r.store.view('s-a')?.state, 'work');
  r.store.scanned(scan([fact('s-a', { status: 'idle' })]));
  r.store.scanned(scan([fact('s-a', { status: 'idle' })]));
  assert.equal(r.store.view('s-a')?.state, 'ready');
});

test('a replayed prompt the registry still shows waiting stays, and a live line ends the reconciling', () => {
  const r = rig();
  r.store.apply(r.line('s-a', 'PermissionRequest', { tool: 'Bash', input: { command: 'ls' }, prompt_id: 'p1' }), { replay: true });
  r.store.scanned(scan([fact('s-a', { status: 'waiting' })]));
  assert.equal(r.store.block('s-a')?.promptId, 'p1');
  r.feed('s-a', 'PreToolUse', { tool: 'Read', tool_use_id: 't2', input: { file_path: '/w/a' } });
  r.store.scanned(scan([fact('s-a', { status: 'busy' })]));
  assert.equal(r.store.view('s-a')?.state, 'work', 'live lines rule again once they come');
});

test('a session the registry lists as not interactive is never shown by the grace', () => {
  const r = rig({ interactive: () => false });
  r.feed('s-a', 'UserPromptSubmit');
  r.store.scanned({ sessions: [], unreadable: [], other: ['s-a'] });
  r.clock.t += SHOW_GRACE_MS + 1;
  r.feed('s-a', 'PreToolUse', { tool: 'Bash', tool_use_id: 't1', input: { command: 'ls' } });
  r.store.scanned({ sessions: [], unreadable: [], other: ['s-a'] });
  assert.equal(r.store.view('s-a'), undefined);
  assert.deepEqual(r.emitted, []);
  r.feed('s-b', 'UserPromptSubmit');
  r.store.scanned(scan([]));
  r.clock.t += SHOW_GRACE_MS + 1;
  r.store.scanned(scan([]));
  assert.equal(r.store.view('s-b')?.session, 's-b', 'no registry entry at all: the grace still shows it');
});

test('outdated clears once a line of the current protocol is taken', () => {
  const r = rig();
  r.feed('s-a', 'UserPromptSubmit');
  r.store.outdated('s-a');
  assert.equal(r.store.view('s-a')?.outside?.outdated, true);
  r.feed('s-a', 'PreToolUse', { tool: 'Bash', tool_use_id: 't1', input: { command: 'ls' } });
  assert.equal(r.store.view('s-a')?.outside?.outdated, undefined);
  assert.equal(r.emitted.at(-1)?.outside?.outdated, undefined, 'the cleared mark is sent');
});

test('a session is placed again once PLACE_TTL_MS has passed, keeping the old place until the new one comes', async () => {
  let branch = 'main';
  const r = rig({ place: async () => ({ project: 'api', branch }) });
  r.feed('s-a', 'UserPromptSubmit');
  await flush();
  assert.equal(r.store.view('s-a')?.branch, 'main');
  branch = 'feat/x';
  r.clock.t += PLACE_TTL_MS - 100;
  r.feed('s-a', 'PreToolUse', { tool: 'Bash', tool_use_id: 't1', input: { command: 'ls' } });
  await flush();
  assert.equal(r.store.view('s-a')?.branch, 'main', 'not yet');
  r.clock.t += 100;
  r.store.scanned(scan([fact('s-a')]));
  assert.equal(r.store.view('s-a')?.branch, 'main', 'the old place stays while git answers');
  await flush();
  assert.equal(r.store.view('s-a')?.branch, 'feat/x');
});

test("a plugin line from under MAITRE_HOME is refused, as the registry scan skips it", () => {
  const r = rig();
  const inHome = r.line('s-a', 'UserPromptSubmit', { cwd: '/h/u/.maitre/rooms/r1' });
  assert.equal(r.store.takes(inHome), false);
  assert.equal(r.store.apply(inHome), false);
  assert.equal(r.store.takes(r.line('s-a', 'UserPromptSubmit', { cwd: '/h/u/.maitre' })), false);
  assert.equal(r.store.takes(r.line('s-a', 'UserPromptSubmit', { cwd: '/h/u/.maitre-other' })), true);
  r.clock.t += SHOW_GRACE_MS + 1;
  r.store.scanned(scan([]));
  assert.equal(r.store.view('s-a'), undefined);
});
