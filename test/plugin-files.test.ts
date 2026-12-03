import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { HOOK_EVENTS } from '../src/events.js';
import { HOOK_PROTOCOL } from '../src/session-protocol.js';

const ROOT = fileURLToPath(new URL('../../', import.meta.url));
const DESCRIPTION = 'Shows every Claude Code session in the maître lounge and answers its prompts from there.';
const MATCHED = new Set(['PreToolUse', 'PermissionRequest', 'PostToolUse', 'PostToolUseFailure', 'PermissionDenied']);

function json(...parts: string[]): any {
  return JSON.parse(readFileSync(join(ROOT, ...parts), 'utf8'));
}

test('marketplace and plugin manifests name maitre and point at ./plugin', () => {
  assert.deepEqual(json('.claude-plugin', 'marketplace.json'), {
    name: 'maitre',
    owner: { name: 'maitre' },
    plugins: [{ name: 'maitre', source: './plugin', description: DESCRIPTION }],
  });
  assert.deepEqual(json('plugin', '.claude-plugin', 'plugin.json'), { name: 'maitre', version: '0.1.0', description: DESCRIPTION });
});

test('hooks.json has every HOOK_EVENTS entry, the wrapper command, 600 s on PermissionRequest and 10 s elsewhere', () => {
  const hooks = json('plugin', 'hooks', 'hooks.json').hooks as Record<string, any[]>;
  assert.deepEqual(Object.keys(hooks).sort(), [...HOOK_EVENTS].sort());
  for (const event of HOOK_EVENTS) {
    const groups = hooks[event]!;
    assert.equal(groups.length, 1, event);
    const group = groups[0];
    assert.equal(group.matcher, MATCHED.has(event) ? '*' : undefined, event);
    assert.deepEqual(group.hooks, [
      { type: 'command', command: 'sh "${CLAUDE_PLUGIN_ROOT}/hooks/run.sh"', timeout: event === 'PermissionRequest' ? 600 : 10 },
    ]);
  }
});

test("the hook's PROTOCOL equals HOOK_PROTOCOL", () => {
  const src = readFileSync(join(ROOT, 'plugin', 'hooks', 'session-hook.mjs'), 'utf8');
  const m = /const PROTOCOL = (\d+);/.exec(src);
  assert.ok(m, 'PROTOCOL not found');
  assert.equal(Number(m[1]), HOOK_PROTOCOL);
});

test('run.sh is POSIX', (t) => {
  const file = join(ROOT, 'plugin', 'hooks', 'run.sh');
  assert.equal(spawnSync('sh', ['-n', file]).status, 0);
  const probe = spawnSync('checkbashisms', ['--version']);
  if (probe.error) return t.skip('checkbashisms is not installed');
  assert.equal(spawnSync('checkbashisms', [file]).status, 0);
});
