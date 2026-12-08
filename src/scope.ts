import { spawnSync } from 'node:child_process';

// A systemd scope is a cgroup of its own: what runs in it is not part of the lounge's service, and
// systemd-oomd, which kills whole cgroups, can pick it alone.
// The command prefix, or undefined where there is no user manager to ask (macOS, Windows, a container).
export function scopePrefix(unit: string, properties: string[], env: NodeJS.ProcessEnv = process.env): string[] | undefined {
  if (process.platform !== 'linux' || env.MAITRE_SCOPES === '0') return undefined;
  const args = ['--user', '--scope', '--quiet', '--collect', ...properties.map((p) => `--property=${p}`)];
  if (spawnSync('systemd-run', [...args, '--', 'true'], { env, stdio: 'ignore', timeout: 5_000 }).status !== 0) return undefined;
  return ['systemd-run', ...args, `--unit=${unit}`, '--'];
}
