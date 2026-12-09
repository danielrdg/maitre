import { realpathSync } from 'node:fs';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { maitreHome } from './paths.js';
import { backendFor, type RoomBackend, type RoomHandle } from './room-backend.js';

// no-agent: no Claude in the pane at the deadline (never started, or exited); unresolved: an agent
// is there, but neither the dialog went away nor SessionStart was seen in time; needs-you: the
// dialog is up in a worktree, for the user to answer.
export type TrustResult = 'accepted' | 'not-shown' | 'unresolved' | 'no-agent' | 'needs-you';

// The note of a room whose screen cannot be read: the dialog fires no hook, so it can only be guessed.
export const MAYBE_TRUST_TEXT = 'may be waiting on the folder-trust dialog; answer it in its window';

// The dialog's own option lines (default "No, exit"), not the phrase anywhere on screen: a brief may quote it.
const OPTION = (label: string) => new RegExp(`^[\\s│|]*(?:❯\\s*)?(?:\\d+\\.\\s*)?${label}[\\s│|]*$`, 'm');
const YES = OPTION('Yes, I trust this folder');
const NO = OPTION('No, exit');

export function trustDialogShown(screen: string): boolean {
  return YES.test(screen) && NO.test(screen);
}

function real(p: string): string {
  try {
    return realpathSync(p);
  } catch {
    return resolve(p);
  }
}

const inside = (root: string, target: string): boolean => {
  const rel = relative(real(root), target);
  return rel !== '' && rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
};

// answer: maître's own folders. ask: a worktree, whose trust Claude Code records on the user's main
// clone, so only the user may give it. outside: never looked at.
export type TrustScope = 'answer' | 'ask' | 'outside';

export function trustScope(dir: string, env: NodeJS.ProcessEnv = process.env): TrustScope {
  const target = real(dir);
  const home = maitreHome(env);
  if (relative(real(join(home, 'reception')), target) === '' || inside(join(home, 'scratch'), target)) return 'answer';
  return inside(join(home, 'worktrees'), target) ? 'ask' : 'outside';
}

// For a backend that cannot read: the dialog is the user's, maître's own folders included. A live process with no
// SessionStart at the deadline may be waiting on it.
async function unreadTrust(backend: RoomBackend, handle: RoomHandle, deadline: number, pollMs: number, started?: () => boolean): Promise<TrustResult> {
  let seen = false;
  let missing = 0;
  for (;;) {
    if (started?.() === true) return 'not-shown';
    const live = await backend.alive(handle);
    if (live === 'gone') return 'no-agent';
    if (live === 'working' || live === 'idle' || live === 'blocked') return 'not-shown';
    missing = seen && live === 'not running' ? missing + 1 : 0;
    if (missing >= 2) return 'no-agent';
    seen ||= live === 'unknown';
    if (Date.now() >= deadline) return live === 'unknown' ? 'needs-you' : 'no-agent';
    await new Promise((r) => setTimeout(r, pollMs));
  }
}

// herdr reports a starting Claude as idle long before it draws anything, so idle never settles.
// `started` says whether this launch's SessionStart hook has run: it fires only once trust has
// passed or was never needed.
export async function handleTrust(
  // A string is a herdr pane id.
  target: string | RoomHandle,
  dir: string,
  opts: { timeoutMs?: number; pollMs?: number; env?: NodeJS.ProcessEnv; started?: () => boolean; backend?: RoomBackend } = {},
): Promise<TrustResult> {
  const scope = trustScope(dir, opts.env);
  if (scope === 'outside') return 'not-shown';
  const timeoutMs = opts.timeoutMs ?? 30_000;
  const pollMs = opts.pollMs ?? 500;
  const deadline = Date.now() + timeoutMs;
  const backend = opts.backend ?? backendFor({});
  const pane = typeof target === 'string' ? { session: backend.instance(opts.env ?? process.env), workspaceId: '', paneId: target } : target;
  if (!backend.canRead) return unreadTrust(backend, pane, deadline, pollMs, opts.started);
  let sent = false;
  let checkedAfterSend = false;
  let seenAgent = false;
  let missing = 0;
  for (;;) {
    const live = await backend.alive(pane);
    if (live === 'gone') return 'no-agent';
    const hasAgent = live !== 'not running';
    // An agent missing twice in a row before anything was answered has exited; once may be herdr catching up.
    missing = seenAgent && !hasAgent ? missing + 1 : 0;
    if (!sent && missing >= 2) return 'no-agent';
    seenAgent ||= hasAgent;
    if (sent) {
      const screen = await backend.read(pane);
      if (!trustDialogShown(screen) && (live === 'idle' || live === 'working' || live === 'blocked')) return 'accepted';
      checkedAfterSend = true;
    } else if (live === 'working') {
      // The dialog only comes before the first turn, so a later prompt is never answered here.
      return 'not-shown';
    } else if (opts.started?.() === true) {
      return 'not-shown';
    } else if (live === 'blocked') {
      const screen = await backend.read(pane);
      if (trustDialogShown(screen)) {
        if (scope === 'ask') return 'needs-you';
        await backend.keys(pane, 'down', 'enter');
        sent = true;
      }
    }
    // One missed poll at the deadline gets one more look, so the debounce above can decide.
    if (Date.now() >= deadline && (sent ? checkedAfterSend : missing !== 1)) return sent || hasAgent ? 'unresolved' : 'no-agent';
    await new Promise((r) => setTimeout(r, pollMs));
  }
}
