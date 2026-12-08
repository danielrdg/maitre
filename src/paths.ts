import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const MAX_SLUG = 40;

export const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
export const MAITRE_BIN = join(REPO_ROOT, 'bin', 'maitre');

export const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

export function userHome(env: NodeJS.ProcessEnv): string {
  return env.HOME || homedir();
}

export function maitreHome(env: NodeJS.ProcessEnv = process.env): string {
  return env.MAITRE_HOME ? resolve(env.MAITRE_HOME) : join(userHome(env), '.maitre');
}

// Mirrored in hooks/maitre-hook.mjs, which cannot import from dist/.
export function roomSlug(name: string): string {
  const slug = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+/, '')
    .slice(0, MAX_SLUG)
    .replace(/-+$/, '');
  if (slug === '') throw new Error('invalid room name');
  return slug;
}

export function roomsRoot(env: NodeJS.ProcessEnv = process.env): string {
  return join(maitreHome(env), 'state', 'rooms');
}

export function roomDir(room: string, env: NodeJS.ProcessEnv = process.env): string {
  return join(roomsRoot(env), roomSlug(room));
}
