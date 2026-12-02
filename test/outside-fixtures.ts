import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { ProcInfo, ProcReader, RegistryEntry } from '../src/outside.js';

export const CLAUDE_EXE = '/opt/x/claude/versions/2.1.333';

export function fakeProc(map: Record<number, ProcInfo>): ProcReader {
  return { read: (pid) => map[pid] };
}

// The real /proc, answering only for the pids a test spawned: no test reads another process.
export function onlyPids(real: ProcReader, pids: Set<number>, patch: Partial<ProcInfo> = {}): ProcReader {
  return {
    read(pid) {
      if (!pids.has(pid)) return undefined;
      const p = real.read(pid);
      return p === undefined ? undefined : { ...p, ...patch };
    },
  };
}

export function writeEntry(dir: string, e: Partial<RegistryEntry> & { pid: number }): void {
  mkdirSync(dir, { recursive: true });
  const { file: _file, ...fields } = e;
  writeFileSync(join(dir, `${e.pid}.json`), JSON.stringify({ procStart: '100', kind: 'interactive', entrypoint: 'cli', status: 'idle', ...fields }));
}

// The runner's env without anything that would make a fixture child look like a herdr, tmux or maître process.
export function fixtureEnv(extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const k of ['HERDR_PANE_ID', 'HERDR_SOCKET_PATH', 'TMUX', 'TMUX_PANE']) delete env[k];
  for (const k of Object.keys(env)) if (k.startsWith('MAITRE_')) delete env[k];
  return { ...env, ...extra };
}
