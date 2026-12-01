import { closeSync, constants, fstatSync, lstatSync, readdirSync, readSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { HISTORY } from './history.js';
import { openRegular } from './jsonl-file.js';

const DAY = 24 * 60 * 60 * 1000;
const READ_CHUNK = 64 * 1024;
const NAME = /^[A-Za-z0-9][A-Za-z0-9-]{0,127}\.jsonl$/;

// Claude Code keeps a session's transcript as <session>.jsonl under its projects folder.
export function claudeProjectsDir(env: NodeJS.ProcessEnv = process.env): string {
  const config = env.CLAUDE_CONFIG_DIR;
  return join(config !== undefined && isAbsolute(config) ? config : join(env.HOME || homedir(), '.claude'), 'projects');
}

export interface TranscriptFile {
  path: string;
  id: string;
  mtimeMs: number;
}

export function findTranscripts(dir: string, o: { now: number; days: number }): TranscriptFile[] {
  let folders;
  try {
    folders = readdirSync(dir, { withFileTypes: true });
  } catch {
    return [];
  }
  const out: TranscriptFile[] = [];
  for (const folder of folders) {
    if (!folder.isDirectory()) continue;
    let names: string[];
    try {
      names = readdirSync(join(dir, folder.name));
    } catch {
      continue;
    }
    for (const name of names) {
      if (!NAME.test(name)) continue;
      const path = join(dir, folder.name, name);
      try {
        const st = lstatSync(path);
        if (st.isFile() && st.mtimeMs >= o.now - o.days * DAY) out.push({ path, id: name.slice(0, -'.jsonl'.length), mtimeMs: st.mtimeMs });
      } catch {
        continue;
      }
    }
  }
  return out;
}

export class TranscriptSkip extends Error {
  readonly reason: 'too big' | 'unreadable';

  constructor(reason: 'too big' | 'unreadable') {
    super(`transcript ${reason}`);
    this.name = 'TranscriptSkip';
    this.reason = reason;
  }
}

export function* transcriptLines(path: string, o: { maxLineBytes?: number; maxFileBytes?: number } = {}): Generator<string> {
  const maxLine = o.maxLineBytes ?? HISTORY.maxLineBytes;
  const maxFile = o.maxFileBytes ?? HISTORY.maxFileBytes;
  let fd: number;
  try {
    fd = openRegular(path, constants.O_RDONLY);
  } catch {
    throw new TranscriptSkip('unreadable');
  }
  try {
    let size: number;
    try {
      size = fstatSync(fd).size;
    } catch {
      throw new TranscriptSkip('unreadable');
    }
    if (size > maxFile) throw new TranscriptSkip('too big');
    const chunk = Buffer.alloc(READ_CHUNK);
    let parts: Buffer[] = [];
    let len = 0;
    let dropping = false;
    let left = size;
    while (left > 0) {
      let n: number;
      try {
        n = readSync(fd, chunk, 0, Math.min(chunk.length, left), null);
      } catch {
        throw new TranscriptSkip('unreadable');
      }
      if (n === 0) break;
      left -= n;
      const view = chunk.subarray(0, n);
      let start = 0;
      while (start < n) {
        const nl = view.indexOf(0x0a, start);
        const end = nl === -1 ? n : nl;
        if (!dropping) {
          if (len + end - start > maxLine) {
            dropping = true;
            parts = [];
            len = 0;
          } else if (end > start) {
            parts.push(Buffer.from(view.subarray(start, end)));
            len += end - start;
          }
        }
        if (nl === -1) break;
        if (!dropping && len > 0) yield Buffer.concat(parts, len).toString('utf8');
        parts = [];
        len = 0;
        dropping = false;
        start = nl + 1;
      }
    }
    if (!dropping && len > 0) yield Buffer.concat(parts, len).toString('utf8');
  } finally {
    closeSync(fd);
  }
}
