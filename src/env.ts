// Claude Code configuration that happens to share the CLAUDE prefix of its session markers.
const USER_CONFIG = new Set([
  'CLAUDE_CODE_USE_BEDROCK',
  'CLAUDE_CODE_USE_VERTEX',
  'CLAUDE_CODE_OAUTH_TOKEN',
  'CLAUDE_CODE_SKIP_BEDROCK_AUTH',
  'CLAUDE_CODE_SKIP_VERTEX_AUTH',
  'CLAUDE_CODE_USE_FOUNDRY',
  'CLAUDE_CODE_SKIP_FOUNDRY_AUTH',
  'CLAUDE_CODE_MAX_OUTPUT_TOKENS',
]);

// Every other CLAUDE* name is a marker of the Claude Code session maître may run from: inherited, they turn
// transcript saving off or carry that session's settings into the next one.
function isSessionMarker(key: string): boolean {
  return key.startsWith('CLAUDE') && key !== 'CLAUDE_CONFIG_DIR' && !USER_CONFIG.has(key) && !key.startsWith('CLAUDE_CODE_DISABLE_');
}

export function cleanEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(env)) if (!isSessionMarker(k)) out[k] = v;
  return out;
}
