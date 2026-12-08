import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadConfig } from '../src/config.js';
import { uiLang } from '../src/open-app.js';

function withLang(t: TestContext) {
  const home = mkdtempSync(join(tmpdir(), 'maitre-config-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const env = { MAITRE_HOME: home, LANG: 'en_US.UTF-8' };
  return { env, write: (lang: unknown) => writeFileSync(join(home, 'config.json'), JSON.stringify({ lang })) };
}

test('config normalises the ways of writing pt-BR', (t) => {
  const { env, write } = withLang(t);
  for (const lang of ['pt', 'pt_BR', 'pt-br', 'pt-BR']) {
    write(lang);
    assert.equal(loadConfig(env).lang, 'pt-BR', lang);
    assert.equal(uiLang(env), 'pt-BR', lang);
  }
});

test('an unknown lang is warned about once, and the locale decides', (t) => {
  const { env, write } = withLang(t);
  const said = t.mock.method(console, 'error', () => {});
  write('fr');
  assert.equal(uiLang(env), 'en');
  assert.equal(uiLang(env), 'en');
  assert.deepEqual(said.mock.calls.map((c) => c.arguments[0]), ['maitre: warning: config: lang must be en or pt-BR; using en']);
});
