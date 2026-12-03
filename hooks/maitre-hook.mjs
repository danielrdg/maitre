// Claude Code hook for maître rooms: reads one hook payload on stdin and appends one
// trimmed JSON line to $MAITRE_HOME/state/rooms/<room>/events.jsonl.
// It must never break or slow the session: always exit 0, print nothing, no network,
// one synchronous append. Plain ESM with no imports from dist/ (startup time).
import { appendFileSync, mkdirSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { isObject, trimEvent } from '../plugin/hooks/trim.mjs';

// Same rule as roomSlug() in src/paths.ts.
function slug(name) {
  return name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+/, '').slice(0, 40).replace(/-+$/, '');
}

// `maitre room run` exports its pid: the room's own Claude descends from it. Claude Code's background sessions
// live in a daemon that keeps the room's env and flags but not its parentage. undefined: not known (no marker,
// no /proc), and the line is taken as the room's, as before the marker existed.
function outsideRoom() {
  const marker = Number(process.env.MAITRE_RUN_PID);
  if (!Number.isInteger(marker) || marker <= 1) return undefined;
  try {
    let pid = process.ppid;
    for (let i = 0; i < 16; i++) {
      if (pid === marker) return false;
      // pid 1 is the root of the tree; 0 or junk is a namespace edge or an unreadable stat: not known.
      if (pid === 1) return true;
      if (!Number.isInteger(pid) || pid < 1) return undefined;
      const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
      pid = Number(stat.slice(stat.lastIndexOf(')') + 2).split(' ')[1]);
    }
    return undefined;
  } catch {
    return undefined;
  }
}

function buildLine(p, room) {
  return { v: 1, ts: Date.now(), room, ...trimEvent(p), outside: outsideRoom() || undefined };
}


try {
  // Drain stdin first, even when nothing is logged, so Claude Code never writes into a closed pipe.
  const raw = readFileSync(0, 'utf8');
  const room = slug(process.env.MAITRE_ROOM ?? '');
  const envHome = process.env.MAITRE_HOME;
  // A relative MAITRE_HOME would resolve against the session cwd, i.e. the user's project.
  if (room !== '' && (!envHome || isAbsolute(envHome))) {
    const p = raw.trim() === '' ? undefined : JSON.parse(raw);
    if (isObject(p) && typeof p.hook_event_name === 'string' && p.hook_event_name !== '') {
      const line = JSON.stringify(buildLine(p, room)) + '\n';
      const dir = join(envHome || join(homedir(), '.maitre'), 'state', 'rooms', room);
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      appendFileSync(join(dir, 'events.jsonl'), line, { mode: 0o600 });
    }
  }
} catch {
  // Never surface an error to Claude Code.
}
process.exitCode = 0;
