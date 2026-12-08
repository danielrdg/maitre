import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { roomPaneCommand } from '../src/room-open.js';
import { scopePrefix } from '../src/scope.js';

const linux = process.platform === 'linux';

function systemdRun(code: number): { env: NodeJS.ProcessEnv; done: () => void } {
  const dir = mkdtempSync(join(tmpdir(), 'maitre-scope-'));
  writeFileSync(join(dir, 'systemd-run'), `#!/bin/sh\nexit ${code}\n`);
  chmodSync(join(dir, 'systemd-run'), 0o755);
  return { env: { PATH: dir }, done: () => rmSync(dir, { recursive: true, force: true }) };
}

test('scopePrefix: a systemd-run command where it works, nothing where it does not', { skip: !linux }, () => {
  const ok = systemdRun(0);
  const no = systemdRun(1);
  try {
    assert.deepEqual(scopePrefix('u', ['OOMPolicy=continue'], ok.env), ['systemd-run', '--user', '--scope', '--quiet', '--collect', '--property=OOMPolicy=continue', '--unit=u', '--']);
    assert.equal(scopePrefix('u', [], no.env), undefined);
    assert.equal(scopePrefix('u', [], { PATH: '/nonexistent' }), undefined);
    assert.equal(scopePrefix('u', [], { ...ok.env, MAITRE_SCOPES: '0' }), undefined);
    assert.match(roomPaneCommand('a', 'sonnet', { run: 'abc' }, ok.env), /^'systemd-run' .*'--unit=maitre-room-a-abc' '--' '[^']*maitre' 'room' 'run' 'a'/);
  } finally {
    ok.done();
    no.done();
  }
});
