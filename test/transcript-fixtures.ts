import { mkdirSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

// Shaped like Claude Code's transcript lines (keys only); every text and path is invented.

export function user(content: string | unknown[], extra: object = {}): object {
  return { type: 'user', isSidechain: false, message: { role: 'user', content }, ...extra };
}

export function assistant(model: string, extra: object = {}): object {
  return { type: 'assistant', isSidechain: false, message: { role: 'assistant', model, content: [{ type: 'text', text: 'on it' }] }, ...extra };
}

export function meta(text: string): object {
  return user(text, { isMeta: true });
}

export function at(ms: number): { timestamp: string } {
  return { timestamp: new Date(ms).toISOString() };
}

export function writeTranscript(projectsDir: string, folder: string, id: string, lines: (object | string)[], mtimeMs?: number): string {
  const dir = join(projectsDir, folder);
  mkdirSync(dir, { recursive: true });
  const path = join(dir, `${id}.jsonl`);
  writeFileSync(path, lines.map((l) => (typeof l === 'string' ? l : JSON.stringify(l)) + '\n').join(''));
  if (mtimeMs !== undefined) utimesSync(path, mtimeMs / 1000, mtimeMs / 1000);
  return path;
}
