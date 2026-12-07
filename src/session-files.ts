import { lstatSync, readdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import type { HookLine } from './events.js';
import { warnOnce } from './floors.js';
import { appendJsonLine, readJsonLines, type SkipReason } from './jsonl-file.js';
import { maitreHome } from './paths.js';
import { sessionKey } from './sessions.js';
import { isSessionId } from './text.js';

export const PRUNE_AFTER_MS = 24 * 3_600_000;
const ROTATE_BYTES = 1024 * 1024;
const LINE_BYTES = 64 * 1024;
// A file rotates once past ROTATE_BYTES, so this holds all of it. shortcut: one that grew further (a lost rotation lock) is read as a tail.
const REPLAY_BYTES = ROTATE_BYTES + LINE_BYTES;
const NAMES = { line: 'session event', file: 'session events' };
const FILE = 'events.jsonl';

export const sessionsStateDir = (env: NodeJS.ProcessEnv): string => join(maitreHome(env), 'state', 'sessions');

export function sessionEventsFile(session: string, env: NodeJS.ProcessEnv): string {
  if (!isSessionId(session)) throw new Error('invalid session id');
  return join(sessionsStateDir(env), session, FILE);
}

// Throws on a refusal or an I/O error; the caller warns.
export function appendSessionLine(line: HookLine, env: NodeJS.ProcessEnv): void {
  appendJsonLine(sessionEventsFile(line.session, env), line, { names: NAMES, writeLineBytes: LINE_BYTES, rotateBytes: ROTATE_BYTES });
}

// Real folders named like a session id: a symlink or an odd name under state/sessions is never read or removed.
function sessionFolders(env: NodeJS.ProcessEnv): string[] {
  const dir = sessionsStateDir(env);
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return [];
  }
  return names
    .filter((n) => {
      if (!isSessionId(n)) return false;
      try {
        return lstatSync(join(dir, n)).isDirectory();
      } catch {
        return false;
      }
    })
    .sort();
}

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

function parseLine(text: string): HookLine | { skip: SkipReason } {
  if (text.length > LINE_BYTES) return { skip: 'too long' };
  let v: unknown;
  try {
    v = JSON.parse(text);
  } catch {
    return { skip: 'not JSON' };
  }
  if (!isObject(v)) return { skip: 'fields' };
  if (v.v !== 1) return { skip: 'version' };
  if (typeof v.room !== 'string' || typeof v.session !== 'string' || typeof v.event !== 'string' || typeof v.ts !== 'number' || !Number.isFinite(v.ts)) return { skip: 'fields' };
  return v as unknown as HookLine;
}

// Every session's lines, oldest first, for the lounge to fold at boot. Returns how many were applied.
export function replaySessions(env: NodeJS.ProcessEnv, apply: (line: HookLine) => void): number {
  let applied = 0;
  for (const session of sessionFolders(env)) {
    const read = readJsonLines(sessionEventsFile(session, env), parseLine, { names: NAMES, capBytes: REPLAY_BYTES });
    if (read.warning !== undefined) warnOnce(read.warning);
    for (const line of read.parsed) {
      if (line.room !== sessionKey(session) || line.session !== session) continue;
      apply(line);
      applied++;
    }
  }
  return applied;
}

function lastWrite(folder: string): number {
  let newest: number | undefined;
  for (const name of [FILE, `${FILE}.1`]) {
    try {
      const st = lstatSync(join(folder, name));
      if (st.isFile() && (newest === undefined || st.mtimeMs > newest)) newest = st.mtimeMs;
    } catch {
      continue;
    }
  }
  return newest ?? lstatSync(folder).mtimeMs;
}

// The folders of sessions that are not live and wrote nothing for PRUNE_AFTER_MS. Returns the ids removed.
export function pruneSessions(env: NodeJS.ProcessEnv, live: (session: string) => boolean, now: number): string[] {
  const gone: string[] = [];
  for (const session of sessionFolders(env)) {
    if (live(session)) continue;
    const folder = join(sessionsStateDir(env), session);
    try {
      if (now - lastWrite(folder) <= PRUNE_AFTER_MS) continue;
      rmSync(folder, { recursive: true, force: true });
      gone.push(session);
    } catch (err) {
      warnOnce(`could not prune ${folder}: ${(err as Error).message.split('\n')[0]}`);
    }
  }
  return gone;
}
