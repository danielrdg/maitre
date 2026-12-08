import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ROOM_AGENTS, ROOM_PROMPT, claudeAdapter } from '../src/agent.js';

const BIN = fileURLToPath(new URL('../../bin', import.meta.url));

// The expected values are written out: buildRoomCommand now delegates here, so comparing with it would prove nothing.
test('the Claude adapter launches what buildRoomCommand launched before it, with a brief and with a permission mode', () => {
  const home = mkdtempSync(join(tmpdir(), 'maitre-agent-'));
  try {
    const env = { PATH: '/usr/bin', MAITRE_HOME: home, CLAUDECODE: 'outer' };
    const wiring = ['--settings', join(home, 'settings', 'room-hooks.json'), '--append-system-prompt', ROOM_PROMPT, '--agents', ROOM_AGENTS];
    const launch = (brief: string | undefined, extra: string[]) => claudeAdapter.launch({ name: 'Nf Bug', env }, undefined, brief, extra);

    assert.deepEqual(launch('do it', ['--model', 'haiku']), {
      cmd: 'claude',
      args: [...wiring, '--permission-mode', 'auto', '--model', 'haiku', 'do it'],
      env: { PATH: `${BIN}${delimiter}/usr/bin`, MAITRE_HOME: home, MAITRE_ROOM: 'nf-bug', MAITRE_RUN_PID: String(process.pid) },
    });
    for (const extra of [['--permission-mode', 'plan'], ['--permission-mode=plan']]) {
      assert.deepEqual(launch(undefined, extra).args, [...wiring, ...extra]);
    }
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});
