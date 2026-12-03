import { transcriptConversation, transcriptStamp, type Step } from './minutes.js';
import { safeBody } from './text.js';

export const CONVERSATION_BYTES = 8 * 1024;
export const TURN_BYTES = 2 * 1024;
// A tail of the transcript, not all of it: tool results make it long, and the panel asks every few seconds.
const CONVERSATION_TAIL = 2 * 1024 * 1024;
const ELLIPSIS = '…';

// The newest part of s within `bytes`, never half a character.
function clipTail(s: string, bytes: number): string {
  if (Buffer.byteLength(s) <= bytes) return s;
  const chars = Array.from(s);
  let used = Buffer.byteLength(ELLIPSIS);
  let i = chars.length;
  while (i > 0 && used + Buffer.byteLength(chars[i - 1]!) <= bytes) used += Buffer.byteLength(chars[--i]!);
  return ELLIPSIS + chars.slice(i).join('');
}

// Each open tab asks every few seconds: a transcript tail is parsed again only once its file changed.
const MAX_CACHED = 64;
const cache = new Map<string, { stamp: string; turns: Step[] }>();

function stepsOf(key: string, path: string, session: string | undefined, env: NodeJS.ProcessEnv): Step[] {
  const stamp = transcriptStamp(path, session, env);
  if (stamp === undefined) {
    cache.delete(key);
    return [];
  }
  const hit = cache.get(key);
  if (hit?.stamp === stamp) return hit.turns;
  const turns = transcriptConversation(path, session, env, CONVERSATION_TAIL);
  cache.delete(key);
  cache.set(key, { stamp, turns });
  if (cache.size > MAX_CACHED) cache.delete(cache.keys().next().value!);
  return turns;
}

// The last turns of a room's or a session's transcript, newest last, filtered like other outside text and held to
// TURN_BYTES each and CONVERSATION_BYTES in all. `key` names the figure in the cache (a room, or `@<session>`).
export function conversationTurns(key: string, path: string | undefined, session: string | undefined, env: NodeJS.ProcessEnv): Step[] {
  const all = path !== undefined ? stepsOf(key, path, session, env) : [];
  const turns: Step[] = [];
  let left = CONVERSATION_BYTES;
  for (let i = all.length - 1; i >= 0; i--) {
    const text = clipTail(safeBody(all[i]!.text), TURN_BYTES);
    const size = Buffer.byteLength(text);
    if (size > left) break;
    left -= size;
    turns.unshift({ who: all[i]!.who, text });
  }
  return turns;
}
