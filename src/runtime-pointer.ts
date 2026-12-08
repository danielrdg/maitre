import { homedir } from 'node:os';
import { isAbsolute, join } from 'node:path';

export const RUNTIME_V = 1;

// The plugin's run.sh and hook apply the same rule: a relative or empty XDG_CONFIG_HOME is ignored.
export function runtimeFile(env: NodeJS.ProcessEnv): string {
  const xdg = env.XDG_CONFIG_HOME;
  const cfg = xdg !== undefined && isAbsolute(xdg) ? xdg : join(env.HOME || homedir(), '.config');
  return join(cfg, 'maitre', 'runtime.json');
}

// run.sh reads "node" back with sed, so it must stay on one line with nothing JSON would escape.
const UNSAFE = /["\\\x00-\x1f\x7f]/;

// Keys in this order and the two-space indent are what plugin/hooks/run.sh's sed matches.
export function runtimeContent(rawNode: string, rawHome: string, platform: NodeJS.Platform = process.platform): string {
  // Windows separates with backslashes, which the rule below refuses; node takes forward slashes there too.
  const [node, maitreHome] = [rawNode, rawHome].map((p) => (platform === 'win32' ? p.replaceAll('\\', '/') : p)) as [string, string];
  for (const path of [node, maitreHome]) {
    if (!isAbsolute(path) || UNSAFE.test(path)) {
      throw new Error(`cannot write the runtime pointer: ${JSON.stringify(path)} must be an absolute path without quotes, backslashes or control characters`);
    }
  }
  return JSON.stringify({ v: RUNTIME_V, node, maitreHome }, null, 2);
}
