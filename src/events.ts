import { readFileSync } from 'node:fs';
import { SYS, type Sys } from './platform.js';

export const HOOK_EVENTS = [
  'SessionStart',
  'UserPromptSubmit',
  'PreToolUse',
  'PermissionRequest',
  'PostToolUse',
  'PostToolUseFailure',
  'Notification',
  'Stop',
  'StopFailure',
  'SubagentStart',
  'SubagentStop',
  'SessionEnd',
  'PermissionDenied',
] as const;

export type HookEvent = (typeof HOOK_EVENTS)[number];

// A wake's mark on a resumed Claude herdr does not show yet: only the still-starting guard reads it.
export const UNSEEN_EVENT = 'MaitreUnseen';
// Written by `maitre room run` before it starts Claude, on every open and wake: a new run of the room.
export const START_EVENT = 'MaitreStart';
// Written once maître delivered an answer from the lounge to the block whose tool_use_id it names.
export const ANSWERED_EVENT = 'MaitreAnswered';
// The lounge told a room that its hold (`until`) came due: not activity, and it ends no hold.
export const HOLD_DUE_EVENT = 'MaitreHoldDue';

// Claude Code's own reminders (the idle one comes about a minute after Stop) are not the room doing
// anything: they never reset the idle clock, make a couch stale or abort a close. Nor are maître's unseen
// mark and answered line.
export function countsAsActivity(line: Pick<HookLine, 'event'>): boolean {
  return line.event !== 'Notification' && line.event !== UNSEEN_EVENT && line.event !== ANSWERED_EVENT && line.event !== START_EVENT && line.event !== HOLD_DUE_EVENT;
}

// Empty where it cannot be read (win32 has none): boot ids are then not compared.
export function bootId(sys: Sys = SYS): string {
  if (sys.platform === 'win32') return '';
  // shortcut: macOS moves kern.boottime when the clock is stepped, and a run from before reads as another
  // boot's; use kern.bootsessionuuid if that is ever seen.
  if (sys.platform === 'darwin') return /\bsec = (\d+)/.exec(sys.output('/usr/sbin/sysctl', ['-n', 'kern.boottime']))?.[1] ?? '';
  try {
    return readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim();
  } catch {
    return '';
  }
}

export interface HookLine {
  v: 1;
  ts: number;
  room: string;
  session: string;
  event: string;
  agent_id?: string;
  agent_type?: string;
  tool?: string;
  tool_use_id?: string;
  input?: unknown;
  // The hook had to cut `input` to fit the line.
  input_truncated?: boolean;
  response?: {
    agentId?: string;
    resolvedModel?: string;
    stdout?: string;
    answers?: Record<string, string>;
    is_error?: boolean;
  };
  last_message?: string;
  // MaitreExit: claude's exit code, when not 0.
  code?: number;
  background_running?: number;
  model?: string;
  // SessionStart only: startup, resume, clear or compact.
  source?: string;
  prompt?: string;
  transcript?: string;
  synthetic?: boolean;
  // Session hook only (the plugin): the session's folder and permission mode, the host that started it, and
  // on a PermissionRequest the id the lounge issued for its prompt.
  cwd?: string;
  permission_mode?: string;
  entrypoint?: string;
  prompt_id?: string;
  // Written by a Claude that does not descend from the room's `maitre room run` (MAITRE_RUN_PID): a session the
  // room's env leaked into, such as one of Claude Code's background sessions.
  outside?: true;
  status?: 'working' | 'waiting' | 'blocked' | 'holding';
  // On MaitreStatus holding: when the hold ends (epoch ms). On MaitreHoldDue: the hold that came due.
  until?: number;
  // MaitreStatus written by maître while a room starts: the room's SessionStart clears it.
  starting?: boolean;
  // On a starting note: the room waits on Claude Code's folder-trust dialog, for this folder.
  trust?: boolean;
  folder?: string;
  // On a starting note: the session the start resumes (a wake); none for a fresh open.
  resumes?: string;
  // On MaitreStart: the `maitre room run` process and the boot it runs in.
  pid?: number;
  boot_id?: string;
  // On MaitreStart and MaitreExit: the id of the `maitre room run` that started or ended (`--run`), when it was given one. On a
  // wake's starting note: the run it started, whose exit line alone ends the start.
  run?: string;
  text?: string;
  options?: string[];
  // On MaitreAnswered: what was answered ('no' for a permission is a denial), and the kind of block.
  choice?: string;
  kind?: 'permission' | 'question' | 'declared' | 'trust';
  // On MaitreAnswered for a declared block: that block's identity (its since).
  declared_since?: number;
}
