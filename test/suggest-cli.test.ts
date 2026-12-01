import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync, appendFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadTable } from '../src/routing-table.js';

const ROOT = fileURLToPath(new URL('../..', import.meta.url));
const MAITRE = join(ROOT, 'bin', 'maitre');
const FIXTURE = join(ROOT, 'test', 'fixtures', 'stats-learn');
const GOLDEN = join(FIXTURE, 'stats-off.txt');

const homes: string[] = [];
test.after(() => {
  for (const h of homes) rmSync(h, { recursive: true, force: true });
});

function homeWith(config: object, extraLines: string[] = []): string {
  const home = mkdtempSync(join(tmpdir(), 'maitre-suggest-'));
  homes.push(home);
  mkdirSync(join(home, 'state'), { recursive: true });
  const outcomes = join(home, 'state', 'outcomes.jsonl');
  copyFileSync(join(FIXTURE, 'outcomes.jsonl'), outcomes);
  if (extraLines.length) appendFileSync(outcomes, extraLines.join('\n') + '\n');
  writeFileSync(join(home, 'config.json'), JSON.stringify(config));
  return home;
}

const run = (home: string, ...args: string[]) => {
  const userHome = join(home, 'home');
  mkdirSync(userHome, { recursive: true });
  const env: NodeJS.ProcessEnv = { ...process.env, MAITRE_HOME: home, HOME: userHome };
  for (const k of ['MAITRE_ROOM', 'XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'XDG_STATE_HOME', 'XDG_CACHE_HOME']) delete env[k];
  return spawnSync(process.execPath, [MAITRE, 'stats', ...args], { env, encoding: 'utf8' });
};

test('stats with no learn key prints the golden output', () => {
  const r = run(homeWith({ roots: [], projects: {} }));
  assert.equal(r.status, 0);
  assert.equal(r.stdout, readFileSync(GOLDEN, 'utf8'));
});

test('stats with learn false prints the golden output', () => {
  const r = run(homeWith({ roots: [], projects: {}, routing: { learn: false } }));
  assert.equal(r.status, 0);
  assert.equal(r.stdout, readFileSync(GOLDEN, 'utf8'));
});

const sha = (p: string) => createHash('sha256').update(readFileSync(p)).digest('hex');

test('stats with learn true prints the suggestions after Origin unknown and before history', () => {
  const r = run(homeWith({ roots: [], projects: {}, routing: { learn: true } }));
  assert.equal(r.status, 0);
  const lines = r.stdout.split('\n');
  const origin = lines.indexOf('Origin unknown');
  const title = lines.findIndex((l) => l.startsWith('Suggestions'));
  const history = lines.findIndex((l) => l.startsWith('history:'));
  assert.ok(origin >= 0 && title > origin && history > title, r.stdout);
  const section = lines.slice(title, history);
  assert.match(section.find((l) => /^ {2}change /.test(l)) ?? '', /opus/);
  assert.match(section.find((l) => /^ {2}build /.test(l)) ?? '', /sonnet.*\(an experiment\)$/);
  assert.match(section.find((l) => /^ {2}simple /.test(l)) ?? '', /no code/);
  const intro = section.findIndex((l) => l.startsWith('  To apply'));
  assert.ok(intro > 0, r.stdout);
  assert.equal(section[intro + 1], '  "routing": {');
  const block = JSON.parse(`{${section.slice(intro + 1).map((l) => l.slice(2)).join('\n')}}`);
  assert.deepEqual(block, { routing: { learn: true, models: { change: 'opus', build: 'sonnet' } } });
});

test('stats with learn true writes nothing', () => {
  const home = homeWith({ roots: [], projects: {}, routing: { learn: true } });
  const files = [join(home, 'config.json'), join(ROOT, 'config', 'routing.json')];
  const before = files.map((f) => [sha(f), statSync(f).mtimeMs]);
  assert.equal(run(home).status, 0);
  assert.deepEqual(
    files.map((f) => [sha(f), statSync(f).mtimeMs]),
    before,
  );
});

test('stats with learn "yes" warns in the table and prints no suggestions', () => {
  const home = homeWith({ roots: [], projects: {}, routing: { learn: 'yes' } });
  const r = run(home);
  assert.equal(r.status, 0);
  const golden = readFileSync(GOLDEN, 'utf8').split('\n');
  const at = golden.indexOf('  requests already queued keep the model they were routed with');
  golden.splice(at, 0, '  warning: config: routing.learn must be true or false; suggestions are off');
  assert.equal(r.stdout, golden.join('\n'));
  assert.ok(!r.stdout.includes('Suggestions'));
  const env = { ...process.env, MAITRE_HOME: home };
  assert.deepEqual(loadTable(env).warnings, []);
});

test('stats with learn true and unreadable outcomes prints the two-line form and exits 0', () => {
  const home = homeWith({ roots: [], projects: {}, routing: { learn: true } });
  rmSync(join(home, 'state', 'outcomes.jsonl'));
  mkdirSync(join(home, 'state', 'outcomes.jsonl'));
  const r = run(home);
  assert.equal(r.status, 0);
  assert.match(r.stdout, /Suggestions[^\n]*\n {2}outcomes unreadable; no suggestions\n/);
  assert.ok(!r.stdout.includes('To apply'));
});

test('stats with learn true survives an out-of-range open time and still prints history', () => {
  const bad = {
    v: 2, room: 'far-past', createdAt: -1e16, project: 'p', kind: 'code', taskType: 'change', typeGuessed: false,
    model: 'sonnet', tableModel: 'sonnet', via: 'route', closedAt: 4070912460000, closedFinalAt: 4070912460000, closedHow: 'idle', pr: 'MERGED', blocks: 0,
  };
  const r = run(homeWith({ roots: [], projects: {}, routing: { learn: true } }, [JSON.stringify(bad)]));
  assert.equal(r.status, 0, r.stderr);
  const lines = r.stdout.split('\n');
  const title = lines.findIndex((l) => l.startsWith('Suggestions'));
  const history = lines.findIndex((l) => l.startsWith('history:'));
  assert.ok(title >= 0 && history > title, r.stdout);
  assert.match(lines.slice(title, history).find((l) => /^ {2}change /.test(l)) ?? '', /since unknown/);
});

test('stats with learn true counts a line closed 60 days ago whatever --days says', () => {
  const now = Date.now();
  const line = (closedDaysAgo: number) =>
    JSON.stringify({
      v: 2, room: `window-${closedDaysAgo}-${Math.random()}`, createdAt: now - (closedDaysAgo + 1) * 86_400_000, project: 'p', kind: 'code',
      taskType: 'explore', typeGuessed: false, model: 'sonnet', tableModel: 'sonnet', via: 'route',
      closedAt: now - closedDaysAgo * 86_400_000, closedFinalAt: now - closedDaysAgo * 86_400_000, closedHow: 'idle', pr: 'CLOSED', blocks: 0,
    });
  const home = homeWith({ roots: [], projects: {}, routing: { learn: true } }, [...Array.from({ length: 7 }, () => line(5)), line(60)]);
  const explore = (...args: string[]) => {
    const r = run(home, ...args);
    assert.equal(r.status, 0, r.stderr);
    const lines = r.stdout.split('\n');
    return lines.slice(lines.findIndex((l) => l.startsWith('Suggestions'))).find((l) => /^ {2}explore /.test(l)) ?? '';
  };
  const all = explore();
  assert.match(all, /up to opus: 8 settled PRs/);
  assert.equal(explore('--days', '30'), all);
});
