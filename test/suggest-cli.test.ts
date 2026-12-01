import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync, appendFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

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
  const env: NodeJS.ProcessEnv = { ...process.env, MAITRE_HOME: home };
  delete env.MAITRE_ROOM;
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
