import { appendFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import type { HookLine } from './events.js';
import { roomDir, roomSlug } from './paths.js';

export const STATUSES = ['working', 'waiting', 'blocked', 'holding'] as const;
export type RoomStatus = (typeof STATUSES)[number];

const MAX_TEXT = 500;
const MAX_OPTIONS = 10;
const MAX_OPTION = 100;

type Extra = Omit<HookLine, 'v' | 'ts' | 'room' | 'session' | 'event'>;

function clip(s: string, max: number): string {
  const chars = [...s];
  return chars.length <= max ? s : chars.slice(0, max - 1).join('') + '…';
}

// Same file, modes and single append as hooks/maitre-hook.mjs, so the tail reads both alike.
export function appendRoomLine(room: string, event: string, extra: Extra = {}, env: NodeJS.ProcessEnv = process.env): void {
  const slug = roomSlug(room);
  const line: HookLine = { v: 1, ts: Date.now(), room: slug, session: '', event, ...extra };
  const dir = roomDir(slug, env);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  appendFileSync(join(dir, 'events.jsonl'), JSON.stringify(line) + '\n', { mode: 0o600 });
}

// A hold ends at a time or after a duration, never more than this from now: a forgotten hold cannot keep a room.
export const MAX_HOLD_MS = 7 * 24 * 3_600_000;
export type HoldLimit = { flag: '--until' | '--for'; value: string };

const UNIT_MS: Record<string, number> = { m: 60_000, h: 3_600_000, d: 24 * 3_600_000 };

// When a hold given `--until <HH:MM | date-time>` or `--for <N>m|h|d` ends, or why it cannot.
export function holdUntil(limit: HoldLimit, now: number): number | { error: string } {
  let until: number;
  if (limit.flag === '--for') {
    const m = /^(\d+)([mhd])$/.exec(limit.value);
    if (m === null) return { error: '--for takes a duration such as 30m, 2h or 1d' };
    until = now + Number(m[1]) * UNIT_MS[m[2]!]!;
  } else {
    const hm = /^(\d{1,2}):(\d{2})$/.exec(limit.value);
    if (hm !== null) {
      // The next such local time: today, or tomorrow when it has passed.
      const d = new Date(now);
      d.setHours(Number(hm[1]), Number(hm[2]), 0, 0);
      if (Number(hm[1]) > 23 || Number(hm[2]) > 59) return { error: '--until takes HH:MM or a date-time such as 2026-12-10T18:00' };
      until = d.getTime() <= now ? d.getTime() + UNIT_MS.d! : d.getTime();
    } else {
      until = /^\d{4}-\d{2}-\d{2}/.test(limit.value) ? Date.parse(limit.value) : NaN;
      if (!Number.isFinite(until)) return { error: '--until takes HH:MM or a date-time such as 2026-12-10T18:00' };
    }
  }
  if (until <= now) return { error: 'the hold would end in the past' };
  if (until - now > MAX_HOLD_MS) return { error: 'a hold lasts at most 7 days' };
  return until;
}

export function runStatus(status: RoomStatus, text: string, options: string[], env: NodeJS.ProcessEnv = process.env, limit?: HoldLimit): number {
  const room = env.MAITRE_ROOM ?? '';
  try {
    roomSlug(room);
  } catch {
    console.error('maitre: not inside a maître room (MAITRE_ROOM is not set); start one with `maitre room run <name>`');
    return 1;
  }
  let until: number | undefined;
  if (status === 'holding') {
    const r = limit === undefined ? { error: 'a hold needs --until or --for' } : holdUntil(limit, Date.now());
    if (typeof r !== 'number') {
      console.error(`maitre: ${r.error}`);
      return 2;
    }
    until = r;
  }
  try {
    appendRoomLine(room, 'MaitreStatus', {
      status,
      text: clip(text, MAX_TEXT),
      options: options.slice(0, MAX_OPTIONS).map((o) => clip(o, MAX_OPTION)),
      ...(until !== undefined ? { until } : {}),
    }, env);
  } catch (err) {
    console.error(`maitre: could not record the status: ${(err as Error).message}`);
    return 1;
  }
  return 0;
}
