import { closeSync, constants, fchmodSync, fstatSync, lstatSync, mkdirSync, openSync, readSync, renameSync, writeSync } from 'node:fs';
import { dirname } from 'node:path';
import { tryFileLock } from './file-lock.js';
import { warnOnce } from './floors.js';
import { message } from './pending.js';

export type SkipReason = 'too long' | 'not JSON' | 'version' | 'fields';

export interface JsonlNames {
  line: string;
  file: string;
}

// O_NOFOLLOW: a symlink planted as the file is never followed. O_NONBLOCK: a FIFO with no reader fails the open
// instead of blocking the process. The fstat after the open is what refuses a FIFO or a device.
export function openRegular(path: string, flags: number, mode?: number): number {
  const fd = openSync(path, flags | constants.O_NOFOLLOW | constants.O_NONBLOCK, mode);
  try {
    if (!fstatSync(fd).isFile()) throw new Error(`${path} is not a regular file`);
  } catch (err) {
    closeSync(fd);
    throw err;
  }
  return fd;
}

// Throws on a refusal or an I/O error; the caller warns.
export function appendJsonLine(file: string, obj: object, o: { names: JsonlNames; writeLineBytes: number; rotateBytes: number }): void {
  const buf = Buffer.from(JSON.stringify(obj) + '\n', 'utf8');
  if (buf.length > o.writeLineBytes) throw new Error(`${o.names.line} line over ${o.writeLineBytes / 1024} KB`);
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  const big = (): boolean => {
    try {
      const st = lstatSync(file);
      return st.isFile() && st.size > o.rotateBytes;
    } catch {
      return false;
    }
  };
  // One rotation at a time; while another process holds the lock, or when the rotation fails, the line goes to the current file.
  try {
    if (big()) {
      tryFileLock(`${file}.lock`, () => {
        if (big()) renameSync(file, `${file}.1`);
      }, { waitMs: 200 });
    }
  } catch (err) {
    warnOnce(`could not rotate ${file}: ${message(err)}`);
  }
  const fd = openRegular(file, constants.O_WRONLY | constants.O_APPEND | constants.O_CREAT, 0o600);
  try {
    fchmodSync(fd, 0o600);
    if (writeSync(fd, buf) !== buf.length) throw new Error(`${o.names.line} line not fully written`);
  } finally {
    closeSync(fd);
  }
}

export interface JsonlRead<P> {
  parsed: P[];
  read: number;
  skipped: Partial<Record<SkipReason, number>>;
  rotated: boolean;
  warning?: string;
}

// The newest `cap` bytes; a cut that lands mid-line drops that line's tail, one that lands on a line start keeps it.
function readTail(path: string, cap: number): Buffer | undefined {
  let fd: number | undefined;
  try {
    fd = openRegular(path, constants.O_RDONLY);
    const st = fstatSync(fd);
    const cut = Math.max(0, st.size - cap);
    const from = Math.max(0, cut - 1);
    const buf = Buffer.alloc(st.size - from);
    let got = 0;
    while (got < buf.length) {
      const n = readSync(fd, buf, got, buf.length - got, from + got);
      if (n === 0) break;
      got += n;
    }
    const data = buf.subarray(0, got);
    if (cut === 0) return data;
    if (data[0] === 0x0a) return data.subarray(1);
    const nl = data.indexOf(0x0a, 1);
    return nl === -1 ? Buffer.alloc(0) : data.subarray(nl + 1);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw e;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

export function readJsonLines<P extends object>(
  file: string,
  parse: (text: string) => P | { skip: SkipReason },
  o: { names: JsonlNames; capBytes: number },
): JsonlRead<P> {
  const parsed: P[] = [];
  const skipped: JsonlRead<P>['skipped'] = {};
  let read = 0;
  let rotated = false;
  try {
    for (const path of [`${file}.1`, file]) {
      const data = readTail(path, o.capBytes);
      if (data === undefined) continue;
      if (path !== file) rotated = true;
      for (const raw of data.toString('utf8').split('\n')) {
        if (raw.trim() === '') continue;
        const p = parse(raw);
        read++;
        if ('skip' in p) skipped[p.skip] = (skipped[p.skip] ?? 0) + 1;
        else parsed.push(p);
      }
    }
  } catch (e) {
    const why = (e as NodeJS.ErrnoException).code ?? (e as Error).message;
    return { parsed: [], read: 0, skipped: {}, rotated: false, warning: `${o.names.file} unreadable: ${String(why).split('\n')[0]}` };
  }
  return { parsed, read, skipped, rotated };
}
