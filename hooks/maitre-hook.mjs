// Claude Code hook for maître rooms: reads one hook payload on stdin and appends one
// trimmed JSON line to $MAITRE_HOME/state/rooms/<room>/events.jsonl.
// It must never break or slow the session: always exit 0, one synchronous append, and for all but one case no
// output and no network. The case: a PermissionRequest of a room whose backend cannot type waits for the answer given
// in the lounge and prints it (docs/design.md §6.15.3). Plain ESM with no imports from dist/ (startup time).
import { randomBytes } from 'node:crypto';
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

// The record's own key says the backend cannot type: only the terminal one (src/backends/terminal.ts), and a record
// naming two backends is rejected everywhere.
function cannotType(dir) {
  try {
    const rec = JSON.parse(readFileSync(join(dir, 'room.json'), 'utf8'));
    return rec.terminal !== undefined && rec.herdr === undefined && rec.tmux === undefined;
  } catch {
    return false;
  }
}

async function askLounge(p, home, room, prompt) {
  const { POST_MS, awaitDecision, call, loungeInfo, provenLounge } = await import('../plugin/hooks/lounge.mjs');
  // The plugin's file checks. They need process.getuid, so on Windows this throws and the room asks in its own window.
  const info = loungeInfo(home);
  const budget = Date.now() + POST_MS;
  if (!info || !(await provenLounge(info, budget - Date.now()))) return undefined;
  const body = JSON.stringify({ room, prompt });
  const headers = { 'x-maitre-token': info.token };
  const res = await call(info.port, '/api/hook', budget - Date.now(), { ...headers, 'content-type': 'application/json', 'content-length': String(Buffer.byteLength(body)) }, body);
  if (res.status !== 200 || res.json?.kind !== 'ok') return undefined;
  return awaitDecision(p, info, `room=${room}&prompt=${prompt}`, headers);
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
      const home = envHome || join(homedir(), '.maitre');
      const dir = join(home, 'state', 'rooms', room);
      const line = buildLine(p, room);
      // The id goes in the line, so the lounge's block carries what an answer must name.
      const prompt = p.hook_event_name === 'PermissionRequest' && !line.outside && cannotType(dir) ? randomBytes(12).toString('base64url') : undefined;
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      appendFileSync(join(dir, 'events.jsonl'), JSON.stringify({ ...line, prompt_id: prompt }) + '\n', { mode: 0o600 });
      if (prompt) {
        process.on('SIGTERM', () => process.exit(0));
        const out = await askLounge(p, home, room, prompt);
        if (out) process.stdout.write(JSON.stringify(out));
      }
    }
  }
} catch {
  // Never surface an error to Claude Code.
}
process.exitCode = 0;
