import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { constants } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { claudeAdapter, type AgentLaunch } from './agent.js';
import { writeJsonAtomic } from './config.js';
import { maitreHome, roomDir, roomSlug } from './paths.js';
import { START_EVENT, bootId } from './events.js';
import { appendRoomLine } from './status.js';

export { ROOM_AGENTS, ROOM_PROMPT } from './agent.js';

// The child shares our foreground process group, so the TTY already delivers these to it:
// forwarding would double them. We only outlive them to record the exit.
const GROUP_SIGNALS = ['SIGINT', 'SIGHUP', 'SIGQUIT'] as const;

// Would silently replace the room's hooks, prompt or subagents.
const RESERVED_FLAGS = ['--settings', '--append-system-prompt', '--append-system-prompt-file', '--agents'];

export function reservedFlag(extra: string[]): string | undefined {
  return extra.find((a) => RESERVED_FLAGS.some((f) => a === f || a.startsWith(`${f}=`)));
}

export type RoomCommand = AgentLaunch;

const agent = claudeAdapter;

export function buildRoomCommand(name: string, extra: string[], env: NodeJS.ProcessEnv, brief?: string): RoomCommand {
  return agent.launch({ name, env }, undefined, brief, extra);
}

function exitCode(code: number | null, signal: NodeJS.Signals | null): number {
  if (code !== null) return code;
  const n = signal === null ? undefined : constants.signals[signal];
  return n === undefined ? 1 : 128 + n;
}

// Runs a child in the foreground of this terminal and resolves with its exit code (128+n for a signal).
export function runForeground(
  cmd: string,
  args: string[],
  opts: { env: NodeJS.ProcessEnv; cwd?: string; notFound?: string; spawned?: (pid: number) => void },
): Promise<number> {
  return new Promise((done) => {
    const child = spawn(cmd, args, { stdio: 'inherit', env: opts.env, ...(opts.cwd !== undefined ? { cwd: opts.cwd } : {}) });
    if (child.pid !== undefined) opts.spawned?.(child.pid);
    const stay = () => {};
    const forwardTerm = () => {
      child.kill('SIGTERM');
    };
    for (const sig of GROUP_SIGNALS) process.on(sig, stay);
    process.on('SIGTERM', forwardTerm);
    let settled = false;
    const finish = (code: number) => {
      if (settled) return;
      settled = true;
      for (const sig of GROUP_SIGNALS) process.off(sig, stay);
      process.off('SIGTERM', forwardTerm);
      done(code);
    };
    child.on('error', (err: NodeJS.ErrnoException) => {
      // After a successful spawn an 'error' only means a failed kill; 'exit' still settles.
      if (settled || child.pid !== undefined) return;
      if (err.code === 'ENOENT') console.error(`maitre: ${opts.notFound ?? `\`${cmd}\` was not found on PATH`}`);
      else console.error(`maitre: could not start ${cmd}: ${err.message}`);
      finish(err.code === 'ENOENT' ? 127 : 1);
    });
    child.on('exit', (code, signal) => {
      if (settled) return;
      finish(exitCode(code, signal));
    });
  });
}

// The room's exit line, however its run ended (a wake waiting on it reads `run` to know it is its own).
// `code` is kept when it is not 0: such a room died, and `room wake --all-dead` brings it back.
export function recordRoomExit(name: string, env: NodeJS.ProcessEnv, run?: string, code?: number): void {
  try {
    appendRoomLine(roomSlug(name), 'MaitreExit', { ...(run !== undefined ? { run } : {}), ...(code ? { code } : {}) }, { ...env, MAITRE_HOME: maitreHome(env) });
  } catch (err) {
    console.error(`maitre: could not record the room exit: ${(err as Error).message}`);
  }
}

// The room's label (roomLabel), from the folder its window starts in: the record may not be written yet.
function windowTitle(room: string): string {
  const parent = dirname(process.cwd());
  // <home>/worktrees/<project>/<room>; names, not paths, so a home behind a symlink reads the same.
  const project = basename(dirname(parent)) === 'worktrees' ? basename(parent) : 'scratch';
  return `${project} / ${room}`.replace(/[\x00-\x1f\x7f-\x9f]/g, '');
}

// `window`: the run has a terminal window of its own (--home), which gets the room's label as its title.
export async function runRoom(name: string, extra: string[], env: NodeJS.ProcessEnv = process.env, brief?: string, run: string = randomUUID(), window = false): Promise<number> {
  let command: RoomCommand;
  try {
    command = buildRoomCommand(name, extra, env, brief);
  } catch (err) {
    recordRoomExit(name, env, run);
    throw err;
  }
  try {
    appendRoomLine(roomSlug(name), START_EVENT, { run, pid: process.pid, boot_id: bootId() }, command.env);
  } catch (err) {
    console.error(`maitre: could not record the room start: ${(err as Error).message}`);
  }
  if (window) {
    process.stdout.write(`\x1b]0;${windowTitle(roomSlug(name))}\x07`);
    // Claude Code would write its own title over it.
    command.env.CLAUDE_CODE_DISABLE_TERMINAL_TITLE = '1';
  }
  // For the terminal backend, which stops and probes the room by these pids.
  const spawned = (claudePid: number) => {
    try {
      writeJsonAtomic(join(roomDir(roomSlug(name), command.env), 'run.json'), { run, pid: process.pid, claudePid });
    } catch (err) {
      console.error(`maitre: could not write the run file: ${(err as Error).message}`);
    }
  };
  const code = await runForeground(command.cmd, command.args, { env: command.env, notFound: agent.notFoundMessage, spawned });
  recordRoomExit(name, env, run, code);
  return code;
}
