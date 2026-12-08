import { readFileSync } from 'node:fs';
import { freemem, totalmem } from 'node:os';
import { join } from 'node:path';
import { settings } from './config.js';

const GB = 1024 ** 3;
const gb = (bytes: number) => `${(bytes / GB).toFixed(1)} GB`;

function read(file: string): string {
  try {
    return readFileSync(file, 'utf8');
  } catch {
    return '';
  }
}

// Why no more rooms should be seated for now, or undefined. MAITRE_PROC stands in for /proc in tests.
export function memoryHold(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const s = settings(env);
  const proc = env.MAITRE_PROC || (process.platform === 'linux' ? '/proc' : undefined);
  const info = proc === undefined ? '' : read(join(proc, 'meminfo'));
  const kb = (key: string) => Number(new RegExp(`^${key}:\\s+(\\d+) kB`, 'm').exec(info)?.[1]) * 1024 || undefined;
  // shortcut: macOS counts only free pages in os.freemem(), so it reads low; read vm_stat if rooms queue there.
  const available = kb('MemAvailable') ?? freemem();
  const total = kb('MemTotal') ?? totalmem();
  const min = s.seatMinFreeGb !== undefined ? s.seatMinFreeGb * GB : Math.min(total * 0.15, 4 * GB);
  if (available < min) return `low memory (${gb(available)} available, ${gb(min)} needed)`;
  const some = proc === undefined ? undefined : /^some avg10=([\d.]+)/m.exec(read(join(proc, 'pressure', 'memory')))?.[1];
  if (some !== undefined && Number(some) > s.seatMaxPressure) return `memory pressure (some avg10 ${some}, limit ${s.seatMaxPressure})`;
  return undefined;
}
