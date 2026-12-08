import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cleanEnv } from '../src/env.js';

const MARKERS = ['CLAUDECODE', 'CLAUDE_CODE_CHILD_SESSION', 'CLAUDE_CODE_SESSION_ID', 'CLAUDE_CODE_MESSAGING_SOCKET', 'CLAUDE_CODE_ENTRYPOINT', 'CLAUDE_CODE_SSE_PORT', 'CLAUDE_EFFORT', 'CLAUDE_PID', 'CLAUDE_AGENT_SDK_X', 'CLAUDE_DESKTOP_X'];
const USER_CONFIG = {
  ANTHROPIC_API_KEY: 'k',
  ANTHROPIC_BASE_URL: 'https://gateway.example',
  ANTHROPIC_MODEL: 'm',
  CLAUDE_CONFIG_DIR: '/cfg',
  CLAUDE_CODE_USE_BEDROCK: '1',
  CLAUDE_CODE_USE_VERTEX: '1',
  CLAUDE_CODE_OAUTH_TOKEN: 't',
  CLAUDE_CODE_SKIP_BEDROCK_AUTH: '1',
  CLAUDE_CODE_SKIP_VERTEX_AUTH: '1',
  CLAUDE_CODE_USE_FOUNDRY: '1',
  CLAUDE_CODE_SKIP_FOUNDRY_AUTH: '1',
  CLAUDE_CODE_MAX_OUTPUT_TOKENS: '64000',
  CLAUDE_CODE_DISABLE_TELEMETRY: '1',
  CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
};

test('cleanEnv drops every CLAUDE* name but the user config, and keeps auth and user config', () => {
  const input: NodeJS.ProcessEnv = { PATH: '/usr/bin', SSH_AUTH_SOCK: '/run/ssh', ...USER_CONFIG };
  for (const k of MARKERS) input[k] = 'outer';
  const out = cleanEnv(input);
  for (const k of MARKERS) assert.equal(out[k], undefined, k);
  assert.deepEqual(out, { PATH: '/usr/bin', SSH_AUTH_SOCK: '/run/ssh', ...USER_CONFIG });
  assert.equal(input.CLAUDECODE, 'outer', 'the input is not modified');
});
