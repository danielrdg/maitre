import { execFileSync } from 'node:child_process';

// Process facts where there is no /proc (darwin, win32). Linux reads /proc at its callers.
export interface Sys {
  platform: NodeJS.Platform;
  // A command's stdout; empty when it fails.
  output(cmd: string, args: string[]): string;
}

// ps prints lstart in the caller's locale and zone: both are fixed, so two reads of one process agree.
export const psEnv = (): NodeJS.ProcessEnv => ({ ...process.env, LC_ALL: 'C', TZ: 'UTC' });

export const SYS: Sys = {
  platform: process.platform,
  output: (cmd, args) => {
    try {
      return execFileSync(cmd, args, { env: psEnv(), encoding: 'utf8', timeout: 10_000, maxBuffer: 16 * 1024 * 1024, stdio: ['ignore', 'pipe', 'ignore'] });
    } catch {
      return '';
    }
  },
};

export interface Proc {
  pid: number;
  ppid: number;
  zombie: boolean;
  // Only compared for equality on darwin; a FILETIME number on win32.
  start: string;
}

// Windows' own modules only: with a sparse environment (no module cache) PowerShell's search for
// Get-CimInstance across every installed module took longer than the 10 s given to it.
const cim = (filter: string): [string, string[]] => [
  'powershell.exe',
  ['-NoProfile', '-NonInteractive', '-Command', `$env:PSModulePath = "$PSHOME\\Modules"; Get-CimInstance Win32_Process${filter} | ForEach-Object { "$($_.ProcessId) $($_.ParentProcessId) $(if ($_.CreationDate) { $_.CreationDate.ToFileTimeUtc() } else { 0 })" }`],
];

export const tableCommand = (platform: NodeJS.Platform): [string, string[]] => (platform === 'win32' ? cim('') : ['/bin/ps', ['-ax', '-o', 'pid=,ppid=,stat=,lstart=']]);

export function parseTable(platform: NodeJS.Platform, out: string): Proc[] {
  return out.split('\n').flatMap((line) => {
    const f = line.trim().split(/\s+/);
    if (f.length < 3) return [];
    const [pid, ppid] = [Number(f[0]), Number(f[1])];
    if (platform === 'win32') return [{ pid, ppid, zombie: false, start: f[2]! }];
    const m = /^\s*\d+\s+\d+\s+(\S+)\s+(.*\S)/.exec(line);
    return m ? [{ pid, ppid, zombie: m[1]!.startsWith('Z'), start: m[2]! }] : [];
  });
}

export function procInfo(pid: number, sys: Sys = SYS): Proc | undefined {
  if (sys.platform === 'win32') return parseTable('win32', sys.output(...cim(` -Filter 'ProcessId=${pid}'`)))[0];
  const m = /^\s*(\d+)\s+(\S+)\s+(.*\S)/.exec(sys.output('/bin/ps', ['-o', 'ppid=,stat=,lstart=', '-p', String(pid)]));
  return m ? { pid, ppid: Number(m[1]), zombie: m[2]!.startsWith('Z'), start: m[3]! } : undefined;
}

// win32 keeps a process's parent id after the parent exits. `known` holds pid → creation time of what the
// run started, and grows with every descendant; one older than its parent was started by an earlier holder
// of that pid. Returns the pids in the table that are still those processes.
export function descendants(table: Proc[], known: Map<number, string>): number[] {
  for (let grew = true; grew; ) {
    grew = false;
    for (const p of table) {
      const since = known.get(p.ppid);
      if (since === undefined || known.has(p.pid) || BigInt(p.start) < BigInt(since)) continue;
      known.set(p.pid, p.start);
      grew = true;
    }
  }
  return table.filter((p) => known.get(p.pid) === p.start).map((p) => p.pid);
}
