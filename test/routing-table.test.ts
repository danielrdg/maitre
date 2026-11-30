import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ROUTING_FILE, effectiveTable, loadTable, modelFor, type ModelTable } from '../src/routing-table.js';
import { readJson } from '../src/config.js';

const SHIPPED = readJson(ROUTING_FILE) as ModelTable;
const bad = (key: string) => `config: routing.models.${key} must be haiku, sonnet or opus; ignoring it`;
const unknown = (key: string) => `config: routing.models.${key} is not a task type; ignoring it`;

test('no routing section is the file\'s table, silent', () => {
  for (const config of [{ roots: [] }, undefined, [], null]) {
    const t = effectiveTable(SHIPPED, config);
    assert.deepEqual(t.table, SHIPPED);
    assert.ok(Object.values(t.sources).every((s) => s === 'file'));
    assert.deepEqual(t.warnings, []);
  }
});

test('a valid override wins entry by entry', () => {
  const t = effectiveTable(SHIPPED, { routing: { models: { change: 'opus' } } });
  assert.equal(t.table.change, 'opus');
  assert.equal(t.sources.change, 'override');
  for (const k of ['simple', 'explore', 'build', 'decide'] as const) {
    assert.equal(t.table[k], SHIPPED[k]);
    assert.equal(t.sources[k], 'file');
  }
  assert.deepEqual(t.warnings, []);
});

test('an unknown type or model is ignored with one warning each', () => {
  const t = effectiveTable(SHIPPED, { routing: { models: { refactor: 'opus', build: 'gpt', decide: 'haiku' } } });
  assert.equal(t.table.decide, 'haiku');
  assert.equal(t.sources.decide, 'override');
  assert.equal(t.table.build, 'opus');
  assert.equal(t.sources.build, 'file');
  assert.deepEqual(t.warnings, [unknown('refactor'), bad('build')]);
});

test('a wrong-shaped section gives one warning and the file\'s table', () => {
  for (const routing of ['x', [], null]) {
    const t = effectiveTable(SHIPPED, { routing });
    assert.deepEqual(t.warnings, ['config: routing must be an object; the routing override is ignored']);
    assert.deepEqual(t.table, SHIPPED);
  }
  for (const models of ['x', [], null]) {
    const t = effectiveTable(SHIPPED, { routing: { models } });
    assert.deepEqual(t.warnings, ['config: routing.models must be an object; the routing override is ignored']);
    assert.deepEqual(t.table, SHIPPED);
  }
  assert.deepEqual(effectiveTable(SHIPPED, { routing: { learn: true } }).warnings, []);
});

test('a hostile or "__proto__" key is shown safely and pollutes nothing', () => {
  const config = JSON.parse(`{"routing":{"models":{"__proto__":"opus","a\\nb${'x'.repeat(100)}":"opus"}}}`);
  const t = effectiveTable(SHIPPED, config);
  assert.equal(t.warnings.length, 2);
  for (const w of t.warnings) {
    assert.ok(!w.includes('\n'));
    const key = w.slice('config: routing.models.'.length, w.indexOf(' is not a task type'));
    assert.ok(Array.from(key).length <= 40, key);
  }
  assert.equal(({} as any).opus, undefined);
  assert.deepEqual(t.table, SHIPPED);
});

test('the file\'s own bad or missing entries fall back to sonnet', () => {
  const t = effectiveTable({ simple: 'gpt' }, {});
  assert.equal(t.table.simple, 'sonnet');
  assert.equal(t.sources.simple, 'file');
  assert.equal(t.table.build, 'sonnet');
});

test('a file that is not an object throws', () => {
  assert.throws(() => effectiveTable(undefined, {}));
  assert.throws(() => effectiveTable([], {}));
});

test('loadTable: no config.json is silent, a malformed one warns once', () => {
  const home = mkdtempSync(join(tmpdir(), 'maitre-table-'));
  const env = { ...process.env, MAITRE_HOME: home };
  assert.deepEqual(loadTable(env).warnings, []);
  writeFileSync(join(home, 'config.json'), 'not json');
  const t = loadTable(env);
  assert.deepEqual(t.warnings, ['config: config.json is unreadable; the routing override is ignored']);
  assert.deepEqual(t.table, SHIPPED);
});

test('modelFor with a table reads only the table', () => {
  const t: ModelTable = { ...SHIPPED, build: 'haiku' };
  assert.equal(modelFor('build', t), 'haiku');
  assert.equal(modelFor('mystery', t), 'sonnet');
  assert.equal(modelFor('__proto__', t), 'sonnet');
});
