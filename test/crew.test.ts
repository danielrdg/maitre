import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { classify, crewAdopt, crewConfig, crewRows, crewStatusLine, diagnose, minutes, openChildren, renderCrew, renderDoctor, type CrewTree } from '../src/crew.js';
import { parseCrew } from '../src/crew-cli.js';
import { writeRoom, type RoomRecord } from '../src/rooms.js';
import { box, clip, lookOf, painter, visibleLength } from '../src/theme.js';
import type { RoomActivity } from '../src/activity.js';

const ASCII = painter({ color: 'none', unicode: false });
const PLAIN = painter({ color: 'none', unicode: true });
const COLOR = painter({ color: 'truecolor', unicode: true });
const cfg = { coolMs: 600_000, ghostMs: 600_000 };
const rec = (over: Partial<RoomRecord>): RoomRecord => ({ room: 'r', kind: 'scratch', dir: '/x', model: 'sonnet', taskType: 'change', createdAt: 0, ...over });
const act = (state: RoomActivity['state'], lastEventAt?: number): RoomActivity => ({ state, ...(lastEventAt !== undefined ? { lastEventAt } : {}) });

function withHome(fn: (env: NodeJS.ProcessEnv) => void): void {
  const home = mkdtempSync(join(tmpdir(), 'maitre-crew-'));
  try {
    fn({ MAITRE_HOME: home });
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}

test('classify: a working commis cooks, a silent one is a ghost, a blocked one needs you', () => {
  const o = { now: 1_000_000, cfg, parentOpen: true };
  const c = (r: RoomRecord, a: RoomActivity, running = true) => classify({ rec: r, act: a, running }, o).state;
  assert.equal(c(rec({ parent: 'chef' }), act('work', 999_000)), 'cooking');
  assert.equal(c(rec({ parent: 'chef' }), act('work', 100)), 'ghost');
  assert.equal(c(rec({ parent: 'chef' }), act('blocked', 999_000)), 'blocked');
  assert.equal(c(rec({ parent: 'chef' }), act('work', 999_000), false), 'ghost');
  assert.equal(c(rec({ parent: 'chef' }), act('ready', 1)), 'idle');
  assert.equal(c(rec({ parent: 'chef', closedBy: 'janitor' }), act('ready')), 'archived');
});

test('classify: a report cools for coolMs, then waits on its pending work; a lost chef makes an orphan', () => {
  const r = rec({ parent: 'chef', report: { at: 500_000, text: 'done' } });
  const cooling = classify({ rec: r, act: act('ready'), running: true }, { now: 600_000, cfg, parentOpen: true });
  assert.equal(cooling.state, 'cooling');
  assert.equal(cooling.archiveAt, 1_100_000);
  assert.equal(classify({ rec: r, act: act('ready'), running: true }, { now: 2_000_000, cfg, parentOpen: true }).state, 'plated');
  assert.equal(classify({ rec: r, act: act('ready'), running: true }, { now: 600_000, cfg, parentOpen: false }).state, 'orphan');
});

test('crewConfig: defaults, overrides and bad values', () => {
  withHome((env) => {
    assert.deepEqual(crewConfig(env), { coolMs: 600_000, ghostMs: 600_000 });
  });
});

test('openChildren and adopt: the ledger is the room record', () => {
  withHome((env) => {
    writeRoom(rec({ room: 'chef' }), env);
    writeRoom(rec({ room: 'kid' }), env);
    assert.deepEqual(openChildren('chef', env), []);
    assert.equal(crewAdopt('kid', 'chef', env), 'kid now belongs to chef');
    assert.deepEqual(openChildren('chef', env).map((r) => r.room), ['kid']);
    assert.throws(() => crewAdopt('chef', 'kid', env), /itself a commis/);
    assert.throws(() => crewAdopt('kid', 'kid', env), /itself a commis|own chef/);
    writeRoom(rec({ room: 'closed', closedBy: 'user' }), env);
    assert.throws(() => crewAdopt('kid', 'closed', env), /no open room/);
  });
});

test('crewStatusLine names the room, its crew and who needs you', () => {
  withHome((env) => {
    writeRoom(rec({ room: 'chef' }), env);
    assert.equal(crewStatusLine('chef', env, 1, PLAIN), 'maître ▸ chef');
    writeRoom(rec({ room: 'chef-a', parent: 'chef' }), env);
    assert.match(crewStatusLine('chef', env, 1, PLAIN), /maître ▸ chef .* 1 crew/);
  });
});

const node = (room: string, state: string, over = {}) => ({ room, role: 'commis' as const, state: state as never, detail: state, model: 'sonnet', ageMs: 120_000, ...over });
const tree: CrewTree = {
  chefs: [
    { ...node('fix-login', 'cooking'), role: 'chef', children: [node('fix-login-patch', 'cooking'), node('fix-login-tests', 'cooling', { archiveAt: 900_000 })] },
    { ...node('cart', 'cooking'), role: 'chef', children: [node('cart-pricing', 'blocked')] },
  ],
  orphans: [node('stray', 'orphan')],
};

test('renderCrew: every line is the same width in colour, plain and ASCII looks', () => {
  for (const paint of [COLOR, PLAIN, ASCII]) {
    const lines = renderCrew(tree, { width: 78, now: 0, paint, selected: 'fix-login-patch' });
    assert.ok(lines.length > 8);
    for (const l of lines) assert.equal(visibleLength(l), 78, l);
  }
  const text = renderCrew(tree, { width: 78, now: 0, paint: PLAIN }).join('\n');
  assert.match(text, /3 chefs|2 chefs/);
  assert.match(text, /1 needs you/);
  assert.match(text, /orphan|its chef/);
  assert.doesNotMatch(renderCrew(tree, { width: 78, paint: ASCII }).join('\n'), /[^\x00-\x7f]/);
});

test('crewRows folds a chef and keeps orphans visible', () => {
  assert.equal(crewRows(tree).length, 6);
  assert.deepEqual(crewRows(tree, new Set(['fix-login'])).map((r) => r.room), ['fix-login', 'cart', 'cart-pricing', 'stray']);
});

test('diagnose and renderDoctor: ghosts and orphans come with the fix', () => {
  const t: CrewTree = { chefs: [{ ...node('c', 'cooking'), role: 'chef', children: [node('c-a', 'cooking', { heartbeatAgoMs: 4000 }), node('c-b', 'ghost')] }], orphans: [node('lost', 'orphan')] };
  const fixes = diagnose(t).flatMap((g) => g.findings.map((f) => f.fix)).filter(Boolean);
  assert.deepEqual(fixes, ['maitre crew relink c-b', 'maitre crew adopt lost --into <chef>']);
  const r = renderDoctor(t, PLAIN);
  assert.equal(r.healthy, false);
  assert.match(r.lines.join('\n'), /1 healthy · 1 ghost · 1 orphan/);
  assert.equal(renderDoctor({ chefs: [], orphans: [] }, PLAIN).healthy, true);
});

test('parseCrew', () => {
  assert.deepEqual(parseCrew([]), { sub: 'tree' });
  assert.deepEqual(parseCrew(['--watch']), { sub: 'watch' });
  assert.deepEqual(parseCrew(['report', '-x starts with a dash']), { sub: 'report', text: '-x starts with a dash' });
  assert.deepEqual(parseCrew(['adopt', 'a', '--into', 'b']), { sub: 'adopt', room: 'a', chef: 'b' });
  assert.deepEqual(parseCrew(['spawn', 'patch', '--model', 'sonnet', '--brief', 'do it']), { sub: 'spawn', name: 'patch', model: 'sonnet', brief: 'do it' });
  for (const bad of [['spawn'], ['spawn', 'x', '--model', 'm'], ['spawn', 'x', '--model', 'm', '--brief', 'a', '--brief-file', 'b'], ['report', ''], ['adopt', 'a', 'b'], ['nope']]) {
    assert.ok('error' in parseCrew(bad), bad.join(' '));
  }
});

test('theme: clip and box measure the visible width, NO_COLOR and a pipe turn colour off', () => {
  assert.equal(visibleLength(clip(COLOR.tone('gold', 'abcdefghij'), 5)), 5);
  assert.equal(visibleLength(box('t', ['a very long line '.repeat(10), '---', 'x'], 40, COLOR)[1]!), 40);
  assert.equal(lookOf({ NO_COLOR: '1', COLORTERM: 'truecolor' }, true).color, 'none');
  assert.equal(lookOf({ COLORTERM: 'truecolor' }, false).color, 'none');
  assert.equal(lookOf({ COLORTERM: 'truecolor' }, true).color, 'truecolor');
  assert.equal(lookOf({ TERM: 'xterm' }, true).color, '256');
  assert.equal(lookOf({ LANG: 'C', MAITRE_ASCII: '1' }, true).unicode, false);
  assert.equal(minutes(90 * 60_000), '1h30');
});

test('a chef cannot be closed by hand while a commis is open', async () => {
  const { closeRoom } = await import('../src/janitor.js');
  const home = mkdtempSync(join(tmpdir(), 'maitre-crew-'));
  try {
    const env = { MAITRE_HOME: home };
    writeRoom(rec({ room: 'chef' }), env);
    writeRoom(rec({ room: 'chef-a', parent: 'chef' }), env);
    await assert.rejects(closeRoom('chef', env), /still has an open crew \(chef-a\)/);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});
