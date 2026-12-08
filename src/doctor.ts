import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { cleanEnv } from './env.js';
import { liveLounge } from './lounge-file.js';
import { findBinary, unitFile } from './open-app.js';
import { readIndex } from './projects.js';
import { onPath, pluginInstalled, systemProbe } from './setup.js';
import { safeLine } from './text.js';

export interface DoctorProbes {
  nodeVersion: string;
  which(name: string): string | undefined;
  herdrVersion(): string | undefined;
  localBinOnPath(): boolean;
  serviceInstalled(): boolean;
  serviceActive(): boolean;
  projectCount(): number;
  pluginInstalled(): boolean;
  loungePort(): Promise<number | undefined>;
}

export interface Check {
  ok: boolean;
  text: string;
  fix?: string;
}

const check = (ok: boolean, good: string, bad: string, fix: string): Check => (ok ? { ok, text: good } : { ok, text: bad, fix });

const tool = (p: DoctorProbes, name: string, fix: string): Check => check(p.which(name) !== undefined, `${name} found`, `${name} not found on PATH`, fix);

function checkHerdr(p: DoctorProbes): Check {
  const fix = 'install herdr: https://herdr.dev';
  if (p.which('herdr') === undefined) return { ok: false, text: 'herdr not found on PATH', fix };
  const version = p.herdrVersion();
  return check(version !== undefined, version ?? '', 'herdr --version failed', fix);
}

function checkService(p: DoctorProbes): Check {
  if (!p.serviceInstalled()) return { ok: false, text: 'lounge service not installed', fix: 'run ./setup in the maître folder' };
  return check(p.serviceActive(), 'lounge service active', 'lounge service not active', 'systemctl --user enable --now maitre');
}

function checkIndex(p: DoctorProbes): Check {
  try {
    const n = p.projectCount();
    return check(n > 0, `project index: ${n} project(s)`, 'project index is empty', 'maitre index --root <dir>');
  } catch (err) {
    return { ok: false, text: `project index unreadable: ${safeLine((err as Error).message)}`, fix: 'maitre index --root <dir>' };
  }
}

export async function runChecks(p: DoctorProbes): Promise<Check[]> {
  const port = await p.loungePort();
  return [
    check(Number(p.nodeVersion.split('.')[0]) >= 20, `node ${p.nodeVersion}`, `node ${p.nodeVersion} is too old`, 'install Node.js 20 or newer'),
    checkHerdr(p),
    tool(p, 'claude', 'install Claude Code: https://docs.anthropic.com/en/docs/claude-code'),
    tool(p, 'gh', 'install the GitHub CLI: https://cli.github.com'),
    tool(p, 'git', 'install git with your package manager'),
    check(p.localBinOnPath(), '~/.local/bin on PATH', '~/.local/bin is not on PATH', 'add it to PATH in your shell profile'),
    checkService(p),
    checkIndex(p),
    check(p.pluginInstalled(), 'Claude Code plugin installed', 'Claude Code plugin not installed', 'maitre setup --plugin'),
    check(port !== undefined, `lounge answering on port ${port}`, 'lounge not answering', 'maitre open'),
  ];
}

export const formatCheck = (c: Check): string => (c.ok ? `ok    ${c.text}` : `FAIL  ${c.text}; fix: ${c.fix}`);

const TOOL_MS = 10_000;

// Read-only: nothing here starts herdr, the lounge or the service.
export function systemDoctorProbes(env: NodeJS.ProcessEnv = process.env): DoctorProbes {
  const output = (name: string, args: string[]): string | undefined => {
    const bin = findBinary(name, env);
    if (bin === undefined) return undefined;
    const r = spawnSync(bin, args, { env: cleanEnv(env), encoding: 'utf8', timeout: TOOL_MS, stdio: ['ignore', 'pipe', 'ignore'] });
    return r.status === 0 ? r.stdout.trim() : undefined;
  };
  return {
    nodeVersion: process.versions.node,
    which: (name) => findBinary(name, env),
    herdrVersion: () => {
      const first = output('herdr', ['--version'])?.split('\n')[0];
      return first ? safeLine(first) : undefined;
    },
    localBinOnPath: () => onPath(join(env.HOME || homedir(), '.local', 'bin'), env.PATH),
    serviceInstalled: () => existsSync(unitFile(env)),
    serviceActive: () => output('systemctl', ['--user', 'is-active', 'maitre']) !== undefined,
    projectCount: () => readIndex(env).length,
    pluginInstalled: () => pluginInstalled(systemProbe(env)),
    loungePort: async () => (await liveLounge(env))?.port,
  };
}
